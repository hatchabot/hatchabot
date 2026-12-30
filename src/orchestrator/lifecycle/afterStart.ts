import { recoverMemberAccess } from '../members/members.js';
import { checkCapabilities } from '../health/capabilities.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { forgetDmPolicy } from '../coordination/dmPolicyMemo.js';
import { verifyAgentAccess } from '../google/accessOverview.js';
import type { ConnectionsAndAccess } from '../google/connectionsAndAccess.js';
import { waitingAccounts } from '../google/carriedAccounts.js';
import { syncConnections } from '../google/googleConnections.js';
import { clearStaleRuntimePinsWhenUp } from '../sources/runtimePins.js';
import { operationsOverFor, STARTS_IT_AT_ITS_END } from '../coordination/operations.js';
import type { Trace } from '../coordination/trace.js';
import { busyDone, heldFor } from '../coordination/busy.js';
import { retryPendingSchedulesWhenUp, waitsForItsOwner } from '../schedules/templateTasks.js';
import { runOwedRebuildHook } from '../provisioning/readiness.js';
import { scrubRemovedDataSources } from '../apps/gitDataSources.js';

/** Admit boot work once it is ready, including work deferred past the boot pass. */
type RecoverySlot = (work: () => Promise<void>) => Promise<void>;

/**
 * What follows an agent's start or wake (HB-1619; this was code of
 * `registerRoutes` in src/api/routes.ts): its browser, limits, stale runtime
 * pins, console guests, waiting template tasks, waiting app install, owed
 * rebuild hook, removed repo keys and Google accounts, each once its gateway
 * answers. The agent
 * lifecycle runs it after a Start or a wake, a restore by the agent's id, and
 * the boot's resume (`resumeOperations`) for each agent still owed some of it
 * on its record. Its one state: which container each agent was last handed
 * on for by id (`handedOn`), which the boot's resume leaves.
 */
export interface AfterStart {
  /**
   * A started or woken agent may carry sessions pinned to a runtime its config
   * no longer names (runtimePins.ts): once its gateway answers, clear them.
   * Settles once all it started has (the boot's pass takes six agents at a
   * time by it); never rejects. Its callers at a start do not wait for it.
   */
  clearPinsWhenUp(a: Agent): Promise<void>;
  /**
   * What of clearPinsWhenUp a start owes this agent on its record, not only
   * in this process: a Google account detached or a repo source removed
   * whose scrub is still to come, its rebuild hook, template tasks still to
   * add (the boot's pass for a start a restart cut off, HB-0833).
   */
  owedAfterStart(a: Agent): boolean;
  /**
   * What follows a start the boot owes an agent, once its own operations are
   * over (resumeOperations). Not for one startHooksFor has handed on, since
   * the boot's pass held it (holdForPass), for the container it is on: the
   * operation that brought it back up (an archive the restart cut off,
   * undone) or the restart of a manager for its tools handed it on already
   * (HB-1756 review 1 #3). Never rejects.
   */
  resumeOwedStart(was: Agent, inSlot?: RecoverySlot): Promise<void>;
  /**
   * All of what follows a start, not only what its record owes, for an agent
   * the boot marked running before its resume pass could hand it on (a
   * reconcile before the routes existed, an owner's Start a restart cut off
   * and the boot settled): once its own operations are over, as
   * resumeOwedStart (HB-1756). Never rejects.
   */
  resumeMarkedStart(was: Agent, inSlot?: RecoverySlot): Promise<void>;
  /**
   * The same, for an agent something other than Start brought up (a restore,
   * reconcile, a move, an import, an adopt), by id. Never throws: its callers
   * call it inside work that is done, and a throw there undid it (HB-1756
   * review 1 #1); one is warned of (`after_start.failed`).
   */
  startHooksFor(agentId: string): void;
  /**
   * The agents the boot's pass will resume (resumeOwedStart,
   * resumeMarkedStart), held before anything else can hand them on: from
   * now until its last check of each, startHooksFor notes the container it
   * hands each on for (HB-1756 review 2 #5). Returns what lets them go, for
   * a pass that ends before it resumes them.
   */
  holdForPass(agentIds: readonly string[]): () => void;
  /**
   * Its waiting app install alone, once its gateway answers, as what follows
   * a start runs it: for a manager the boot's pass left to a tools restart
   * that did not happen, whose container that restart may have stopped and
   * failed to start (HB-1783 review 1 #3). Never rejects.
   */
  runWaitingAppWhenUp(a: Agent): Promise<void>;
  /** How many agents the boot's pass still holds: none once it is over (its tests). */
  heldForPass(): number;
}

