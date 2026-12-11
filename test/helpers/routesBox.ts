import { MockProvider } from '../../src/providers/mockProvider.js';
import type { Store } from '../../src/store/store.js';
import { installErrorHandler } from '../../src/api/errorHandler.js';
import { testWorld } from './testWorld.js';

/**
 * The app's routes, with its error handler, on a store in memory and two mock
 * machines ('mock' and 'mock2'), owner 'o': box() gives the store, the
 * provider, the secrets, the app and agent(id) to add a running agent. The
 * test world's builder (test/helpers/testWorld.ts) makes it.
 */

const OWNER = 'o';

export async function box(store?: Store) {
  const world = store ? testWorld({ store, localOwner: OWNER }) : testWorld({ localOwner: OWNER });
  world.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  world.providers.set('mock2', new MockProvider());
  installErrorHandler(world.f);
  await world.register();
  const { store: s, provider, secrets, f } = world;
  const agent = (id: string, extra: Record<string, unknown> = {}) => s.insertAgent({
    id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
  } as never);
  return { store: s, provider, secrets, f, agent };
}
