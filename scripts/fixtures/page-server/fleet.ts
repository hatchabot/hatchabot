import { LOCAL_OWNER as ownerId } from '../../../src/api/principal.js';
import type { MockProvider } from '../../../src/providers/mockProvider.js';
import type { Store } from '../../../src/store/store.js';
import { provisionRunning } from '../../../test/helpers/provisionRunning.js';

export async function seedPageFleet(store: Store, mock: MockProvider) {
  const { runtimeRef } = await provisionRunning(mock, { agentId: 'a1', slug: 'garden-notes', env: {},
    workspace: { files: {}, configPatch: { agentId: 'garden-notes', authMode: 'api-key' } } });
  const shell = mock.execShell.bind(mock);
  const contents: Record<string, string> = { 'SOUL.md': 'Garden notebook for this household.', 'MEMORY.md': 'The seedlings need water.' };
  mock.execShell = async (ref, script, options) => {
    const result = await shell(ref, script, options);
    const name = /^(?:head -c [0-9]+|node -) "\/home\/node\/\.openclaw\/agents\/garden-notes\/agent\/([^"/]+)"/.exec(script)?.[1];
    return ref === runtimeRef && result.code === 0 && name && Object.hasOwn(contents, name)
      ? { ...result, stdout: contents[name]! } : result;
  };
  const createdAt = new Date().toISOString();
  store.insertHost({ id: 'host-local-default', name: 'This machine', ownerId, kind: 'local', provider: 'mock', settings: {}, createdAt });
  store.insertAIProfile({ id: 'p1', ownerId, name: 'Household', kind: 'api_key', vendor: 'anthropic', model: 'claude-sonnet-5', createdAt });
  store.insertAgent({ id: 'a1', ownerId, name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', runtimeRef, icon: '🌱', hostId: 'host-local-default',
    aiProfileId: 'p1', persona: '', sharedMemory: false, webOnly: true, createdAt, updatedAt: createdAt });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: ownerId, role: 'owner', status: 'active' });
}
