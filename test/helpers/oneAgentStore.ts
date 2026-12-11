import Database from 'better-sqlite3';
import { Store } from '../../src/store/store.js';
import { LOCAL_OWNER } from '../../src/api/principal.js';

/** A store (in memory by default) with one machine, one API-key source and one running agent (a1), all the local owner's. */
export function fresh(path = ':memory:') {
  const store = new Store(new Database(path));
  store.insertHost({ id: 'h1', ownerId: LOCAL_OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: LOCAL_OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: LOCAL_OWNER, name: 'A', slug: 'a', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'docker://x', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
  return store;
}
