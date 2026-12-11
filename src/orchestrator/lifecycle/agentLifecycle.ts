import { stopEach } from '../../util/appShutdown.js';
import type { Operation } from '../coordination/operations.js';
import { createAgentList, type AgentList, type AgentListDeps } from './agentList.js';
import type { AgentRecords } from './agentRecords.js';
import type { AutoRebuilds } from './autoRebuilds.js';
import { createCapacity, type Capacity } from './capacity.js';
import type { Power } from './power.js';
import type { RebuildQueue } from './rebuildQueue.js';

/**
 * The agent lifecycle service (HB-0808 step 11): what
 * makes, runs, rebuilds, starts, stops, archives and
 * deletes an agent. Seven parts:
 *
 *  - `queue` (rebuildQueue.ts): the setup and rebuild queue, one in flight
 *    per agent, the rebuild slots, and a change kept for the next start;
 *  - `rebuilds` (autoRebuilds.ts): which agents need a rebuild, the
 *    machine's own rebuilds by its policy, and the two .env settings for them,
 *    with the sweep's timer;
 *  - `power` (power.ts): Start (and the rebuild it may be), Stop, sleep and
 *    wake;
 *  - `records` (agentRecords.ts): create, archive and unarchive, and delete,
 *    with the archive marker and the deletes under way;
 *  - `capacity` (capacity.ts): the agent caps, and the places requests hold
 *    while they make an agent;
 *  - `list` (agentList.ts): the agent list's tiles;
 *  - `operations`: the owner's choice for a long operation held for them.
 *
 * Assembled after the queue, rebuild sweep and power service. On the route context as
 * `ctx.lifecycle`, and the queue's functions are the context's
 * `kickProvision`, `provisionWhenFree`, `kickRebuild`, `oweRebuild` and
 * `rebuildOrOwe` as before. `stop()` ends the sweep's interval, a setup's
 * waits and an owed start's wait. Nothing here knows HTTP: who may ask and the words of an answer are
 * src/api/agents/lifecycleRoutes.ts's.
 *
 * PATCH /v1/agents/:id uses the separate agent edits service (HB-0825).
 */
export interface AgentLifecycle {
  queue: RebuildQueue;
  rebuilds: AutoRebuilds;
  power: Power;
  records: AgentRecords;
  capacity: Capacity;
  list: AgentList;
  operations: {
    /** Carry out the owner's choice for an operation held for them (operationsResume.ts): throws RecoverError with its words. */
    recover(opId: string, action: string): Promise<Operation>;
  };
  stop(): void;
}

type LifecycleParts = Pick<AgentLifecycle, 'rebuilds' | 'queue' | 'power'>;

function stopLifecycleParts(parts: Partial<LifecycleParts>): void {
  stopEach(() => parts.rebuilds?.stop(), () => parts.queue?.stop(), () => parts.power?.stop());
}

/** Rollback owns each part as soon as its constructor returns. */
export function createLifecycleStop() {
  const parts: Partial<LifecycleParts> = {};
  return {
    add: (built: Partial<LifecycleParts>) => { Object.assign(parts, built); },
    stop: () => stopLifecycleParts(parts),
  };
}

/** Parts already built and the operations used by the agent list. */
export interface AgentLifecycleDeps extends LifecycleParts, Omit<AgentListDeps, 'rebuildNeedOf' | 'isQueued' | 'progressOf'> {
  records: AgentRecords;
  /** The boot's resume context, for the owner's choice (operationsResume.ts recoverOperation). */
  recoverOperation: (opId: string, action: string) => Promise<Operation>;
}

export function createAgentLifecycle(deps: AgentLifecycleDeps): AgentLifecycle {
  const { queue, rebuilds, power, records, store, providerFor, channel, publicAgent, noteSelfRestart,
    swapViewOf, defaultAliasesFor, lastActiveFor, lastActivityFor, unreadFor, botDisplayNameFor,
    warmLocalModels, peakSinceClear, capHitsSince, machineBudgetView } = deps;
  const list = createAgentList({
    store, providerFor, channel: { get pool() { return channel.pool; } }, publicAgent, noteSelfRestart, swapViewOf, defaultAliasesFor,
    lastActiveFor, lastActivityFor, unreadFor, botDisplayNameFor, warmLocalModels, peakSinceClear, capHitsSince, machineBudgetView,
    rebuildNeedOf: rebuilds.rebuildNeedOf,
    isQueued: queue.isQueued,
    progressOf: records.progressOf,
  });
  return {
    queue, rebuilds, power, records, list,
    capacity: createCapacity({ store }),
    operations: { recover: (opId, action) => deps.recoverOperation(opId, action) },
    stop: () => stopLifecycleParts({ rebuilds, queue, power }),
  };
}
