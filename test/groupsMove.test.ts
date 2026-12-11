import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

async function world() {
  const { store, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const add = (id: string, group: string) => store.insertAgent({
    id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    persona: '', sharedMemory: false, group, createdAt: 'now', updatedAt: 'now',
  } as any);
  add('alpha1', 'Alpha');
  add('fin1', 'Finance');
  await register();
  return { store, f };
}

describe('POST /v1/groups/move', () => {
  it('reorders a section and 400s on a bad request', async () => {
    const { store, f } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/groups/move', headers: as, payload: { group: 'Finance', dir: 'up' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, moved: true });
    expect(store.listAgents(OWNER).map((a) => a.id)).toEqual(['fin1', 'alpha1']);
    // Now the top group: another "up" changes nothing, and says so (the button looked dead).
    const top = await f.inject({ method: 'POST', url: '/v1/groups/move', headers: as, payload: { group: 'Finance', dir: 'up' } });
    expect(top.json()).toEqual({ ok: true, moved: false });

    const bad = await f.inject({ method: 'POST', url: '/v1/groups/move', headers: as, payload: { group: 'Finance' } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('POST /v1/groups/rename (2026-09-25)', () => {
  it('renames every agent in the group and keeps its place in the order; a missing group is a 404', async () => {
    const { store, f } = await world();
    await f.inject({ method: 'POST', url: '/v1/groups/move', headers: as, payload: { group: 'Finance', dir: 'up' } });
    const r = await f.inject({ method: 'POST', url: '/v1/groups/rename', headers: as, payload: { from: 'Finance', to: 'Money' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ renamed: 1, group: 'Money' });
    expect(store.listAgents(OWNER).map((a) => [a.id, a.group])).toEqual([['fin1', 'Money'], ['alpha1', 'Alpha']]); // still first
    expect((await f.inject({ method: 'POST', url: '/v1/groups/rename', headers: as, payload: { from: 'Finance', to: 'X' } })).statusCode).toBe(404);
    expect((await f.inject({ method: 'POST', url: '/v1/groups/rename', headers: as, payload: { from: 'Money' } })).statusCode).toBe(400);
    // Another account's groups are not this caller's to rename.
    expect((await f.inject({ method: 'POST', url: '/v1/groups/rename', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { from: 'Money', to: 'Mine' } })).statusCode).toBe(404);
  });
});

