import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { registerRoutes } from '../src/api/routes.js';
import type { SecretStore } from '../src/secrets/secretStore.js';

/**
 * What an AI source's own changes write (HB-1621), pinned on the routes
 * before they became operations of the AI sources service
 * (src/orchestrator/sources/): a source added with its key, the management
 * assistant's flag taken off, and a source deleted with its key.
 */

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error('missing'); return v; }
  async delete(r: string) { this.map.delete(r); }
}

const H = { 'x-hatchabot-owner': 'user-owner' };
// Made up here: shaped like no real key.
const KEY = ['made', 'up', 'key'].join('-');

async function world() {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const f = Fastify();
  await registerRoutes(f, {
    store, secrets, providers: new Map([['mock', new MockProvider()]]),
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
  });
  return { store, secrets, f };
}

describe('an AI source: what each change writes', () => {
  it('added with an API key: the row, and the key under its own name, never answered', async () => {
    const { store, secrets, f } = await world();
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Household key', vendor: 'openai', model: 'gpt-5', apiKey: KEY } });
      expect(res.statusCode).toBe(201);
      const id = res.json().id as string;
      expect(res.json()).not.toHaveProperty('secretRef');
      expect(JSON.stringify(res.json())).not.toContain(KEY);
      expect(store.getAIProfile(id)).toMatchObject({ ownerId: 'user-owner', name: 'Household key', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: `ai-profile/${id}` });
      expect(secrets.map.get(`ai-profile/${id}`)).toBe(KEY);
    } finally { await f.close(); }
  });

  it("the management assistant's flag taken off the source that has it", async () => {
    const { store, f } = await world();
    try {
      const id = (await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Household Claude', vendor: 'anthropic', model: 'claude-sonnet-5', apiKey: KEY } })).json().id as string;
      expect((await f.inject({ method: 'PATCH', url: `/v1/ai-profiles/${id}`, headers: H, payload: { mgmtLlm: true } })).statusCode).toBe(200);
      expect(store.getAIProfile(id)!.mgmtLlm).toBe(true);
      const off = await f.inject({ method: 'PATCH', url: `/v1/ai-profiles/${id}`, headers: H, payload: { mgmtLlm: false } });
      expect(off.statusCode).toBe(200);
      expect(off.json().mgmtLlm).toBe(false);
      expect(store.getAIProfile(id)!.mgmtLlm).toBe(false);
    } finally { await f.close(); }
  });

  it('deleted: the row, then its key', async () => {
    const { store, secrets, f } = await world();
    try {
      const id = (await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Spare key', vendor: 'google', model: 'gemini-3', apiKey: KEY } })).json().id as string;
      const res = await f.inject({ method: 'DELETE', url: `/v1/ai-profiles/${id}`, headers: H });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: true });
      expect(store.getAIProfile(id)).toBeUndefined();
      expect(secrets.map.has(`ai-profile/${id}`)).toBe(false);
    } finally { await f.close(); }
  });
});
