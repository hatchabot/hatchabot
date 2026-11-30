import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { lastActivityOf } from '../src/orchestrator/conversation/lastActivity.js';

/** A made-up agent on a made-up machine, created a year ago. */
function world() {
  const db = new Database(':memory:'), store = new Store(db);
  const created = new Date(Date.now() - 365 * 86_400_000).toISOString();
  store.insertHost({ id: 'h', ownerId: 'o', kind: 'local', provider: 'mock', name: 'Test machine', settings: {}, createdAt: created } as never);
  store.insertAIProfile({ id: 'p', ownerId: 'o', name: 'Test source', vendor: 'anthropic', kind: 'api_key', model: 'test-model', secretRef: 'fixture', createdAt: created } as never);
  store.insertAgent({ id: 'a', ownerId: 'o', name: 'Meal Planner', slug: 'meal-planner', state: 'PROVISIONING', aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: created, updatedAt: created } as never);
  return { db, store, created, agent: () => store.getAgent('a')! };
}

describe('when an agent was last active, for the home screen\'s Activity order', () => {
  it('an agent that never spoke and has nothing on its timeline counts from its creation', async () => {
    const w = world();
    try {
      expect(w.store.lastEventAt('a')).toBeUndefined();
      expect(await lastActivityOf(w.store, async () => undefined)(w.agent())).toBe(w.created);
    } finally { w.db.close(); }
  });

  it('a rebuild, a sleep or a wake on its timeline counts, newer than its last message', async () => {
    const w = world();
    try {
      const said = new Date(Date.now() - 3 * 86_400_000).toISOString();
      const before = Date.now();
      w.store.recordEvent('a', 'agent.rebuilt', {});
      const at = await lastActivityOf(w.store, async () => said)(w.agent());
      expect(Date.parse(at!)).toBeGreaterThanOrEqual(before);
      expect(at).toBe(w.store.lastEventAt('a'));
    } finally { w.db.close(); }
  });

  it('a message newer than its timeline is what counts', async () => {
    const w = world();
    try {
      w.store.recordEvent('a', 'agent.rebuilt', {});
      const said = new Date(Date.now() + 60_000).toISOString();
      expect(await lastActivityOf(w.store, async () => said)(w.agent())).toBe(said);
    } finally { w.db.close(); }
  });

  it('a console opened or closed is not the agent\'s activity', async () => {
    const w = world();
    try {
      w.store.recordEvent('a', 'console.socket_closed', {});
      w.store.recordEvent('a', 'console.guest_opened', {});
      expect(w.store.lastEventAt('a')).toBeUndefined();
      expect(await lastActivityOf(w.store, async () => undefined)(w.agent())).toBe(w.created);
    } finally { w.db.close(); }
  });

  it('conversations that cannot be read leave the timeline to order it', async () => {
    const w = world();
    try {
      w.store.recordEvent('a', 'agent.woke', {});
      expect(await lastActivityOf(w.store, async () => { throw new Error('its machine is asleep'); })(w.agent())).toBe(w.store.lastEventAt('a'));
    } finally { w.db.close(); }
  });
});
