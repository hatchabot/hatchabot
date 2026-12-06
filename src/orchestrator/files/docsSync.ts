import { randomUUID } from 'node:crypto';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { sixAtATimeWhenReady } from '../../util/queues.js';
import { containerUp, type UpWait } from '../coordination/afterRestart.js';
import { AgentBusyError, freedWithin, OWED_BUSY_WAIT_MS, OWED_BUSY_WAITS, whileBusy } from '../coordination/busy.js';
import { syncDataSourceDocs } from './agentsMd.js';

/**
 * The sync of a RUNNING agent's managed AGENTS.md sections (its memory
 * budget, data sources, operator, peers, Google accounts), held busy like
 * every other change to its files: the sync reads AGENTS.md, works out its
 * sections, then writes the whole file, and a save made meanwhile was written
 * over without a snapshot (audit #096, HB-0230). A save now waits for it
 * ("another operation"). One refused because the agent is busy waits for it
 * to be free and tries again, a few times (OWED_BUSY_WAITS), in the
 * background: the boot's own work for an agent took its flag from the rest,
 * and what it refused was left for the next restart (HB-0834 review).
 * Best-effort; never rejects.
 *
 * Owed in the store from the call until it has run (`agent_holds`,
 * 'docs-sync', HB-0834): the change that asked for it is stored, and a
 * restart before the sync ran left the file on the old text until the
 * agent's next rebuild. Let go only once the sections are on the file
 * (`syncDocsFor`); one refused (busy) or that failed (its container not up,
 * its write refused) stays owed, for the next sync of that agent that runs or
 * the next process, which syncs each agent still owed one (`resumeOwed`, run
 * by `resumeOperations` in src/api/routes.ts, through `syncDocsFor`).
 *
 * Its write is in the agent's AGENTS.md turn (the agent files service's
 * `withAgentsMdTurn`). It was three functions of `registerRoutes`
 * (src/api/routes.ts) until HB-1619; it keeps no state.
 */
export interface DocsSync {
  /** Ask for the sync, owed in the store until it has run. Never rejects. */
  syncDocsHeld(a: Agent, provider?: RuntimeProvider): Promise<void>;
  /** The sync for one ask (the boot's, for each one still owed): its hold let go, only if it is still that ask, once the sections are on the file. Never rejects. */
  syncDocsFor(a: Agent, provider: RuntimeProvider, ask: string, waits?: number): Promise<void>;
  /**
   * At boot (HB-0834): the syncs the last process owed (`owed`, read before
   * the boot's pass over the operations), each run once its agent's own
   * operations are settled (`settledFor`), six at a time, on a container that
   * is up (waited for a little, `upWait`, as its model and limits are, then
   * still owed). One synced or asked again since is that ask's; one whose
   * agent is not running here any more is let go (its next setup or rebuild
   * writes the sections). The routes' boot ran it until HB-1619.
   */
  resumeOwed(owed: Array<{ agentId: string; value: string }>, settledFor: (agentId: string) => Promise<unknown>, upWait: UpWait): Promise<unknown>;
}

export interface DocsSyncDeps {
  store: Store;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** The agent's AGENTS.md turn (the agent files service's). */
  withAgentsMdTurn: <T>(agentId: string, write: () => Promise<T>) => Promise<T>;
  /** Shutdown has begun: a sync's wait for a busy agent ends. */
  stopped: AbortSignal;
}

export function createDocsSync(deps: DocsSyncDeps): DocsSync {
  const { store, providerFor, trace } = deps;

  const syncDocsHeld = (a: Agent, provider = providerFor(a.hostId)): Promise<void> => {
    const ask = randomUUID();
    try { store.setAgentHold(a.id, 'docs-sync', ask); } catch { /* the database is closing: the sync is tried as before */ }
    return syncDocsFor(a, provider, ask);
  };
  /**
   * The sync for one ask, its hold let go (only if it is still that ask) once
   * the sections are on the file. Was: let go however the sync ended, and a
   * refused or failed one was lost (HB-0834 review). Never rejects.
   */
  const syncDocsFor = (a: Agent, provider: RuntimeProvider, ask: string, waits = OWED_BUSY_WAITS): Promise<void> =>
    whileBusy(a.id, 'docs-sync', () => syncDataSourceDocs({ store, provider }, a.id, a.runtimeRef!, trace(a.id), { turn: (write) => deps.withAgentsMdTurn(a.id, write) }))
      .then((current) => { if (current) store.clearAgentHold(a.id, 'docs-sync', ask); })
      .catch((err: unknown) => {
        // The sync failed, or the database is closing: still owed. Busy: its turn is waited for.
        if (err instanceof AgentBusyError && waits > 0) void docsWhenFree(a, provider, ask, waits - 1).catch(() => undefined);
      });
  /** A docs sync refused because its agent was busy, run once it is free, for the same ask, if that is still owed. */
  const docsWhenFree = async (a: Agent, provider: RuntimeProvider, ask: string, waits: number): Promise<void> => {
    if (!(await freedWithin(a.id, OWED_BUSY_WAIT_MS, deps.stopped))) return; // still owed, for the next start
    if (store.agentHold(a.id, 'docs-sync') !== ask) return; // synced since, or asked again: that ask's sync serves it
    const now = store.getAgent(a.id);
    // Stopped, rebuilt or moved meanwhile: still owed, for its next start (a rebuild's setup writes the sections).
    if (now?.state !== 'RUNNING' || now.runtimeRef !== a.runtimeRef || now.migratedTo) return;
    await syncDocsFor(now, provider, ask, waits);
  };

  const resumeOwed: DocsSync['resumeOwed'] = (owed, settledFor, upWait) =>
    sixAtATimeWhenReady(owed, (o) => settledFor(o.agentId), async ({ agentId, value }) => {
      if (store.agentHold(agentId, 'docs-sync') !== value) return; // synced by this process since, or asked again
      const a = store.getAgent(agentId);
      if (!a || a.state !== 'RUNNING' || !a.runtimeRef || a.migratedTo) { store.clearAgentHold(agentId, 'docs-sync', value); return; }
      const provider = providerFor(a.hostId);
      // A container the record says is running that is not up yet (the whole
      // machine restarted, and Docker has not started it again): waited for a
      // little, as its model and limits are, then still owed (afterRestart.ts).
      if (!(await containerUp(provider, a.runtimeRef, upWait))) return;
      // For the ask it is owed, so one this process made since (whose own sync serves it) is not let go here.
      await syncDocsFor(a, provider, value);
    });

  return { syncDocsHeld, syncDocsFor, resumeOwed };
}
