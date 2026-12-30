import { envSettings } from '../../config/envCatalog.js';
export { MAX_REBUILD_CONCURRENCY } from '../../config/envCatalog.js';
import { trackedWork } from '../../util/appShutdown.js';
import type { ChannelProvisioner } from '../../channels/channel.js';
import type { RebuildTiming } from '../../domain/rebuildPolicy.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { BudgetPauseRow, Store } from '../../store/store.js';
import { coalescer, semaphore, underWay } from '../../util/queues.js';
import { AgentBusyError, freedWithin, whileBusy, type Reservation } from '../coordination/busy.js';
import { dockerHoldOf } from '../coordination/dockerHold.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { claimFirstContact } from '../members/claim.js';
import { beginOperation, currentBootId, handleFor, kindLabel, type OperationRecorder, type OpHandle } from '../coordination/operations.js';
import { BuildImageMissing, imageToBuildOn } from '../provisioning/buildImage.js';
import { rebuildAgent } from '../provisioning/rebuild.js';
import { renderRefusalOf } from '../coordination/renderRefusals.js';
import { runProvisionSteps } from '../provisioning/setup.js';
import type { JudgedImage, ProvisionDeps } from '../provisioning/provisionDeps.js';
import type { OpsDoor } from '../../ops/opsServer.js';
import { contextStats } from '../memory/transcript.js';

/**
 * The setup and rebuild queue (HB-0808 step 11): one setup or rebuild in
 * flight per agent (`inflight`), the rebuilds waiting for a slot (two gates:
 * rebuilds at once, and those that checkpoint first), and a change kept for
 * an agent's next start. Part of the agent lifecycle service
 * (agentLifecycle.ts), built once per process.
 *
 * Every feature reads this one queue: the route context hands its functions
 * on (`kickProvision`, `provisionWhenFree`, `kickRebuild`, `oweRebuild`,
 * `rebuildOrOwe`), and the other services are told of it as functions
 * (`inFlight`, `isInFlight`). Nothing here knows HTTP: a refusal is a false or
 * a word, and the routes say the rest.
 *
 * A restart loses nothing of it (docs/architecture.md, "In-memory state,
 * sorted"): a setup or a rebuild is an operation on disk, a queued rebuild is
 * `queued` there and put back in the queue at the start (`resumeOperations`,
 * through `kickRebuild`'s `resume`), and a change for the next start is on the
 * agent's record (`rebuildOnStart`).
 */
interface RebuildOptions {
  checkpoint?: boolean;
  recoverOn?: string;
  resume?: { opId: string; was: Agent };
  /** Start accepts its budget override in the same transaction as the new operation. */
  acceptStart?: () => boolean;
  /**
   * A budget's resume (budgets.ts resumeStillAuthorized), judged again at the
   * rebuild's turn under the write lock: false, and it is not run (HB-1717).
   * And at its end, as `atTurn('rebuilt')`, in the transaction that says
   * RUNNING: false, it is stopped again (rebuild.ts keepRunning, HB-1763).
   */
  atTurn?: (at?: 'rebuilt') => boolean;
  pause?: BudgetPauseRow;
  /**
   * The image a source switch's check judged it on (rebuild.ts judgedImage,
   * HB-1763): kept on the operation, so a rebuild a restart puts back in the
   * queue is judged on it too.
   */
  judgedImage?: JudgedImage;
  /** On the image its container runs (provisionDeps.ts keepImage): kept on the operation, for a restart. */
  keepImage?: boolean;
}

