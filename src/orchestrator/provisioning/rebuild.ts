import { randomBytes, randomUUID } from 'node:crypto';
import {
  checkGatewaySeedDaemon, classifyAdoptedGateway, confirmGatewayReplacement, gatewaySeedDaemon, owesGatewayRenewal,
  pendingGatewayReplacement, recordGatewaySeedDaemon, savedGatewayMatches, seedOutputCanBeMasked, settleGatewayReplacement,
  stageGatewayReplacement, stopGatewayWriters,
} from './adoptedGateway.js';
import { checkCapabilities } from '../health/capabilities.js';
/**
 * A rebuild: a new container from the current image and config on the
 * same volume, and the steps after it answers, finished after a restart
 * that cut one off. (HB-1620: this was in lifecycle/provision.ts.)
 */
import { CommandNotStartedError, containerIn, type GatewayHealthCredential, type RuntimeInfo, type RuntimeStatus } from '../../providers/provider.js';
import { needsPortHeal } from '../../openclaw/configWriter.js';
import { sampleAgentUsage } from '../usage/sourceUsage.js';
import { whileBusy, type Reservation } from '../coordination/busy.js';
import { atPointForTests, noteFilesReplacing, rethrowIfCrash, type OpHandle } from '../coordination/operations.js';
import { DockerHeldError, dockerHoldOf, dockerHoldLeft, volumeHoldLeft, volumeMade } from '../coordination/dockerHold.js';
import { notifyAgentChat } from '../../channels/notify.js';
import { autoSnapshot } from '../files/snapshots.js';
import { syncModelReviewCron } from '../usage/modelReview.js';
import { syncContextCap } from '../memory/compaction.js';
import { clearStaleRuntimePins } from '../sources/runtimePins.js';
import { syncConnections } from '../google/googleConnections.js';
import { verifyAgentAccess } from '../google/accessOverview.js';
import { forgetDmPolicy } from '../coordination/dmPolicyMemo.js';
import type { Agent, AIProfile } from '../../domain/types.js';
import { checkpointMemory } from '../memory/checkpoint.js';
import { applyPendingSchedules } from '../schedules/templateTasks.js';
import { syncGitDataSources, scrubRemovedDataSources } from '../apps/gitDataSources.js';
import { syncDataSourceDocs, syncInstallDocs } from '../files/agentsMd.js';
import { type JudgedImage, type ProvisionDeps, defaultSleep, userMessageFor } from './provisionDeps.js';
import { judgedImageHeld } from '../coordination/judgedImage.js';
import { buildRuntimeSpec, recordApplied, forgetEmbedDecision } from './runtimeSpec.js';
import { BuildImageMissing, imageToBuildOn } from './buildImage.js';
import { clearRenderRefused, noteRenderRefused } from '../coordination/renderRefusals.js';
import { reindexMemoryIfSwitched } from './memoryIndex.js';
import { supersedeOwedHook, runRebuildHook, waitForSkillsSettled, waitForHealthy } from './readiness.js';
import { stopAndConfirm, UnconfirmedStop } from '../coordination/quiesce.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import { SUBSCRIPTION_MIN_OPENCLAW, subscriptionModelProblem } from '../../openclaw/modelCompatibility.js';

export function unidentifiedRebuild(store: Pick<ProvisionDeps['store'], 'getAgent' | 'transact' | 'setRebuildOnStart' | 'setAgentState'>, agentId: string, op: OpHandle | undefined,
  reason = 'The container at this name could not be identified. Try again rebuilds the agent on its saved volume.'): Agent {
  return store.transact(() => {
    if (!store.getAgent(agentId)?.rebuildOnStart) store.setRebuildOnStart(agentId, new Date().toISOString());
    op?.fail(reason);
    return store.setAgentState(agentId, 'FAILED', reason);
  }, 'immediate');
}

/**
 * Why the image this rebuild would be built on cannot run the model the
 * agent runs now. A plain queued rebuild checks the effective model too.
 * The latest durable check identifies the change that judged the image;
 * the queued copy supplies that history when no hold is available. Read just before
 * the render, and judged as the switch's check judged it: the agent's model
 * on its source now against that image's OpenClaw (subscriptionModelProblem).
 * `moved`: the tag names another image than the one judged (the fleet
 * default moved after the switch was written, or its pin changed). The same
 * image is judged too, for the model it runs now: one chosen since the
 * switch was judged against its running container, not this image
 * (HB-1772 review 1). An image that does not answer tells nothing, as an
 * unanswered check passes.
 */
