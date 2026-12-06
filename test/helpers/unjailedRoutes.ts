/**
 * The app's routes on a made-up store and a mock provider, owner 'o', with
 * the management agent allowed to run unjailed: what a route's own refusal
 * needs and nothing more.
 */
export async function routeWorld() {
  const Database = (await import('better-sqlite3')).default;
  const Fastify = (await import('fastify')).default;
  const { Store } = await import('../../src/store/store.js');
  const { MockProvider } = await import('../../src/providers/mockProvider.js');
  const { registerRoutes } = await import('../../src/api/routes.js');
  const store = new Store(new Database(':memory:'));
  const map = new Map<string, string>();
  const secrets = { put: async (r: string, v: string) => { map.set(r, v); }, get: async (r: string) => { const v = map.get(r); if (v === undefined) throw new Error('missing'); return v; }, delete: async (r: string) => { map.delete(r); } };
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  const f = Fastify();
  await registerRoutes(f, { store, secrets, providers: new Map([['mock', new MockProvider()]]), channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 }, release: async () => {} }, allowUnjailedOps: true } as never);
  const as = (owner = 'o') => ({ 'x-hatchabot-owner': owner });
  return { store, f, as };
}
