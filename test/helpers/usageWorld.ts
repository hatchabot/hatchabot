import Database from 'better-sqlite3';
import { Store } from '../../src/store/store.js';
import { MockProvider } from '../../src/providers/mockProvider.js';

/**
 * One running agent (x) on subscription source A, beside source B, owner
 * 'user-o', on a mock provider whose usage a test sets; deps is what the usage
 * sampler is given. A test that reopens its store gives a file's database.
 */

const OWNER = 'user-o';

export async function world(db: Database.Database = new Database(':memory:')) {
  const store = new Store(db);
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  for (const id of ['A', 'B']) {
    store.insertAIProfile({ id, ownerId: OWNER, name: `Source ${id}`, vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: `ai/${id}`, createdAt: 'now' } as any);
  }
  const { runtimeRef } = await provider.provision({ agentId: 'x', slug: 'x', workspace: { files: {}, configPatch: { agentId: 'x', authMode: 'api-key' } as any }, env: {} });
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'x', ownerId: OWNER, name: 'X', slug: 'x', state: 'PROVISIONING', aiProfileId: 'A', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
  store.setAgentRuntimeRef('x', runtimeRef);
  store.setAgentState('x', 'RUNNING');
  return { store, provider, deps: { store, providerFor: () => provider } };
}