function imageNotJudged(a: Agent, profile: AIProfile, now: RuntimeInfo, judged?: JudgedImage): { reason: string; moved: boolean } | undefined {
  if (profile.kind !== 'subscription') return undefined;
  const model = effectiveModel(a, profile);
  const image = a.image ?? null;
  const problem = subscriptionModelProblem(model, now.openclawVersion, 'the image it would be rebuilt on runs');
  if (!problem) return undefined;
  if (!judged) return { reason: problem, moved: false };
  const moved = !(image === judged.image && !!now.imageId && now.imageId === judged.imageId);
  // What was checked: a source switch, or a model chosen while this rebuild waited (`by`, HB-1787).
  const checked = judged.by === 'model' ? 'its model was checked' : 'its source switch was checked';
  return moved
    ? { reason: `The runtime image it would be rebuilt on changed after ${checked}: ${problem}`, moved }
    : { reason: `Its model changed after ${judged.by === 'model' ? 'its last model check' : 'its source switch was checked'}: ${problem}`, moved };
}

/**
 * A rebuilt agent marked RUNNING. A budget's resume that queued it is judged
 * again first, in the transaction that says RUNNING (`keepRunning`, HB-1763):
 * a budget lowered, or a pause put in this one's place, during the rebuild's
 * own run. No longer in force, its new container is stopped again and the
 * record never says RUNNING, as a Start's runtime is once it answered
 * (power.ts). Before, it ran over its budget until the next pass stopped it.
 * One that cannot be confirmed stopped is recorded running, for that pass.
 * The same at the end of a rebuild a restart cut off once its container
 * answered (finishInterruptedRebuild, with the boot's judge).
 */
async function markRebuilt(
  deps: ProvisionDeps, agentId: string, runtimeRef: string, log: (event: string, detail: Record<string, unknown>) => void, op?: OpHandle, afterRestart = false, credential?: GatewayHealthCredential,
): Promise<{ agent: Agent; live: boolean }> {
  const { store, provider } = deps;
  const keep = deps.keepRunning;
  const params = op?.get().params;
  if (op && params && (params.gatewayAuth === 'token' || params.gatewayAuth === 'password')) {
    const value = store.getAgent(agentId)?.gatewayToken;
    if (!value || typeof params.replacementRef !== 'string') return { agent: unidentifiedRebuild(store, agentId, op), live: false };
    credential = { instanceRef: params.replacementRef, mode: params.gatewayAuth, value };
  }
  const verifying = credential && store.getAgent(agentId);
  const daemon = verifying && credential && await gatewaySeedDaemon(provider, verifying, credential.value);
  if (credential) {
    const recorded = store.rawDb().prepare('SELECT pending_gateway_daemon FROM agents WHERE id = ?').pluck().get(agentId);
    if (!daemon || recorded !== daemon) return { agent: unidentifiedRebuild(store, agentId, op), live: false };
  }
  if (op || credential) {
    // Its gateway may be away for a moment as the last steps end: it quit (out of
    // memory in the re-index, or the hook) and Docker is starting it again, or it is
    // too busy to answer. Waited for as after its start, not judged on one look
    // (HB-2098). Asked with a credential, running and not healthy is its refusal.
    const ours = String(op ? params?.replacementRef : credential?.instanceRef);
    const away = (s: RuntimeStatus) => s.phase === 'unknown'
      || (containerIn(s) === ours && s.phase !== 'error' && !(s.phase === 'running' && (s.healthy || credential)));
    const deadline = Date.now() + 240_000;
    let actual = await provider.status(runtimeRef, true, credential);
    for (let look = 1; look < 120 && away(actual) && Date.now() < deadline; look++) {
      await (deps.sleep ?? defaultSleep)(1000);
      actual = await provider.status(runtimeRef, true, credential);
    }
    if (actual.phase === 'unknown') throw new Error('The replacement could not be checked. Hatchabot will check again.');
    if (op && (!params?.buildRevision || actual.phase === 'absent' || actual.buildRevision !== params.buildRevision || actual.instanceRef !== ours)) {
      return { agent: unidentifiedRebuild(store, agentId, op), live: false };
    }
    if (actual.phase !== 'running' || !(actual.healthy || credential)) {
      // Stopped, as one that never came up is: under a FAILED card it would go on quitting, or polling its bot.
      // Not confirmed stopped, it is not called so: the operation is held, and Try again checks it again.
      await stopAndConfirm(provider, ours);
      return { agent: unidentifiedRebuild(store, agentId, op, 'It was rebuilt, but its gateway stopped answering before the rebuild was finished. We stopped it. Choose Try again to rebuild it.'), live: false };
    }
    const authenticated = actual.instanceRef === credential?.instanceRef && actual.gatewayAuthenticated;
    const refused = credential && (!authenticated || !await savedGatewayMatches(provider, runtimeRef, credential.value, credential.mode));
    if (verifying && credential && daemon) await checkGatewaySeedDaemon(provider, verifying, credential.value, daemon);
    if (credential && refused) {
      await stopAndConfirm(provider, credential.instanceRef);
      const reason = authenticated ? 'The saved gateway settings changed during Rebuild. Choose Try again to rebuild it.'
        : 'The rebuilt gateway did not accept its new credential. Choose Try again to rebuild it.';
      return { agent: unidentifiedRebuild(store, agentId, op, reason), live: false };
    }
  }
  // The operation keeps the verified result in the same commit as the state.
  // If writing its final operation outcome fails, a retry needs no runtime call.
  const record = (state: 'RUNNING' | 'STOPPED', rebuildOutcome: string): Agent => {
    if (credential) confirmGatewayReplacement(store, agentId, credential.value, daemon!);
    const agent = store.setAgentState(agentId, state);
    if (op?.get().params.hookOutcomeUnknown) rebuildOutcome += " The hook’s outcome is unknown. Recovery skipped it. Check the hook’s effects before choosing Rebuild again.";
    op?.step('rebuilt', { rebuildOutcome, ...(op.get().params.recoverOn ? { contextPending: true } : {}) });
    return agent;
  };
  const finished = afterRestart ? 'Interrupted by a restart after it came up; the rest of its rebuild ran again' : 'Rebuilt';
  const live = store.transact(() => !keep || keep()
    ? record('RUNNING', afterRestart ? `${finished}, and it is running.` : 'Rebuilt.') : undefined, 'immediate');
  if (live) {
    void checkCapabilities(store, deps.secrets, provider, live).catch(() => {});
    return { agent: live, live: true };
  }
  const stopped = await stopAndConfirm(provider, op ? String(op.get().params.replacementRef) : runtimeRef).then(() => true, (err: unknown) => {
    if (err instanceof UnconfirmedStop) return false;
    throw err;
  });
  if (verifying && credential && daemon) await checkGatewaySeedDaemon(provider, verifying, credential.value, daemon);
  log('budget.resume_called_off', { agentId, stopped, rebuilt: true, ...(op?.get().params.hookOutcomeUnknown ? { hookOutcomeUnknown: true } : {}), ...(afterRestart ? { afterRestart } : {}) });
  const outcome = stopped
    ? `${finished}, and ${afterRestart ? 'it was ' : ''}stopped again: its budget pause is in force again.`
    : "Rebuilt, but its budget pause is in force again and it could not be stopped: its budget's next check stops it.";
  return { agent: store.transact(() => record(stopped ? 'STOPPED' : 'RUNNING', outcome), 'immediate'), live: false };
}

