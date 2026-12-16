import { createConsults, type ConsultsDeps } from '../../orchestrator/consult/consults.js';
import { createAgentMemory, type AgentMemory, type AgentMemoryDeps } from '../../orchestrator/memory/agentMemory.js';
import type { AppShutdown } from '../../util/appShutdown.js';
import { latePorts } from '../latePorts.js';

type MemoryServiceDeps = Omit<AgentMemoryDeps, 'turns'>
  & Pick<ConsultsDeps, 'agentGone' | 'warn' | 'unreadFor' | 'maxConcurrent' | 'perHour' | 'timeoutMs'>
  & { shutdown: AppShutdown };

/** A source switch and a consult both ask the same history service about recovery. */
export function createMemoryHistoryPort() {
  return latePorts<{ history: Pick<AgentMemory['history'], 'afterRebuild' | 'answering'> }>({ history: true });
}

/** Consults and memory work share one turn per agent, including background recovery. */
export function buildMemoryServices({
  shutdown, store, secrets, providerFor, trace, agentGone, warn, ensureAwake, forgetSessions, unreadFor,
  tell, unreadNow, inFlight, rebuilds, withCoreFilesTurn, freshRunning, maxConcurrent, perHour, timeoutMs, askTimeoutMs,
}: MemoryServiceDeps, late: ReturnType<typeof createMemoryHistoryPort>) {
  const consults = createConsults({
    store, secrets, providerFor, trace, agentGone, warn, ensureAwake, forgetSessions, unreadFor,
    maxConcurrent, perHour, timeoutMs, alsoAnswering: (id) => late.ports.history.answering(id),
  });
  const memory = createAgentMemory({
    store, secrets, providerFor, trace, turns: consults.turns, ensureAwake, forgetSessions, unreadNow,
    tell, inFlight, rebuilds, withCoreFilesTurn, freshRunning, askTimeoutMs,
  });
  shutdown.stopServices({ history: memory.history });
  shutdown.onDispose('interrupted merges', () => memory.proposals.stop());
  late.fill('history', {
    answering: (id) => memory.history.answering(id),
    afterRebuild: (id, done, opId) => memory.history.afterRebuild(id, done, opId),
  });
  late.assertFilled();
  return { consults, memory };
}
