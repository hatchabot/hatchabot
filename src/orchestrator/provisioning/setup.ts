import { stageChatSecret, retireChatSecrets } from '../../store/chatSecrets.js';
import { checkCapabilities } from '../health/capabilities.js';
/**
 * A new agent: its record, then the resumable setup steps (§11.1) that
 * give it a channel and its first container, rolled back on a hard
 * failure. (HB-1620: this was in lifecycle/provision.ts.)
 */
import { newAgentBudget, newAgentStep } from '../usage/budgets.js';
import { randomUUID } from 'node:crypto';
import { SourceGoneError, type Store } from '../../store/store.js';
import { embedDefault } from '../../embedder/embedder.js';
import { needsPortHeal } from '../../openclaw/configWriter.js';
import { telegramPoolAllowsSetup } from '../../channels/telegramSpare.js';
import { type ProvisionedChannel, ChannelSetupRequired } from '../../channels/channel.js';
import { whileBusy, type Reservation } from '../coordination/busy.js';
import { noteFilesReplacing } from '../coordination/operations.js';
import { DockerHeldError, dockerHoldOf, dockerHoldLeft, SETUP_PURGED, volumeHoldLeft, volumeMade } from '../coordination/dockerHold.js';
import { syncModelReviewCron } from '../usage/modelReview.js';
import { syncContextCap } from '../memory/compaction.js';
import { clearStaleRuntimePins } from '../sources/runtimePins.js';
import { syncConnections } from '../google/googleConnections.js';
import { verifyAgentAccess } from '../google/accessOverview.js';
import { forgetDmPolicy } from '../coordination/dmPolicyMemo.js';
import type { Agent } from '../../domain/types.js';
import { slugForNew } from '../coordination/agentName.js';
import { wearerViewer, wearerWords } from '../../domain/botWearer.js';
import { applyPendingSchedules } from '../schedules/templateTasks.js';
import { syncGitDataSources, scrubRemovedDataSources } from '../apps/gitDataSources.js';
import { syncDataSourceDocs, syncInstallDocs } from '../files/agentsMd.js';
import { type ProvisionDeps, defaultSleep, userMessageFor } from './provisionDeps.js';
import { buildRuntimeSpec, recordApplied, forgetEmbedDecision } from './runtimeSpec.js';
import { reindexMemoryIfSwitched } from './memoryIndex.js';
import { runRebuildHook, waitForSkillsSettled, waitForHealthy } from './readiness.js';

export interface CreateAgentInput {
  ownerId: string;
  name: string;
  persona?: string;
  aiProfileId: string;
  hostId: string;
  /** Only the Hatchabot agent: it can have no members, so its memory is its owner's alone. */
  ownerOnlyMemory?: boolean;
  /** Optional per-agent model override (cloud only); absent = profile default. */
  model?: string;
}

export interface ProvisionResult {
  readyForEmptyRebuild?: boolean;
  agent: Agent;
  deepLink?: string;
  /** Set when the channel needs a human step before we can continue. */
  setupRequired?: { instructions: string; resumeToken: string };
}

/**
 * Step 2 of §11.1: create the agent record and return fast, so the app can
 * render a live progress card while runProvisionSteps() does the slow work.
 */
