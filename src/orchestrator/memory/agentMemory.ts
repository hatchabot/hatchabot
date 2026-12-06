import { envNumber } from '../../config/envNumber.js';
import { createContextRecovery, type ContextRecovery, type ContextRecoveryDeps } from './contextRecovery.js';
import { createMemoryTurns, type MemoryTurns, type MemoryTurnsDeps } from './memoryTurns.js';
import { createProposals, type Proposals, type ProposalsDeps } from './proposals.js';
import { createTokenSteward, type TokenSteward, type TokenStewardDeps } from './tokenSteward.js';

/**
 * An agent's memory and the turns that run in its conversation (HB-0808
 * step 13, part 2c). Four parts:
 *
 *  - `turns` (memoryTurns.ts): a checkpoint (save the conversation to memory
 *    now) and an owner's ask;
 *  - `history` (contextRecovery.ts): the chat history read, and Recover
 *    context, with its slots (`recovering`), which a source switch's
 *    rebuild reserves too (`afterRebuild`, handed to the AI sources
 *    service);
 *  - `steward` (tokenSteward.ts): compact a conversation, and the context
 *    cap;
 *  - `proposals` (proposals.ts): a child's distillation, and its merge into
 *    the master's playbook.
 *
 * Built once in `registerRoutes` and on the route context as `ctx.memory`;
 * its routes are in src/api/chat/memoryRoutes.ts. The checkpoint, the ask and
 * the distillation take the agent's one turn, the consult service's
 * `turns` (`a2aInFlight`), so none of them interleaves with a consult.
 * Nothing here knows HTTP. `stop()` ends the recovery slots' timers, and
 * puts back to waiting a proposal whose merge the shutdown cuts off.
 */
export interface AgentMemory {
  turns: MemoryTurns;
  history: ContextRecovery;
  steward: TokenSteward;
  proposals: Proposals;
  /** At shutdown: end the timers (the recovery slots'), and put back a merge under way (HB-1171). */
  stop(): void;
}

/** What the service needs from the process it runs in. Functions only, so a test hands it fakes. */
export type AgentMemoryDeps = MemoryTurnsDeps & ContextRecoveryDeps & TokenStewardDeps & ProposalsDeps;

/**
 * An owner's `ask` time limit (HATCHABOT_ASK_TIMEOUT_MS), for the memory
 * service's ask and web chat's turn alike. An ask can be real work
 * (research, a report): longer than a consult, and under the 300 s a
 * client's fetch waits for response headers. At least ten seconds.
 */
export function askTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(10_000, envNumber('HATCHABOT_ASK_TIMEOUT_MS', 280_000, env));
}

export function createAgentMemory(deps: AgentMemoryDeps): AgentMemory {
  const turns = createMemoryTurns(deps);
  const history = createContextRecovery(deps);
  const steward = createTokenSteward(deps);
  const proposals = createProposals(deps);
  return {
    turns, history, steward, proposals,
    stop: () => { history.stop(); proposals.stop(); },
  };
}