export interface AfterStartDeps {
  store: Store;
  secrets: SecretStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: Trace;
  /** Its browser joins its new network (the browser panel service's `browsersNow`). */
  browsersNow: (agentId: string) => Promise<unknown>;
  /** Its memory and swap limits as the kernel holds them (the health service's `limitsCheck`). */
  limitsCheck: (opts: { agentIds: string[] }) => Promise<unknown>;
  /** Its gateway's list of web chat guests (the console gate's `consoleAccess.syncWhenUp`), its wait ended by `stopped`. */
  syncConsoleWhenUp: (agentId: string, opts: { sleep: (ms: number) => Promise<void>; stopped: AbortSignal }) => Promise<unknown>;
  /** What the Google sync and the access overview need on a host (the Google service's). */
  connSyncDeps: ConnectionsAndAccess['connSyncDeps'];
  /** Its AGENTS.md sections, once its Google accounts are synced (the docs sync). */
  syncDocsHeld: (a: Agent, provider?: RuntimeProvider) => Promise<void>;
  /**
   * The app install waiting for it, unless it failed (the apps service's
   * runPendingApp, `failedToo` false): a new agent "from a repo" saved while
   * it was stopped or asleep. Never rejects.
   */
  runWaitingApp: (agentId: string) => Promise<void>;
  /** Between looks at whether its gateway answers, before the waiting app install (default five seconds; tests shorten it). */
  upPollMs?: number;
  /** In the setup and rebuild queue (the agent lifecycle's). */
  isInFlight: (agentId: string) => boolean;
  /** Shutdown has begun: the waits for a template task's gateway, the waiting app install's and an operation's end stop. */
  stopped: AbortSignal;
  /** The journal's warning: a waiting app install's failure the database would not record (failUnanswered), or what follows a start that could not begin (startHooksFor). */
  warn: (detail: Record<string, unknown>, event: string) => void;
}

/** How many looks at a started agent's gateway before its waiting app install is failed for Try again (two minutes at five seconds, as a template task's). */
const UP_LOOKS = 24;
/** A waiting app install's failure when its agent's gateway did not answer in UP_LOOKS looks after a start, the agent still running. */
const GATEWAY_UNANSWERED = "Not installed: the agent's gateway did not answer within two minutes of its start. Try again once it answers.";