export interface RebuildQueue {
  /** Start setup in the background, unless one or a rebuild is in flight for the agent. */
  kickProvision(agentId: string, opts?: { webOnlyIfNoBot?: boolean; queuedSince?: number; queuedOperationId?: string }): void;
  /** Setup for an answered bot-token step: now, or once what holds the agent lets go. */
  provisionWhenFree(agentId: string, since?: number): void;
  /**
   * At boot, once the operations are settled: a bot-token step answered
   * before the restart has its setup run now, with the token held on disk
   * (telegramManual.ts); one whose token was never held (the restart came in
   * the middle of the paste) asks its owner again. The routes' boot ran it
   * until HB-1619.
   */
  resumeAnsweredSteps(): Promise<void>;
  /**
   * Queue a rebuild in the background. False, and nothing queued, when a
   * setup or rebuild is in flight for the agent, a long operation on it is
   * not over, this copy moved away, or it has no runtime. `recoverOn`: a
   * source switch chains a recovery after it, for that source; kept on the
   * operation, so a rebuild a restart puts back in the queue is followed by
   * it too (operationsResume.ts requeueRebuild, HB-0832).
   */
  kickRebuild(agentId: string, opts?: RebuildOptions): boolean;
  /** A rebuild after a bot handover: now, or after the one in flight. */
  rebuildAfterHandover(agentId: string): boolean;
  /** Keep a change for the agent's next start or wake, which is then a rebuild. Returns the stamp. */
  oweRebuild(agentId: string, log?: (event: string, detail: Record<string, unknown>) => void): string;
  /** A running agent is rebuilt now, a stopped one owes it at its next start. `was`: the agent before the change. */
  rebuildOrOwe(was: Agent, opts?: { handover?: boolean }): RebuildTiming;
  /** The setup or rebuild in flight for the agent (it settles when that ends), or undefined. */
  inFlight(agentId: string): Promise<void> | undefined;
  /** Is a setup or rebuild in flight for the agent, waiting its turn included? */
  isInFlight(agentId: string): boolean;
  /**
   * Is a rebuild of the agent pending: in flight here (isInFlight), or kept
   * queued or running in its record with no worker here (a previous boot's
   * queued rebuild a budget pause holds back until it settles)? A change that
   * stops the agent does not begin under one (a restore, a move): at its turn
   * the rebuild was called off, and what it carried was lost (HB-0489).
   */
  rebuildPending(agentId: string): boolean;
  /** Is its rebuild waiting for a slot (the page's "waiting its turn")? */
  isQueued(agentId: string): boolean;
  /** A Delete or an Archive calls off its rebuild still waiting for a slot: it skips itself at its turn. */
  callOff(agentId: string): void;
  /** How many rebuilds run at once now. */
  atOnce(): number;
  /** How many wait for a slot, and how many setups and rebuilds are in flight. */
  counts(): { queued: number; running: number };
  /** Rebuilds at once from now: queued ones follow the new number at once. */
  setAtOnce(n: number): void;
  /** End the waits of a setup behind another holder (it is then not started). */
  stop(): void;
}

/** What the queue needs from the process it runs in. Functions only, so a test hands it fakes. */
export interface RebuildQueueDeps {
  store: Store;
  /** Who records a setup's and a rebuild's operation (its row, and the journal its lines go to). */
  operations: OperationRecorder;
  secrets: SecretStore;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Telegram's provisioner (a setup leases a bot). */
  channel: ChannelProvisioner;
  /** The memory search service for a build, read at each build. */
  embedder: () => ProvisionDeps['embedder'];
  /** The management agents' door, for a build of one (the process's listener, src/ops/opsServer.ts). */
  opsDoor: OpsDoor;
  /**
   * A new agent "from a repo": its app goes in once its setup has it running
   * (a failed one too: setup's end is a retry), and once a rebuild has it
   * running (`failedToo` false: a failed one waits for Try again, HB-1737).
   */
  runPendingApp: (agentId: string, opts?: { failedToo?: boolean }) => Promise<void>;
  /** The chat ids a Telegram bot has already seen, so the owner's claim waits for a new one. */
  priorChatIdsOf: (username: string) => string[];
  /** A delete of the agent is under way (it marks itself before it waits for a setup). */
  deleting: (agentId: string) => boolean;
  /** A rebuilt agent's browser follows it to its new network. */
  browsersNow: (agentId: string) => Promise<unknown>;
  /** A line to the server's log for a background task that failed. */
  logError: (detail: Record<string, unknown>, msg: string) => void;
}