/**
 * Recreate the runtime from the current image and config while KEEPING the
 * agent's volume — memory, pairing, and identity survive. This is the upgrade
 * mechanism (new OpenClaw image) and the unstick mechanism, distinct from
 * delete (which purges) by construction: previousRef makes the provider reuse
 * the existing storage, and the seed script never overwrites existing files.
 */
export async function rebuildAgent(deps: ProvisionDeps, agentId: string, op?: OpHandle): Promise<Agent> {
  // Counted under its take, as a setup is (runProvisionSteps, HB-1491).
  return whileBusy(agentId, 'rebuild', () => { noteFilesReplacing(agentId); return rebuildAgentInner(deps, agentId, op); });
}

async function rebuildAgentInner(deps: ProvisionDeps, agentId: string, op?: OpHandle): Promise<Agent> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? defaultSleep;
  const agent = store.getAgent(agentId);
  if (!agent?.runtimeRef) throw new Error(`Agent ${agentId} has no runtime to rebuild`);
  const retryOwed = agent.state === 'FAILED' && !!agent.rebuildOnStart;
  if (!retryOwed && agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
    throw new Error(`Cannot rebuild from state ${agent.state}`);
  }
  // Held while this machine's Docker has none of its agents (HB-1733), or
  // its own volume is not there (HB-1739, asked here once): its provision
  // would make an empty volume under its name there. Nothing is done, and it
  // shows the words (a Rebuild, one at a start or a wake, the rebuild
  // policy's sweep, the boot's resumed rebuild). A Docker that did not answer
  // leaves it as it is: its container may run on.
  {
    const held = await volumeHoldLeft(store, provider, agentId);
    if (held) {
      if (held.why !== 'unanswered' && store.getAgent(agentId)?.stateReason !== held.words) store.markNotStarted(agentId, held.words);
      log('rebuild.held', { agentId, why: held.why });
      // Its operation a failure with the words, not "Rebuilt"; the rebuild policy's sweep waits, as for a refusal at render.
      // Not for a Docker that did not answer, which may answer at once: the sweep and a start go on (review 1 #6).
      noteRenderRefused(agentId, held.words, { transient: held.why === 'unanswered' });
      return store.getAgent(agentId)!;
    }
  }
  const readForRender = async () => {
    const pin = store.getAgent(agentId)?.image;
    const refuse = (reason: string, transient: boolean) => {
      log('rebuild.failed', { agentId, reason, keptAs: agent.state });
      noteRenderRefused(agentId, reason, { transient });
    };
    const runs = deps.keepImage && !pin ? await provider.info(agent.runtimeRef!).catch((): RuntimeInfo => ({ dockerDown: true })) : undefined;
    const own = runs?.imageId;
    if (runs && !own) {
      // A container that is gone names no image, now or later: only a Docker that did not answer is worth asking again at once.
      return refuse('Which image it runs could not be read, and this machine rebuilds nothing onto a newer one on its own. Try again, or press Rebuild.', !!(runs.dockerDown || runs.runnerAway));
    }
    let info: RuntimeInfo;
    try {
      const notHad = deps.imageNotHad?.image === (pin ?? undefined) ? deps.imageNotHad?.missing : undefined;
      info = own || notHad ? await provider.currentImageInfo(own ?? pin).catch((): RuntimeInfo => ({}))
        : (await imageToBuildOn(provider, store.getHost(agent.hostId), pin ?? undefined, (d) => log('image.pulling', { agentId, ...d }))).info;
      if (notHad && !info.imageId) throw notHad;
    } catch (err) {
      if (!(err instanceof BuildImageMissing)) throw err;
      return refuse(err.userMessage, err.transient);
    }
    const current = store.getAgent(agentId);
    const profile = current && store.getAIProfile(current.aiProfileId);
    let refusal = { reason: 'The agent or its rebuild destination changed during the image check. Try again.', moved: true };
    if (current && profile && current.image === pin && current.hostId === agent.hostId) {
      const kept = judgedImageHeld(store, agentId);
      const problem = imageNotJudged(current, profile, info, kept?.judged ?? deps.judgedImage);
      if (!problem) {
        // Docker can retag the image during render or stop. Seed and create from the ID that passed.
        const requiresVersion = profile.kind === 'subscription' && SUBSCRIPTION_MIN_OPENCLAW[effectiveModel(current, profile)];
        return { agent: current, profile, info, imageId: own ?? (requiresVersion ? info.imageId : undefined), kept };
      }
      refusal = problem;
    }
    log('rebuild.failed', { agentId, reason: refusal.reason, keptAs: agent.state, imageMoved: refusal.moved });
    noteRenderRefused(agentId, refusal.reason);
  };
  clearRenderRefused(agentId);
  const source = store.getAIProfile(agent.aiProfileId);
  if (source?.kind === 'subscription' && SUBSCRIPTION_MIN_OPENCLAW[effectiveModel(agent, source)] && !(await readForRender())) return store.getAgent(agentId)!;
  const superseded = owesGatewayRenewal(agent) ? pendingGatewayReplacement(store, agentId) : null;
  await classifyAdoptedGateway(store, provider, agent, dockerHoldOf(store, agentId)?.here ? 'unavailable' : 'original');
  const cpuLimit = await provider.resources?.agentCpuLimit(agentId, agent.runtimeRef);
  const snapshot = await readForRender();
  if (!snapshot) return store.getAgent(agentId)!;
  let checkpointResult: { ok: boolean; detail?: string } | undefined;
  // Cheap insurance before we replace the container. This runs HERE (inside the
  // background task) rather than in the route so the POST returns immediately —
  // the ~1-2s docker-exec snapshot was what made "Rebuild all" sit silent. It
  // still happens before stop/replace, and before the REBUILDING flip because
  // captureSnapshot only reads a RUNNING agent (no-op unless RUNNING).
  if (agent.state === 'RUNNING') {
    // The model calls and refusals logged since the last usage sample live in
    // this container's logs, which the rebuild removes (night review).
    await sampleAgentUsage({ store, secrets: deps.secrets, providerFor: () => provider }, agent).catch(() => {});
    await autoSnapshot({ store, provider, log }, agentId, 'pre-rebuild');
    // Save the conversation into memory BEFORE we touch the container, while
    // the old AI backend still answers — a source switch resets the thread on
    // first message under the new backend, and this is what survives it.
    if (deps.checkpointMemory) {
      try {
        checkpointResult = await checkpointMemory(provider, agent.runtimeRef, agent.slug, log);
      } finally {
        const turn = deps.checkpointTurn;
        if (turn?.checkpointSlot) {
          turn.checkpointSlot.release();
          turn.checkpointSlot = undefined;
        }
      }
    }
  }
  // Render the new spec BEFORE stopping what runs: a refusal at render time
  // (an engine-free image with the memory service off, an un-shared source,
  // a missing secret) used to leave a working agent stopped and FAILED. Now
  // it keeps running and the trail says why (night review, 2026-09-27); a
  // stopped one stays as it was, its container untouched and Start still
  // open to it (HB-0419). The manager is the exception: its spec rotates the
  // door token, which the old container must not keep using, so it stops
  // first as before.
  let early: Awaited<ReturnType<typeof buildRuntimeSpec>> | undefined;
  const replacement = owesGatewayRenewal(snapshot.agent) ? randomBytes(16).toString('hex') : undefined;
  const renewal = replacement && {
    token: replacement, daemon: await gatewaySeedDaemon(provider, snapshot.agent, replacement),
  };
  const render = () => buildRuntimeSpec(deps, agentId, undefined, { ...snapshot, gatewayToken: replacement });
  const renderedEarly = async (): Promise<boolean> => {
    try {
      early = await render();
      return true;
    } catch (err) {
      const reason = userMessageFor(err);
      log('rebuild.failed', { agentId, reason, error: String(err), keptAs: agent.state });
      forgetEmbedDecision(agentId);
      noteRenderRefused(agentId, reason);
      return false;
    }
  };
  // Stopped, before REBUILDING: a refusal leaves its record as it was.
  if (!agent.ops && agent.state === 'STOPPED' && !(await renderedEarly())) return store.getAgent(agentId)!;
  // The container it has, whatever that is doing: one whose gateway keeps
  // quitting, which Docker starts again and again, is the very one a Rebuild
  // is asked for (HB-2095).
  const before = op && await provider.status(agent.runtimeRef, true);
  const removalRef = before && containerIn(before);
  const predecessor = retryOwed ? undefined : removalRef;
  if (before && before.phase !== 'absent' && !removalRef) throw new Error('The current container could not be identified. Try again when the runtime answers.');
  // Visible immediately: the chip must not read RUNNING while the container
  // is being replaced.
  store.transact(() => {
    if (op) {
      store.recordRebuildPredecessor(op.id, predecessor);
      op.step('replacing', { buildRevision: op.id });
    }
    store.setAgentState(agentId, 'REBUILDING');
  }, 'immediate');
  // A checkpoint that failed (rate-limited / dead source) ended its turn
  // abnormally right before the stop; OpenClaw then posts "interrupted by a
  // gateway restart — send that last request again" on boot, which reads as
  // if it were about the USER's message. Explain it once the agent is back.
  const explainFailedCheckpoint = async () => {
    if (!checkpointResult || checkpointResult.ok) return;
    const send = deps.notify ?? ((id: string, text: string) => notifyAgentChat(store, deps.secrets, id, text));
    await send(agentId,
      'ℹ️ Before this restart I tried to save our conversation to memory, but the previous AI source didn\'t finish ' +
      '(rate-limited or out of tokens). If there is an "interrupted by a gateway restart" note above, ignore it — ' +
      'that was the save attempt, not your message. Nothing you sent was lost.').catch(() => {});
  };

  if (!agent.ops && agent.state === 'RUNNING' && !(await renderedEarly())) {
    if (op) {
      const current = await provider.status(agent.runtimeRef, true);
      if (!predecessor || containerIn(current) !== predecessor) return unidentifiedRebuild(store, agentId, op);
      if (current.phase === 'stopped') return store.setAgentState(agentId, 'STOPPED');
    }
    return store.setAgentState(agentId, 'RUNNING');
  }
  let runtimeRef: string;
  let verifiedRef: string | undefined;
  let credential: GatewayHealthCredential | undefined;
  try {
    if (replacement && (!op || removalRef)) await stopAndConfirm(provider, removalRef ?? agent.runtimeRef);
    else if (!retryOwed && (!op || predecessor)) await provider.stop(predecessor ?? agent.runtimeRef).catch(() => {}); // may already be stopped
    const spec = early ?? (await render());
    spec.cpuLimit = cpuLimit;
    // Deletion may have started while we were stopping. Re-creating the
    // container now would resurrect a purged agent as an orphan.
    const current = store.getAgent(agentId);
    if (!current || current.state === 'DELETING' || current.state === 'DELETED') {
      log('rebuild.abandoned', { agentId, reason: 'agent is being deleted' });
      return current ?? agent;
    }
    // Each step says what it is, so a card that reads REBUILDING for minutes
    // can be asked what it is doing (the Setup log; Chris, 2026-09-24).
    log('runtime.seeding', { agentId, migrating: needsPortHeal(spec.workspace.configPatch.openclawVersion) });
    // Held since this rebuild began: no volume made (HB-1733).
    { const held = await dockerHoldLeft(store, provider, agentId); if (held) throw new DockerHeldError(held.words); }
    if (op) {
      spec.buildRevision = op.id;
      spec.predecessorRef = removalRef ?? null;
    }
    const gatewayAuth = spec.workspace.configPatch.console ? 'password' : 'token';
    if (renewal) {
      const checkDaemon = () => checkGatewaySeedDaemon(provider, snapshot.agent, renewal.token, renewal.daemon);
      // The new destination might alias the old one, especially for a legacy candidate with no daemon mark.
      if (superseded || retryOwed) {
        if (!dockerHoldOf(store, agentId)?.here && !(await provider.volumesThere([agent.runtimeRef])).has(agent.runtimeRef)) {
          throw new Error('The agent’s saved volume is missing on this machine. Reconnect its volume before choosing Retry.');
        }
        await stopGatewayWriters(provider, agent.runtimeRef, checkDaemon);
      }
      spec.checkSeedDaemon = checkDaemon;
      spec.omitSeedOutput = before?.phase === 'absent' || !await seedOutputCanBeMasked(provider, agent.runtimeRef, snapshot.agent.gatewayToken!);
      if (!op) spec.buildRevision = randomUUID();
      await checkDaemon();
      store.transact(() => {
        stageGatewayReplacement(store, snapshot.agent, renewal.token, superseded);
        op?.step('replacing', { gatewayAuth });
      }, 'immediate');
    }
    const made = await provider.provision(spec);
    if (renewal) {
      await checkGatewaySeedDaemon(provider, snapshot.agent, renewal.token, renewal.daemon);
      recordGatewaySeedDaemon(store, snapshot.agent, renewal.token, renewal.daemon);
      atPointForTests(op?.get(), '#gateway-seed-recorded');
      await settleGatewayReplacement(store, provider, snapshot.agent, false);
    }
    runtimeRef = made.runtimeRef;
    if (op && !made.instanceRef) return unidentifiedRebuild(store, agentId, op);
    store.transact(() => {
      // A refusal before replacement may have restored the old hook's due value.
      // A refusal after this commit can no longer restore it onto this container.
      // Read when written: some callers build their deps without the recorder.
      supersedeOwedHook(store, agentId, (event, detail) => deps.operations.journal(event, detail));
      op?.step('replacing', { replacementRef: made.instanceRef, hookDue: store.getAgent(agentId)?.rebuildHookDue ?? null });
    }, 'immediate');
    volumeMade(store, agentId); // an empty-here hold goes once the volume is made (HB-1733)
    // Made on the image it judged: the switch's kept image is let go (only that one, HB-1772).
    if (snapshot.kept) store.clearAgentHold(agentId, 'judged-image', snapshot.kept.raw);
    forgetDmPolicy(agentId); // the seed wrote the channel config afresh
    log('runtime.provisioned', { agentId, runtimeRef });
    recordApplied(store, agentId, spec, true);
    await provider.start(made.instanceRef ?? runtimeRef);
    log('runtime.started', { agentId, runtimeRef });
    // As generous as a retry's health wait: a rebuild boots an agent with its
    // whole history to load, and 30s used to fail exactly the agents that had
    // been used the most.
    const healthy = await waitForHealthy(provider, runtimeRef, sleep, 120);
    if (replacement && !op) {
      if (!made.instanceRef) throw new Error('The rebuilt gateway could not be identified.');
      credential = { instanceRef: made.instanceRef, mode: gatewayAuth, value: replacement };
    }
    verifiedRef = healthy.instanceRef;
    if (op) {
      if (healthy.buildRevision !== op.id || !verifiedRef || verifiedRef !== made.instanceRef) return unidentifiedRebuild(store, agentId, op);
      op.step('verified');
    }
    log('runtime.healthy', { agentId, runtimeRef });
    await finishRebuild(deps, agent, verifiedRef ?? runtimeRef, log, op);
  } catch (err) {
    rethrowIfCrash(err);
    if (replacement && pendingGatewayReplacement(store, agentId) === replacement) {
      await settleGatewayReplacement(store, provider, snapshot.agent, true);
    }
    if (op && verifiedRef) {
      if (err instanceof CommandNotStartedError) {
        const current = containerIn(await provider.status(agent.runtimeRef, true));
        if (current && current !== verifiedRef) return unidentifiedRebuild(store, agentId, op);
      }
      const paused = await pauseAfterLostHook(deps, agentId, verifiedRef, op);
      if (paused) return paused;
      throw err;
    }
    const reason = userMessageFor(err);
    log('rebuild.failed', { agentId, reason, error: String(err) });
    forgetEmbedDecision(agentId);
    // The container may be up and POLLING THE BOT (a health timeout means
    // "slow", not "dead") while the card says FAILED — and reconcile never
    // mends running+FAILED. Stop it so a failed rebuild is actually stopped,
    // which is also what the health-timeout message promises the user. One
    // that keeps quitting too: Docker went on starting it for good (HB-2096).
    let ref = store.getAgent(agentId)?.runtimeRef;
    if (ref && op) {
      const seen = await provider.status(ref, true);
      if (seen.phase === 'unknown') throw err;
      ref = containerIn(seen);
      if (seen.phase !== 'absent') {
        const replacement = ref === op.get().params.replacementRef && seen.buildRevision === op.id;
        if (!ref || (!replacement && ref !== removalRef)) return unidentifiedRebuild(store, agentId, op);
      }
    }
    if (ref) await provider.stop(ref).catch(() => {});
    store.transact(() => {
      if (replacement && !store.getAgent(agentId)?.rebuildOnStart) store.setRebuildOnStart(agentId, new Date().toISOString());
      store.setAgentState(agentId, 'FAILED', reason);
    }, 'immediate');
    return store.getAgent(agentId)!;
  }
  // Its container is healthy. A refused result write leaves it for recovery.
  const { agent: done, live } = await markRebuilt(deps, agentId, runtimeRef, log, op, false, credential);
  if (live) void explainFailedCheckpoint();
  return done;
}

