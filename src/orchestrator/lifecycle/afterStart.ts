import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { forgetDmPolicy } from '../coordination/dmPolicyMemo.js';
import { verifyAgentAccess } from '../google/accessOverview.js';
import type { ConnectionsAndAccess } from '../google/connectionsAndAccess.js';
import { syncConnections } from '../google/googleConnections.js';
import { clearStaleRuntimePinsWhenUp } from '../sources/runtimePins.js';
import { operationsOverFor, STARTS_IT_AT_ITS_END } from '../coordination/operations.js';
import { retryPendingSchedulesWhenUp, waitsForItsOwner } from '../schedules/templateTasks.js';
import { runOwedRebuildHook } from '../provisioning/readiness.js';
import { scrubRemovedDataSources } from '../apps/gitDataSources.js';

/**
 * What follows an agent's start or wake (HB-1619; this was code of
 * `registerRoutes` in src/api/routes.ts): its browser, limits, stale runtime
 * pins, console guests, waiting template tasks, owed rebuild hook, removed
 * repo keys and Google accounts, each once its gateway answers. The agent
 * lifecycle runs it after a Start or a wake, a restore by the agent's id, and
 * the boot's resume (`resumeOperations`) for each agent still owed some of it
 * on its record. No state of its own.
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
  /** What follows a start the boot owes an agent, once its own operations are over (resumeOperations). Never rejects. */
  resumeOwedStart(was: Agent): Promise<void>;
  /** The same, for an agent something other than Start brought up (a restore), by id. */
  startHooksFor(agentId: string): void;
}

export interface AfterStartDeps {
  store: Store;
  secrets: SecretStore;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Its browser joins its new network (the browser panel service's `browsersNow`). */
  browsersNow: (agentId: string) => Promise<unknown>;
  /** Its memory and swap limits as the kernel holds them (the health service's `limitsCheck`). */
  limitsCheck: (opts: { agentIds: string[] }) => Promise<unknown>;
  /** Its gateway's list of web chat guests (the console gate's `consoleAccess.syncWhenUp`). */
  syncConsoleWhenUp: (agentId: string) => Promise<unknown>;
  /** What the Google sync and the access overview need on a host (the Google service's). */
  connSyncDeps: ConnectionsAndAccess['connSyncDeps'];
  /** Its AGENTS.md sections, once its Google accounts are synced (the docs sync). */
  syncDocsHeld: (a: Agent, provider?: RuntimeProvider) => Promise<void>;
  /** In the setup and rebuild queue (the agent lifecycle's). */
  isInFlight: (agentId: string) => boolean;
  /** Shutdown has begun: the waits for a template task's gateway and for an operation's end stop. */
  stopped: AbortSignal;
}

export function createAfterStart(deps: AfterStartDeps): AfterStart {
  const { store, secrets, providerFor, trace, browsersNow, limitsCheck, connSyncDeps, syncDocsHeld, isInFlight } = deps;
  const clearPinsWhenUp = (a: Agent): Promise<void> => {
    if (!a.runtimeRef) return Promise.resolve();
    const jobs: Array<Promise<unknown>> = [];
    if (a.browser) jobs.push(browsersNow(a.id)); // started or woken: its browser joins its new network
    forgetDmPolicy(a.id); // started or woken: the door is asserted afresh at the next rest
    // Its memory and swap limits as the kernel holds them, now that it has a fresh cgroup (limitsCheck).
    jobs.push(limitsCheck({ agentIds: [a.id] }).catch(() => {}));
    jobs.push(clearStaleRuntimePinsWhenUp(providerFor(a.hostId), a.runtimeRef, a.slug, (e, d) => trace(a.id)(e, d)).catch(() => {}));
    // Web chat given or taken while it was down: its gateway's list of people
    // follows now, before anyone opens the console (2026-09-30).
    jobs.push(deps.syncConsoleWhenUp(a.id).catch(() => {}));
    // Template tasks still waiting to be added: tried again once it answers (HB-0231).
    if (store.getPendingSchedules(a.id).length) {
      jobs.push(retryPendingSchedulesWhenUp({ store, provider: providerFor(a.hostId), stop: deps.stopped }, a.id, trace(a.id)).catch(() => {}));
    }
    // Google accounts attached or detached while it was stopped or asleep take
    // effect now, not at its next rebuild: a detached account used to stay
    // usable after Start (night review, 2026-09-28). Only for owners who have any.
    // Then what it can reach is looked at afresh (access overview): its
    // last-verified times move on every start and wake, not only on Verify now.
    const ref = a.runtimeRef;
    // Moved while stopped: the tools its rebuild hook puts back outside its
    // home are not in this new container yet (audit #087).
    if (a.rebuildHookDue) {
      jobs.push(runOwedRebuildHook({ store, provider: providerFor(a.hostId) }, a.id, ref, trace(a.id)).catch(() => {}));
    }
    // A removed repo source whose deploy key could not be scrubbed yet: again now.
    if (store.dataSourceRemovals(a.id).length) {
      jobs.push(scrubRemovedDataSources({ store, secrets, provider: providerFor(a.hostId) }, a.id, ref, true, trace(a.id)).catch(() => {}));
    }
    const verifyLater = () => verifyAgentAccess(connSyncDeps(a.hostId), a.id, ref).then(() => undefined, () => undefined);
    if (store.listConnections(a.ownerId).length || store.connectionRemovals(a.id).length) {
      jobs.push(syncConnections(connSyncDeps(a.hostId), a.id, ref).catch((err: unknown) => trace(a.id)('connection.sync_failed', { error: String(err).slice(0, 200) }))
        .then(() => syncDocsHeld({ ...a, runtimeRef: ref }, providerFor(a.hostId))) // names the accounts it now holds (HB-0394)
        .then(verifyLater)
        .catch(() => {})); // verifyLater throws when the host was removed during the sync (HB-0374)
    } else jobs.push(verifyLater());
    return Promise.allSettled(jobs).then(() => undefined);
  };
  const owedAfterStart = (a: Agent): boolean =>
    !!a.rebuildHookDue || store.connectionRemovals(a.id).length > 0 || store.dataSourceRemovals(a.id).length > 0
    // Not a task parked as a clash with another of its name, or one the agent
    // refused: each waits for its owner, and is not owed at every boot (HB-0833 review, HB-1409).
    || store.getPendingSchedules(a.id).some((s) => !waitsForItsOwner(s.why));
  const stillOwed = (was: Agent): Agent | undefined => {
    const now = store.getAgent(was.id);
    if (!now || now.state !== 'RUNNING' || now.runtimeRef !== was.runtimeRef || now.migratedTo || isInFlight(now.id) || !owedAfterStart(now)) return;
    return now;
  };
  const afterItsOperation = async (was: Agent): Promise<void> => {
    if (!(await operationsOverFor(store, was.id, deps.stopped))) return;
    const now = stillOwed(was);
    if (now) await clearPinsWhenUp(now);
  };
  const resumeOwedStart = async (was: Agent): Promise<void> => {
    const now = stillOwed(was);
    if (!now) return;
    const active = store.activeOperationFor(now.id);
    if (!active) await clearPinsWhenUp(now);
    // A rebuild runs its own hooks. A restore needs a fresh check after its hold ends.
    else if (!STARTS_IT_AT_ITS_END.has(active.kind)) void afterItsOperation(now).catch(() => undefined);
  };
  const startHooksFor = (agentId: string): void => {
    const a = store.getAgent(agentId);
    if (a) clearPinsWhenUp(a);
  };
  return { clearPinsWhenUp, owedAfterStart, resumeOwedStart, startHooksFor };
}
