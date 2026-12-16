import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { agentWorkRefusal, createHibernationCheck, type AgentBusyParts } from '../src/orchestrator/coordination/agentWork.js';
import { BUSY_MESSAGE, markBusy, whileBusy } from '../src/orchestrator/coordination/busy.js';

/**
 * One answer for every notion of busy (HB-1622, src/orchestrator/coordination/agentWork.ts):
 * the reservation and each of the parts it is handed answer alone, and an
 * agent none of them holds is free. Through the routes: test/registryRules.test.ts.
 */
describe('agentBusy', () => {
  const none = (): AgentBusyParts => ({
    store: { activeOperationFor: () => undefined },
    turnInFlight: () => false, recovering: () => false, queued: () => false, webChatTurn: () => false,
  });

  it('reads the owner and its operation from one snapshot across an adoption on another connection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-adoption-'));
    const path = join(dir, 'store.sqlite');
    const reader = new Database(path);
    const writer = new Database(path);
    try {
      reader.pragma('journal_mode = WAL');
      const store = new Store(reader), other = new Store(writer);
      store.insertAgent({ id: 'garden', ownerId: 'local', name: 'Garden', slug: 'garden', state: 'STOPPED',
        aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      const active = store.activeOperationFor.bind(store);
      vi.spyOn(store, 'activeOperationFor').mockImplementationOnce(id => {
        other.adoptLocalOwnerData('user-garden', 'local');
        other.insertOperation({ id: 'garden-move', agentId: id, hostId: 'h', kind: 'move-host', status: 'held',
          outcome: 'Fixture recovery detail.', params: {}, bootId: 'old', requestedAt: 'then', updatedAt: 'then' });
        return active(id);
      });
      const before = agentWorkRefusal('garden', { store, requesterId: 'local' });
      expect(before).toBeUndefined();
      expect(agentWorkRefusal('garden', { store, requesterId: 'local' })).toEqual({
        message: 'An operation is held. The agent’s owner must choose how to recover it in Alerts.',
      });
      const reads = vi.mocked(store.activeOperationFor).mock.calls.length;
      expect(agentWorkRefusal('garden', { store, requesterId: 'local', ownerRequired: true })).toEqual({ message: 'Not found' });
      expect(agentWorkRefusal('garden', { store, requesterId: 'local', start: store.getAgent('garden')!,
        isInFlight: () => false, isArchiving: () => false })).toEqual({ message: 'Not found' });
      expect(store.activeOperationFor).toHaveBeenCalledTimes(reads);
      expect(agentWorkRefusal('garden', { store, requesterId: 'user-garden' })).toEqual({
        message: 'Fixture recovery detail. Choose what to do on its page first (Alerts).', operation: 'garden-move',
      });
    } finally { writer.close(); reader.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips only a live reservation for this agent', async () => {
    await whileBusy('a1', 'start', async own => {
      expect(agentWorkRefusal('a1', { reservation: own })).toBeUndefined();
      await whileBusy('a2', 'start', async other => {
        expect(agentWorkRefusal('a1', { reservation: other })).toEqual({ message: BUSY_MESSAGE });
      });
      const copy = { ...own };
      own.release();
      await whileBusy('a1', 'stop', async () => {
        expect(agentWorkRefusal('a1', { reservation: copy })).toEqual({ message: BUSY_MESSAGE });
        await expect(whileBusy('a1', 'start', async () => {}, { reuse: copy })).rejects.toThrow(BUSY_MESSAGE);
        expect(agentWorkRefusal('a1', { reservation: own })).toEqual({ message: BUSY_MESSAGE });
      });
    });
  });

  it('is free when nothing holds the agent', () => {
    expect(createHibernationCheck(none())('a1')).toBe(false);
  });

  it('is busy for the reservation alone', () => {
    const busy = createHibernationCheck(none());
    const release = markBusy('a1');
    try {
      expect(busy('a1')).toBe(true);
      expect(busy('a2')).toBe(false);
    } finally { release(); }
    expect(busy('a1')).toBe(false);
  });

  it('is busy for each part alone, for that agent only', () => {
    const only = (id: string) => (agentId: string) => agentId === id;
    const cases: Array<[string, Partial<AgentBusyParts>]> = [
      ['a turn in its conversation', { turnInFlight: only('a1') }],
      ['a Recover context slot', { recovering: only('a1') }],
      ['a setup or rebuild queued', { queued: only('a1') }],
      ['a web chat turn', { webChatTurn: only('a1') }],
      ['a long operation on disk', { store: { activeOperationFor: (id: string) => (id === 'a1' ? { id: 'op1' } : undefined) } as AgentBusyParts['store'] }],
    ];
    for (const [what, part] of cases) {
      const busy = createHibernationCheck({ ...none(), ...part });
      expect(busy('a1'), what).toBe(true);
      expect(busy('a2'), what).toBe(false);
    }
  });
});
