/**
 * What an agent may hold must be what its own full export can carry back in:
 * a long AI-source model id (#162), more variables than an import read (#141),
 * and a value Docker cannot be given (#142).
 */
import { describe, expect, it, vi } from 'vitest';
import { makeWorld, seedRunningAgent, as } from './support/world.js';
import { MAX_AGENT_ENV_VARS } from '../src/domain/envPolicy.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { Store } from '../src/store/store.js';
import Database from 'better-sqlite3';
import { MockProvider } from '../src/providers/mockProvider.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { MemSecrets } from './helpers/memSecrets.js';

const octet = (owner?: string) => ({ ...as(owner), 'content-type': 'application/octet-stream' });
const addEnv = (w: Awaited<ReturnType<typeof makeWorld>>, name: string, value: string) =>
  w.f.inject({ method: 'POST', url: '/v1/agents/a1/env', headers: as(), payload: { name, value } });

describe('a full export imports again', () => {
  it('when its AI source names a model longer than 64 characters (#162)', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    const long = `local-lab/recipe-helper-${'q'.repeat(60)}-instruct`;
    src.store.setAIProfileModel('p1', long);
    src.store.setAIProfileModels('p1', [long, 'claude-opus-4-8']);
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    const dst = await makeWorld('owner-b');
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('when it was held on an AI source model longer than 64 characters (HB-0321)', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    const long = `local-lab/recipe-helper-${'q'.repeat(60)}-instruct`;
    src.store.setAIProfileModel('p1', long);
    const hold = await src.f.inject({ method: 'POST', url: '/v1/ai-profiles/p1/apply-default-model', headers: as(), payload: { model: 'claude-opus-4-8', apply: [] } });
    expect(hold.statusCode, hold.body).toBe(200);
    expect(src.store.getAgent('a1')!.model).toBe(long);
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    // Where the source offers that model, the agent comes back on it.
    const dst = await makeWorld('owner-b');
    dst.store.setAIProfileModels('p1', [long]);
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(res.statusCode, res.body).toBe(201);
    expect(dst.store.getAgent(res.json().id)!.model).toBe(long);
    // Where it does not, the agent comes back on that source's default.
    const other = await makeWorld('owner-c');
    const res2 = await other.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-c'), payload: file });
    expect(res2.statusCode, res2.body).toBe(201);
    expect(other.store.getAgent(res2.json().id)!.model).toBeUndefined();
  });

  it('when it has as many variables as it may have, and the next one is refused (#141)', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    for (let i = 0; i < MAX_AGENT_ENV_VARS; i++) expect((await addEnv(src, `PANTRY_${i}`, `shelf-${i}`)).statusCode).toBe(200);
    const over = await addEnv(src, 'PANTRY_EXTRA', 'one-too-many');
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toMatch(/at most 64 variables/);
    // An agent that went past the limit before it existed still moves.
    for (let i = 0; i < 6; i++) {
      await src.secrets.put(`agent-env/legacy-${i}`, `old-${i}`);
      src.store.insertAgentEnv({ id: `legacy-${i}`, agentId: 'a1', name: `LEGACY_${i}`, secretRef: `agent-env/legacy-${i}`, createdAt: 'now' });
    }
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    const dst = await makeWorld('owner-b');
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(res.statusCode, res.body).toBe(201);
    expect(dst.store.listAgentEnv(res.json().id)).toHaveLength(MAX_AGENT_ENV_VARS + 6);
  });
});

