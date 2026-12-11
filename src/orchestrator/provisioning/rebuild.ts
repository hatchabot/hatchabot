/**
 * A rebuild: a new container from the current image and config on the
 * same volume, and the steps after it answers, finished after a restart
 * that cut one off. (HB-1620: this was in lifecycle/provision.ts.)
 */
import { needsPortHeal } from '../../openclaw/configWriter.js';
import { sampleAgentUsage } from '../usage/sourceUsage.js';
import { whileBusy, type Reservation } from '../coordination/busy.js';
import { noteFilesReplacing, rethrowIfCrash } from '../coordination/operations.js';
import { DockerHeldError, dockerHoldLeft, volumeHoldLeft, volumeMade } from '../coordination/dockerHold.js';
import { notifyAgentChat } from '../../channels/notify.js';
import { autoSnapshot } from '../files/snapshots.js';
import { syncModelReviewCron } from '../usage/modelReview.js';
import { syncContextCap } from '../memory/compaction.js';
import { clearStaleRuntimePins } from '../sources/runtimePins.js';
import { syncConnections } from '../google/googleConnections.js';
import { verifyAgentAccess } from '../google/accessOverview.js';
import { forgetDmPolicy } from '../coordination/dmPolicyMemo.js';
import type { Agent } from '../../domain/types.js';
import { checkpointMemory } from '../memory/checkpoint.js';
import { applyPendingSchedules } from '../schedules/templateTasks.js';
import { syncGitDataSources, scrubRemovedDataSources } from '../apps/gitDataSources.js';
import { syncDataSourceDocs, syncInstallDocs } from '../files/agentsMd.js';
import { type ProvisionDeps, defaultSleep, userMessageFor } from './provisionDeps.js';
import { buildRuntimeSpec, recordApplied, forgetEmbedDecision } from './runtimeSpec.js';
import { clearRenderRefused, noteRenderRefused } from '../coordination/renderRefusals.js';
import { reindexMemoryIfSwitched } from './memoryIndex.js';
import { runRebuildHook, waitForSkillsSettled, waitForHealthy } from './readiness.js';

/**
 * Recreate the runtime from the current image and config while KEEPING the
 * agent's volume — memory, pairing, and identity survive. This is the upgrade
 * mechanism (new OpenClaw image) and the unstick mechanism, distinct from
 * delete (which purges) by construction: previousRef makes the provider reuse
 * the existing storage, and the seed script never overwrites existing files.
 */
export async function rebuildAgent(deps: ProvisionDeps, agentId: string): Promise<Agent> {
  // Counted under its take, as a setup is (runProvisionSteps, HB-1491).
  return whileBusy(agentId, 'rebuild', () => { noteFilesReplacing(agentId); return rebuildAgentInner(deps, agentId); });
}

