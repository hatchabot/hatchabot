/**
 * What an agent may hold must be what its own full export can carry back in:
 * a long AI-source model id (#162), more variables than an import read (#141),
 * and a value Docker cannot be given (#142).
 */
import { describe, expect, it } from 'vitest';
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
import type { SecretStore } from '../src/secrets/secretStore.js';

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

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error(`no secret ${r}`); return v; }
  async delete(r: string) { this.map.delete(r); }
}

describe('data sources travel with an export (lifecycle #1) and a failed import leaves no volume (lifecycle #5)', () => {
  const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;
  async function installation(owner = 'o', hostKind = 'local') {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: owner, kind: hostKind as never, provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'sk-test');
    const deps = { store, secrets, provider, channel: channelStub, sleep: async () => {} };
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

  it('a repo comes back with its key as a fresh secret; a folder only where the same path is here', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aud-ds-'));
    try {
      const src = await installation();
      await source(src, dir);
      const { data } = await exportAgent(src.deps, 'a1');
      const dst = await installation('importer');
      const logged: Array<[string, Record<string, unknown>]> = [];
      const agent = await importAgent({ ...dst.deps, log: (e, d) => logged.push([e, d]) }, data, { ownerId: 'importer' });
      const ds = dst.store.listDataSources(agent.id);
      const git = ds.find((d) => d.kind === 'git')!;
      expect(git).toMatchObject({ access: 'rw', mountName: 'recipes', repoUrl: 'git@github.com:example-owner/recipes.git', pubKey: 'ssh-ed25519 AAAA-made-up test' });
      expect(git.secretRef).toBe(`data-source/${git.id}`);
      expect(await dst.secrets.get(git.secretRef!)).toBe('MADE-UP-PRIVATE-KEY-FOR-THE-TEST');
      expect(ds.filter((d) => d.kind === 'folder').map((d) => d.hostPath)).toEqual([dir]);
      const skipped = logged.find(([e]) => e === 'import.folders_not_here');
      expect(skipped?.[1]).toMatchObject({ folders: ['/no/such/folder/on/this/machine'] });
      // The spec the destination built mounts the folder that is here (the repo is cloned by the sync after the seed).
      expect(dst.provider.lastSpec?.hostMounts?.map((m) => m.target)).toEqual(['/data/notes']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('on a runner nothing of this machine\'s folders is mounted, and the repo still comes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aud-ds2-'));
    try {
      const src = await installation();
      await source(src, dir);
      const { data } = await exportAgent(src.deps, 'a1');
      const dst = await installation('importer', 'cloud');
      const agent = await importAgent(dst.deps, data, { ownerId: 'importer' });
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
      await expect(importAgent(dst.deps, data, { ownerId: 'importer' })).rejects.toThrow(/seed failed/);
      const tomb = dst.store.listAllActiveAgents();
      expect(tomb).toHaveLength(0);
      expect(destroyed.some(([ref, purge]) => ref.startsWith('mock://') && purge)).toBe(true);
      // Nothing of the import's rows or secrets stays behind.
      expect([...dst.secrets.map.keys()].filter((k) => k.startsWith('data-source/'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
