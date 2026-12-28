import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

/**
 * The agent list carries what the tile's tooltip shows about the runtime: the
 * OpenClaw version, when its process started (uptime), and how often Docker
 * had to start it again since the last rebuild, with how the last run ended
 * (2026-10-07: a new agent's gateway quit with 135, a memory fault, and nothing
 * on screen said so). Made-up data only.
 */
describe('GET /v1/agents runtime facts', () => {
  const OWNER = 'owner-1';
  async function app(info: Record<string, unknown>, state = 'RUNNING', events: Array<[string, Record<string, unknown>]> = []) {
    const { store, provider, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'a1', workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } }, env: {} } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Helper', slug: 'a1', state, runtimeRef, aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    provider.infoOverride.set(runtimeRef, info as never);
    for (const [event, detail] of events) store.recordEvent('a1', event, detail);
    await register({ channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never });
    const r = await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': OWNER } });
    const body = r.json();
    return (Array.isArray(body) ? body : body.agents)[0];
  }

  it('gives the version, the start time, and the restarts with the exit code Hatchabot saw', async () => {
    // Docker's own exit code is 0 again once the container runs; the code of the
    // run that quit is the one recorded when the restart was noticed.
    const a = await app({ openclawVersion: '2026.9.6', containerCreatedAt: '2026-10-07T19:34:03.000Z', startedAt: '2026-10-07T19:41:52.000Z',
      restartCount: 1, lastExitCode: 0 }, 'RUNNING', [['runtime.self_restarted', { count: 1, exitCode: 135 }]]);
    expect(a.openclawVersion).toBe('2026.9.6');
    expect(a.startedAt).toBe('2026-10-07T19:41:52.000Z');
    expect(a.restarts).toBe(1);
    expect(a.lastExitCode).toBe(135);
  });

  it('gives no exit code it did not see for this container', async () => {
    const none = await app({ startedAt: '2026-10-07T19:41:52.000Z', restartCount: 2, lastExitCode: 0 });
    expect(none.restarts).toBe(2);
    expect(none.lastExitCode).toBeUndefined();
    // A restart recorded before the last rebuild belongs to the old container.
    const old = await app({ containerCreatedAt: '2099-01-01T00:00:00.000Z', startedAt: '2099-01-01T00:00:00.000Z', restartCount: 1 }, 'RUNNING',
      [['runtime.self_restarted', { count: 1, exitCode: 137 }]]);
    expect(old.lastExitCode).toBeUndefined();
  });

  it('says nothing about restarts that never happened, and no uptime when it is stopped', async () => {
    const a = await app({ startedAt: '2026-10-07T19:34:03.000Z', restartCount: 0, lastExitCode: 0 });
    expect(a.restarts).toBeUndefined();
    expect(a.lastExitCode).toBeUndefined();
    const s = await app({ startedAt: '2026-10-07T19:34:03.000Z', restartCount: 0 }, 'STOPPED');
    expect(s.startedAt).toBeUndefined();
  });
});

it('asks Telegram for nothing, so the home screen opens at once with the internet down (HB-2143)', async () => {
  const asked: string[] = [];
  const w = await makeWorld(undefined, 0, { oauthFetch: (async (url: unknown) => { asked.push(String(url).replace(/bot[^/]+/, 'bot…')); throw new TypeError('fetch failed'); }) as typeof fetch });
  await seedRunningAgent(w, { id: 'a1', slug: 'garden-adv' });
  const res = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
  const body = res.json();
  expect((Array.isArray(body) ? body : body.agents)[0]).toMatchObject({ id: 'a1', state: 'RUNNING', botUsername: w.store.getChannelForAgent('a1')!.accountId });
  expect(asked).toEqual([]);
});
