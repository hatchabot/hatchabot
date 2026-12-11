import { testWorld } from './testWorld.js';

/**
 * The app's routes on a store in memory and a mock machine, owner
 * 'user-owner', with an API-key source (p1) that offers three models:
 * routesWorld() gives the store, the secrets, the provider, the app and
 * agent(id) to add a running agent the owner holds; a test may pass its own
 * chat channel, Telegram fetch or kind of machine.
 */

const OWNER = 'user-owner';

export async function routesWorld(opts: { channel?: unknown; hostKind?: string; oauthFetch?: typeof fetch } = {}) {
  const { store, secrets, provider, channel, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: (opts.hostKind ?? 'local') as never, provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-sonnet-5', 'claude-haiku-4-5'], secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'sk-test');
  await register({
    oauthFetch: opts.oauthFetch,
    channel: (opts.channel ?? channel) as never,
  });
  const agent = (id: string, extra: Record<string, unknown> = {}) => {
    store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra } as never);
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: OWNER, role: 'owner', status: 'active' });
    return store.getAgent(id)!;
  };
  return { store, secrets, provider, f, agent };
}