async function rebuildAgentInner(deps: ProvisionDeps, agentId: string): Promise<Agent> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? defaultSleep;
  const agent = store.getAgent(agentId);
  if (!agent?.runtimeRef) throw new Error(`Agent ${agentId} has no runtime to rebuild`);
  if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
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
        deps.afterCheckpoint?.();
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
  clearRenderRefused(agentId);
  const renderedEarly = async (): Promise<boolean> => {
    try {
      early = await buildRuntimeSpec(deps, agentId);
      return true;
    } catch (err) {
      const reason = userMessageFor(err);
      log('rebuild.failed', { agentId, reason, error: String(err), keptAs: agent.state });
      forgetEmbedDecision(agentId);
      noteRenderRefused(agentId, reason);
      return false;
    }
  };
  // Stopped, before REBUILDING: nothing leads from there back to STOPPED.
  if (!agent.ops && agent.state === 'STOPPED' && !(await renderedEarly())) return store.getAgent(agentId)!;
  // Visible immediately: the chip must not read RUNNING while the container
  // is being replaced.
  store.setAgentState(agentId, 'REBUILDING');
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

  if (!agent.ops && agent.state === 'RUNNING' && !(await renderedEarly())) return store.setAgentState(agentId, 'RUNNING');
  try {
    await provider.stop(agent.runtimeRef).catch(() => {}); // may already be stopped
    const spec = early ?? (await buildRuntimeSpec(deps, agentId));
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
    const { runtimeRef } = await provider.provision(spec);
    volumeMade(store, agentId); // an empty-here hold goes once the volume is made (HB-1733)
    forgetDmPolicy(agentId); // the seed wrote the channel config afresh
    log('runtime.provisioned', { agentId, runtimeRef });
    recordApplied(store, agentId, spec);
    store.recordAppliedPeers(agentId); // the sync below installs the tool for this grant
    await provider.start(runtimeRef);
    log('runtime.started', { agentId, runtimeRef });
    // As generous as a retry's health wait: a rebuild boots an agent with its
    // whole history to load, and 30s used to fail exactly the agents that had
    // been used the most.
    await waitForHealthy(provider, runtimeRef, sleep, 120);
    log('runtime.healthy', { agentId, runtimeRef });
    await finishRebuild(deps, agent, runtimeRef, log);
    const live = store.setAgentState(agentId, 'RUNNING');
    void explainFailedCheckpoint();
    return live;
  } catch (err) {
    const reason = userMessageFor(err);
    log('rebuild.failed', { agentId, reason, error: String(err) });
    forgetEmbedDecision(agentId);
    // The container may be up and POLLING THE BOT (a health timeout means
    // "slow", not "dead") while the card says FAILED — and reconcile never
    // mends running+FAILED. Stop it so a failed rebuild is actually stopped,
    // which is also what the health-timeout message promises the user.
    const ref = store.getAgent(agentId)?.runtimeRef;
    if (ref) await provider.stop(ref).catch(() => {});
    store.setAgentState(agentId, 'FAILED', reason);
    return store.getAgent(agentId)!;
  }
}

/**
 * What a rebuild does once its new container answers: its sources,
 * connections, docs, context cap, rebuild hook, memory index and parked
 * schedules. Each step leaves what is done as it is, so a rebuild cut off by
 * a restart after its container came up runs them again (HB-0301).
 */
async function finishRebuild(deps: ProvisionDeps, agent: Agent, runtimeRef: string, log: (event: string, detail: Record<string, unknown>) => void): Promise<void> {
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
  await runRebuildHook(deps, agentId, runtimeRef, log);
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

/**
 * A rebuild cut off by a restart with its new container up and answering:
 * the steps after health run again, then it is RUNNING. Failing, it ends as
 * a failed rebuild does: stopped and FAILED, with the reason.
 */
export async function finishInterruptedRebuild(
  deps: ProvisionDeps,
  agentId: string,
  opts: { reuse?: Reservation } = {},
): Promise<Agent | undefined> {
  // `reuse`: as for runProvisionSteps (an owner's "Try again" already holds it).
  const run = async (): Promise<Agent | undefined> => {
    // Counted under its take, as a setup is (runProvisionSteps, HB-1491).
    noteFilesReplacing(agentId);
    const log = deps.log ?? (() => {});
    const agent = deps.store.getAgent(agentId);
    if (!agent?.runtimeRef || agent.state !== 'REBUILDING') return agent;
    try {
      await finishRebuild(deps, agent, agent.runtimeRef, log);
      return deps.store.setAgentState(agentId, 'RUNNING');
    } catch (err) {
      rethrowIfCrash(err);
      const reason = userMessageFor(err);
      log('rebuild.failed', { agentId, reason, error: String(err) });
      await deps.provider.stop(agent.runtimeRef).catch(() => {});
      deps.store.setAgentState(agentId, 'FAILED', reason);
      return deps.store.getAgent(agentId);
    }
  };
  return whileBusy(agentId, 'rebuild', run, { reuse: opts.reuse });
}
