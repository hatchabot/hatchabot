import type { Store } from '../../store/store.js';
import { isBusy } from '../coordination/busy.js';

/**
 * Is anything at work on this agent? One answer for every notion of busy
 * (HB-1622), for what must not stop, start or wake an agent under work it
 * cannot see itself: the idle sweep, the wake poll, a sleep by hand and every
 * wake (hibernate.ts, through the hibernation service, hibernation.ts).
 *
 * The parts, asked in this order:
 *  1. the reservation (busy.ts, reservations.ts): a move, a backup, an
 *     export, a rebuild under way, a start, a stop, a sleep or a wake, a
 *     change to its files or settings;
 *  2. a turn in its conversation (`turnInFlight`: the consult service's one
 *     turn per agent): a consult, an owner's ask, a checkpoint, a
 *     distillation. Not on the reservation: the idle sweep stopped a
 *     container mid-answer (30th audit);
 *  3. a Recover context slot (`recovering`: the memory service's): its turn
 *     runs in the background while its process does, and one is reserved for
 *     after a switch's rebuild (HB-0887). The hibernation deps' `settle`
 *     looks at that process first, so a turn that has ended does not refuse
 *     a sleep by hand;
 *  4. a setup or rebuild in flight or waiting for its turn (`queued`: the
 *     agent lifecycle's queue). Put to sleep meanwhile, its rebuild was
 *     skipped and the change it carried lost (regression review);
 *  5. a web chat turn in flight (`webChatTurn`: src/api/chat/webChat.ts);
 *  6. a long operation on disk not over (operations.ts): running, cut off by
 *     a restart, or held for its owner's choice. A held move must not be
 *     woken by a message.
 *
 * Not the reservation alone (`isBusy` in busy.ts), which is what a change
 * asks before it takes the agent, and what the agent's card shows as
 * working: a route refuses with "another operation" by that, and an
 * operation on disk with its own line (`busyNow` in src/api/agentChecks.ts).
 * It was an expression in src/api/routes.ts's hibernation deps (HB-1619).
 */
export interface AgentBusyParts {
  store: Pick<Store, 'activeOperationFor'>;
  /** A turn in its conversation (the consult service's `turns.inFlight`). */
  turnInFlight: (agentId: string) => boolean;
  /** A Recover context slot (the memory service's `history.recovering`). */
  recovering: (agentId: string) => boolean;
  /** A setup or rebuild in flight or waiting (the agent lifecycle's `queue.isInFlight`). */
  queued: (agentId: string) => boolean;
  /** A web chat turn in flight (src/api/chat/webChat.ts, `webChatBusy`). */
  webChatTurn: (agentId: string) => boolean;
}

/** Is anything at work on the agent (every part above)? */
export type AgentBusy = (agentId: string) => boolean;

export function createAgentBusy(parts: AgentBusyParts): AgentBusy {
  return (agentId) =>
    isBusy(agentId)
    || parts.turnInFlight(agentId)
    || parts.recovering(agentId)
    || parts.queued(agentId)
    || parts.webChatTurn(agentId)
    || !!parts.store.activeOperationFor(agentId);
}