/**
 * What a rebuild does once its new container answers: its sources,
 * connections, docs, context cap, rebuild hook, memory index and parked
 * schedules. Recovery reapplies runtime settings. The operation records the
 * hook attempt before dispatch. Recovery cannot tell how far it ran after
 * a lost reply or completion write, so it leaves that hook to the owner.
 */
async function finishRebuild(deps: ProvisionDeps, agent: Agent, runtimeRef: string, log: (event: string, detail: Record<string, unknown>) => void, op?: OpHandle): Promise<void> {
  const { store, provider } = deps;
  const agentId = agent.id;
  const sleep = deps.sleep ?? defaultSleep;
  // Sessions pinned to a runtime this seed no longer names (runtimePins.ts).
  await clearStaleRuntimePins(provider, runtimeRef, agent.slug, (e, d) => log(e, { agentId, ...d }))
    .catch((err) => log('runtime.pin_failed', { agentId, error: String(err).slice(0, 200) }));
  log('runtime.syncing', { agentId });
  // Removed sources first: their keys come off before any source is (re)synced.
  await scrubRemovedDataSources(deps, agentId, runtimeRef, true, log).catch(() => false);
  await syncGitDataSources(deps, agentId, runtimeRef, log);
  // Step 7.6: attached platform connections (Google via gog) land on the
  // volume — best-effort per connection; a Google hiccup never fails a
  // build, and import is idempotent so the next provision heals it.
  await syncConnections({ store, secrets: deps.secrets, provider, log }, agentId, runtimeRef)
    .catch((err) => log('connection.sync_failed', { agentId, error: String(err).slice(0, 200) }));
  await syncDataSourceDocs(deps, agentId, runtimeRef, log);
  await syncInstallDocs(deps, agentId, runtimeRef, log);
  // What it can reach, looked at in the new container (access overview) — read-only, best-effort,
  // and not awaited: a slow probe must never hold up a build (2026-10-09).
  void verifyAgentAccess({ store, secrets: deps.secrets, provider }, agentId, runtimeRef).catch(() => undefined);
  // Its context cap (compaction.ts), re-applied for the model it runs now.
  await syncContextCap({ store, provider, log: (e, d) => log(e, { agentId, ...d }) }, store.getAgent(agentId) ?? agent, runtimeRef)
    .catch((err) => log('token.context_cap_failed', { agentId, error: String((err as Error)?.message ?? err).slice(0, 200) }));
  const previous = op?.get();
  if (op && previous?.step === 'hook-attempted') {
    store.transact(() => {
      op.step('hook-finished', { hookOutcomeUnknown: true });
      store.recordEvent(agentId, 'rebuild_hook.interrupted', { agentId });
      store.afterCommit(() => deps.operations.journal('rebuild_hook.interrupted', { agentId }));
    }, 'immediate');
  } else if (previous?.step !== 'hook-finished') {
    const owed = previous && 'hookDue' in previous.params ? previous.params.hookDue : agent.rebuildHookDue;
    const claimed = op && store.transact(() => {
      // A hook owed from moving while stopped now belongs to this attempt.
      const due = typeof owed === 'string' && store.getAgent(agentId)?.rebuildHookDue === owed ? owed : undefined;
      if (due) store.setRebuildHookDue(agentId, null);
      op.step('hook-attempted');
      return due;
    }, 'immediate');
    try {
      await runRebuildHook(deps, agentId, runtimeRef, log, !!op);
    } catch (err) {
      if (op && err instanceof CommandNotStartedError) store.transact(() => {
        if (claimed && !store.getAgent(agentId)?.rebuildHookDue) store.setRebuildHookDue(agentId, claimed);
        op.step('hook-pending', { hookDue: owed ?? null });
      }, 'immediate');
      throw err;
    }
    op?.step('hook-finished');
  }
  log('runtime.settling', { agentId });
  await waitForSkillsSettled(provider, runtimeRef, agent.slug, sleep, log);
  await reindexMemoryIfSwitched(deps, agentId, runtimeRef, log);
  // Template tasks a setup could not schedule: retried here (audit #017).
  await applyPendingSchedules(deps, store.getAgent(agentId) ?? agent, runtimeRef, log);
  // The weekly model review rides on rebuilds too: a management agent made
  // before it existed is never provisioned again, only rebuilt (2026-10-03).
  if (agent.ops) {
    await syncModelReviewCron({ store, provider, log }, agent, runtimeRef)
      .catch((err) => log('schedule.model_review_failed', { agentId, error: String((err as Error)?.message ?? err).slice(0, 200) }));
  }
  log('runtime.rebuilt', { agentId, runtimeRef });
  store.dropCarriedMemorySeed(agentId); // on the volume now (see provision)
}

