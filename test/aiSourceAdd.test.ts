import { describe, afterEach, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { isPrivateModelUrl } from '../src/orchestrator/sources/aiSources.js';
import { computePosture } from '../src/orchestrator/health/posture.js';
import { box } from './helpers/routesBox.js';

/** Adding an AI source: where a local model server may be, who may add one, and the machine-login kind no longer offered. */

// From the 26th audit (2026-09-23): each test is the attack, or the failure, as reported.

const OWNER = 'o';

const H = { 'x-hatchabot-owner': OWNER };

describe('a local model server', () => {
  it('lives on a private network, never at the cloud metadata address', () => {
    expect(isPrivateModelUrl('http://10.0.0.5:11434')).toBe(true);
    expect(isPrivateModelUrl('http://ollama.local:11434')).toBe(true);
    expect(isPrivateModelUrl('http://169.254.169.254/latest')).toBe(false);
    expect(isPrivateModelUrl('http://metadata.internal/v1')).toBe(false);
  });
});

describe('a local model server is the machine owner\'s to add (2026-10-09)', () => {
  it('another account cannot have this machine probe the network for it; the owner still can', async () => {
    const b = await box();
    const asked: string[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: unknown) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ models: [{ name: 'llama3' }] }), { status: 200 });
    });
    try {
      const body = { kind: 'local', name: 'LAN', model: 'llama3', baseUrl: 'http://192.168.1.20:8080/v1' };
      const member = await b.f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: { 'x-hatchabot-owner': 'member' }, payload: body });
      expect(member.statusCode).toBe(403);
      expect(asked).toEqual([]); // nothing was fetched
      const owner = await b.f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { ...body, baseUrl: 'http://172.17.0.1:11434/v1' } });
      expect(owner.statusCode).toBe(201);
      expect(asked).toEqual(['http://172.17.0.1:11434/api/tags']);
    } finally { spy.mockRestore(); }
  });
});

describe('machine-login Claude sources', () => {
  afterEach(() => { delete process.env.HATCHABOT_ALLOW_MACHINE_LOGIN; });
  it('are no longer offered; a setup token is the way', async () => {
    const b = await box();
    const r = await b.f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'subscription', name: 'Max', vendor: 'anthropic', model: 'claude-opus-4-8' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/setup-token/);
    // An operator who insists can still turn it on.
    process.env.HATCHABOT_ALLOW_MACHINE_LOGIN = '1';
    const r2 = await b.f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'subscription', name: 'Max', vendor: 'anthropic', model: 'claude-opus-4-8' } });
    expect(r2.body).not.toMatch(/no longer offered/);
  });
  it('an existing one is a posture finding', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Old Max', vendor: 'anthropic', kind: 'subscription', model: 'm', createdAt: 'now' } as never);
    const report = computePosture(store, { ownerId: OWNER, isHostOwner: true, authMode: 'accounts' });
    const hit = report.install.find((c) => c.key === 'machine-login-source');
    expect(hit?.level).toBe('warn');
    expect(hit?.title).toContain('Old Max');
  });
});