describe('two variables added at once stay within the limit (HB-0285)', () => {
  it('the second to finish is refused, and its value leaves the secret store', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    for (let i = 0; i < MAX_AGENT_ENV_VARS - 1; i++) expect((await addEnv(src, `PANTRY_${i}`, `shelf-${i}`)).statusCode).toBe(200);
    // Both requests pass the first count, then wait in the secret store together.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let waiting = 0;
    let bothIn!: () => void;
    const both = new Promise<void>((r) => { bothIn = r; });
    const put = src.secrets.put.bind(src.secrets);
    src.secrets.put = async (ref: string, v: string) => { if (++waiting === 2) bothIn(); await gate; await put(ref, v); };
    const reqs = [addEnv(src, 'SPICE_A', 'cumin'), addEnv(src, 'SPICE_B', 'paprika')];
    await both;
    release();
    const codes = (await Promise.all(reqs)).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    expect(src.store.listAgentEnv('a1')).toHaveLength(MAX_AGENT_ENV_VARS);
    expect([...src.secrets.map.keys()].filter((k) => k.startsWith('agent-env/'))).toHaveLength(MAX_AGENT_ENV_VARS);
  });

  it('the same name twice: one is kept', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let waiting = 0;
    let bothIn!: () => void;
    const both = new Promise<void>((r) => { bothIn = r; });
    const put = src.secrets.put.bind(src.secrets);
    src.secrets.put = async (ref: string, v: string) => { if (++waiting === 2) bothIn(); await gate; await put(ref, v); };
    const reqs = [addEnv(src, 'SPICE', 'cumin'), addEnv(src, 'SPICE', 'paprika')];
    await both;
    release();
    const res = await Promise.all(reqs);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json().error).toMatch(/already set/);
    expect(src.store.listAgentEnv('a1')).toHaveLength(1);
  });
});

describe('a NUL in a variable is refused, not stored to break the next build (#142)', () => {
  it('when set, and when an archive carries one', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    const bad = await addEnv(src, 'GROCERY_NOTE', 'eggs\0milk');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/NUL/);
    expect(src.store.listAgentEnv('a1')).toEqual([]);

    // One stored before this release: its archive is refused with the reason, nothing made.
    await src.secrets.put('agent-env/old', 'eggs\0milk');
    src.store.insertAgentEnv({ id: 'old', agentId: 'a1', name: 'GROCERY_NOTE', secretRef: 'agent-env/old', createdAt: 'now' });
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    const dst = await makeWorld('owner-b');
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/GROCERY_NOTE.*NUL/);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
  });
});

