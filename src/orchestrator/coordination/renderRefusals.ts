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
const renderRefused = new Map<string, { at: number; reason: string }>();

/** A rebuild of this agent was refused at render, for this reason. */
export function noteRenderRefused(agentId: string, reason: string): void {
  renderRefused.set(agentId, { at: Date.now(), reason });
}

/** A rebuild of this agent is being tried again: an earlier refusal no longer holds. */
export function clearRenderRefused(agentId: string): void {
  renderRefused.delete(agentId);
}

export function renderRefusedRecently(agentId: string, withinMs = 6 * 3_600_000): boolean {
  const r = renderRefused.get(agentId);
  return !!r && Date.now() - r.at < withinMs;
}

/**
 * Why the agent's last rebuild was refused at render time, if it was (each
 * rebuild clears it first). That rebuild leaves the agent running or stopped as it was:
 * its operation is a failure all the same, not "Rebuilt" (audit #092).
 */
export function renderRefusalOf(agentId: string): string | undefined {
  return renderRefused.get(agentId)?.reason;
}
