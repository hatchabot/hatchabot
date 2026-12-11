import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { parseDistTags } from '../src/openclaw/npmVersion.js';

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

describe('parseDistTags', () => {
  it('picks latest + extended-stable, ignores beta/alpha, tolerates junk', () => {
    expect(parseDistTags({ latest: '2026.7.1-2', 'extended-stable': '2026.6.34', beta: '2026.8.1-beta.2' }))
      .toEqual({ latest: '2026.7.1-2', extendedStable: '2026.6.34' });
    expect(parseDistTags(null)).toEqual({ latest: undefined, extendedStable: undefined });
    expect(parseDistTags({ latest: 5 })).toEqual({ latest: undefined, extendedStable: undefined });
  });
});

async function world(tags: { latest?: string; extendedStable?: string }) {
  const { store, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  await register({
    openclawDistTags: async () => tags,
  });
  return f;
}

describe('GET /v1/runtime', () => {
  it('reports the image version, npm latest, and no upgrade when they match', async () => {
    const f = await world({ latest: 'mock', extendedStable: '2026.6.34' });
    const res = await f.inject({ method: 'GET', url: '/v1/runtime', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      imageVersion: 'mock', npmLatest: 'mock', npmExtendedStable: '2026.6.34', upgradeAvailable: false,
    });
  });

  it('flags upgradeAvailable when npm latest differs from the image', async () => {
    const f = await world({ latest: '2026.9.9' });
    const res = await f.inject({ method: 'GET', url: '/v1/runtime', headers: as });
    expect(res.json()).toMatchObject({ imageVersion: 'mock', npmLatest: '2026.9.9', upgradeAvailable: true });
  });

  it('degrades gracefully when npm is unreachable (empty tags)', async () => {
    const f = await world({});
    const res = await f.inject({ method: 'GET', url: '/v1/runtime', headers: as });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.imageVersion).toBe('mock');
    expect(body.npmLatest).toBeUndefined();
    expect(body.upgradeAvailable).toBe(false);
  });

  it('says whether an upgrade can be built, never the external memory search address (HB-0854)', async () => {
    // Read by anyone signed in (the page's Runtime line), so a member here: an address
    // that may carry credentials went out as upgradeBuildable's value.
    const was = process.env.HATCHABOT_EMBED_URL;
    const address = ['http://memory', 'example:8080'].join('.');
    process.env.HATCHABOT_EMBED_URL = address;
    try {
      const f = await world({ latest: '2026.9.9' }); // an image with no engine of its own: needs the shared service or the external one
      const res = await f.inject({ method: 'GET', url: '/v1/runtime', headers: { 'x-hatchabot-owner': 'user-member' } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ upgradeNeedsSharedEmbedder: true, upgradeBuildable: true });
      expect(res.body).not.toContain('memory.example');
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_EMBED_URL; else process.env.HATCHABOT_EMBED_URL = was;
    }
  });
});