export function createAgentRecord(store: Store, input: CreateAgentInput): Agent {
  // Read in the same tick as the insert below: gone, the creator says so (409).
  const profile = store.getAIProfile(input.aiProfileId);
  if (!profile) throw new SourceGoneError();
  const host = store.getHost(input.hostId);
  if (!host) throw new Error(`No such host: ${input.hostId}`);

  const now = new Date().toISOString();
  const slug = slugForNew(store, input.ownerId, input.name);
  // A deleted agent's tombstone row still holds UNIQUE(owner_id, slug) —
  // free it so names are reusable after deletion.
  store.releaseDeletedSlug(input.ownerId, slug);
  const agent: Agent = {
    id: randomUUID(),
    ownerId: input.ownerId,
    name: input.name,
    slug,
    state: 'PROVISIONING',
    aiProfileId: profile.id,
    hostId: host.id,
    persona: input.persona ?? '',
    // Always shared: OpenClaw gives an agent one memory, reachable from every
    // conversation, so "private to each person" could not be kept (2026-09-29).
    sharedMemory: !input.ownerOnlyMemory,
    // Only meaningful for cloud profiles; effectiveModel() ignores it for local.
    model: profile.vendor === 'local' ? undefined : input.model || undefined,
    // sortOrder is left to the store, which lands a new agent FIRST in its
    // section with no ties (see Store.firstSortOrder) — you watch the thing you
    // just made, and it shouldn't be below the whole fleet.
    createdAt: now,
    updatedAt: now,
  };
  store.insertAgent(agent);
  // The machine's monthly budget for new agents (budgets.ts), if it has one.
  const budget = newAgentBudget();
  if (budget) store.setBudget(agent.id, agent.ownerId, budget.usd, budget.atLimit, now, 'default');
  // …and "tell me every $X" for new agents (a new agent has spent nothing: it counts from the first multiple).
  const step = newAgentStep();
  if (step) store.setSpendAlert(agent.id, agent.ownerId, step, now, 'default');
  // The fleet default for memory search: shared once the owner flipped it
  // (Status → Tools); only where the service is — this machine.
  if (embedDefault() === 'shared' && host.kind === 'local') store.setAgentEmbedMode(agent.id, 'shared');

  // Owner is a member from the start — the allowlist has to contain somebody.
  // And if any earlier agent already bound their Telegram identity, carry it
  // over: seeded into allowFrom, their first message just works — the pairing
  // dance ("access not configured", a code, a second message) happens once
  // per person, not once per agent.
  const known = store.knownChannelUserId(input.ownerId);
  store.insertMembership({
    id: randomUUID(),
    agentId: agent.id,
    userId: input.ownerId,
    role: 'owner',
    ...(known ? { channelUserId: known } : {}),
    status: 'active',
    joinedAt: now,
  });

  return agent;
}

/**
 * An agent whose channel step must skip the bot pool: its owner unchecked
 * "use a pool bot" at creation. Kept for it in the store (`agent_holds`,
 * 'skip-pool'), written with its row, until the step's outcome is on its
 * record: parked for a token (pendingAction, which drives every retry from
 * then on) or given its bot. It was a Set in memory, taken out as the step
 * began: a process that ended between the two left a setup whose Retry
 * leased the pool bot its owner had declined (HB-0837).
 */
export const SKIP_POOL = 'skip-pool' as const;

/**
 * Step 3's lease: a pool bot, a pasted token, or — when the caller allows it
 * (deps.webOnlyIfNoBot) and neither is there — no bot at all. Then the agent
 * becomes web-only, exactly as `hbt skip-telegram` / the "go on without one"
 * button make it, and undefined comes back. A pool skipped on purpose (the
 * owner asked for a bespoke bot) still parks: that token is on its way.
 */
