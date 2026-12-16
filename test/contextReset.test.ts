import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

/**
 * "My rebuild ate the chat." OpenClaw ends a conversation by renaming its file
 * to *.jsonl.reset.<ts>, so Hatchabot can say so instead of letting the owner
 * find out mid-conversation (2026-09-20).
 */
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

async function world() {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', runtimeRef,
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
  await register();
  return { store, f };
}

describe('a chat that lost its context', () => {
  it('rides the agent list so the app can offer Recover, and Dismiss stops the offer', async () => {
    const { store, f } = await world();
    expect((await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json()[0].contextReset).toBeUndefined();

    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 148 });
    const listed = (await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json()[0];
    expect(listed.contextReset).toMatchObject({ resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 148 });

    expect((await f.inject({ method: 'DELETE', url: '/v1/agents/a1/context-reset', headers: H })).statusCode).toBe(200);
    expect((await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json()[0].contextReset).toBeUndefined();
  });

  it('a NEWER reset is news again after an older one was dismissed', async () => {
    const { store } = await world();
    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 10 });
    store.contextResets.clearContextReset('a1');
    expect(store.getContextReset('a1')).toBeUndefined();

    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 10 }); // same one, seen again
    expect(store.getContextReset('a1')).toBeUndefined();

    store.setContextReset('a1', { resetAt: '2026-09-21T18:00:00.000Z', lostMessages: 42 }); // a new one
    expect(store.getContextReset('a1')).toMatchObject({ lostMessages: 42 });
  });

  it('Dismiss takes the reset the page showed: a newer one recorded after the page read the list stays offered, and the answer says so (HB-1757)', async () => {
    const { store, f } = await world();
    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 148 });
    const shown = (await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json()[0].contextReset.resetAt as string;
    // It loses its context again before the owner presses Dismiss.
    store.setContextReset('a1', { resetAt: '2026-09-21T18:00:00.000Z', lostMessages: 42 });
    const res = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/context-reset?resetAt=${encodeURIComponent(shown)}`, headers: H });
    // Was: 200, and the newer reset dismissed unseen.
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'Its chat started fresh again after the one you dismissed: that newer reset is still offered.' });
    const listed = (await f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json()[0];
    expect(listed.contextReset).toMatchObject({ resetAt: '2026-09-21T18:00:00.000Z', lostMessages: 42 });
    // The newer one, shown now, is dismissed by its own Dismiss.
    const again = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/context-reset?resetAt=${encodeURIComponent(listed.contextReset.resetAt)}`, headers: H });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ cleared: true });
    expect(store.getContextReset('a1')).toBeUndefined();
    // A resetAt over 64 characters is refused, and changes nothing.
    store.setContextReset('a1', { resetAt: '2026-09-22T08:00:00.000Z', lostMessages: 3 });
    const bad = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/context-reset?resetAt=${'9'.repeat(65)}`, headers: H });
    expect(bad.statusCode).toBe(400);
    expect(store.getContextReset('a1')).toMatchObject({ lostMessages: 3 });
  });

  it('Dismiss refuses a resetAt that is no time Hatchabot records: `z` would take every reset, `0` none, and each changes nothing (HB-1757, review 1)', async () => {
    const { store, f } = await world();
    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 148 });
    for (const resetAt of ['z', '0', 'tomorrow', '2026-13-40T00:00:00.000Z']) {
      const res = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/context-reset?resetAt=${encodeURIComponent(resetAt)}`, headers: H });
      // Was: `z` 200, the offer dismissed whatever it was; `0` a 409 that a newer reset stays, though none does.
      expect(res.statusCode, resetAt).toBe(400);
      expect(res.json()).toEqual({ error: 'resetAt: the time of the reset the page showed.' });
      expect(store.getContextReset('a1'), resetAt).toMatchObject({ resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 148 });
    }
    // The time the page showed is taken.
    const res = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/context-reset?resetAt=${encodeURIComponent('2026-09-20T09:00:00.000Z')}`, headers: H });
    expect(res.statusCode).toBe(200);
    expect(store.getContextReset('a1')).toBeUndefined();
  });

  it('is not offered for an agent belonging to someone else', async () => {
    const { store, f } = await world();
    store.setContextReset('a1', { resetAt: '2026-09-20T09:00:00.000Z', lostMessages: 5 });
    const other = { 'x-hatchabot-owner': 'user-someone-else' };
    expect((await f.inject({ method: 'DELETE', url: '/v1/agents/a1/context-reset', headers: other })).statusCode).toBe(404);
    expect(store.getContextReset('a1')).toBeTruthy(); // untouched
  });
});
