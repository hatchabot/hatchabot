import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { registerRoutes } from '../src/api/routes.js';
import { buildConfigCommands, memoryKeyPrefix } from '../src/openclaw/configWriter.js';
import { buildRuntimeSpec, recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { memoryIndexIncomplete, reindexMemoryIfSwitched } from '../src/orchestrator/provisioning/memoryIndex.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import type { ProvisionDeps } from '../src/orchestrator/provisioning/provisionDeps.js';
import { embedKeyHash } from '../src/embedder/embedder.js';

/**
 * Step 2 of the embedder: an agent switched to the machine's shared memory
 * search service. Its config points OpenClaw at the door with the agent's
 * own key; when the service cannot be had it is built on the baked engine
 * and says so; a switch re-indexes.
 */

const OWNER = 'o';
class MemSecrets {
  map = new Map<string, string>();
  async put(ref: string, v: string) { this.map.set(ref, v); }
  async get(ref: string) { const v = this.map.get(ref); if (v === undefined) throw new Error('missing'); return v; }
  async delete(ref: string) { this.map.delete(ref); }
}
const channelStub = { kind: 'telegram', pool: { owns: () => false } } as never;

describe('what OpenClaw is told', () => {
  it('shared: the openai-compatible provider at the door, with the agent key marked sensitive; baked: the plugin', () => {
    const base = { agentId: 'todo', authMode: 'api-key' as const, model: 'm' };
    const shared = buildConfigCommands({ ...base, embed: { baseUrl: 'http://172.17.0.1:8093/v1', token: 'agent-key', model: 'embeddinggemma' }, openclawVersion: '2026.7.1-2' });
    const flat = shared.map((c) => c.argv.join(' '));
    expect(flat.some((l) => l.includes('agents.defaults.memorySearch.provider openai-compatible'))).toBe(true);
    expect(flat.some((l) => l.includes('agents.defaults.memorySearch.remote.baseUrl http://172.17.0.1:8093/v1'))).toBe(true);
    expect(shared.find((c) => c.argv.includes('agents.defaults.memorySearch.remote.apiKey'))?.sensitive).toBe(true);
    expect(flat.some((l) => l.includes('plugins enable llama-cpp'))).toBe(false);
    expect(flat.some((l) => l.includes('local.modelPath'))).toBe(false);
    // The baked plugin's link is edited out of the JSON before the first openclaw command:
    // on an engine-free image the CLI refuses a config whose linked path is missing.
    const unlink = shared.findIndex((c) => c.rawShell?.includes('/opt/agentclaw/llama-cpp/llama-cpp-provider') && c.rawShell.includes('plugins'));
    expect(unlink).toBeGreaterThanOrEqual(0);
    expect(unlink).toBeLessThan(shared.findIndex((c) => c.argv[0] === 'plugins'));
    expect(shared.find((c) => c.argv.join(' ') === 'plugins registry --refresh')?.optional).toBe(true);
    expect(buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2' }).some((c) => c.rawShell?.includes('llama-cpp'))).toBe(false);

    const baked = buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2' }).map((c) => c.argv.join(' '));
    expect(baked.some((l) => l.includes('plugins enable llama-cpp'))).toBe(true);
    expect(baked.some((l) => l.includes('agents.defaults.memorySearch.provider local'))).toBe(true);
    expect(baked.some((l) => l.includes('openai-compatible'))).toBe(false);
  });

  it('2026.8 and later keep memory search under memory.search', () => {
    expect(memoryKeyPrefix('2026.7.1-2')).toBe('agents.defaults.memorySearch');
    expect(memoryKeyPrefix('2026.8.0')).toBe('memory.search');
    expect(memoryKeyPrefix('2026.9.4')).toBe('memory.search');
    expect(memoryKeyPrefix(undefined)).toBe('agents.defaults.memorySearch');
    const cmds = buildConfigCommands({ agentId: 'x', authMode: 'api-key', embed: { baseUrl: 'http://d/v1', token: 't', model: 'e' }, openclawVersion: '2026.9.4' });
    expect(cmds.some((c) => c.argv.includes('memory.search.provider'))).toBe(true);
  });
});

function world(hostKind: 'local' | 'cloud' = 'local') {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: hostKind, provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const secrets = new MemSecrets();
  void secrets.put('ai/p1', 'sk');
  const provider = new MockProvider();
  const events: string[] = [];
  store.insertAgent({ id: 'todo', ownerId: OWNER, name: 'To Do', slug: 'to-do', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
  store.setAgentEmbedMode('todo', 'shared');
  const minted: string[] = [];
  const mintedFor: Array<string | undefined> = [];
  const embedder: NonNullable<ProvisionDeps['embedder']> = {
    async credentialsFor(id, hostId) { const t = `key-for-${id}`; minted.push(t); mintedFor.push(hostId); store.setEmbedToken(id, embedKeyHash(t)); return { baseUrl: 'http://172.17.0.1:8093/v1', token: t, model: 'embeddinggemma' }; },
  };
  const deps = (withEmbedder: boolean): ProvisionDeps => ({ store, secrets, provider, channel: channelStub, log: (e) => events.push(e), sleep: async () => {}, ...(withEmbedder ? { embedder } : {}) });
  return { store, provider, events, minted, mintedFor, deps };
}

describe('building a switched agent', () => {
  it('points it at the door with a freshly minted key, and records what was used', async () => {
    const w = world();
    const spec = await buildRuntimeSpec(w.deps(true), 'todo');
    expect(spec.workspace.configPatch.embed).toEqual({ baseUrl: 'http://172.17.0.1:8093/v1', token: 'key-for-todo', model: 'embeddinggemma' });
    expect(w.minted).toEqual(['key-for-todo']);
    expect(w.store.listEmbedTokens().map((t) => t.agentId)).toEqual(['todo']);
    recordApplied(w.store, 'todo');
    expect(w.store.getAgent('todo')!.appliedEmbedMode).toBe('shared');
  });

  it('with no service to be had it is built on the baked engine, and says why', async () => {
    const w = world();
    const spec = await buildRuntimeSpec(w.deps(false), 'todo');
    expect(spec.workspace.configPatch.embed).toBeUndefined();
    expect(w.events).toContain('embed.baked_instead');
    recordApplied(w.store, 'todo');
    expect(w.store.getAgent('todo')!.appliedEmbedMode).toBe('baked');
  });

  it('on a runner it uses that runner\'s own service (before 2.147 it stayed baked, and 2026.9 agents were refused runners)', async () => {
    const w = world('cloud');
    const spec = await buildRuntimeSpec(w.deps(true), 'todo');
    expect(spec.workspace.configPatch.embed?.token).toBe('key-for-todo');
    expect(w.mintedFor).toEqual(['h1']);
    expect(w.events).not.toContain('embed.baked_instead');
  });

  it('an unswitched agent is untouched: no key, no embed config', async () => {
    const w = world();
    w.store.setAgentEmbedMode('todo', 'baked');
    const spec = await buildRuntimeSpec(w.deps(true), 'todo');
    expect(spec.workspace.configPatch.embed).toBeUndefined();
    expect(w.minted).toEqual([]);
  });
});

describe('re-indexing after a switch', () => {
  it('runs a forced index once, verifies with status, and records the result', async () => {
    const w = world();
    const calls: string[][] = [];
    w.provider.exec = async (_ref: string, argv: string[]) => { calls.push(argv); return { code: 0, stdout: argv[1] === 'status' ? 'Embeddings: ready\nSemantic vectors: ready' : '', stderr: '' }; };
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    const log = (e: string) => w.events.push(e);
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', log);
    expect(calls).toEqual([
      ['memory', 'index', '--force', '--agent', 'to-do'],
      ['memory', 'status', '--deep', '--agent', 'to-do'],
    ]);
    const a = w.store.getAgent('todo')!;
    expect(a.embedIndexedAt).toBeTruthy();
    expect(a.embedIndexError).toBeUndefined();
    // Once accepted, only the new key is valid; a live model change later stamps nothing.
    expect(w.store.listEmbedTokens()).toHaveLength(1);
    recordApplied(w.store, 'todo');
    expect(w.store.getAgent('todo')!.appliedEmbedMode).toBe('shared');
    // The next build on the same engine does not re-index.
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', log);
    expect(calls).toHaveLength(2);
  });

  it('a failed index is a warning on the agent, not a failed build', async () => {
    const w = world();
    w.provider.exec = async () => ({ code: 1, stdout: '', stderr: 'provider unreachable' });
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', (e) => w.events.push(e));
    const a = w.store.getAgent('todo')!;
    expect(a.embedIndexError).toMatch(/provider unreachable/);
    expect(a.embedIndexedAt).toBeUndefined();
    expect(w.events).toContain('memory.reindex_failed');
  });

  it('a baked agent with no index record is left alone: no fleet-wide re-index on a rebuild', async () => {
    const w = world();
    w.store.setAgentEmbedMode('todo', 'baked');
    const calls: string[][] = [];
    w.provider.exec = async (_ref: string, argv: string[]) => { calls.push(argv); return { code: 0, stdout: '', stderr: '' }; };
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', () => {});
    expect(calls).toEqual([]);
  });

  it('the fallback reason lands on the agent, where the engine row shows it', async () => {
    const w = world();
    await buildRuntimeSpec(w.deps(false), 'todo');
    expect(w.store.getAgent('todo')!.embedIndexError).toMatch(/own engine — no memory search service/);
  });

  it('switching back re-indexes too', async () => {
    const w = world();
    const calls: string[][] = [];
    w.provider.exec = async (_ref: string, argv: string[]) => { calls.push(argv); return { code: 0, stdout: 'ready', stderr: '' }; };
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', () => {});
    w.store.setAgentEmbedMode('todo', 'baked');
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', () => {});
    expect(calls.filter((c) => c[1] === 'index')).toHaveLength(2);
    expect(w.store.getAgent('todo')!.appliedEmbedMode).toBe('baked');
  });
});

describe('over the API', () => {
  it('the owner switches an agent; the record shows the mode and what was applied', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    store.insertAgent({ id: 'todo', ownerId: OWNER, name: 'To Do', slug: 'to-do', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'docker://todo', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const f = Fastify();
    await registerRoutes(f, { store, secrets: new MemSecrets(), providers: new Map([['mock', new MockProvider()]]), channel: channelStub } as never);
    const H = { 'x-hatchabot-owner': OWNER };
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/todo', headers: H, payload: { embedMode: 'sideways' } })).statusCode).toBe(400);
    const r = await f.inject({ method: 'PATCH', url: '/v1/agents/todo', headers: H, payload: { embedMode: 'shared' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().embedMode).toBe('shared'); // the machine owner may, service on or off
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/todo', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { embedMode: 'baked' } })).statusCode).toBe(404);
    expect(store.getAgent('todo')!.embedMode).toBe('shared');
  });
});

describe('an image with no engine of its own (label embed-engine=none)', () => {
  it('is built on the shared service whatever the switch says, and the record follows', async () => {
    const w = world();
    w.store.setAgentEmbedMode('todo', 'baked');
    w.provider.imageEmbedEngine = 'none';
    const spec = await buildRuntimeSpec(w.deps(true), 'todo');
    expect(spec.workspace.configPatch.embed?.token).toBe('key-for-todo');
    expect(w.store.getAgent('todo')!.embedMode).toBe('shared');
    expect(w.events).toContain('embed.forced_shared');
    // Nothing baked is linked or enabled: there is nothing there to link (the uninstall of its record is fine).
    const flat = buildConfigCommands(spec.workspace.configPatch).map((c) => c.argv.join(' '));
    expect(flat.some((l) => l.includes('llama-cpp') && !l.startsWith('plugins uninstall'))).toBe(false);
  });

  it('refuses the build when the shared service cannot be had, rather than leave it without memory search', async () => {
    const w = world();
    w.provider.imageEmbedEngine = 'none';
    await expect(buildRuntimeSpec(w.deps(false), 'todo')).rejects.toThrow(/no embedding engine/);
    expect(w.events).toContain('embed.engineless_refused');
    // On a runner it is built on that runner's own service (refused there before 2.147).
    const c = world('cloud');
    c.provider.imageEmbedEngine = 'none';
    await buildRuntimeSpec(c.deps(true), 'todo');
    expect(c.mintedFor).toEqual(['h1']);
  });

  it('an image that bakes its engine leaves a baked agent alone', async () => {
    const w = world();
    w.store.setAgentEmbedMode('todo', 'baked');
    const spec = await buildRuntimeSpec(w.deps(true), 'todo');
    expect(spec.workspace.configPatch.embed).toBeUndefined();
    expect(w.store.getAgent('todo')!.embedMode ?? 'baked').toBe('baked');
  });
});

describe('a 2026.8+ image with a partial index', () => {
  it('re-indexes once when memory status says files are missing, and leaves a complete index alone', async () => {
    const w = world();
    w.store.setAgentEmbedApplied('todo', 'shared');
    w.store.setAgentEmbedIndex('todo', '2026-09-23T13:40:51.475Z', null);
    w.provider.imageOpenclawVersion = '2026.9.6';
    w.provider.imageEmbedEngine = 'none';
    const calls: string[][] = [];
    let indexed = '7/10';
    w.provider.exec = async (_ref: string, argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'memory' && argv[1] === 'status') return { code: 0, stdout: `Indexed: ${indexed} files\nEmbeddings: ready\nSemantic vectors: ready`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', (e) => w.events.push(e));
    expect(calls.some((c) => c[0] === 'memory' && c[1] === 'index')).toBe(true);
    expect(w.events).toContain('memory.reindex');
    // Complete: one status call, no index.
    calls.length = 0; indexed = '10/10';
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', (e) => w.events.push(e));
    expect(calls.filter((c) => c[0] === 'memory').map((c) => c[1])).toEqual(['status']);
  });
});

describe('judging the index per source (review, 2026-09-29)', () => {
  const status = (mem: string, ses: string, total: string) =>
    `Indexed: ${total} files\nBy source:\n  memory · ${mem} files\n  sessions · ${ses} files\nEmbeddings: ready`;
  it('tolerates the one live session transcript, but not missing memory files or a real session gap', () => {
    expect(memoryIndexIncomplete(status('2/2', '1/2', '3/4'))).toBe(false);
    expect(memoryIndexIncomplete(status('1/2', '2/2', '3/4'))).toBe(true);
    expect(memoryIndexIncomplete(status('2/2', '3/10', '5/12'))).toBe(true);
    // What the last forced pass could not close does not force another one.
    expect(memoryIndexIncomplete(status('53/53', '365/378', '418/431'), 13)).toBe(false);
    // An OpenClaw without per-source lines still judges by the total.
    expect(memoryIndexIncomplete('Indexed: 7/10 files')).toBe(true);
    expect(memoryIndexIncomplete('Indexed: 10/10 files')).toBe(false);
  });

  it('a rebuild after a forced pass that left the live transcript behind does not re-index again', async () => {
    const w = world();
    w.store.setAgentEmbedApplied('todo', 'shared');
    w.store.setAgentEmbedIndex('todo', '2026-09-23T13:40:51.475Z', null);
    w.provider.imageOpenclawVersion = '2026.9.6';
    w.provider.imageEmbedEngine = 'none';
    const calls: string[][] = [];
    let text = status('1/2', '1/2', '2/4');
    w.provider.exec = async (_ref: string, argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'memory' && argv[1] === 'index') text = status('2/2', '1/2', '3/4'); // the live one stays behind
      if (argv[0] === 'memory' && argv[1] === 'status') return { code: 0, stdout: text, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', (e) => w.events.push(e));
    expect(calls.filter((c) => c[1] === 'index')).toHaveLength(1);
    calls.length = 0;
    await buildRuntimeSpec(w.deps(true), 'todo');
    recordApplied(w.store, 'todo');
    await reindexMemoryIfSwitched(w.deps(true), 'todo', 'docker://todo', (e) => w.events.push(e));
    expect(calls.filter((c) => c[0] === 'memory').map((c) => c[1])).toEqual(['status']);
  });
});

describe('a rebuild refused at render time (night review, 2026-09-27)', () => {
  it('leaves a running agent running, not stopped and FAILED', async () => {
    const w = world();
    const { runtimeRef } = await w.provider.provision({ agentId: 'todo', slug: 'to-do', workspace: { files: {}, configPatch: { agentId: 'to-do', authMode: 'api-key' } }, env: {} });
    await w.provider.start(runtimeRef);
    w.store.setAgentRuntimeRef('todo', runtimeRef);
    w.store.setAgentState('todo', 'RUNNING');
    w.provider.imageEmbedEngine = 'none'; // and no service: the spec refuses
    const after = await rebuildAgent(w.deps(false), 'todo');
    expect(after.state).toBe('RUNNING');
    expect((await w.provider.status(runtimeRef)).phase).toBe('running');
    expect(w.events).toContain('rebuild.failed');
  });
});