/** Persist the budget stop, its Activity event and the result together before a later Start can rebuild. */
export function deferBudgetRebuild(deps: Pick<ProvisionDeps, 'store' | 'operations'>, agentId: string, op: OpHandle, afterRestart: boolean) {
  const { store } = deps;
  return store.transact(() => {
    const attempt = op.get();
    const unknown = attempt.step === 'hook-attempted' || attempt.params.hookOutcomeUnknown === true;
    const previous = store.getAgent(agentId)?.rebuildOnStart;
    if (afterRestart || !previous) {
      const next = Math.max(Date.now(), (Date.parse(previous ?? '') || 0) + 1);
      store.setRebuildOnStart(agentId, new Date(next).toISOString());
    }
    const outcome = unknown
      ? 'Stopped again under its budget pause. The hook’s outcome is unknown and it may have taken effect. Check its effects before the next Start, which rebuilds and runs the hook again.'
      : 'Interrupted by a restart; its budget pause is in force again, so it stays stopped, and it is rebuilt at its next start.';
    const detail = { agentId, stopped: true, rebuilt: true, ...(afterRestart ? { afterRestart } : {}), ...(unknown ? { hookOutcomeUnknown: true } : {}) };
    const agent = store.setAgentState(agentId, 'STOPPED');
    op.step('rebuilt', { rebuildOutcome: outcome, ...(unknown ? { hookOutcomeUnknown: true } : {}) });
    store.recordEvent(agentId, 'budget.resume_called_off', detail);
    store.afterCommit(() => deps.operations.journal('budget.resume_called_off', detail));
    return { agent, outcome };
  }, 'immediate');
}

