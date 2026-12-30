import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';
import { BUSY_MESSAGE, isBusy, ownsReservation, type Reservation } from './busy.js';
import { agentWorkState } from '../../store/agentWorkState.js';
import { dockerHoldRefusal } from './dockerHold.js';
import { buildCutOff, holdDeleteEnds, operationWords, type Operation } from './operations.js';

const reserved = { message: BUSY_MESSAGE };
const rebuilding = { message: 'It is being rebuilt; it starts by itself when that is done.' };

type Probe = (agentId: string) => boolean;
type OperationReader = Pick<Store, 'activeOperationFor'>;
interface Checks {
  store?: Pick<Store, 'rawDb' | 'activeOperationFor'>;
  requesterId?: string;
  /** A caller that could only act as owner must also stop if the agent changed hands without an operation. */
  ownerRequired?: boolean;
  operationOnly?: boolean;
  isArchiving?: Probe;
  isInFlight?: Probe;
  deleting?: boolean;
  activity?: AgentBusyParts;
  reservation?: Reservation;
  /** Generic busy answers check the reservation and archive before looking on disk. */
  busyStore?: OperationReader;
  busyMessage?: string;
}
interface StartChecks extends Checks {
  start: Agent;
  store: Pick<Store, 'rawDb' | 'activeOperationFor' | 'agentHold'>;
  isArchiving: Probe;
  isInFlight: Probe;
}
export interface WorkRefusal { readonly message: string; readonly operation?: string }

export function operationRefusalFor(operation: Operation, owns: boolean): WorkRefusal {
  if (owns) return { message: operationWords(operation), operation: operation.id };
  return operation.status === 'held'
    ? { message: 'An operation is held. The agent’s owner must choose how to recover it in Alerts.' }
    : reserved;
}

/** Read only the barriers that apply to this work, in the order the owner sees them.
 * With just an id the reservation is the only barrier. The caller still takes
 * its lock and rechecks after waits before changing the agent. */
export function agentWorkRefusal(id: string, checks?: Checks | StartChecks): WorkRefusal | undefined {
  const starting = checks && 'start' in checks ? checks : undefined;
  const state = checks?.store && agentWorkState(checks.store, id, starting || checks.ownerRequired ? checks.requesterId : undefined);
  const owns = state !== undefined && state.ownerId === checks?.requesterId;
  if ((starting || checks?.ownerRequired) && !owns) return { message: 'Not found' };
  if (starting?.start.migratedTo) return { message: `It moved to ${starting.start.migratedTo}.` };
  const operation = state?.operation;
  // A Delete judges a cut-off build by whether its machine answers (agentRecords.ts remove).
  if (operation && !(checks?.deleting && (holdDeleteEnds(operation) || buildCutOff(operation)))) {
    return operationRefusalFor(operation, owns);
  }
  if (checks?.operationOnly) return undefined;
  if (starting) {
    const message = dockerHoldRefusal(starting.store, id);
    if (message) return { message };
  }
  const own = checks?.reservation;
  if ((!(own && ownsReservation(id, own)) && isBusy(id)) || checks?.isArchiving?.(id)) {
    return checks?.busyMessage ? { message: checks.busyMessage } : reserved;
  }
  if (checks?.busyStore?.activeOperationFor(id)) return reserved;
  const activity = checks?.activity;
  if (activity?.turnInFlight(id) || activity?.recovering(id)) return reserved;
  if (checks?.isInFlight?.(id) || activity?.queued(id)) return rebuilding;
  if (activity?.webChatTurn(id) || activity?.store.activeOperationFor(id)) return reserved;
  if (starting && starting.start.state !== 'STOPPED') return { message: `Cannot start while ${starting.start.state}` };
  return undefined;
}

/** The boolean port used by jobs which only defer while the reservation is held. */
export function reservationBlocksWork(id: string): boolean {
  return !!agentWorkRefusal(id);
}

/** Hibernation also waits for conversational work. Its probes run in order and
 * stop on the first hit, before querying the durable operation. */
export interface AgentBusyParts {
  store: OperationReader;
  turnInFlight: Probe;
  recovering: Probe;
  queued: Probe;
  webChatTurn: Probe;
}
export type AgentBusy = Probe;
export function createHibernationCheck(parts: AgentBusyParts): AgentBusy {
  const checks = { activity: parts };
  return id => !!agentWorkRefusal(id, checks);
}
