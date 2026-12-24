import { agentRoom, type AgentRoom } from '../coordination/agentRoom.js';
import type { Store } from '../../store/store.js';
import { underWay } from '../../util/queues.js';

/**
 * The agent caps (HB-0808 step 11, part 2), checked by EVERY path that
 * creates or revives a live agent (create, import, restore from file, clone,
 * derive, accept a shared template, un-archive). ARCHIVED agents don't count —
 * they hold no bot, container or port. Part of the
 * agent lifecycle service (agentLifecycle.ts).
 *
 * Agents being made right now (a clone's export, an import's checks run for
 * seconds before the row exists): each request that passed the cap holds a
 * place until its row is made, or parallel requests all passed it (night
 * review). The request holds (src/api/requestHolds.ts) let a request's place
 * go in the turn its row is made (`capRowMade`: held on beside the row, one clone or import copying
 * its settings counted twice, HB-1121), or when it answers (its `onSend`
 * hook, which comes whether or not its caller is still there), however long
 * its work takes (HB-0630). A restart loses nothing: the requests end with
 * the process, and a row that was made counts itself.
 */
export interface Capacity {
  /** Current room under all applicable caps, including requests still holding a place. */
  room(ownerId: string, machineOwner?: () => boolean): AgentRoom;
  /** Check availability for a move preview without reserving a place. */
  problem(ownerId: string, machineOwner: () => boolean): string | undefined;
  /**
   * Why this owner may not make one more agent now, or undefined; undefined
   * also takes a place for the request (`reqId`) until it is let go.
   * `machineOwner` is asked only when a member's ceiling applies.
   */
  claim(reqId: string, ownerId: string, machineOwner: () => boolean): string | undefined;
  /** Let a request's place go (its row was made, or it answered). */
  release(reqId: string): void;
}

export function createCapacity(deps: { store: Store }): Capacity {
  const { store } = deps;
  // The places held, by owner (counted), and each request's own place: its release.
  const capHeld = underWay();
  const capHolds = new Map<string, () => void>();
  const room = (ownerId: string, machineOwner = () => store.isMachineOwner(ownerId), requested?: number) =>
    agentRoom(store, ownerId, machineOwner, capHeld.count(ownerId), capHeld.total, requested);
  const capProblemNow = (ownerId: string, machineOwner: () => boolean) => room(ownerId, machineOwner, 1).problem;
  return {
    room,
    problem: capProblemNow,
    claim: (reqId, owner, machineOwner) => {
      const problem = capProblemNow(owner, machineOwner);
      if (!problem && !capHolds.has(reqId)) capHolds.set(reqId, capHeld.enter(owner));
      return problem;
    },
    release: (reqId) => {
      const letGo = capHolds.get(reqId);
      if (!letGo) return;
      capHolds.delete(reqId);
      letGo();
    },
  };
}