async function provisionChannelOrGoWebOnly(
  deps: ProvisionDeps,
  agent: Agent,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<ProvisionedChannel | undefined> {
  // Let go once the step's outcome is on the record (runProvisionStepsInner:
  // parked, or its bot's row made), so a later Retry follows the persisted
  // pendingAction, not this.
  const skipPool = deps.store.agentHold(agent.id, SKIP_POOL) !== undefined || undefined;
  try {
    return await deps.channel.provision({
      agentId: agent.id,
      agentName: agent.name,
      slug: agent.slug,
      ownerId: agent.ownerId,
      skipPool,
      keepPasteUntilCommit: true,
      stageSecret: (base, value) => stageChatSecret(deps.store.rawDb(), deps.secrets, base, value),
      ownBotsOnly: deps.store.ownerPrefs(agent.ownerId).ownBotsOnly,
    });
  } catch (err) {
    if (!(err instanceof ChannelSetupRequired) || !deps.webOnlyIfNoBot || skipPool) throw err;
    deps.store.setAgentWebOnly(agent.id, true);
    deps.store.setAgentPendingAction(agent.id, null);
    // `auto` is what the list reads to tell the owner (GET /v1/agents → telegramSkipped).
    log('telegram.skipped', { agentId: agent.id, why: 'no bot free', auto: true });
    return undefined;
  }
}

/**
 * Steps 3–8 of §11.1, resumable. Safe to call again after a crash, a FAILED
 * state (retry), or a parked human step (bot token arrived): every step is
 * idempotent, and on hard failure everything created in this run is rolled
 * back so nothing keeps billing or stays leased (§11.3).
 */
/**
 * `reuse`: the caller's own reservation of the agent (an owner's "Try
 * again" on a held operation runs under it), which the steps go on under
 * rather than take the agent again.
 */
export async function runProvisionSteps(
  deps: ProvisionDeps,
  agentId: string,
  opts: { reuse?: Reservation } = {},
): Promise<ProvisionResult> {
  // Counted as replacing its files in the tick of its take, under it: one
  // another holder refuses counts nothing (HB-1491).
  return whileBusy(agentId, 'provision', () => { noteFilesReplacing(agentId); return runProvisionStepsInner(deps, agentId); }, { reuse: opts.reuse });
}

async function runProvisionStepsInner(
  deps: ProvisionDeps,
  agentId: string,
): Promise<ProvisionResult> {
  const { store, provider, channel } = deps;
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? defaultSleep;

  let agent = store.getAgent(agentId);
  if (!agent) throw new Error(`No such agent: ${agentId}`);
  // Held while this machine's Docker has none of its agents (HB-1733), or
  // its own volume is not there while it had one (HB-1739, asked here once:
  // a first setup is not): its provision would make an empty volume under
  // its name there. Nothing is done, and it shows the words (a Retry, the
  // boot's resumed setup, a restore from the archive).
  // A Docker that did not answer is a failed setup (review 1 #7): FAILED
  // with the words, and an answered step no longer waiting (a held token
  // stays held for the Retry), so neither stays PROVISIONING with nothing to
  // run it. One parked on its bot and held keeps its step: the hold's notice
  // shows, and the sweep that lets it go queues its setup.
  {
    const held = await volumeHoldLeft(store, provider, agentId);
    if (held) {
      const now = store.getAgent(agentId) ?? agent;
      if (held.why === 'unanswered') {
        if (now.state === 'FAILED' || now.state === 'PROVISIONING') {
          store.transact(() => {
            store.setAgentState(agentId, 'FAILED', held.words);
            if (store.getAgent(agentId)?.pendingAction?.received) store.setAgentPendingAction(agentId, null);
          });
        }
      } else if (now.state === 'FAILED' || (now.state === 'PROVISIONING' && !now.pendingAction)) {
        if (now.stateReason !== held.words) store.setAgentState(agentId, 'FAILED', held.words);
      }
      log('provision.held', { agentId, why: held.why });
      return { agent: store.getAgent(agentId) ?? now };
    }
  }
  if (agent.state === 'FAILED') {
    agent = store.setAgentState(agentId, 'PROVISIONING'); // retry path
  }
  if (agent.state !== 'PROVISIONING') {
    return { agent }; // already live (or being deleted) — nothing to do
  }

  const rollback: Array<() => Promise<void>> = [];
  // Whether the bot-token step was answered already when this run began its
  // bot step: then the answer is this run's to take, and not finding it means
  // asking again. One answered after that came while this run looked.
  let answeredAtStart = false;

  try {
    // Step 3: messaging identity.
    let tookManual = false;
    let provisioned = store.getChannelForAgent(agentId);
    if (!provisioned && agent.webOnly) {
      // No Telegram: reached only through Hatchabot. Nothing to lease. A
      // bot-token step answered with "go on without one" is done here, by
      // setup, not by the route that took the answer.
      if (agent.pendingAction) store.setAgentPendingAction(agentId, null);
      log('channel.skipped', { agentId, reason: 'web-only' });
    } else if (!provisioned) {
      answeredAtStart = !!store.getAgent(agentId)?.pendingAction?.received;
      const result = await provisionChannelOrGoWebOnly(deps, agent, log);
      if (!result) {
        // No bot was free: it goes on without Telegram (provisionChannelOrGoWebOnly).
        agent = store.getAgent(agentId) ?? agent;
      } else {
        try {
          // A Telegram bot token may only ever be polled by ONE runtime: two
          // copies flip-flop every message between them. The API checks this when
          // a token is pasted, but a rejected token can still be sitting in the
          // provisioner's pending map, so a later Retry would arrive here holding
          // an identity that belongs to somebody else. This is the last gate
          // before it becomes a real channel row, so check it here too.
          const clash = store.findAgentUsingAccount(result.accountId);
          if (clash && clash.id !== agentId) {
            // Deliberately NOT released: release() deletes the stored token for
            // this account, and that token is the OTHER agent's credential.
            // A pool bot's lease is undone, which touches no token: kept, it
            // stayed this agent's for good (a Retry found the same lease and
            // the same clash, and a Delete frees only its row's bot).
            const pool = (channel as { pool?: { owns(u: string): boolean; returnUnused?(u: string, agentId: string, ref?: string): void } }).pool;
            if (pool?.returnUnused && pool.owns(result.accountId)) pool.returnUnused(result.accountId, agentId, result.secretRef);
            await result.manualWrite?.consume();
            throw new ChannelConflictError(
              // Shown to the agent's owner, whose setup it is: an agent they may not see is not named (wearerWords).
              `@${result.accountId} already belongs to ${wearerWords(clash, wearerViewer(store, agent.ownerId, false))}. Each agent needs its ` +
                `own bot — create another with @BotFather and paste that token instead.`,
            );
          }
          provisioned = {
            id: randomUUID(),
            agentId,
            kind: channel.kind,
            accountId: result.accountId,
            secretRef: result.secretRef,
            ...(result.manualWrite && { settings: { setupSubmission: result.manualWrite.submission } }),
            deepLink: result.deepLink,
            createdAt: new Date().toISOString(),
          };
          const made = provisioned;
          // Any parked human step is done: setup took the token. The step is
          // cleared here, not when the token is pasted, so an agent is never
          // left setting up with no step and no setup running (HB-0542).
          // With its bot's row, and "skip the pool" let go with them: it has
          // its bot, and a mark left behind would send a later setup of this
          // agent (a restore from the archive) past the pool too.
          if (result.manualWrite) {
            const manual = result.manualWrite;
            rollback.push(async () => {
              await manual.holdForRetry();
              retireChatSecrets(store.rawDb(), deps.secrets, () => {
                if (store.getChannelForAgent(agentId)?.id === made.id) store.deleteChannelForAgent(agentId);
                return [made.secretRef];
              });
            });
          }
          store.transact(() => {
            if (!telegramPoolAllowsSetup(store.rawDb(), made.accountId, agentId, made.secretRef, result.poolLease)) {
              throw new ChannelConflictError(`@${made.accountId} is already in the Telegram pool. Choose another bot or retry with a pool bot.`);
            }
            if (!result.manualWrite) {
              rollback.push(async () => {
                await channel.release(result.accountId, { reason: 'setup-failed', agentId, rowSecretRef: made.secretRef });
                retireChatSecrets(store.rawDb(), deps.secrets, () => {
                  if (store.getChannelForAgent(agentId)?.id === made.id) store.deleteChannelForAgent(agentId);
                  return [made.secretRef];
                });
              });
            }
            store.insertChannel(made);
            store.setAgentPendingAction(agentId, null);
            store.clearAgentHold(agentId, SKIP_POOL);
          }, 'immediate');
          if (result.manualWrite) {
            tookManual = true;
            await result.manualWrite.consume();
          }
        } finally { await result.manualWrite?.finish(); }
        log('channel.provisioned', { agentId, accountId: result.accountId });
      }
    } else {
      // Already has its identity — but the rename at lease time is best-effort
      // (Telegram limits how often a bot may be renamed), and one that lost
      // that race left a recycled bot advertising "Hatchabot (unassigned)"
      // with no way back. Retry and Rebuild both land here, so the bot heals
      // itself instead of staying mislabelled for the life of the agent.
      await channel.syncDisplayName?.(provisioned.accountId, agent.name).catch(() => {});
    }
    // It has its bot (one it had, or a pool bot leased as a token came in): a
    // token still held is not that bot's (the manual path takes its own), and
    // held, it would win over the pool at the next attach (composite.ts).
    if (!tookManual && provisioned) {
      const accepted = provisioned.settings?.setupSubmission;
      if (typeof accepted === 'string') await channel.consumeSubmission?.(agentId, accepted);
      else if (await channel.waitingFor?.(agentId).catch(() => false)) await channel.discardPending?.(agentId);
    }

    // After a failed setup released its bot, reacquire it before the confirmed
    // empty Rebuild. Keep the durable Retry marker across the queue handoff.
    if (agent.runtimeRef && agent.rebuildOnStart && agent.gatewayHandover && dockerHoldOf(store, agentId)?.here) {
      return { agent: store.setAgentState(agentId, 'FAILED', 'Ready to rebuild on this machine.'), readyForEmptyRebuild: true };
    }
    // Step 5: render config + workspace.
    const spec = await buildRuntimeSpec(deps, agentId);

    // Step 4: runtime + persistent volume.
    log('runtime.seeding', { agentId, migrating: needsPortHeal(spec.workspace.configPatch.openclawVersion) });
    // Purge ONLY storage this run created. On a retry, spec.previousRef makes
    // provision() reuse the existing volume — purging it there destroys the
    // agent's memory permanently, turning a transient failure (slow boot,
    // port clash, image missing) into irreversible loss.
    const createdStorage = !spec.previousRef;
    // Held since this setup began (the sweep found this Docker without any of
    // the agents while it waited on its bot): no volume made (HB-1733).
    { const held = await dockerHoldLeft(store, provider, agentId); if (held) throw new DockerHeldError(held.words); }
    let runtimeRef: string;
    try {
      ({ runtimeRef } = await provider.provision(spec));
    } catch (err) {
      // provision() makes the volume before its seed or its container can
      // fail: with no ref, nothing purged it and Delete, finding none, left it
      // behind (audit #101). Its name is known; one that cannot be removed now
      // is kept on the agent, so Delete finishes the job. Kept with the mark
      // of its own failed first setup's purge (HB-1739 review 1 #1): its
      // volume may never have been made (Docker not started yet), and its
      // Retry is a first setup again, not one whose volume is elsewhere. One
      // whose volume is there loses the mark at a sweep or its next provision.
      const made = createdStorage ? provider.runtimeRefFor({ agentId, slug: agent.slug }) : undefined;
      if (made) {
        rollback.push(Object.assign(async () => {
          try { await provider.destroy(made, { purge: true }); }
          catch (cleanupErr) {
            store.transact(() => {
              store.setAgentHold(agentId, SETUP_PURGED, new Date().toISOString());
              store.setAgentRuntimeRef(agentId, made);
            });
            throw cleanupErr;
          }
        }, { holdsBot: true }));
      }
      throw err;
    }
    // Its volume is on this Docker now: a purge mark and an empty-here hold go (HB-1733).
    volumeMade(store, agentId);
    forgetDmPolicy(agentId); // the seed wrote the channel config afresh
    recordApplied(store, agentId, spec);
    store.recordAppliedPeers(agentId); // the sync below installs the tool for this grant
    rollback.push(Object.assign(async () => {
      // Its runtime ref stays, its volume gone: marked, so its Retry is not
      // taken for an agent whose volume is on another Docker (HB-1733 review 1).
      // Before the purge, so no sweep finds it without its volume and unmarked
      // (review 2); a purge that fails leaves the volume, and a sweep the mark.
      if (createdStorage) store.setAgentHold(agentId, SETUP_PURGED, new Date().toISOString());
      await provider.destroy(runtimeRef, { purge: createdStorage });
    }, { holdsBot: true }));
    store.setAgentRuntimeRef(agentId, runtimeRef);
    log('runtime.provisioned', { agentId, runtimeRef });

    // Step 6: boot.
    await provider.start(runtimeRef);
    log('runtime.started', { agentId, runtimeRef });

    // Step 7: health check. Generous, because a retry boots an agent that may
    // have months of sessions to load — and timing out here used to trigger a
    // rollback that purged its volume.
    await waitForHealthy(provider, runtimeRef, sleep, 120);
    log('runtime.healthy', { agentId, runtimeRef });
    // Sessions pinned to a runtime this seed no longer names (runtimePins.ts).
    await clearStaleRuntimePins(provider, runtimeRef, agent.slug, (e, d) => log(e, { agentId, ...d }))
      .catch((err) => log('runtime.pin_failed', { agentId, error: String(err).slice(0, 200) }));

    // Step 7.5: clone/refresh git data sources onto the volume, then tell the
    // agent where they landed (AGENTS.md "## Data sources").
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
    // Step 7.9: let the agent stop moving before anyone can talk to it — a
    // message that lands mid-settle has started a fresh session.
    await waitForSkillsSettled(provider, runtimeRef, agent.slug, sleep, log);
    await reindexMemoryIfSwitched(deps, agentId, runtimeRef, log);

    // Step 7.95: template-carried schedules (applyPendingSchedules).
    await applyPendingSchedules(deps, store.getAgent(agentId) ?? agent, runtimeRef, log);
    // The management agent's weekly model review: made once, removed when
    // HATCHABOT_MODEL_REVIEW=off (modelReview.ts). Best-effort.
    if (agent.ops) {
      await syncModelReviewCron({ store, provider, log }, agent, runtimeRef)
        .catch((err) => log('schedule.model_review_failed', { agentId, error: String((err as Error)?.message ?? err).slice(0, 200) }));
    }

    // A clone's daily notes and USER.md are on the volume now. Kept as seeds,
    // a note the agent later deleted would come back at every rebuild
    // (2026-09-30).
    store.dropCarriedMemorySeed(agentId);

    // Step 8: live.
    const live = store.setAgentState(agentId, 'RUNNING');
    void checkCapabilities(store, deps.secrets, provider, live).catch(() => {});
    return { agent: live, deepLink: provisioned?.deepLink };
  } catch (err) {
    // A channel that needs a human step is not a failure — the agent parks in
    // PROVISIONING with a pendingAction the app renders; once the user acts,
    // provisioning resumes right here.
    if (err instanceof ChannelSetupRequired) {
      // Answered while this run looked (a token, or "go on without one"), as
      // the record says: the step stays answered, and the setup the answer
      // queued after this run takes it (routes.ts provisionWhenFree). An
      // answer this run was given and did not find, and no answer, ask the
      // owner. A failed setup drops the mark (below).
      const now = store.getAgent(agentId);
      const answered = !!now?.pendingAction?.received && (!answeredAtStart || !!now.webOnly);
      // Parked (or answered): the record drives what comes next, and "skip the pool" has done its work.
      store.transact(() => {
        if (!answered) store.setAgentPendingAction(agentId, {
          type: 'bot_token',
          instructions: err.instructions,
        });
        store.clearAgentHold(agentId, SKIP_POOL);
      });
      log('channel.setup_required', { agentId });
      return {
        agent: store.getAgent(agentId)!,
        setupRequired: { instructions: err.instructions, resumeToken: err.resumeToken },
      };
    }

    const reason = userMessageFor(err);
    log('provision.failed', { agentId, reason, error: String(err) });
    forgetEmbedDecision(agentId);

    // Roll back newest-first so nothing keeps billing or stays leased.
    for (const undo of rollback.reverse()) {
      try {
        await undo();
      } catch (cleanupErr) {
        log('rollback.failed', { agentId, error: String(cleanupErr) });
        // A container that could not be removed may still be polling its
        // bot: handing the bot back to the pool now would give it to the next
        // agent too. Stop here; the agent stays FAILED with the bot attached,
        // and Delete finishes the job (night review, 2026-09-27).
        if ((undo as { holdsBot?: boolean }).holdsBot) break;
      }
    }

    store.setAgentState(agentId, 'FAILED', reason);
    // An answered step was this setup's to take: it failed, so the answer is
    // not waiting any more (a held token stays held for the Retry).
    if (store.getAgent(agentId)?.pendingAction?.received) store.setAgentPendingAction(agentId, null);
    return { agent: store.getAgent(agentId)! };
  }
}

/** Create + provision in one call — the shape scripts and tests want. */
export async function provisionAgent(
  deps: ProvisionDeps,
  input: CreateAgentInput,
): Promise<ProvisionResult> {
  const agent = createAgentRecord(deps.store, input);
  return runProvisionSteps(deps, agent.id);
}

/** A messaging identity that already belongs to another agent. */
export class ChannelConflictError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = 'ChannelConflictError';
  }
}
