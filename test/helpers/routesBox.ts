import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { MockProvider } from '../../src/providers/mockProvider.js';
import { Store } from '../../src/store/store.js';
import { registerRoutes } from '../../src/api/routes.js';
import { installErrorHandler } from '../../src/api/errorHandler.js';

/**
 * The app's routes, with its error handler, on a store in memory and two mock
 * machines ('mock' and 'mock2'), owner 'o': box() gives the store, the
 * provider, the secrets, the app and agent(id) to add a running agent.
 */

const OWNER = 'o';

class MemSecrets {
  map = new Map<string, string>();
  async put(ref: string, v: string) { this.map.set(ref, v); }
  async get(ref: string) { const v = this.map.get(ref); if (v === undefined) throw new Error('missing'); return v; }
  async delete(ref: string) { this.map.delete(ref); }
}

export async function box() {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const provider = new MockProvider();
  const secrets = new MemSecrets();
  const f = Fastify();
  installErrorHandler(f);
  await registerRoutes(f, {
    store, secrets, providers: new Map([['mock', provider], ['mock2', new MockProvider()]]),
    channel: { kind: 'telegram', pool: { owns: () => false } },
  } as never);
  const agent = (id: string, extra: Record<string, unknown> = {}) => store.insertAgent({
    id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
  } as never);
  return { store, provider, secrets, f, agent };
}
