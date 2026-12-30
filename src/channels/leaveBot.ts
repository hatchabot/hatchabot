import type { CompositeTelegramProvisioner } from './composite.js';

/**
 * A copy downloaded while it stood stopped (exportedAt) may be answering on
 * this bot somewhere else. Giving the bot up here must not make it the next
 * agent's: a pool bot leaves this pool, quietly (no goodbye through a bot the
 * copy may be using, no idle name over the copy's), and a pasted one is not
 * parked — only this machine's copy of its token goes. Delete and archive
 * both freed a pool bot, and archive parked a pasted one, so the next agent
 * here polled the same bot as the copy (audit #099). Not for a bot the copy
 * says it does not have (`botStayed`, HB-2132).
 */
export async function leaveBotToCopy(channel: Pick<CompositeTelegramProvisioner, 'pool' | 'release'>, accountId: string, agentId: string, log: (event: string, detail: Record<string, unknown>) => void, rowSecretRef?: string): Promise<void> {
  if (!channel.pool.owns(accountId)) { await channel.release(accountId, { reason: 'moved', agentId, rowSecretRef }); return; }
  const said = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 200);
  // An unnamed lease can be marked immediately. While the channel still names
  // this bot, finishArchive or Delete marks a failed retirement in the same
  // transaction that detaches the channel.
  let unmarked: string | undefined;
  try { channel.pool.markLeftToCopy(accountId, agentId); } catch (err) { unmarked = said(err); }
  // Taken out while still this agent's, in one statement (a release first freed
  // it for a lease to take before the remove, HB-0065); left leased (a slot
  // used up) rather than freed when it cannot be.
  try { await channel.pool.removeFromPool(accountId, { leasedTo: agentId }); }
  catch (err) { log('bot.retire_failed', { agentId, accountId, error: said(err), ...(unmarked ? { unmarked } : {}) }); }
}
