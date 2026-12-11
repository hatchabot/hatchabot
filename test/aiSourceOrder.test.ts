import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';
import type { AIProfile } from '../src/domain/types.js';

/**
 * The order of AI sources is what every list of them shows — the create form,
 * an agent's AI tab, a class. A local model that is seldom the right answer
 * belongs at the bottom; the default belongs at the top.
 */
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

function profile(p: Partial<AIProfile> & { id: string }): AIProfile {
  return {
    ownerId: OWNER, name: p.id, vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: `ai/${p.id}`, createdAt: new Date().toISOString(),
    ...p,
  } as AIProfile;
}

function seedProfiles(store: Store) {
  ['claude', 'qwen', 'spare'].forEach((id, i) =>
    store.insertAIProfile(profile({ id, name: id, vendor: id === 'qwen' ? 'local' : 'anthropic',
      createdAt: `2026-09-0${i + 1}T00:00:00Z` })));
  return store;
}

function world() {
  return seedProfiles(new Store(new Database(':memory:')));
}
const order = (store: Store) => store.listAIProfiles(OWNER).map((p) => p.id);

describe('ordering AI sources', () => {
  it('lists them as they were made until someone moves one', () => {
    expect(order(world())).toEqual(['claude', 'qwen', 'spare']);
  });

  it('down moves a source past the next one, and up brings it back', () => {
    const store = world();
    expect(store.moveAIProfile(OWNER, 'qwen', 'down')).toBe(true);
    expect(order(store)).toEqual(['claude', 'spare', 'qwen']);
    expect(store.moveAIProfile(OWNER, 'qwen', 'up')).toBe(true);
    expect(order(store)).toEqual(['claude', 'qwen', 'spare']);
  });

  it('moves the last of three tied sources up by exactly one place', () => {
    const store = world();
    store.rawDb().exec('UPDATE ai_profiles SET sort_order = 1');
    expect(order(store)).toEqual(['claude', 'qwen', 'spare']);
    expect(store.moveAIProfile(OWNER, 'spare', 'up')).toBe(true);
    expect(order(store)).toEqual(['claude', 'spare', 'qwen']);
  });

  it('keeps the remaining tie in place when just one endpoint shares its key', () => {
    const store = world();
    store.rawDb().exec("UPDATE ai_profiles SET sort_order = CASE WHEN id = 'spare' THEN 1 ELSE 2 END");
    expect(order(store)).toEqual(['spare', 'claude', 'qwen']);
    expect(store.moveAIProfile(OWNER, 'spare', 'down')).toBe(true);
    expect(order(store)).toEqual(['claude', 'spare', 'qwen']);
  });

  it('refuses to move past either end, leaving the order alone', () => {
    const store = world();
    expect(store.moveAIProfile(OWNER, 'claude', 'up')).toBe(false);
    expect(store.moveAIProfile(OWNER, 'spare', 'down')).toBe(false);
    expect(order(store)).toEqual(['claude', 'qwen', 'spare']);
  });

  it('making a source the default lifts it to the top', () => {
    const store = world();
    store.setAIProfileDefault('spare');
    expect(order(store)).toEqual(['spare', 'claude', 'qwen']);
    // and it stays there when another source is added
    store.insertAIProfile(profile({ id: 'later', createdAt: '2026-09-09T00:00:00Z' }));
    expect(order(store)).toEqual(['spare', 'claude', 'qwen', 'later']);
  });

  it('a new source lands at the bottom, not wherever its id sorts', () => {
    const store = world();
    store.insertAIProfile(profile({ id: 'aaa', createdAt: '2026-09-09T00:00:00Z' }));
    expect(order(store)).toEqual(['claude', 'qwen', 'spare', 'aaa']);
  });

  it("a shared source belonging to someone else can be moved PAST but not moved", async () => {
    const { store, f, register } = testWorld();
    seedProfiles(store);
    store.insertAIProfile(profile({ id: 'theirs', ownerId: 'other', shared: true, createdAt: '2026-09-09T00:00:00Z' }));
    expect(order(store)).toEqual(['claude', 'qwen', 'spare', 'theirs']);
    expect(store.moveAIProfile(OWNER, 'spare', 'down')).toBe(true); // past it
    expect(order(store)).toEqual(['claude', 'qwen', 'theirs', 'spare']);

    await register();
    const r = await f.inject({ method: 'POST', url: '/v1/ai-profiles/theirs/move', headers: H, payload: { dir: 'up' } });
    expect(r.statusCode).toBe(404); // not yours to reorder
  });

  it('the route moves it and reports the resulting order', async () => {
    const { store, f, register } = testWorld();
    seedProfiles(store);
    await register();
    const r = await f.inject({ method: 'POST', url: '/v1/ai-profiles/qwen/move', headers: H, payload: { dir: 'down' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ moved: true, profiles: ['claude', 'spare', 'qwen'] });
    const bad = await f.inject({ method: 'POST', url: '/v1/ai-profiles/qwen/move', headers: H, payload: { dir: 'sideways' } });
    expect(bad.statusCode).toBe(400);
  });
});
