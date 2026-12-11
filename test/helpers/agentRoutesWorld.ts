import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testWorld } from './testWorld.js';

/**
 * The app's routes on a store in memory, owner 'user-owner', with a local
 * machine (h1), a runner (h2), an API-key source (p1) and a Telegram channel
 * that hands out no bot and notes each one released. world() gives the store,
 * the secrets, the provider, the app, the channel, what was released and
 * agent(id) to add a running agent; its app is in closers, and tempDir()
 * folders in dirs, for a file's afterEach to close and remove.
 */

const OWNER = 'user-owner';

export const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

export const deferred = () => { let resolve!: (v?: unknown) => void; const promise = new Promise<unknown>((r) => { resolve = r; }); return { promise, resolve }; };

export const dirs: string[] = [];

export const closers: Array<() => Promise<unknown>> = [];

export const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

type Released = Array<{ accountId: string; agentId?: string }>;

export async function world() {
  const { store, secrets, provider, f, register } = testWorld({ localOwner: OWNER });
  store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud' as never, provider: 'mock', name: 'garage runner', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', models: ['claude-haiku-4-5'], secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'made-up-key');
  const released: Released = [];
  const channel = {
    kind: 'telegram',
    pool: { availableCount: () => 0, owns: (_u: string) => false, list: () => [], available: () => [], ownerOf: () => undefined },
    provision: async (): Promise<{ accountId: string; secretRef: string; deepLink: string }> => { throw new Error('no bot'); },
    release: async (accountId: string, o?: { agentId?: string }) => { released.push({ accountId, agentId: o?.agentId }); },
    syncDisplayName: async () => {},
  };
  await register({ channel: channel as never });
  closers.push(() => f.close());
  const agent = async (id: string, extra: Record<string, unknown> = {}) => {
    store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra } as never);
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: OWNER, role: 'owner', status: 'active' });
    await provider.provision({ agentId: id, slug: id } as never);
    await provider.start(`mock://${id}`);
    return store.getAgent(id)!;
  };
  return { store, secrets, provider, f, agent, channel, released };
}
