import type { ConnectionStore } from '../../store/connectionStore.js';
import type { Store } from '../../store/store.js';
import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import { underWay } from '../../util/queues.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { putNoSendInPlace, withConnectionLock, type ConnectionSyncDeps } from './googleConnections.js';

/**
 * "No send" kept in place in the agents that run (HB-2116): the accounts
 * attached with it before the release that puts it in place, one whose
 * import failed since, and one whose agent switched it off, which nothing
 * records. So every account attached with it is asked for, whatever is known
 * of it (`attachmentsWithNoSend`), and a restart loses nothing. Half a minute
 * after the start, then every ten minutes; an agent that is stopped or busy
 * has it from its own next start, wake or rebuild (syncConnections). It needs
 * no OAuth client and carries no token, so it is not the client secret's pass
 * (clientSecretDelivery.ts), and that one's words are not said of it.
 */
export interface NoSendPass {
  /** The running, free agents with such an account have it put in place, one at a time on each machine; nothing while the last pass still runs. */
  run(): Promise<void>;
  /** End the pass's timers. */
  stop(): void;
}

const FIRST_AFTER_MS = 30_000;

export function createNoSendPass(deps: {
  shutdown?: AppShutdown;
  store: Pick<ConnectionStore, 'attachmentsWithNoSend'>;
  getAgent: Store['getAgent'];
  warn: (detail: Record<string, unknown>, msg: string) => void;
  sweepEveryMs: number;
}, helpers: { connSyncDeps: (hostId: string) => ConnectionSyncDeps }): NoSendPass {
  /** Why it could not be put in place in an agent, as last logged: said once while it lasts, not every ten minutes. */
  const noSendFailing = new Map<string, string>();
  const failed = (agentId: string, error: string) => {
    if (noSendFailing.get(agentId) === error) return;
    noSendFailing.set(agentId, error);
    // The log, not the agent's timeline: Access and Security say what is not in place.
    deps.warn({ agentId, error }, 'no send could not be put in place');
  };
  const reach = (agentId: string) => withConnectionLock(agentId, async () => {
    // As it is once it is its turn: a rebuild under way puts it in place itself.
    const a = deps.getAgent(agentId);
    if (!a || a.state !== 'RUNNING' || !a.runtimeRef || agentWorkRefusal(a.id) || a.migratedTo) return;
    const why = await putNoSendInPlace(helpers.connSyncDeps(a.hostId), { id: a.id, runtimeRef: a.runtimeRef });
    if (why) failed(agentId, why);
    else noSendFailing.delete(agentId);
  }).catch((err: unknown) => failed(agentId, String(err)));

  const noSendPassRunning = underWay();
  const run = async (): Promise<void> => {
    const pass = noSendPassRunning.tryEnter();
    if (!pass) return;
    try {
      const running = new Set(deps.store.attachmentsWithNoSend().filter((o) => o.state === 'RUNNING' && !!o.runtimeRef && !o.migratedTo).map((o) => o.agentId));
      for (const agentId of noSendFailing.keys()) if (!running.has(agentId)) noSendFailing.delete(agentId);
      // By machine: one that does not answer holds up its own agents only.
      const machines = new Map<string, string[]>();
      for (const agentId of running) {
        const hostId = deps.getAgent(agentId)?.hostId;
        if (hostId) machines.set(hostId, [...(machines.get(hostId) ?? []), agentId]);
      }
      await Promise.all([...machines.values()].map(async (agentIds) => { for (const agentId of agentIds) await reach(agentId); }));
    } finally { pass(); }
  };

  let first: ReturnType<typeof setTimeout> | undefined;
  let sweep: ReturnType<typeof setInterval> | undefined;
  if (deps.sweepEveryMs > 0) {
    const scheduled = servicePass(deps.shutdown, run);
    first = setTimeout(scheduled, FIRST_AFTER_MS).unref();
    sweep = setInterval(scheduled, deps.sweepEveryMs).unref();
  }
  return { run, stop: () => { if (first) clearTimeout(first); if (sweep) clearInterval(sweep); first = sweep = undefined; } };
}