async function pauseAfterLostHook(deps: ProvisionDeps, id: string, verifiedRef: string, op: OpHandle, afterRestart = false): Promise<Agent | undefined> {
  if (op.get().step !== 'hook-attempted' || !deps.keepRunning || deps.keepRunning()) return;
  await stopAndConfirm(deps.provider, verifiedRef);
  return deferBudgetRebuild(deps, id, op, afterRestart).agent;
}

/**
 * A rebuild cut off by a restart with its new container up and answering:
 * the steps after health run again, then it is RUNNING. Failing, it ends as
 * a failed rebuild does: stopped and FAILED, with the reason. With
 * `keepRunning` (a budget's pause over a stopped agent's rebuild, judged by
 * the boot: HB-1763 review 1), judged as the rebuild's own end is
 * (markRebuilt): its pause in force, it is stopped again.
 */
export async function finishInterruptedRebuild(
  deps: ProvisionDeps,
  agentId: string,
  opts: { reuse?: Reservation; op?: OpHandle; verifiedRef?: string } = {},
): Promise<Agent | undefined> {
  // `reuse`: as for runProvisionSteps (an owner's "Try again" already holds it).
  const run = async (): Promise<Agent | undefined> => {
    // Counted under its take, as a setup is (runProvisionSteps, HB-1491).
    noteFilesReplacing(agentId);
    const log = deps.log ?? (() => {});
    const agent = deps.store.getAgent(agentId);
    if (!agent?.runtimeRef || agent.state !== 'REBUILDING') return agent;
    try {
      await finishRebuild(deps, agent, opts.verifiedRef ?? agent.runtimeRef, log, opts.op);
    } catch (err) {
      rethrowIfCrash(err);
      if (opts.op?.get().step === 'hook-pending') throw err;
      if (opts.op?.get().step === 'hook-attempted') {
        const paused = opts.verifiedRef && await pauseAfterLostHook(deps, agentId, opts.verifiedRef, opts.op, true);
        if (paused) return paused;
        throw err;
      }
      const reason = userMessageFor(err);
      log('rebuild.failed', { agentId, reason, error: String(err) });
      await deps.provider.stop(opts.verifiedRef ?? agent.runtimeRef).catch(() => {});
      if (owesGatewayRenewal(agent)) return unidentifiedRebuild(deps.store, agentId, opts.op, reason);
      return deps.store.setAgentState(agentId, 'FAILED', reason);
    }
    return (await markRebuilt(deps, agentId, agent.runtimeRef, log, opts.op, true)).agent;
  };
  return whileBusy(agentId, 'rebuild', run, { reuse: opts.reuse });
}
