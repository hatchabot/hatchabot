import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { Store } from '../../src/store/store.js';
import { MockProvider } from '../../src/providers/mockProvider.js';
import { registerRoutes } from '../../src/api/routes.js';
import type { SecretStore } from '../../src/secrets/secretStore.js';

/**
 * The app's routes on a store in memory and a mock machine, owner
 * 'user-owner', with an API-key source (p1) that offers three models:
 * routesWorld() gives the store, the secrets, the provider, the app and
 * agent(id) to add a running agent the owner holds; a test may pass its own
 * chat channel or a kind of machine.
 */

const OWNER = 'user-owner';

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error(`no secret ${r}`); return v; }
  async delete(r: string) { this.map.delete(r); }
}

export async function routesWorld(opts: { channel?: unknown; hostKind?: string } = {}) {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: (opts.hostKind ?? 'local') as never, provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-sonnet-5', 'claude-haiku-4-5'], secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'sk-test');
  const f = Fastify();
  await registerRoutes(f, {
    store, secrets, providers: new Map([['mock', provider]]),
    channel: (opts.channel ?? { kind: 'telegram', pool: { availableCount: () => 0, owns: () => false }, release: async () => {} }) as never,
  } as never);
  const agent = (id: string, extra: Record<string, unknown> = {}) => {
    store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra } as never);
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: OWNER, role: 'owner', status: 'active' });
    return store.getAgent(id)!;
  };
  return { store, secrets, provider, f, agent };
}