describe('the names the docker client reads, as Extra credentials (HB-1727)', () => {
  const stored = async (w: Awaited<ReturnType<typeof makeWorld>>, name: string, value: string) => {
    // As an older release could store it: straight into the store.
    await w.secrets.put(`agent-env/old-${name}`, value);
    w.store.insertAgentEnv({ id: `old-${name}`, agentId: 'a1', name, secretRef: `agent-env/old-${name}`, createdAt: 'now' });
  };
  const names = (w: Awaited<ReturnType<typeof makeWorld>>, id: string) => w.store.listAgentEnv(id).map((e) => e.name).sort();

  it('on one line they are ordinary: added, carried by a Download, restored and built into the agent', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    expect((await addEnv(src, 'DOCKER_PASSWORD', 'fixture-registry-secret')).statusCode).toBe(200);
    expect((await addEnv(src, 'GODEBUG', 'madvdontneed=1')).statusCode).toBe(200);
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    const dst = await makeWorld('owner-b');
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().envNotImported).toBeUndefined();
    expect(names(dst, res.json().id)).toEqual(['DOCKER_PASSWORD', 'GODEBUG']);
    expect(dst.provider.lastSpec!.env).toMatchObject({ DOCKER_PASSWORD: 'fixture-registry-secret', GODEBUG: 'madvdontneed=1' });
  });

  it('with a line break one is refused when set, saying what to do, and left out of an import, named in its answer and the agent\'s trail', async () => {
    const src = await makeWorld();
    await seedRunningAgent(src);
    for (const [name, value, starts] of [
      ['DOCKER_HOST', 'tcp://fixture.invalid:2375\n', 'does not start with DOCKER_'], ['GODEBUG', 'madvdontneed=1\r\n', 'is not GODEBUG'],
      ['SSH_AUTH_SOCK', '/fixture/agent.sock\n', 'does not start with SSH_'], ['LOCALDOMAIN', 'fixture.invalid\n', 'is not LOCALDOMAIN'],
    ] as const) {
      const res = await addEnv(src, name, value);
      expect(res.statusCode, name).toBe(400);
      expect(res.json().error, name).toBe(`The value of "${name}" can't have a line break: under that name the docker client that builds the agent would take it as its own setting. Put it on one line, or give it a name that ${starts}.`);
    }
    expect(src.store.listAgentEnv('a1')).toEqual([]);
    // Lower case is not a name the client reads: ordinary.
    expect((await addEnv(src, 'docker_notes', 'line one\nline two')).statusCode).toBe(200);

    await stored(src, 'DOCKER_HOST', 'tcp://fixture.invalid:2375\n');
    await stored(src, 'GODEBUG', 'madvdontneed=1\n');
    await stored(src, 'SERVICE_KEY_JSON', '{\n  "fixture": true\n}');
    await stored(src, 'DOCKER_PASSWORD', 'fixture-registry-secret');
    const file = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
    for (const url of ['/v1/agents/restore', '/v1/agents/restore?async=1', '/v1/agents/import?wait=1']) {
      const dst = await makeWorld('owner-b');
      const res = await dst.f.inject({ method: 'POST', url, headers: octet('owner-b'), payload: file });
      expect([201, 202], `${url}: ${res.body}`).toContain(res.statusCode);
      expect(res.json().envNotImported, url).toEqual(['DOCKER_HOST', 'GODEBUG']);
      const id = (res.json().id ?? res.json().agent?.id) as string;
      await vi.waitFor(() => expect(dst.store.getAgent(id)?.state, url).toBe('RUNNING'));
      expect(names(dst, id), url).toEqual(['DOCKER_PASSWORD', 'SERVICE_KEY_JSON', 'docker_notes']);
      expect(dst.store.listEvents([id]).filter((e) => e.event === 'agent.import_env_left_out').map((e) => e.detail?.names), url).toEqual(['DOCKER_HOST, GODEBUG']);
    }
  });

  it('a stored row with a line break the docker client must not take is left out of the build, its trail saying so, and the rest is built', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    vi.stubEnv('FIXTURE_SERVICE_SETTING', 'the service\'s own');
    try {
      // Rows an older release could hold: a name the agent may not have, one the client reads, one the client has.
      await stored(w, 'HOME', '/fixture/home\n');
      await stored(w, 'LD_PRELOAD', '/fixture/lib.so\n');
      await stored(w, 'DOCKER_HOST', 'tcp://fixture.invalid:2375\n');
      await stored(w, 'FIXTURE_SERVICE_SETTING', 'the agent\'s\nown');
      await stored(w, 'SERVICE_KEY_JSON', '{\n}');
      await stored(w, 'DOCKER_PASSWORD', 'fixture-registry-secret');
      expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/rebuild', headers: as(), payload: {} })).statusCode).toBe(202);
      await vi.waitFor(() => expect(w.store.listEvents(['a1']).some((e) => e.event === 'runtime.healthy')).toBe(true));
      const env = w.provider.lastSpec!.env;
      for (const name of ['HOME', 'LD_PRELOAD', 'DOCKER_HOST', 'FIXTURE_SERVICE_SETTING']) expect(env, name).not.toHaveProperty(name);
      expect(env).toMatchObject({ SERVICE_KEY_JSON: '{\n}', DOCKER_PASSWORD: 'fixture-registry-secret' });
      const left = w.store.listEvents(['a1']).filter((e) => e.event === 'runtime.env_left_out').map((e) => String(e.detail?.names).split(', ').sort());
      expect(left).toEqual([['DOCKER_HOST', 'FIXTURE_SERVICE_SETTING', 'HOME', 'LD_PRELOAD']]);
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('data sources travel with an export (lifecycle #1) and a failed import leaves no volume (lifecycle #5)', () => {
  const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;
  async function installation(owner = 'o', hostKind = 'local') {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: owner, kind: hostKind as never, provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'sk-test');
    const deps = { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel: channelStub, sleep: async () => {} };
    return { store, secrets, provider, deps };
  }
  async function source(src: Awaited<ReturnType<typeof installation>>, folder: string) {
    const { store, secrets, provider } = src;
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'helps cook', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
    store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
    await secrets.put('data-source/g1', 'MADE-UP-PRIVATE-KEY-FOR-THE-TEST');
    store.insertDataSource({ id: 'g1', agentId: 'a1', kind: 'git', access: 'rw', mountName: 'recipes', repoUrl: 'git@github.com:example-owner/recipes.git', secretRef: 'data-source/g1', pubKey: 'ssh-ed25519 AAAA-made-up test', createdAt: 'now' });
    store.insertDataSource({ id: 'f1', agentId: 'a1', kind: 'folder', access: 'ro', mountName: 'notes', hostPath: folder, createdAt: 'now' });
    store.insertDataSource({ id: 'f2', agentId: 'a1', kind: 'folder', access: 'ro', mountName: 'gone', hostPath: '/no/such/folder/on/this/machine', createdAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } as never }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    await provider.start(runtimeRef);
    store.setAgentState('a1', 'RUNNING');
    provider.stateStore.set(runtimeRef, Buffer.from('the-agents-memory'));
  }

  it('a repo comes back with its key as a fresh secret; a folder is only listed, where the same path is here (HB-1999)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aud-ds-'));
    try {
      const src = await installation();
      await source(src, dir);
      const { data } = await exportAgent(src.deps, 'a1');
      const dst = await installation('importer');
      const logged: Array<[string, Record<string, unknown>]> = [];
      const agent = await importAgent({ ...dst.deps, log: (e, d) => logged.push([e, d]) }, data, { afterStart: () => {}, ownerId: 'importer' });
      const ds = dst.store.listDataSources(agent.id);
      const git = ds.find((d) => d.kind === 'git')!;
      expect(git).toMatchObject({ access: 'rw', mountName: 'recipes', repoUrl: 'git@github.com:example-owner/recipes.git', pubKey: 'ssh-ed25519 AAAA-made-up test' });
      expect(git.secretRef).toBe(`data-source/${git.id}`);
      expect(await dst.secrets.get(git.secretRef!)).toBe('MADE-UP-PRIVATE-KEY-FOR-THE-TEST');
      // Was: the folder that is here mounted, as the file asked (HB-1999). Now listed to the owner, to add.
      expect(ds.filter((d) => d.kind === 'folder')).toEqual([]);
      expect(logged.filter(([e]) => e === 'import.folder_to_confirm').map(([, d]) => d)).toEqual([{ agentId: agent.id, path: dir, access: 'ro' }]);
      const skipped = logged.find(([e]) => e === 'import.folders_not_here');
      expect(skipped?.[1]).toMatchObject({ folders: ['/no/such/folder/on/this/machine'] });
      // The spec the destination built mounts no folder (the repo is cloned by the sync after the seed).
      expect(dst.provider.lastSpec?.hostMounts ?? []).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('on a runner nothing of this machine\'s folders is mounted, and the repo still comes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aud-ds2-'));
    try {
      const src = await installation();
      await source(src, dir);
      const { data } = await exportAgent(src.deps, 'a1');
      const dst = await installation('importer', 'cloud');
      const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
      const ds = dst.store.listDataSources(agent.id);
      expect(ds.map((d) => d.kind)).toEqual(['git']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a provision that fails after making the volume has that volume destroyed by the rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aud-ds3-'));
    try {
      const src = await installation();
      await source(src, dir);
      const { data } = await exportAgent(src.deps, 'a1');
      const dst = await installation('importer');
      const destroyed: Array<[string, boolean]> = [];
      const realDestroy = dst.provider.destroy.bind(dst.provider);
      dst.provider.destroy = async (ref, opts) => { destroyed.push([ref, !!opts?.purge]); return realDestroy(ref, opts); };
      dst.provider.provision = async () => { throw new Error('the seed failed'); };
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).rejects.toThrow(/seed failed/);
      const tomb = dst.store.listAllActiveAgents();
      expect(tomb).toHaveLength(0);
      expect(destroyed.some(([ref, purge]) => ref.startsWith('mock://') && purge)).toBe(true);
      // Nothing of the import's rows or secrets stays behind.
      expect([...dst.secrets.map.keys()].filter((k) => k.startsWith('data-source/'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
