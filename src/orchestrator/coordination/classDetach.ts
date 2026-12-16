import type { Store } from '../../store/store.js';
import type { Agent } from '../../domain/types.js';
import { AgentBusyError } from './busy.js';

export const DETACH_BUSY = 'This class is busy while Hatchabot recovers a pending detach. Try again in a moment.';

/** An operation that can carry inherited settings forward must wait for this member's decision. */
export function pendingClassDetach(store: Pick<Store, 'agentHold'>, agent: Agent): boolean {
  return !!agent.classId && store.agentHold(agent.id, 'class-detach') === agent.classId;
}

export class PendingClassDetachError extends AgentBusyError {
  constructor() { super(DETACH_BUSY); }
}

export function requireSettledClass(store: Pick<Store, 'agentHold'>, agent: Agent): void {
  if (pendingClassDetach(store, agent)) throw new PendingClassDetachError();
}