export function createRebuildQueue(deps: RebuildQueueDeps): RebuildQueue {
  const { store, operations, secrets, providerFor, trace, runPendingApp, priorChatIdsOf, deleting, browsersNow, logError } = deps;
  /** The waits of a setup behind another holder (provisionWhenFree), which `stop()` ends. */
  const setupWaits = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  /** Aborted by `stop()`: a queued setup waiting for its agent stops waiting, its operation still queued (inItsTurn). */
  const stopping = new AbortController();
  const waitAWhile = (ms: number) => new Promise<void>((r) => {
    const t = setTimeout(() => { setupWaits.delete(t); r(); }, ms);
    t.unref();
    setupWaits.add(t);
  });

  // ---- background provisioning ------------------------------------------
  // POST /v1/agents returns in milliseconds; the slow steps (docker, health
  // check) run here. One in-flight run per agent, which every waiter shares
  // (a coalescer); the app polls GET /v1/agents. A second kick is refused or
  // skipped by its caller (`has`), never joined. A rebuild's run is about
  // whether a Delete or an Archive called it off while it waited its turn
  // (`callOff`): it skips itself at its turn rather than rebuild an agent
  // about to go.
  const inflight = coalescer<void, { calledOff: boolean; conditionalStart?: boolean; startsStopped?: boolean }>();
  /** `webOnlyIfNoBot`: a dry pool means web-only, not a parked token prompt (ProvisionDeps); kept on the agent for a Retry. */
  /** How long setup for an answered step waits for another holder of the agent to let go. */
  const SETUP_WAITS_FOR_BUSY_MS = 30 * 60_000;
  /** `queuedSince`: when setup for an answered step was first asked for (provisionWhenFree). */
  const kickProvision = (agentId: string, opts: { webOnlyIfNoBot?: boolean; queuedSince?: number; queuedOperationId?: string } = {}): void => {
    if (stopped || inflight.has(agentId)) return;
    // On the record, not only for this run: a Retry after a failed setup makes
    // the same promise the first attempt did (HB-0415).
    if (opts.webOnlyIfNoBot) store.setAgentWebOnlyIfNoBot(agentId, true);
    void inflight.run(agentId, (current) => trackedWork(async () => {
      const agent = store.getAgent(agentId);
      if (!agent) return;
      const log = trace(agentId);
      // On disk (operations.ts): a restart in the middle is settled by
      // reconcile's rules on purpose, with the outcome on this record.
      const op = opts.queuedOperationId ? handleFor(operations, opts.queuedOperationId)
        : beginOperation(operations, 'provision', agentId, { from: agent.state, hostId: agent.hostId });
      let provider: RuntimeProvider;
      let result: Awaited<ReturnType<typeof runProvisionSteps>> | undefined;
      try {
        provider = providerFor(agent.hostId);
        const steps = (reuse?: Reservation) => runProvisionSteps(
          { store, operations, secrets, provider, channel: deps.channel, log, embedder: deps.embedder(), opsDoor: deps.opsDoor, webOnlyIfNoBot: store.getAgent(agentId)?.webOnlyIfNoBot },
          agentId, { reuse },
        );
        result = opts.queuedOperationId ? await inItsTurn(agentId, op, steps) : await steps();
      } catch (err) {
        op.fail(err);
        // An answered bot-token step whose setup could not start. Another
        // holder took the agent between the look and the start: queued again
        // behind it. Anything else is the agent's own: failed with the
        // reason, for a Retry, which takes the held token.
        if (store.getAgent(agentId)?.pendingAction?.received) {
          if (err instanceof AgentBusyError) provisionWhenFree(agentId, opts.queuedSince ?? Date.now());
          else {
            store.setAgentPendingAction(agentId, null);
            store.setAgentState(agentId, 'FAILED', `Setup could not start: ${err instanceof Error ? err.message : String(err)} Tap Retry.`);
          }
        }
        throw err;
      }
      // Not run: left queued for the next start, or settled in its wait.
      if (!result) return;
      if (result.readyForEmptyRebuild) {
        op.done('Channel setup finished for the empty rebuild.');
        inflight.forget(agentId);
        if (kickRebuild(agentId)) await inflight.get(agentId);
        return;
      }
      const s = result.agent.state;
      if (s === 'RUNNING') store.setAgentWebOnlyIfNoBot(agentId, false);
      if (s === 'FAILED') op.fail(result.agent.stateReason ?? 'Setup failed.');
      else op.done(s === 'RUNNING' ? 'Set up and running.'
        : result.agent.pendingAction?.received ? 'A bot token came in as it ended: setup runs again with it.'
        : result.agent.pendingAction ? 'Waiting for a step from you.' : `Setup ended ${s.toLowerCase()}.`);
      // Fresh agent went live in pairing mode → watch for the owner's first
      // message and bind it (the §12.4 claim). DETACHED: the claim window is
      // 10 minutes of idle polling on an agent that is already live — holding
      // `inflight` for it made Delete hang and Rebuild answer 409 that whole
      // time. The watcher notices for itself when the agent goes away.
      // Skipped entirely when the owner's Telegram identity was carried over
      // from an earlier agent (createAgentRecord): they're in allowFrom
      // already, so there is no pairing request to watch for.
      // A new agent "from a repo": its app goes in now that it runs.
      if (result.agent.state === 'RUNNING') {
        void trackedWork(() => runPendingApp(agentId)).catch((err) => logError({ err, agentId }, 'app install failed'));
      }
      const channelRow = store.getChannelForAgent(agentId);
      const ownerBound = store
        .listMemberships(agentId)
        .some((m) => m.userId === result.agent.ownerId && m.channelUserId);
      if (result.agent.state === 'RUNNING' && result.agent.runtimeRef && channelRow && !ownerBound) {
        void claimFirstContact(
          { store, provider, providerFor, log },
          {
            agentId,
            runtimeRef: result.agent.runtimeRef,
            accountId: channelRow.accountId,
            forUserId: result.agent.ownerId,
            // The same half hour an invitee gets. Ten minutes is a short leash
            // for "make the agent, then go and find it in Telegram".
            timeoutMs: 30 * 60_000,
            excludeIds: priorChatIdsOf(channelRow.accountId),
          },
        ).catch((err) => logError({ err, agentId }, 'owner claim failed'));
      }
    })
      .catch((err) => logError({ err, agentId }, 'provision task failed'))
      // Let go in the same step as its end, before those waiting on it wake.
      .finally(() => { if (current()) inflight.forget(agentId); }));
  };
  /**
   * A setup queued on disk (an Unarchive's, an accepted share's, one left
   * to the start) takes its agent before its operation is marked running.
   * A holder that has the agent (the start's member clean-up, a change) is
   * waited for with the operation still queued, for up to
   * SETUP_WAITS_FOR_BUSY_MS. Marked running first, the setup was refused,
   * its operation failed, and an agent with no answered step to ask again
   * (an Unarchive) was left for reconcile to fail (HB-1698 review).
   * Undefined: not run, its operation left queued for the next start (the
   * stop came) or settled here (the agent no longer needs it, or stayed
   * busy too long).
   */
  const inItsTurn = async <T>(agentId: string, op: OpHandle, steps: (held: Reservation) => Promise<T>): Promise<T | undefined> => {
    const since = Date.now();
    for (;;) {
      let took = false;
      try {
        return await whileBusy(agentId, 'provision', (held) => { took = true; op.start(); return steps(held); });
      } catch (err) {
        if (took || !(err instanceof AgentBusyError)) throw err;
      }
      const left = SETUP_WAITS_FOR_BUSY_MS - (Date.now() - since);
      if (left > 0) await freedWithin(agentId, left, stopping.signal);
      if (stopped) return undefined;
      const now = store.getAgent(agentId);
      if (deleting(agentId) || now?.state !== 'PROVISIONING') {
        op.rolledBack('The agent no longer needs its queued setup.');
        return undefined;
      }
      if (Date.now() - since >= SETUP_WAITS_FOR_BUSY_MS) {
        const why = 'Setup could not start: the agent was busy with another change for 30 minutes. Tap Retry.';
        store.transact(() => {
          if (now.pendingAction?.received) store.setAgentPendingAction(agentId, null); // a held token stays held, for the Retry
          store.setAgentState(agentId, 'FAILED', why);
          op.fail(why);
        });
        return undefined;
      }
    }
  };
  /**
   * Setup for an answered bot-token step (a pasted token, or "go on without
   * one"): now, or once the setup or rebuild under way ends. Dropped while one
   * ran, the answer waited for nothing, and reconcile failed the agent. The
   * step stays answered (`received`) until setup takes the answer up.
   */
  const provisionWhenFree = (agentId: string, since = Date.now()): void => {
    if (stopped) return;
    // A delete under way (it marks itself before it waits for a setup), the
    // agent gone, or the answer taken up already: nothing is started.
    const a = store.getAgent(agentId);
    if (deleting(agentId) || (a?.state !== 'PROVISIONING' && a?.state !== 'FAILED') || !a.pendingAction?.received) return;
    const after = (p: Promise<unknown>) => void p
      .then(() => provisionWhenFree(agentId, since))
      .catch((err) => logError({ err, agentId }, 'queued setup failed'));
    const running = inflight.get(agentId);
    if (running) { after(running); return; }
    // Another holder has the agent (an import, a move, a change): asked again
    // when it lets go, for up to SETUP_WAITS_FOR_BUSY_MS, rather than failed.
    if (agentWorkRefusal(agentId)) {
      if (Date.now() - since < SETUP_WAITS_FOR_BUSY_MS) { after(waitAWhile(2_000)); return; }
      store.setAgentPendingAction(agentId, null); // a held token stays held, for the Retry
      store.setAgentState(agentId, 'FAILED', 'Setup could not start: the agent was busy with another change for 30 minutes. Tap Retry.');
      return;
    }
    kickProvision(agentId, { queuedSince: since });
  };

  /**
   * Start a rebuild in the background (the snapshot runs as its first step, so
   * this returns at once). Returns false if the agent is already changing or
   * has no runtime — callers turn that into a 409 or just skip it in a batch.
   */
  // Rebuilds run at most N at a time. A bulk move kicked 15 at once, each
  // starting with a checkpoint turn on the SAME source — a self-inflicted rate
  // limit (13/15 failed) plus 15 container recreations thrashing the box. The
  // inflight entry is set immediately (busy checks / double-kick refusal hold);
  // the work itself waits for a slot.
  // Two limits, because the two costs are different. A plain rebuild is docker
  // work — a fleet-wide one is a queue, and on this hardware each takes about a
  // minute, so the cap decides how long "Rebuild all" takes. A rebuild that
  // CHECKPOINTS first makes an AI call on the agent's source, and running many
  // at once rate-limits that source (13 of 15 failed once) — so those stay few.
  const REBUILD_CONCURRENCY = envSettings.rebuildConcurrency.read();
  const CHECKPOINT_CONCURRENCY = Math.max(1, Math.min(
    REBUILD_CONCURRENCY,
    envSettings.checkpointConcurrency.read(),
  ));
  // Resizable: the owner sets "rebuild at once" in Settings while rebuilds
  // may be queued (the owner, 2026-09-24 — six agents moving to 2026.9 at once
  // all re-indexed memory through one engine). Raising it wakes waiters;
  // lowering it lets the running ones finish and admits fewer after.
  const rebuildGate = semaphore(REBUILD_CONCURRENCY, 'rebuildGate');
  const checkpointGate = semaphore(CHECKPOINT_CONCURRENCY, 'checkpointGate');
  /** Queued, not yet started: the app says "waiting its turn" rather than spinning silently. */
  const rebuildQueued = underWay();
  /**
   * Why a queued rebuild must not run after all, judged at its turn: the
   * agent may have moved (another host, or another Hatchabot), been deleted,
   * or been stopped or put to sleep while it waited. Rebuilding then started
   * a second copy on the old daemon polling the same bot, or undid the Stop
   * (night review, 2026-09-27). A long operation begun while it waited (a
   * move held for its owner) keeps the copy stopped: judged again at the
   * turn, not only when it was queued (audit, 2026-10-20).
   */
  const stoppedWhileQueued = (was: Agent, now: Agent | undefined): boolean => was.state === 'RUNNING' && now?.state === 'STOPPED' && !now.migratedTo && now.hostId === was.hostId;
  const staleRebuild = (was: Agent, now: Agent | undefined, opId: string, run: { calledOff: boolean }): string | undefined => {
    if (run.calledOff) return 'called off by delete or archive';
    if (!now || now.state === 'DELETED' || now.state === 'ARCHIVED') return 'deleted or archived';
    { const onDisk = store.activeOperationFor(was.id); if (onDisk && onDisk.id !== opId) return `${kindLabel(onDisk.kind)} is not over`; }
    if (now.migratedTo && !was.migratedTo) return 'moved to another Hatchabot';
    if (now.hostId !== was.hostId || now.runtimeRef !== was.runtimeRef) return 'moved to another machine';
    if (was.state === 'RUNNING' && now.state === 'STOPPED') return now.hibernatedAt ? 'put to sleep' : 'stopped by its owner';
    return undefined;
  };
  /**
   * `resume`: a rebuild queued before a restart, put back in the queue at
   * boot (resumeOperations); `was` is the agent as it was when it was asked
   * for, so staleRebuild judges it as before.
   */
  const kickRebuild = (agentId: string, opts: RebuildOptions = {}): boolean => {
    if (stopped || inflight.has(agentId)) return false;
    const now0 = store.getAgent(agentId);
    const agent = opts.resume ? { ...now0!, ...opts.resume.was } as Agent : now0;
    if (!now0 || !agent?.runtimeRef) return false;
    // A copy that moved to another Hatchabot is never rebuilt here: started,
    // it polls the same bot as the copy there (bulk source switches and the
    // channel routes reached it; night review, 2026-09-28).
    if (now0.migratedTo) return false;
    // Nor one with a long operation not over (a move or import interrupted by
    // a restart, or held for its owner): the rebuild would start it.
    { const onDisk = store.activeOperationFor(agentId); if (onDisk && onDisk.id !== opts.resume?.opId) return false; }
    if (!opts.resume && agent.state === 'FAILED' && agent.rebuildOnStart && agent.gatewayHandover
      && !agent.webOnly && !store.getChannelForAgent(agentId) && dockerHoldOf(store, agentId)?.here) {
      kickProvision(agentId);
      return true;
    }
    const startedAt = Date.now();
    // Queued on disk (operations.ts): a restart keeps its place — re-queued
    // at boot, judged by staleRebuild then as now. Its own steps are never
    // refused by it: a rebuild in this process is guarded in memory, as before.
    let op: OpHandle;
    let previousBoot: string | undefined;
    if (opts.resume) {
      op = handleFor(operations, opts.resume.opId);
      previousBoot = op.get().bootId;
      store.updateOperation(op.id, { status: 'queued', bootId: currentBootId() });
    } else {
      const enqueue = () => beginOperation(operations, 'rebuild', agentId, {
        checkpoint: !!opts.checkpoint,
        was: { state: agent.state, hostId: agent.hostId, runtimeRef: agent.runtimeRef, migratedTo: agent.migratedTo ?? null },
        ...(opts.recoverOn ? { recoverOn: opts.recoverOn } : {}),
        ...(opts.judgedImage ? { judgedImage: opts.judgedImage } : {}),
        ...(opts.keepImage ? { keepImage: true } : {}),
        // Whether a budget's resume asked for it (its `atTurn`): the boot judges the end of one a
        // restart cut off by its budget pause, and only of one that was (HB-1763 review 2). Always
        // written, so an operation without it is an older release's.
        budgetResume: !!opts.atTurn,
        ...(opts.pause ? { budgetPause: { agentId, scope: opts.pause.scope, month: opts.pause.month, pausedAt: opts.pause.pausedAt } } : {}),
      }, { queued: true });
      const accept = opts.acceptStart;
      const queuedOp = accept ? store.transact(() => accept() ? enqueue() : undefined, 'immediate') : enqueue();
      if (!queuedOp) return false;
      op = queuedOp;
    }
    // Its own place in the queue, let go of at its turn, or however it ends before.
    const queued = rebuildQueued.enter(agentId);
    const run = { calledOff: false, startsStopped: agent.state === 'STOPPED',
      // Requeued operations also recheck budget pauses at their turn after a restart.
      conditionalStart: !!(opts.atTurn || opts.resume), checkpointSlot: opts.checkpoint ? checkpointGate : undefined };
    const task = async () => {
      // Its image is pulled before it takes a slot: a slow pull on one machine held up those
      // on every other (HB-2226). Not had, the rebuild says why in its turn. On the image it runs, there is none to pull.
      let imageNotHad: ProvisionDeps['imageNotHad'];
      if (run.checkpointSlot && !opts.keepImage) {
        try { await imageToBuildOn(providerFor(now0.hostId), store.getHost(now0.hostId), now0.image ?? undefined, (d) => trace(agentId)('image.pulling', { agentId, ...d })); }
        catch (err) { if (err instanceof BuildImageMissing) imageNotHad = { image: now0.image ?? undefined, missing: err }; }
      }
      if (run.checkpointSlot) await checkpointGate.acquire();
      await rebuildGate.acquire();
      queued();
      try {
        const now = store.getAgent(agentId);
        if (previousBoot !== undefined && store.agentHold(agentId, 'budget-pause') !== undefined) {
          // No rebuild step ran. Leave it queued for retry and let reconcile
          // observe the stop that budget recovery is waiting for.
          store.updateOperation(op.id, { bootId: previousBoot });
          return;
        }
        const budgetStopped = opts.resume && now?.state === 'STOPPED' && store.openBudgetPauses(agentId).some(p => p.kind === 'pause');
        // A budget's resume that queued it, judged as it is at its turn: a
        // budget lowered, or a pause put in its place, while it waited keeps
        // the agent stopped. Before, only a pending budget stop was looked
        // for, and the rebuild started it over its budget (HB-1717).
        const withdrawn = !budgetStopped && !!opts.atTurn && !store.transact(opts.atTurn, 'immediate');
        const stale = staleRebuild(agent, now, op.id, run) ?? (budgetStopped ? 'paused by its budget'
          : withdrawn ? 'its budget pause is in force again' : undefined);
        if (stale) {
          trace(agentId)('rebuild.skipped', { why: stale });
          // Stopped or put to sleep while it waited: what it was to carry is
          // not lost, its next start does it (HB-0411).
          // Not one on its own image: that is asked for again at its next start, and one owed there would be on the machine's (HB-2118).
          if (!opts.keepImage && (budgetStopped || withdrawn || stoppedWhileQueued(agent, now))) oweRebuild(agentId);
          op.rolledBack(`Not rebuilt: ${stale}.`);
          return;
        }
        op.start();
        // The same resume judged again at the rebuild's end (HB-1763): whether it was in force then.
        const atTurn = opts.atTurn;
        const keepRunning = atTurn && (() => atTurn('rebuilt'));
        let rebuilt: Agent;
        try {
          rebuilt = await rebuildAgent(
            {
              store, operations, secrets, provider: providerFor(now!.hostId), channel: deps.channel,
              log: trace(agentId), checkpointMemory: opts.checkpoint, checkpointTurn: run, embedder: deps.embedder(), opsDoor: deps.opsDoor,
              ...(keepRunning ? { keepRunning } : {}), ...(opts.judgedImage ? { judgedImage: opts.judgedImage } : {}), ...(opts.keepImage ? { keepImage: true } : {}), ...(imageNotHad ? { imageNotHad } : {}),
            },
            agentId, op,
          );
        } catch (err) {
          if (!(err instanceof AgentBusyError) && store.getAgent(agentId)?.state === 'REBUILDING') {
            if (['hook-attempted', 'hook-pending'].includes(op.get().step ?? '')) store.updateOperation(op.id, { status: 'interrupted' });
            else op.hold('The rebuild could not record its result. Try again to check its container.', {
              actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry',
            });
          } else op.fail(err);
          throw err;
        }
        const refused = ['RUNNING', 'STOPPED', 'FAILED'].includes(rebuilt.state) ? renderRefusalOf(agentId) : undefined;
        if (rebuilt.state === 'FAILED') {
          // A Retry refused before it touched anything: its card says why now, not why it failed before.
          if (op.get().status !== 'failed') {
            if (refused) store.setAgentState(agentId, 'FAILED', refused);
            op.fail(refused ? `Not rebuilt: ${refused}` : rebuilt.stateReason ?? 'The rebuild failed.');
          }
        }
        else if (refused) op.fail(`Not rebuilt: ${refused} ${rebuilt.state === 'RUNNING' ? 'It keeps running' : 'It stays stopped'} as it was.`);
        else {
          const outcome = op.get().params.rebuildOutcome;
          op.done(typeof outcome === 'string' ? outcome : 'Rebuilt.');
        }
      } finally {
        if (run.checkpointSlot) checkpointGate.release();
        rebuildGate.release();
      }
    };
    void inflight.run(agentId, (current) => trackedWork(() => task()
      .then(() => checkContextAfterRebuild(agentId, startedAt))
      // A rebuilt agent has a new network namespace: its browser follows it.
      // Not awaited, but the stop's drain waits for it: dropped, a sweep could
      // go on after the providers were disposed and the database closed (HB-1698).
      .then(() => {
        if (store.getAgent(agentId)?.browser) void trackedWork(() => browsersNow(agentId)).catch((err) => logError({ err, agentId }, 'browser sweep failed'));
      })
      // Running again: the app install waiting for it goes in now, as at
      // setup's end and after a start (HB-1737), not only at the next restart.
      // Not awaited: the rebuild is over, and its place in the queue goes now.
      .then(() => {
        if (store.getAgent(agentId)?.state === 'RUNNING') {
          void trackedWork(() => runPendingApp(agentId, { failedToo: false })).catch((err) => logError({ err, agentId }, 'app install failed'));
        }
      })
      .catch((err) => logError({ err, agentId }, 'rebuild task failed'))
      .finally(() => {
        if (current()) inflight.forget(agentId);
        queued();
        // However it ended (a throw before its turn), the record is not left queued.
        const row = store.getOperation(op.id);
        if (row && (row.status === 'queued' || row.status === 'running') && row.bootId === currentBootId()) {
          if (row.step === 'rebuilt' || (row.step && store.getAgent(agentId)?.state === 'REBUILDING')) store.updateOperation(op.id, { status: 'interrupted' });
          else op.fail('The rebuild did not run.');
        }
      })), run).catch(err => logError({ err, agentId }, 'could not record rebuild outcome'));
    return true;
  };

  /**
   * After a bot handover (a swap, a detach): the container still holds the
   * old bot until a rebuild writes the new row into it. When a rebuild or a
   * setup is already in flight, kickRebuild says no — and a queued rebuild
   * kicked while the agent ran skips itself once it finds it stopped, so the
   * agent sat stopped on the new row. Another follows the one in flight
   * instead (concurrency review, 2026-10-09). Start refuses meanwhile
   * (startRefusal): the old container is not booted on a bot it gave back.
   */
  const rebuildAfterHandover = (agentId: string): boolean => {
    if (kickRebuild(agentId)) return true;
    const running = inflight.get(agentId);
    if (!running) return false;
    void running.then(() => { kickRebuild(agentId); }).catch(() => {});
    return true;
  };

  /** Keep a change for the next start or wake, which is a rebuild. A later
   * obligation gets a distinct stamp even in the same millisecond, so a
   * completed live apply can clear only the obligation it created. */
  const oweRebuild = (agentId: string, log = trace(agentId)): string => {
    const before = Date.parse(store.getAgent(agentId)?.rebuildOnStart ?? '') || 0;
    const at = new Date(Math.max(Date.now(), before + 1)).toISOString();
    store.setRebuildOnStart(agentId, at);
    store.afterCommit(() => log('rebuild.owed', {}));
    return at;
  };
  /**
   * A change only a new container picks up (a source, a browser, a bot, where
   * it answers). A rebuild ends RUNNING, so a stopped or sleeping agent does
   * not get one now: it would come up behind its owner's back, answer on its
   * chat apps and spend on its source (HB-0411, HB-0420). It stays down and
   * its next start is the rebuild. `was`: the agent as it was before the
   * change, read fresh, since a bot handover stops a running one itself; the
   * rule is about what its owner left it as. Only a Rebuild asked for by name
   * starts a stopped agent.
   */
  const rebuildOrOwe = (was: Agent, opts: { handover?: boolean } = {}): RebuildTiming => {
    if (!was.runtimeRef) return 'not-started';
    // The handover reached its end: a restart from here on cuts nothing off (chatBots.ts noteHandoverStop, HB-1481).
    if (opts.handover) store.clearAgentHold(was.id, 'bot-handover');
    // The routes refuse under an operation (operationRefuses). One that began
    // since they asked: stopped by it is not stopped by its owner, so no next
    // start is promised, and kickRebuild would refuse too.
    if (store.activeOperationFor(was.id)) return 'not-started';
    if (was.state === 'STOPPED') {
      oweRebuild(was.id);
      const queued = inflight.about(was.id);
      if (!rebuildQueued.has(was.id) || !queued?.startsStopped || queued.calledOff) return 'next-start';
      return queued.conditionalStart ? 'conditional-start' : 'rebuilding';
    }
    return (opts.handover ? rebuildAfterHandover(was.id) : kickRebuild(was.id)) ? 'rebuilding' : 'not-started';
  };

  /**
   * Did this rebuild cost the agent its conversation?
   *
   * OpenClaw ends a conversation by renaming its file to `*.jsonl.reset.<ts>`,
   * so the answer is in the session files — no bookkeeping, no guesswork. When
   * a reset lands after the rebuild started, record it: the app then says so
   * and offers Recover context, instead of the owner meeting an agent that has
   * forgotten them mid-chat. Asked for 2026-09-20, after exactly that.
   */
  const checkContextAfterRebuild = async (agentId: string, startedAt: number): Promise<void> => {
    const agent = store.getAgent(agentId);
    if (!agent?.runtimeRef || agent.state !== 'RUNNING') return;
    let stats;
    try { stats = await contextStats(providerFor(agent.hostId), agent); }
    catch { return; } // a container that will not answer is not evidence
    const at = stats.lastReset ? Date.parse(stats.lastReset) : 0;
    if (!at || at < startedAt - 60_000 || !stats.lostMessages) return;
    store.setContextReset(agentId, { resetAt: stats.lastReset!, lostMessages: stats.lostMessages });
    trace(agentId)('context.reset_after_rebuild', { resetAt: stats.lastReset, lost: stats.lostMessages });
  };

  const resumeAnsweredSteps = async (): Promise<void> => {
    // An accepted share whose setup had not started yet. Reuse the request
    // so its first run gets the same completion hooks as a live Accept.
    for (const op of store.operationsWithStatus(['queued'])) {
      if (op.kind !== 'provision' || op.bootId === currentBootId() || !op.agentId) continue;
      if (store.getAgent(op.agentId)?.state === 'PROVISIONING') kickProvision(op.agentId, { queuedOperationId: op.id });
      else handleFor(operations, op.id).rolledBack('The agent no longer needs its queued setup.');
    }
    for (const a of store.listAllActiveAgents()) {
      if (a.state !== 'PROVISIONING' || !a.pendingAction?.received) continue;
      // A token answer whose token was never held (the restart came in the
      // middle of the paste): the owner is asked again.
      const held = a.webOnly || !deps.channel.waitingFor || await deps.channel.waitingFor(a.id).catch(() => false);
      if (!held) { store.setAgentPendingAction(a.id, { type: 'bot_token', instructions: a.pendingAction.instructions }); continue; }
      provisionWhenFree(a.id);
    }
  };

  return {
    kickProvision, provisionWhenFree, resumeAnsweredSteps, kickRebuild, rebuildAfterHandover, oweRebuild, rebuildOrOwe,
    inFlight: (agentId) => inflight.get(agentId),
    isInFlight: (agentId) => inflight.has(agentId),
    rebuildPending: (agentId) => inflight.has(agentId)
      || store.operationsWithStatus(['queued', 'running']).some((o) => o.agentId === agentId && o.kind === 'rebuild'),
    isQueued: (agentId) => rebuildQueued.has(agentId),
    callOff: (agentId) => { const run = rebuildQueued.has(agentId) ? inflight.about(agentId) : undefined; if (run) run.calledOff = true; },
    atOnce: () => rebuildGate.limit,
    counts: () => ({ queued: rebuildQueued.size, running: inflight.size }),
    setAtOnce: (n) => { rebuildGate.setLimit(n); },
    stop: () => { stopped = true; stopping.abort(); for (const t of setupWaits) clearTimeout(t); setupWaits.clear(); },
  };
}
