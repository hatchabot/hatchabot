import { afterEach, describe, expect, it, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

/**
 * What the management cards' changes write that nothing else watched
 * (HB-1621), pinned on the routes before those changes became operations of
 * src/orchestrator/ops/mgmtCards.ts: the hourly sweep that marks a card past
 * its time expired, and a quality guard's card filed again, which takes the
 * ledger's claim with it.
 */

const A = { 'x-hatchabot-owner': 'owner-a' };

afterEach(() => { vi.useRealTimers(); });

describe('management cards: what each change keeps', () => {
  it('the hourly sweep marks a card past its time expired', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { store, f, register } = testWorld();
    await register();
    try {
      const at = Date.now();
      store.mgmtCards.putMgmtProposal({
        id: 'c_late', ownerId: 'owner-a', chatId: 0, fromUserId: 0, messageId: 0, tool: 'run_backup', resolved: {},
        summary: '💾 Back up every agent', createdAtMs: at - 2 * 3600_000, expiresAtMs: at - 1000, status: 'pending',
      } as never);
      vi.advanceTimersByTime(3600_000 - 1);
      expect(store.getMgmtProposal('c_late')!.status).toBe('pending');
      vi.advanceTimersByTime(1);
      expect(store.getMgmtProposal('c_late')!.status).toBe('expired');
    } finally { await f.close(); }
  });

  it("a quality guard's card a restart cut off, filed again: the ledger names the new card", async () => {
    const { store, f, register } = testWorld();
    await register();
    try {
      const at = Date.now();
      store.addModelChange({
        id: 'mc_1', agentId: 'a1', ownerId: 'owner-a', from: 'claude-opus-4-8', to: 'claude-haiku-4-5',
        at: new Date(at - 8 * 86_400_000).toISOString(), by: 'owner', via: 'app', source: 'model', outcome: 'pending',
      });
      store.mgmtCards.putMgmtProposal({
        id: 'c_guard', ownerId: 'owner-a', chatId: 0, fromUserId: 0, messageId: 0, tool: 'set_model',
        resolved: { agentId: 'a1', agentName: 'Homework Helper', model: 'claude-opus-4-8', guardOf: 'mc_1' },
        summary: '↩ Switch Homework Helper back to claude-opus-4-8', createdAtMs: at, expiresAtMs: at + 3600_000, status: 'pending', source: 'guard',
      } as never);
      expect(store.claimModelChangeGuard('mc_1', 'c_guard')).toBe(true);
      store.mgmtCards.resolveMgmtProposal('c_guard', 'confirmed', at);
      // As the start marks a card a restart cut off (markInterruptedConfirms).
      expect(store.mgmtCards.markInterruptedMgmtProposals(() => 'Interrupted').map((c) => c.id)).toEqual(['c_guard']);
      const r = await f.inject({ method: 'POST', url: '/v1/proposals/c_guard/again', headers: A });
      expect(r.statusCode, r.body).toBe(200);
      const fresh = r.json().confirmId as string;
      expect(fresh).not.toBe('c_guard');
      expect(store.getMgmtProposal<{ refiledFrom?: string }>(fresh)).toMatchObject({ status: 'pending', refiledFrom: 'c_guard' });
      expect(store.listModelChanges({ agentId: 'a1' }).map((c) => c.guardProposalId)).toEqual([fresh]);
    } finally { await f.close(); }
  });
});