export function createAfterStart(deps: AfterStartDeps): AfterStart {
  const { store, secrets, providerFor, trace, browsersNow, limitsCheck, connSyncDeps, syncDocsHeld, isInFlight } = deps;
  /**
   * The agents the boot's pass holds (holdForPass), each with the container
   * (runtimeRef) startHooksFor handed it on for since, or null: the pass
   * leaves one handed on for the container it is on, so a start an
   * operation's resume or the manager's tools restart handed on has it once
   * (HB-1756 review 1 #3). Each is let go at its last check (resumeStart,
   * or afterItsOperation once its operation is over), so it is empty once
   * the pass is (review 2 #5).
   */
  const handedOn = new Map<string, string | null>();
  /** `ms`, or less once shutdown begins. */
  const pause = (ms: number): Promise<void> => new Promise((done) => {
    if (deps.stopped.aborted) return done();
    const end = () => { clearTimeout(timer); deps.stopped.removeEventListener('abort', end); done(); };
    const timer = setTimeout(end, ms);
    timer.unref?.();
    deps.stopped.addEventListener('abort', end, { once: true });
  });
  /** Its record still the agent that started: running, on the same runtime. */
  const stillUp = (a: Agent): boolean => {
    const now = store.getAgent(a.id);
    return now?.state === 'RUNNING' && !!now.runtimeRef && now.runtimeRef === a.runtimeRef;
  };
  /**
   * Whether its gateway answers: running and healthy, looked at until it is,
   * as a template task waits for it (retryPendingSchedulesWhenUp) and setup
   * and a rebuild wait before their ends (waitForHealthy). Still starting (a
   * container Docker restarts), absent or unknown, it is looked at again.
   * `gone` once it is stopped or in error, its record changes (stopped,
   * moved, gone) or shutdown begins; `unanswered` after UP_LOOKS looks.
   */
  const gatewayAnswers = async (a: Agent): Promise<'up' | 'gone' | 'unanswered'> => {
    const provider = providerFor(a.hostId);
    for (let i = 0; i < UP_LOOKS; i++) {
      if (deps.stopped.aborted || !stillUp(a)) return 'gone';
      const st = await provider.status(a.runtimeRef!).catch(() => undefined);
      if (st?.phase === 'running' && st.healthy) return 'up';
      if (st?.phase === 'stopped' || st?.phase === 'error') return 'gone';
      await pause(deps.upPollMs ?? 5000);
    }
    return deps.stopped.aborted || !stillUp(a) ? 'gone' : 'unanswered';
  };
  /**
   * Its gateway did not answer in time, the agent still running: the waiting
   * request it was for fails saying so, for Try again (HB-1737 review 2).
   * Left waiting, its page said "once it is running" on a running agent.
   * Only that request, and only if nothing has failed it meanwhile. A
   * database that refuses the mark is warned of: the request stays waiting,
   * for Try again or the next start, and the journal says why it was not
   * failed. It was swallowed with the job's other errors (HB-1756).
   */
  const failUnanswered = (agentId: string, gen: string | null): void => {
    let marked: boolean;
    try {
      marked = store.transact(() => {
        const now = store.getAppPending(agentId);
        return !!now && now.gen === gen && !now.error && store.setAppPendingError(agentId, GATEWAY_UNANSWERED, gen);
      }, 'immediate');
    } catch (err) {
      deps.warn({ agentId, error: String((err as Error)?.message ?? err).slice(0, 300) }, 'app.pending_mark_failed');
      return;
    }
    if (marked) trace(agentId)('app.install_failed', { error: GATEWAY_UNANSWERED });
  };
  /**
   * Its waiting app install, once its gateway answers (gatewayAnswers): run
   * (runWaitingApp, an unfailed one); not answering in time, the agent still
   * running, failed for Try again (failUnanswered); its container stopped or
   * its record changed, left as it is, for its next start. Never rejects.
   */
  const runWaitingAppWhenUp = (a: Agent): Promise<void> => {
    const waitingApp = store.getAppPending(a.id);
    if (!waitingApp?.gen) return Promise.resolve();
    return gatewayAnswers(a).then((up) => {
      if (up === 'up') return deps.runWaitingApp(a.id);
      if (up === 'unanswered') failUnanswered(a.id, waitingApp.gen);
      return undefined;
    }).catch(() => {});
  };
  const clearPinsWhenUp = (a: Agent): Promise<void> => {
    if (!a.runtimeRef) return Promise.resolve();
    const jobs: Array<Promise<unknown>> = [];
    if (store.members.accessIntents(a.id).length) {
      jobs.push(busyDone(a.id, deps.stopped).then(() => {
        if (!deps.stopped.aborted) return recoverMemberAccess(store, providerFor, a.id);
      }));
    }
    if (a.browser) jobs.push(browsersNow(a.id)); // started or woken: its browser joins its new network
    forgetDmPolicy(a.id); // started or woken: the door is asserted afresh at the next rest
    // Its memory and swap limits as the kernel holds them, now that it has a fresh cgroup (limitsCheck).
    jobs.push(limitsCheck({ agentIds: [a.id] }).catch(() => {}));
    // Each wait below ends as the service stops: the stop's drain waits for this pass (HB-1698 review).
    jobs.push(clearStaleRuntimePinsWhenUp(providerFor(a.hostId), a.runtimeRef, a.slug, (e, d) => trace(a.id)(e, d), pause, undefined, deps.stopped).catch(() => {}));
    // Web chat given or taken while it was down: its gateway's list of people
    // follows now, before anyone opens the console (2026-09-30).
    jobs.push(deps.syncConsoleWhenUp(a.id, { sleep: pause, stopped: deps.stopped }).catch(() => {}));
    // An app install waiting for it (a new agent "from a repo", saved while it
    // was stopped or asleep): run once its gateway answers, as setup's end
    // runs one after its health wait. Only the boot's sweep and a restart ran
    // it before (HB-1737). At once, its task sync (`cron list`) met a gateway
    // still starting, and the install failed (HB-1737 review). One that failed
    // waits for Try again (runWaitingApp's own rule); not answering in time,
    // the agent still running, it fails for Try again (failUnanswered).
    if (store.getAppPending(a.id)) jobs.push(runWaitingAppWhenUp(a));
    // Template tasks still waiting to be added: tried again once it answers (HB-0231).
    if (store.getPendingSchedules(a.id).length) {
      jobs.push(retryPendingSchedulesWhenUp({ store, provider: providerFor(a.hostId), stop: deps.stopped }, a.id, trace(a.id)).catch(() => {}));
    }
    // Google accounts attached or detached while it was stopped or asleep take
    // effect now, not at its next rebuild: a detached account used to stay
    // usable after Start (night review, 2026-09-28). Only for owners who have
    // any, or an agent whose copy came with one (HB-2135).
    // Then what it can reach is looked at afresh (access overview): its
    // last-verified times move on every start and wake, not only on Verify now.
    const ref = a.runtimeRef;
    // Moved while stopped: the tools its rebuild hook puts back outside its
    // home are not in this new container yet (audit #087).
    if (a.rebuildHookDue || store.agentHold(a.id, 'owed-hook-attempt')) {
      jobs.push(runOwedRebuildHook({ store, secrets, provider: providerFor(a.hostId) }, a.id, ref, trace(a.id, 'journal'), a.hostId).catch(() => {}));
    }
    // A removed repo source whose deploy key could not be scrubbed yet: again now.
    if (store.dataSourceRemovals(a.id).length) {
      jobs.push(scrubRemovedDataSources({ store, secrets, provider: providerFor(a.hostId) }, a.id, ref, true, trace(a.id)).catch(() => {}));
    }
    const verifyLater = () => verifyAgentAccess(connSyncDeps(a.hostId), a.id, ref).then(() => undefined, () => undefined);
    if (store.listConnections(a.ownerId).length || store.connectionRemovals(a.id).length || waitingAccounts(store, a.id).length) {
      jobs.push(syncConnections(connSyncDeps(a.hostId), a.id, ref).catch((err: unknown) => trace(a.id)('connection.sync_failed', { error: String(err).slice(0, 200) }))
        .then(() => syncDocsHeld({ ...a, runtimeRef: ref }, providerFor(a.hostId))) // names the accounts it now holds (HB-0394)
        .then(verifyLater)
        .catch(() => {})); // verifyLater throws when the host was removed during the sync (HB-0374)
    } else jobs.push(verifyLater());
    return Promise.allSettled(jobs).then(async () => {
      if (await gatewayAnswers(a) !== 'up') return;
      const now = store.getAgent(a.id);
      if (now && now.runtimeRef === ref && now.hostId === a.hostId) await checkCapabilities(store, deps.secrets, providerFor(now.hostId), now);
    }).catch(() => {});
  };
  const owedAfterStart = (a: Agent): boolean =>
    !!a.rebuildHookDue || store.connectionRemovals(a.id).length > 0 || store.dataSourceRemovals(a.id).length > 0
    // Not a task parked as a clash with another of its name, or one the agent
    // refused: each waits for its owner, and is not owed at every boot (HB-0833 review, HB-1409).
    || store.getPendingSchedules(a.id).some((s) => !waitsForItsOwner(s.why));
  // `owed`: only while its record owes some of it (the boot's own reading);
  // false for one the boot marked running, which is owed all of it.
  const stillOwed = (was: Agent, owed: boolean): Agent | undefined => {
    const now = store.getAgent(was.id);
    if (!now || now.state !== 'RUNNING' || now.runtimeRef !== was.runtimeRef || now.migratedTo || isInFlight(now.id) || (owed && !owedAfterStart(now))) return;
    if (now.runtimeRef && handedOn.get(now.id) === now.runtimeRef) return;
    return now;
  };
  /**
   * A tools restart under way on it (opsToolsRefresh.ts: the start's
   * refresh, a forced one after the door's wait, the late look; the agent
   * held for 'ops-tools-restart'), waited out before the pass's check: its
   * container is being restarted, a container start of its own that the
   * restart hands on (startHooksFor, noted for the pass, which then leaves
   * it), or, refused, leaves running for the pass to hand on (HB-1783 (3)).
   * Checked at once, the pass handed on the container being stopped. The
   * restart hands it on just after it lets the agent go, so the check waits
   * a turn of the event loop more.
   */
  const pastToolsRestart = async (agentId: string): Promise<void> => {
    while (heldFor(agentId) === 'ops-tools-restart' && !deps.stopped.aborted) {
      await busyDone(agentId, deps.stopped);
      await new Promise<void>((done) => setImmediate(done));
    }
  };
  // The pass's last check of an agent takes its entry in handedOn: a note
  // read once, not a hold around work.
  const afterItsOperation = async (was: Agent, owed: boolean, inSlot: RecoverySlot): Promise<void> => {
    const over = await operationsOverFor(store, was.id, deps.stopped);
    if (!over) { handedOn.delete(was.id); return; }
    // Another operation or handoff can arrive while this agent waits for a slot.
    await inSlot(() => resumeStart(was, owed, inSlot));
  };
  const resumeStart = async (was: Agent, owed: boolean, inSlot: RecoverySlot = work => work()): Promise<void> => {
    await pastToolsRestart(was.id);
    const now = stillOwed(was, owed);
    const active = now && store.activeOperationFor(now.id);
    // Its last check, unless its operation's end makes one (afterItsOperation).
    if (!active || STARTS_IT_AT_ITS_END.has(active.kind)) handedOn.delete(was.id);
    if (!now) return;
    if (!active) await clearPinsWhenUp(now);
    // A rebuild runs its own hooks. A restore needs a fresh check after its hold ends.
    else if (!STARTS_IT_AT_ITS_END.has(active.kind)) void afterItsOperation(now, owed, inSlot).catch(() => undefined);
  };
  const resumeOwedStart = (was: Agent, inSlot?: RecoverySlot): Promise<void> => resumeStart(was, true, inSlot);
  const resumeMarkedStart = (was: Agent, inSlot?: RecoverySlot): Promise<void> => resumeStart(was, false, inSlot);
  // Its reads and its first calls (a provider for a host it cannot resolve, a
  // store that refuses) run before clearPinsWhenUp's first await: a throw is
  // warned of here, never handed to the move, import or adopt that called it.
  const startHooksFor = (agentId: string): void => {
    try {
      const a = store.getAgent(agentId);
      if (!a) return;
      if (a.runtimeRef && handedOn.has(a.id)) handedOn.set(a.id, a.runtimeRef);
      void clearPinsWhenUp(a).catch(() => undefined);
    } catch (err) {
      deps.warn({ agentId, error: String((err as Error)?.message ?? err).slice(0, 300) }, 'after_start.failed');
    }
  };
  const holdForPass = (agentIds: readonly string[]): (() => void) => {
    for (const id of agentIds) if (!handedOn.has(id)) handedOn.set(id, null);
    return () => { for (const id of agentIds) handedOn.delete(id); };
  };
  return { clearPinsWhenUp, runWaitingAppWhenUp, owedAfterStart, resumeOwedStart, resumeMarkedStart, startHooksFor, holdForPass, heldForPass: () => handedOn.size };
}
