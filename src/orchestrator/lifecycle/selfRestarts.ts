import type { Agent } from '../../domain/types.js';
import type { RuntimeInfo } from '../../providers/provider.js';

/**
 * A container whose process quit on its own and was started again by
 * Docker's restart policy (RestartCount went up; a rebuild makes a new
 * container, so it starts from 0) gets a line in its Setup log, with the
 * exit code — the only trace of an event nothing else records. A trading
 * agent, 2026-09-24: the gateway quit with code 0 a second
 * after a message, at a 2 GiB cap it had hit hundreds of times; the
 * container log had nothing, and neither did Hatchabot. Counts seen since
 * this process started; a restart while Hatchabot was down is not noticed.
 *
 * The agent list notes each running agent's count as it reads it. It was a
 * Map and a function of `registerRoutes` (src/api/routes.ts) until HB-1619.
 */
export type NoteSelfRestart = (a: Agent, running: RuntimeInfo) => void;

export function createSelfRestarts(deps: { trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void }): NoteSelfRestart {
  const { trace } = deps;
  const restartsSeen = new Map<string, number>();
  const noteSelfRestart = (a: Agent, running: RuntimeInfo) => {
    const n = running.restartCount;
    if (n === undefined) return;
    const prev = restartsSeen.get(a.id);
    restartsSeen.set(a.id, n);
    if (prev === undefined || n <= prev) return;
    trace(a.id)('runtime.self_restarted', { count: n, exitCode: running.lastExitCode, startedAt: running.startedAt });
  };
  return noteSelfRestart;
}
