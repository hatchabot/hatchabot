import { provisionRunning } from './helpers/provisionRunning.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import { buildRuntimeSpec } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { scrubRemovedDataSources, syncGitDataSources } from '../src/orchestrator/apps/gitDataSources.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { createDataSources } from '../src/orchestrator/apps/dataSources.js';
import { routesWorld } from './helpers/routesWorld.js';

/**
 * Adding/removing data sources (Slice A: folders, ro/rw). Host-folder mounts are
 * the machine owner's privilege and pass the sharePathProblem blocklist.
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };
const tmps: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ds-')); tmps.push(d); return d; };
afterEach(() => { while (tmps.length) rmSync(tmps.pop()!, { recursive: true, force: true }); });

async function world(hostOwner = OWNER) {
  const { store, secrets, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: hostOwner, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
  return { store, secrets, f };
}

const addSource = (f: any, body: unknown) =>
  f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as, payload: body });

describe('POST /v1/agents/:id/data-sources', () => {
  it('refuses a folder path ending in a dot segment instead of mounting /data or its parent (HB-0707)', async () => {
    const { store, f } = await world();
    const dir = tmp();
    for (const suffix of ['/.', '/..']) {
      const res = await addSource(f, { kind: 'folder', access: 'ro', path: `${dir}${suffix}` });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect(store.listDataSources('a1')).toEqual([]);
  });

  it('a malformed folder name saved by an older import is refused before the runtime is built (HB-0707)', async () => {
    const { store, secrets } = await world();
    await secrets.put('ai/p1', 'made-up-ai-key');
    store.setAgentWebOnly('a1', true);
    store.insertDataSource({ id: 'unsafe', agentId: 'a1', kind: 'folder', access: 'rw', mountName: '../etc', hostPath: tmp(), createdAt: 'now' });
    const provider = new MockProvider();
    await expect(buildRuntimeSpec({ store, secrets, provider, channel: { kind: 'telegram' } } as never, 'a1')).rejects.toThrow(/one plain folder name/);
    expect(provider.lastSpec).toBeUndefined();
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('adds a read-only folder and reflects it in dataSources + summary', async () => {
    const { store, f } = await world();
    const dir = tmp();
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: dir });
    expect(res.statusCode).toBe(200);
    const sources = store.listDataSources('a1');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ kind: 'folder', access: 'ro', hostPath: dir });
    expect(res.json().dataSummary).toMatch(/reads 1 folder/);
  });

  it('adds a writable folder (readonly false in the source, "writable" in the summary)', async () => {
    const { store, f } = await world();
    const res = await addSource(f, { kind: 'folder', access: 'rw', path: tmp() });
    expect(res.statusCode).toBe(200);
    expect(store.listDataSources('a1')[0]!.access).toBe('rw');
    expect(res.json().dataSummary).toMatch(/1 writable folder/);
  });

  it('refuses a blocklisted path', async () => {
    const { store, f } = await world();
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: '/etc' });
    expect(res.statusCode).toBe(400);
    expect(store.listDataSources('a1')).toHaveLength(0);
  });

  it('refuses a non-existent path', async () => {
    const { f } = await world();
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: '/no/such/dir/here' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/No such folder/);
  });

  it('refuses a second source at the same /data/<name>', async () => {
    const { f } = await world();
    const a = mkdtempSync(join(tmpdir(), 'dup-')); tmps.push(a);
    await addSource(f, { kind: 'folder', access: 'ro', path: a });
    // A different dir whose basename collides would map to the same mount.
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: a });
    expect(res.statusCode).toBe(409);
  });

  it('atHostPath: stores mount-at-host-path and keeps distinct paths that share a basename', async () => {
    const { store, f } = await world();
    const p1 = tmp(); mkdirSync(join(p1, 'docs'));
    const p2 = tmp(); mkdirSync(join(p2, 'docs'));
    // Same basename "docs" — would clash at /data/docs, but host-path mounts key
    // off the full path, so both are accepted.
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(p1, 'docs'), atHostPath: true })).statusCode).toBe(200);
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(p2, 'docs'), atHostPath: true })).statusCode).toBe(200);
    const sources = store.listDataSources('a1');
    expect(sources).toHaveLength(2);
    expect(sources.every((s) => s.mountAtHostPath === true)).toBe(true);
    expect(sources[0]!.hostPath).toBe(join(p1, 'docs'));
  });

  it('a name longer than a template or copy carries: a /data folder or repo is refused, a host-path label cut short (HB-0320)', async () => {
    const { store, f } = await world();
    const root = tmp();
    mkdirSync(join(root, 'f'.repeat(129)));
    mkdirSync(join(root, 'g'.repeat(128)));
    const long = await addSource(f, { kind: 'folder', access: 'ro', path: join(root, 'f'.repeat(129)) });
    expect(long.statusCode).toBe(400);
    expect(long.json().error).toMatch(/over 128 characters/);
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(root, 'g'.repeat(128)) })).statusCode).toBe(200);
    const repo = await addSource(f, { kind: 'git', access: 'ro', public: true, repoUrl: `https://git.example.org/pantry/${'r'.repeat(129)}` });
    expect(repo.statusCode).toBe(400);
    expect(repo.json().error).toMatch(/over 128 characters/);
    // Two deep folders that share a long path each get a label within the limit, and their own.
    const deep = join(root, 'h'.repeat(70), 'i'.repeat(70));
    mkdirSync(join(deep, 'one'), { recursive: true });
    mkdirSync(join(deep, 'two'), { recursive: true });
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(deep, 'one'), atHostPath: true })).statusCode).toBe(200);
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(deep, 'two'), atHostPath: true })).statusCode).toBe(200);
    const labels = store.listDataSources('a1').filter((d) => d.mountAtHostPath).map((d) => d.mountName);
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
    for (const l of labels) expect(l.length).toBeLessThanOrEqual(128);
  });

  it('atHostPath: refuses sharing the exact same path twice', async () => {
    const { f } = await world();
    const dir = tmp();
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: dir, atHostPath: true })).statusCode).toBe(200);
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: dir, atHostPath: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/already shared/i);
  });

  it('atHostPath: two folders whose paths differ only in separators are both shared, each with its own name (HB-0074)', async () => {
    const { store, f } = await world();
    const root = tmp();
    mkdirSync(join(root, 'recipes', 'family'), { recursive: true });
    mkdirSync(join(root, 'recipes-family'));
    // Both flatten to "…recipes-family": the second was refused as "already shared".
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(root, 'recipes', 'family'), atHostPath: true })).statusCode).toBe(200);
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: join(root, 'recipes-family'), atHostPath: true })).statusCode).toBe(200);
    const names = store.listDataSources('a1').map((d) => d.mountName);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    // The same folder with a trailing slash is still the same folder.
    const again = await addSource(f, { kind: 'folder', access: 'ro', path: `${join(root, 'recipes-family')}/`, atHostPath: true });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/already shared/i);
  });

  it('rejects git for now (Slice B)', async () => {
    const { f } = await world();
    const res = await addSource(f, { kind: 'git', access: 'ro', path: 'x' });
    expect(res.statusCode).toBe(400);
  });

  it('is gated to the machine owner (403 when a non-owner owns the local host)', async () => {
    const { f } = await world('someone-else');
    const res = await addSource(f, { kind: 'folder', access: 'rw', path: tmp() });
    expect(res.statusCode).toBe(403);
  });
});

describe('git data sources (Slice B)', () => {
  it('creates a git source with a generated deploy key and no host access needed', async () => {
    const { store, secrets, f } = await world('someone-else'); // NOT the machine owner
    const res = await addSource(f, { kind: 'git', access: 'rw', repoUrl: 'https://github.com/example-owner/defs' });
    expect(res.statusCode).toBe(200); // git needs no local-host ownership
    const sources = store.listDataSources('a1');
    expect(sources[0]).toMatchObject({ kind: 'git', access: 'rw', mountName: 'defs', repoUrl: 'git@github.com:example-owner/defs.git' });
    // Public key is surfaced; private key is stored in the SecretStore.
    const inList = res.json().dataSources.find((d: any) => d.kind === 'git');
    expect(inList.pubKey).toMatch(/^ssh-ed25519 /);
    expect(secrets.map.has(sources[0]!.secretRef!)).toBe(true);
    expect(res.json().dataSummary).toMatch(/1 git repo/);
  });

  it('rejects an unrecognizable repo url', async () => {
    const { f } = await world();
    const res = await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'not a repo' });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a repo host that starts with a dash (argv-injection shape)', async () => {
    const { store, f } = await world();
    const res = await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@-oProxyCommand.evil:owner/repo.git' });
    expect(res.statusCode).toBe(400);
    expect(store.listDataSources('a1')).toHaveLength(0);
  });

  it('rejects a repo whose name collides with an OpenClaw internal dir', async () => {
    const { store, f } = await world();
    const res = await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@github.com:example-owner/agents.git' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/reserved/);
    expect(store.listDataSources('a1')).toHaveLength(0);
  });

  it('deleting a git source scrubs its private key', async () => {
    const { store, secrets, f } = await world();
    const added = (await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@github.com:example-owner/defs.git' })).json();
    const ref = store.listDataSources('a1')[0]!.secretRef!;
    expect(secrets.map.has(ref)).toBe(true);
    const id = added.dataSources[0].id;
    await f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as });
    expect(store.listDataSources('a1')).toHaveLength(0);
    expect(secrets.map.has(ref)).toBe(false); // portable secret gone
  });
});

describe('a private repo cut off while being added (HB-0853)', () => {
  it('Hatchabot stopped after its deploy key was saved and before its row: the next start deletes the key, and keeps one a row names', async () => {
    const db = new Database(':memory:');
    const first = new Store(db);
    const real = new LocalSecretStore(db, Buffer.alloc(32, 7));
    first.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    first.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    first.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const keys = () => (db.prepare(`SELECT ref FROM secrets WHERE ref LIKE 'data-source/%' ORDER BY ref`).all() as Array<{ ref: string }>).map((r) => r.ref);
    const service = (secrets: SecretStore) => createDataSources({
      store: first, secrets, providerFor: () => new MockProvider(), trace: () => () => {}, agentGone: () => false,
      channel: {} as never, withAgentsMdTurn: (_id, fn) => fn(), syncDocsHeld: async () => {},
    });
    // One added in full.
    expect(await service(real).add(first.getAgent('a1')!, { kind: 'git', access: 'ro', repoUrl: 'git@example.org:example-owner/recipes.git' }, () => true)).toBeUndefined();
    const kept = first.listDataSources('a1')[0]!.secretRef!;
    // Another, and the process ends once its key is written: nothing after that runs.
    const stopsThere: SecretStore = { put: async (r, v) => { await real.put(r, v); await new Promise<void>(() => {}); }, get: (r) => real.get(r), delete: (r) => real.delete(r) };
    void service(stopsThere).add(first.getAgent('a1')!, { kind: 'git', access: 'ro', repoUrl: 'git@example.org:example-owner/chores.git' }, () => true);
    await vi.waitFor(() => expect(keys()).toHaveLength(2));
    const stray = keys().find((k) => k !== kept)!;
    expect(first.listDataSources('a1').map((d) => d.mountName)).toEqual(['recipes']);
    // The next start (src/index.ts): a new Store over the same database, and its sweep before anything is served.
    const next = new Store(db);
    expect(next.sweepOrphanAgentSecrets()).toEqual([stray]);
    expect(keys()).toEqual([kept]);
    expect(next.listDataSources('a1').map((d) => d.secretRef)).toEqual([kept]);
  });
});

describe('public git repos (https, no deploy key)', () => {
  it('stores the https URL with no key and no secret; any agent owner may add one', async () => {
    const { store, secrets, f } = await world('someone-else');
    const res = await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@github.com:hatchabot/hatchabot.git', public: true });
    expect(res.statusCode).toBe(200);
    const src = store.listDataSources('a1')[0]!;
    expect(src).toMatchObject({ kind: 'git', access: 'ro', mountName: 'hatchabot', repoUrl: 'https://github.com/hatchabot/hatchabot.git' });
    expect(src.secretRef ?? null).toBeNull();
    expect(src.pubKey ?? null).toBeNull();
    expect(secrets.map.size).toBe(0);
    expect(res.json().dataSources.find((d: any) => d.kind === 'git').pubKey ?? null).toBeNull();
  });
  it('refuses a writable public repo, and refuses flipping one to writable later', async () => {
    const { f } = await world();
    const rw = await addSource(f, { kind: 'git', access: 'rw', repoUrl: 'https://github.com/hatchabot/hatchabot', public: true });
    expect(rw.statusCode).toBe(400);
    expect(rw.json().error).toMatch(/read-only/);
    const added = (await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'https://github.com/hatchabot/hatchabot', public: true })).json();
    const id = added.dataSources.find((d: any) => d.kind === 'git').id;
    const flip = await f.inject({ method: 'PATCH', url: `/v1/agents/a1/data-sources/${id}`, headers: as, payload: { access: 'rw' } });
    expect(flip.statusCode).toBe(400);
  });
  it('the same URL without public:true still gets a deploy key (unchanged behaviour)', async () => {
    const { store, f } = await world();
    await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'https://github.com/hatchabot/hatchabot' });
    const src = store.listDataSources('a1')[0]!;
    expect(src.repoUrl).toBe('git@github.com:hatchabot/hatchabot.git');
    expect(src.pubKey).toMatch(/^ssh-ed25519 /);
  });
});

describe('legacy sharedPaths vs data sources', () => {
  it('removes only the named legacy folder when two openings saw the same list', async () => {
    const { f, store } = await world();
    store.setAgentSharedPaths('a1', ['/srv/example/one', '/srv/example/two', '/srv/example/three']);
    const remove = (removeSharedPath: string) => f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { removeSharedPath } });
    const removed = await Promise.all([remove('/srv/example/one'), remove('/srv/example/two')]);
    expect(removed.map(r => r.statusCode)).toEqual([200, 200]);
    expect(store.getAgent('a1')?.sharedPaths).toEqual(['/srv/example/three']);
  });

  it('PATCH sharedPaths refuses a folder that would shadow an existing data source', async () => {
    const { f } = await world();
    const dir = tmp();
    await addSource(f, { kind: 'folder', access: 'ro', path: dir });
    // Same dir → same /data/<basename> as the data source above: a silent
    // double-mount, which the route must now reject.
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { sharedPaths: [dir] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/already lives at \/data\//);
  });
});

describe('DELETE /v1/agents/:id/data-sources/:dsId', () => {
  it('removes a source', async () => {
    const { store, f } = await world();
    const added = (await addSource(f, { kind: 'folder', access: 'ro', path: tmp() })).json();
    const id = added.dataSources[0].id;
    const res = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as });
    expect(res.statusCode).toBe(200);
    expect(store.listDataSources('a1')).toHaveLength(0);
  });

  it('404s an unknown id', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/data-sources/nope', headers: as });
    expect(res.statusCode).toBe(404);
  });
});

describe('PATCH /v1/agents/:id/data-sources/:dsId (change access)', () => {
  const patch = (f: any, id: string, body: unknown, owner = OWNER) =>
    f.inject({ method: 'PATCH', url: `/v1/agents/a1/data-sources/${id}`, headers: { 'x-hatchabot-owner': owner }, payload: body });

  it('flips a folder read-only → writable and back, without re-adding it', async () => {
    const { store, f } = await world();
    const added = (await addSource(f, { kind: 'folder', access: 'ro', path: tmp() })).json();
    const id = added.dataSources[0].id;

    expect((await patch(f, id, { access: 'rw' })).statusCode).toBe(200);
    expect(store.getDataSource('a1', id)!.access).toBe('rw');
    // ...and back, so it's a real toggle, not a one-way upgrade.
    expect((await patch(f, id, { access: 'ro' })).statusCode).toBe(200);
    expect(store.getDataSource('a1', id)!.access).toBe('ro');
  });

  it('flips a git source, keeping its clone and deploy key intact', async () => {
    const { store, secrets, f } = await world();
    const added = (await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@github.com:me/notes.git' })).json();
    const src = added.dataSources[0];
    const keyBefore = await secrets.get(store.getDataSource('a1', src.id)!.secretRef!);

    expect((await patch(f, src.id, { access: 'rw' })).statusCode).toBe(200);
    const after = store.getDataSource('a1', src.id)!;
    expect(after.access).toBe('rw');
    // The whole point of PATCH over remove+re-add: same repo row, same key, so
    // nothing has to be re-pasted on GitHub and nothing is re-cloned.
    expect(after.mountName).toBe(src.mountName);
    expect(after.pubKey).toBe(src.pubKey);
    expect(await secrets.get(after.secretRef!)).toBe(keyBefore);
  });

  it('only the machine owner may grant write to a HOST FOLDER', async () => {
    // Agent owner is not the machine owner here.
    const { store, f } = await world('someone-else');
    store.insertDataSource({
      id: 'ds1', agentId: 'a1', kind: 'folder', access: 'ro', mountName: 'notes',
      hostPath: '/home/me/notes', createdAt: 'now',
    });
    expect((await patch(f, 'ds1', { access: 'rw' })).statusCode).toBe(403);
    expect(store.getDataSource('a1', 'ds1')!.access).toBe('ro');
    // Going back to read-only is always allowed — it only ever removes access.
    store.setDataSourceAccess('a1', 'ds1', 'rw');
    expect((await patch(f, 'ds1', { access: 'ro' })).statusCode).toBe(200);
  });

  it('rejects a bad access value, an unknown id, and another owner', async () => {
    const { f } = await world();
    const added = (await addSource(f, { kind: 'folder', access: 'ro', path: tmp() })).json();
    const id = added.dataSources[0].id;
    expect((await patch(f, id, { access: 'sideways' })).statusCode).toBe(400);
    expect((await patch(f, 'nope', { access: 'rw' })).statusCode).toBe(404);
    expect((await patch(f, id, { access: 'rw' }, 'other-user')).statusCode).toBe(404);
  });
});

describe('a removed repo source whose key could not be scrubbed is retried (A054)', () => {
  async function live() {
    const w = await world();
    const { provider, f, register } = testWorld({ store: w.store, secrets: w.secrets });
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    const added = (await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'git@example.org:example-owner/recipes.git' })).json();
    const src = w.store.listDataSources('a1')[0]!;
    return { ...w, f, provider, runtimeRef, id: added.dataSources[0].id as string, ref: src.secretRef! };
  }
  const del = (f: any, id: string) => f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as });

  it('a failed scrub on the volume stays recorded, the answer says so, and the next start or rebuild finishes it', async () => {
    const w = await live();
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'container is restarting' });
    const res = await del(w.f, w.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().removedKey).toEqual({ repo: 'git@example.org:example-owner/recipes.git', scrubbed: false });
    expect(w.secrets.map.has(w.ref)).toBe(false);
    expect(w.store.dataSourceRemovals('a1')).toMatchObject([{ id: w.id, mountName: 'recipes', secretRef: null }]);
    // What provisioning and a start or wake run:
    w.provider.execResponses.delete('sh');
    const mark = w.provider.execLog.length;
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(true);
    expect(w.provider.execLog.slice(mark).some((c) => c[0] === 'sh' && c[1]!.includes('rm -f /home/node/.openclaw/.ssh/recipes_deploy'))).toBe(true);
    expect(w.store.dataSourceRemovals('a1')).toEqual([]);
  });

  it('a secret store that fails the delete keeps the key ref for the retry', async () => {
    const w = await live();
    const realDelete = w.secrets.delete.bind(w.secrets);
    w.secrets.delete = async () => { throw new Error('database is locked'); };
    expect((await del(w.f, w.id)).json().removedKey.scrubbed).toBe(false);
    expect(w.secrets.map.has(w.ref)).toBe(true);
    expect(w.store.dataSourceRemovals('a1')).toMatchObject([{ secretRef: w.ref, mountName: null }]);
    w.secrets.delete = realDelete;
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(true);
    expect(w.secrets.map.has(w.ref)).toBe(false);
  });

  it('a source added again under the same name keeps its new key: the retry leaves a key that is the new one', async () => {
    const w = await live();
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'busy' });
    await del(w.f, w.id);
    w.provider.execResponses.delete('sh');
    await addSource(w.f, { kind: 'git', access: 'ro', repoUrl: 'git@example.org:example-owner/recipes.git' });
    const again = w.store.listDataSources('a1')[0]!;
    const sha = createHash('sha256').update(await w.secrets.get(again.secretRef!), 'utf8').digest('hex');
    const mark = w.provider.execLog.length;
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(true);
    // The volume is asked: a key file that is the new key is left before anything is removed.
    const script = w.provider.execLog.slice(mark).map((c) => String(c[1] ?? '')).find((s) => s.includes('recipes_deploy'))!;
    expect(script.split('\n')[0]).toContain(sha);
    expect(script.split('\n')[0]).toContain('exit 0');
    expect(w.secrets.map.has(again.secretRef!)).toBe(true);
  });

  it('a source added again whose sync has not run: the old key\'s removal stays owed until the volume answers (HB-0963)', async () => {
    const w = await live();
    // Its removal is left owed (the runtime could not be reached).
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'busy' });
    await del(w.f, w.id);
    expect(w.store.dataSourceRemovals('a1')).toMatchObject([{ id: w.id, mountName: 'recipes' }]);
    // Another private repo under the same name, its key never synced; the runtime still away.
    await addSource(w.f, { kind: 'git', access: 'ro', repoUrl: 'git@example.org:another-owner/recipes.git' });
    const mark = w.provider.execLog.length;
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(false);
    expect(w.provider.execLog.slice(mark).some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('rm -f /home/node/.openclaw/.ssh/recipes_deploy'))).toBe(true);
    expect(w.store.dataSourceRemovals('a1')).toMatchObject([{ id: w.id, mountName: 'recipes' }]);
    // No runtime to ask: still owed.
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', null, false)).toBe(false);
    // The volume answers: the old key is taken off and the removal settled.
    w.provider.execResponses.delete('sh');
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(true);
    expect(w.store.dataSourceRemovals('a1')).toEqual([]);
  });

  it('a sync that had read the key before the removal never writes it back (HB-0274)', async () => {
    const w = await live();
    const key = await w.secrets.get(w.ref);
    let entered!: () => void, release!: () => void;
    const inRead = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const get = w.secrets.get.bind(w.secrets);
    w.secrets.get = async (r: string) => { const v = await get(r); if (r === w.ref) { entered(); await gate; } return v; };
    const mark = w.provider.execLog.length;
    const sync = syncGitDataSources({ store: w.store, secrets: w.secrets, provider: w.provider } as any, 'a1', w.runtimeRef, () => {});
    await inRead;
    const removed = del(w.f, w.id);
    release();
    expect((await removed).json().removedKey.scrubbed).toBe(true);
    await sync;
    const scripts = w.provider.execLog.slice(mark).filter((c) => c[0] === 'sh').map((c) => String(c[1]));
    expect(scripts.some((s) => s.includes(Buffer.from(key, 'utf8').toString('base64')))).toBe(false);
    expect(scripts.some((s) => s.includes('rm -f /home/node/.openclaw/.ssh/recipes_deploy'))).toBe(true);
    expect(w.store.dataSourceRemovals('a1')).toEqual([]);
  });

  it('a removal waits for a sync already writing the key, and scrubs after it (HB-0274)', async () => {
    const w = await live();
    let writing!: () => void, finish!: () => void;
    const inWrite = new Promise<void>((r) => { writing = r; });
    const done = new Promise<void>((r) => { finish = r; });
    const order: string[] = [];
    const execShell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (ref: string, script: string, opts?: any) => {
      if (opts?.secret) { writing(); await done; order.push('sync'); } else if (script.includes('recipes_deploy')) order.push('scrub');
      return execShell(ref, script, opts);
    };
    const sync = syncGitDataSources({ store: w.store, secrets: w.secrets, provider: w.provider } as any, 'a1', w.runtimeRef, () => {});
    await inWrite;
    const removed = del(w.f, w.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]); // the scrub has not run under the write
    finish();
    expect((await removed).json().removedKey.scrubbed).toBe(true);
    await sync;
    expect(order).toEqual(['sync', 'scrub']);
  });

  it('on a stopped agent the scrub runs on its volume', async () => {
    const w = await live();
    w.store.setAgentState('a1', 'STOPPED');
    const res = await del(w.f, w.id);
    expect(res.json().removedKey.scrubbed).toBe(true);
    expect(w.provider.execLog.some((c) => c[0] === 'sh-volume' && c[1]!.includes('recipes_deploy'))).toBe(true);
  });
});

describe('removing a repo takes its clone off the agent too (HB-0002)', () => {
  async function live(repoUrl: string, pub = false) {
    const w = await world();
    const { provider, f, register } = testWorld({ store: w.store, secrets: w.secrets });
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    const added = (await addSource(f, { kind: 'git', access: 'ro', repoUrl, ...(pub ? { public: true } : {}) })).json();
    return { ...w, f, provider, runtimeRef, id: added.dataSources[0].id as string };
  }
  const del = (f: any, id: string) => f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as });
  const removals = (p: MockProvider, mark: number) => p.execLog.slice(mark).filter((c) => c[0] === 'sh' && String(c[1]).includes('_deploy')).map((c) => String(c[1]));

  it('a public repo (no key): its clone is deleted, and the answer says the repo went', async () => {
    const w = await live('https://github.com/example-owner/recipes.git', true);
    const mark = w.provider.execLog.length;
    const res = await del(w.f, w.id);
    expect(res.json().removedRepo).toEqual({ repo: 'https://github.com/example-owner/recipes.git', scrubbed: true });
    expect(res.json().removedKey).toBeUndefined();
    const [script] = removals(w.provider, mark);
    expect(script).toContain('rm -rf /home/node/.openclaw/recipes');
    expect(w.store.dataSourceRemovals('a1')).toEqual([]);
  });

  it('a deploy-key repo: the key, its .pub and the clone, in one script', async () => {
    const w = await live('git@example.org:example-owner/recipes.git');
    const mark = w.provider.execLog.length;
    const res = await del(w.f, w.id);
    expect(res.json().removedKey.scrubbed).toBe(true);
    const [script] = removals(w.provider, mark);
    expect(script).toContain('rm -f /home/node/.openclaw/.ssh/recipes_deploy /home/node/.openclaw/.ssh/recipes_deploy.pub /home/node/.openclaw/.ssh/recipes_deploy-cert.pub');
    expect(script).toContain("'git@example.org:example-owner/recipes.git'");
    expect(script).toContain('rm -rf /home/node/.openclaw/recipes');
  });

  it('a public repo added again under the name keeps the folder; a failed removal waits with its address', async () => {
    const w = await live('git@example.org:example-owner/recipes.git');
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'busy' });
    await del(w.f, w.id);
    expect(w.store.dataSourceRemovals('a1')).toMatchObject([{ id: w.id, mountName: 'recipes', repoUrl: 'git@example.org:example-owner/recipes.git' }]);
    w.provider.execResponses.delete('sh');
    await addSource(w.f, { kind: 'git', access: 'ro', repoUrl: 'https://github.com/example-owner/recipes.git', public: true });
    const mark = w.provider.execLog.length;
    expect(await scrubRemovedDataSources({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.runtimeRef, true)).toBe(true);
    const [script] = removals(w.provider, mark);
    expect(script).toContain('rm -f /home/node/.openclaw/.ssh/recipes_deploy');
    expect(script).not.toContain('rm -rf');
  });
});

describe('a public repo added to a running agent (audit #096)', () => {
  it("holds the agent while its clone and AGENTS.md sync run: a save meanwhile is refused, not written over", async () => {
    const w = await world();
    const { provider, f, register } = testWorld({ store: w.store, secrets: w.secrets });
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    w.store.setAgentWebOnly('a1', true);
    let text = '# Playbook\nOriginal instructions.\n';
    const changed = '# Playbook\nNew instructions saved by the owner.\n';
    // The sync pauses once it has read AGENTS.md (it asks the runtime's version next).
    let enter!: () => void, release!: () => void, synced!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const done = new Promise<void>((r) => { synced = r; });
    const info = provider.info.bind(provider);
    provider.info = async (ref) => { enter(); await gate; return info(ref); };
    provider.execShell = async (_ref, script) => {
      const write = /echo "([^"]*)" \| base64 -d >&3; ours "\$T"; mv -fT -- \S+ "([^"]*)"/.exec(script);
      if (write && write[2]!.endsWith('AGENTS.md')) {
        text = Buffer.from(write[1]!, 'base64').toString('utf8');
        if (text.includes('## Data sources')) synced();
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: script.includes('/agent/AGENTS.md') ? text : '', stderr: '' };
    };
    const save = () => f.inject({ method: 'PUT', url: '/v1/agents/a1/files/AGENTS.md', headers: as, payload: { content: changed } });
    expect((await addSource(f, { kind: 'git', access: 'ro', repoUrl: 'https://example.org/example-owner/notes.git', public: true })).statusCode).toBe(200);
    await entered;
    const meanwhile = await save();
    expect(meanwhile.statusCode).toBe(409);
    expect(meanwhile.json().error).toMatch(/Another operation/);
    release();
    await done;
    expect(text).toContain('Original instructions.');
    // Once it is over, the save goes through and stays.
    for (let i = 0; i < 50 && isBusy('a1'); i++) await new Promise((r) => setTimeout(r, 5));
    expect((await save()).statusCode).toBe(200);
    expect(text).toBe(changed);
  });
});

describe('HB-0053: a folder shared at its own path cannot land on the agent\'s system paths', () => {
  it('refuses /usr/share at its host path, and takes it at /data', async () => {
    const { f } = await world();
    const res = await addSource(f, { kind: 'folder', access: 'ro', path: '/usr/share', atHostPath: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/would cover \/usr/);
    expect((await addSource(f, { kind: 'folder', access: 'ro', path: '/usr/share' })).statusCode).toBe(200);
  });
});

describe('a public repo added to a running agent syncs only itself (HB-1126)', () => {
  it('each add clones the repo it added; the repos already there are not refreshed again', async () => {
    const w = await world();
    const { provider, f, register } = testWorld({ store: w.store, secrets: w.secrets });
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    const names = ['recipes', 'notes', 'garden'];
    for (const n of names) {
      expect((await addSource(f, { kind: 'git', access: 'ro', repoUrl: `https://example.org/example-owner/${n}.git`, public: true })).statusCode).toBe(200);
      for (let i = 0; i < 400 && isBusy('a1'); i++) await new Promise((r) => setTimeout(r, 5));
      expect(isBusy('a1')).toBe(false);
    }
    const synced = provider.execLog
      .filter((c) => c[0] === 'sh' && String(c[1]).includes('remote set-url origin'))
      .map((c) => /git -C '\/home\/node\/\.openclaw\/([\w.-]+)' remote set-url/.exec(String(c[1]))?.[1]);
    expect(synced).toEqual(names);
    // A start or rebuild still syncs every one (its own path, unchanged).
    w.store.setAgentName('a1', "Kitchen's\nassistant");
    const events: string[] = [];
    const mark = provider.execLog.length;
    await syncGitDataSources({ store: w.store, secrets: w.secrets, provider } as any, 'a1', runtimeRef, event => events.push(event));
    expect(events).toEqual(names.map(() => 'datasource.git_synced'));
    expect(provider.execLog.slice(mark).filter((c) => c[0] === 'sh' && String(c[1]).includes('remote set-url origin'))).toHaveLength(3);
  });
});

const H = { 'x-hatchabot-owner': OWNER };

describe('folders are this machine\'s: not for an agent on a runner (lifecycle #2)', () => {
  it('adding a folder to an agent on a runner is refused; moving an agent with folders to a runner is refused', async () => {
    const w = await routesWorld();
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'runner', settings: {}, createdAt: 'now' });
    w.agent('far', { hostId: 'h2' });
    const dir = mkdtempSync(join(tmpdir(), 'aud-'));
    try {
      const r = await w.f.inject({ method: 'POST', url: '/v1/agents/far/data-sources', headers: H, payload: { kind: 'folder', access: 'ro', path: dir } });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toMatch(/runs on another machine/);
      expect(w.store.listDataSources('far')).toHaveLength(0);
      // Here: a folder is fine, but then the agent cannot move to the runner with it.
      w.agent('near', { state: 'STOPPED' });
      const ok = await w.f.inject({ method: 'POST', url: '/v1/agents/near/data-sources', headers: H, payload: { kind: 'folder', access: 'ro', path: dir } });
      expect(ok.statusCode).toBe(200);
      const mv = await w.f.inject({ method: 'POST', url: '/v1/agents/near/move-host', headers: H, payload: { hostId: 'h2' } });
      expect(mv.statusCode).toBe(409);
      expect(mv.json()).toMatchObject({ code: 'folders_stay_here' });
      expect(w.store.getAgent('near')!.hostId).toBe('h1');
      // The Test button on a folder of an agent that IS on a runner (an older install) says it is not mounted.
      const ds = w.store.listDataSources('near')[0]!;
      w.store.insertDataSource({ ...ds, id: 'far-folder', agentId: 'far' });
      const chk = await w.f.inject({ method: 'POST', url: '/v1/agents/far/data-sources/far-folder/check', headers: H });
      expect(chk.json()).toMatchObject({ ok: false, reason: 'remote' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
