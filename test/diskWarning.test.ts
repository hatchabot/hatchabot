import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

/**
 * 2026-09-30: an agent over HATCHABOT_AGENT_DISK_WARN_GB, as measured by the
 * daily sweep, reaches the owner's agent list (the page's Alerts reason).
 */
const OWNER = 'user-owner';

describe('disk warning on the agent list', () => {
  it('the owner sees diskOver for an agent past the warning; not for one under it; a member never', async () => {
    const { store, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now' });
    for (const id of ['big', 'small']) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    }
    store.insertMembership({ id: 'm1', agentId: 'big', userId: 'user-guest', role: 'user', status: 'active' } as any);
    store.setAgentDiskBytes('big', 15e9, '2026-09-30T03:00:00.000Z');
    store.setAgentDiskBytes('small', 1e9);
    await register();
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': OWNER } })).json() as Array<Record<string, any>>;
    expect(list.find((a) => a.id === 'big')!.diskOver).toEqual({ bytes: 15e9, warnBytes: 10e9, measuredAt: '2026-09-30T03:00:00.000Z' });
    expect(list.find((a) => a.id === 'small')!.diskOver).toBeUndefined();
    const guest = (await f.inject({ method: 'GET', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'user-guest' } })).json() as Array<Record<string, any>>;
    const seen = guest.find((a) => a.id === 'big');
    expect(seen).toBeDefined();
    expect(seen!.diskOver).toBeUndefined();
  });
});
