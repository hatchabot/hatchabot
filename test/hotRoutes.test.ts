import { describe, expect, it } from 'vitest';
import type { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';

const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

/** Fourteen running agents, each with a bot; every container read takes a moment and is counted while it runs. */
async function world() {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' } as any);
  for (let i = 0; i < 14; i++) {
    const id = `a${i}`;
    const { runtimeRef } = await provider.provision({ agentId: id, slug: `helper-${i}`, workspace: { files: {}, configPatch: { agentId: `helper-${i}`, authMode: 'api-key' } as any }, env: {} });
    await provider.start(runtimeRef);
    store.insertAgent({ id, ownerId: OWNER, name: `Helper ${i}`, slug: `helper-${i}`, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as any);
    store.insertChannel({ id: `c${i}`, agentId: id, kind: 'telegram', accountId: `HelperBot${i}`, secretRef: `s${i}`, deepLink: `https://t.me/HelperBot${i}`, createdAt: 'now' } as never);
  }
  let now = 0, most = 0, reads = 0;
  const shell = provider.execShell.bind(provider);
  provider.execShell = async (...args: Parameters<MockProvider['execShell']>) => {
    now++; reads++; most = Math.max(most, now);
    try { await new Promise((r) => setTimeout(r, 15)); return await shell(...args); } finally { now--; }
  };
  await register();
  return { f, peak: () => most, reads: () => reads, reset: () => { most = 0; reads = 0; } };
}

describe('hot routes read containers six at a time (HB-0058)', () => {
  it('/v1/usage and /v1/pending never have more than six reads in flight', async () => {
    const w = await world();
    const usage = await w.f.inject({ method: 'GET', url: '/v1/usage', headers: H });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().counted).toBe(14);
    expect(w.peak()).toBeLessThanOrEqual(6);
    w.reset();
    const pending = await w.f.inject({ method: 'GET', url: '/v1/pending', headers: H });
    expect(pending.statusCode).toBe(200);
    expect(w.reads()).toBe(14);
    expect(w.peak()).toBeLessThanOrEqual(6);
  });
});
