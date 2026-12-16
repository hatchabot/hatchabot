/**
 * Rebuilds refused at render time: written by the rebuild, read by the
 * sweeps and the start, wake and budget paths that would otherwise try one
 * again too soon. (HB-1620: this was in lifecycle/provision.ts.)
 */

/**
 * Rebuilds refused at render time, kept running: the unattended sweep must
 * not retry them every five minutes (each try takes a snapshot, rotating out
 * the older ones, and starves the rest of the queue — regression review).
 * An owner's own Rebuild tries again, and clears it on success.
 */
const renderRefused = new Map<string, { at: number; reason: string; transient?: true }>();

/**
 * A rebuild of this agent was refused at render, for this reason. `transient`:
 * refused for something that may pass at once (a Docker that did not answer,
 * HB-1739 review 1 #6): its operation fails with the reason, but the sweeps
 * and a start do not wait on it (`renderRefusedRecently`).
 */
export function noteRenderRefused(agentId: string, reason: string, opts: { transient?: boolean } = {}): void {
  renderRefused.set(agentId, { at: Date.now(), reason, ...(opts.transient ? { transient: true as const } : {}) });
}

/**
 * Every refusal forgotten, for the tests: the Map is the process's, and each
 * test file's worlds run in one process, so a refusal noted for an agent id
 * in one test was still there for the next test's agent of that id (HB-1773).
 */
export function forgetAllRenderRefusalsForTests(): void {
  renderRefused.clear();
}

/** A rebuild of this agent is being tried again: an earlier refusal no longer holds. */
export function clearRenderRefused(agentId: string): void {
  renderRefused.delete(agentId);
}

export function renderRefusedRecently(agentId: string, withinMs = 6 * 3_600_000): boolean {
  const r = renderRefused.get(agentId);
  return !!r && !r.transient && Date.now() - r.at < withinMs;
}

/**
 * Why the agent's last rebuild was refused at render time, if it was (each
 * rebuild clears it first). That rebuild leaves the agent running or stopped as it was:
 * its operation is a failure all the same, not "Rebuilt" (audit #092).
 */
export function renderRefusalOf(agentId: string, opts: { lasting?: boolean } = {}): string | undefined {
  const r = renderRefused.get(agentId);
  // `lasting`: not one that may pass at once (a Docker that did not answer), which a wake does not give up on (review 2 #3).
  return r && !(opts.lasting && r.transient) ? r.reason : undefined;
}
