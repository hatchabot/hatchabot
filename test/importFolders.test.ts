/**
 * An imported copy's folders wait for its owner (HB-1999). A full copy's
 * manifest is unsigned: one from another household, or passed around, could
 * name a household folder by its usual path, with write access, and the
 * import mounted it wherever the path was here. Now an import mounts none of
 * them, by either route that reaches it (an uploaded copy, POST
 * /v1/agents/import; a move from another Hatchabot, POST /v1/agents/restore),
 * nor a backup restored on the machine it was made on. The folders that pass
 * the add route's checks are listed to the owner with the access the copy
 * asked for (`foldersAsked` in the agent, in the import's answer when it
 * waits, and in the import's outcome, which Activity shows), and each one is
 * added through POST /v1/agents/:id/data-sources and its own checks.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { migrateAgent, resumeMigrate } from '../src/orchestrator/transfer/migrate.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';
import { dirs, tempDir, world, worlds } from './helpers/trackedWorlds.js';
import { quietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';

afterEach(async () => {
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The machine its copy arrives on, the importer's: they own it and its local host. */
async function importer() {
  const w = await makeWorld('importer');
  worlds.push(w);
  return w;
}

/** A running agent of the source's with a folder of this machine it may write in (and any `extra` folders). */
async function sourceWithFolder(src: World, dir: string, extra: Array<{ hostPath: string; access: 'ro' | 'rw' }> = []) {
  const id = await seedRunningAgent(src);
  src.store.insertDataSource({ id: 'd1', agentId: id, kind: 'folder', access: 'rw', mountName: basename(dir), hostPath: dir, createdAt: 'now' });
  for (const [i, f] of extra.entries()) {
    src.store.insertDataSource({ id: `d-extra-${i}`, agentId: id, kind: 'folder', access: f.access, mountName: `extra-${i}`, hostPath: f.hostPath, createdAt: 'now' });
  }
  return id;
}

async function download(src: World, id: string) {
  const copy = await src.f.inject({ method: 'GET', url: `/v1/agents/${id}/backup`, headers: as(src.owner) });
  expect(copy.statusCode, copy.body).toBe(200);
  return copy.rawPayload;
}

/** Nothing of the folder in its data sources, nor in what its container was given. */
function notMounted(w: World, agentId: string, dir: string) {
  expect(w.store.listDataSources(agentId)).toEqual([]);
  expect((w.provider.lastSpec?.hostMounts ?? []).map((m) => m.source)).not.toContain(dir);
}

/** The owner adds it read-only, through the add route; then it is no longer asked for. */
async function addsReadOnly(w: World, agentId: string, dir: string) {
  const added = await w.f.inject({ method: 'POST', url: `/v1/agents/${agentId}/data-sources`, headers: as(w.owner), payload: { kind: 'folder', access: 'ro', path: dir } });
  expect(added.statusCode, added.body).toBe(200);
  expect(w.store.listDataSources(agentId).map((d) => [d.kind, d.hostPath, d.access])).toEqual([['folder', dir, 'ro']]);
  expect(added.json().dataSources).toMatchObject([{ kind: 'folder', hostPath: dir, access: 'ro' }]);
  expect(added.json().foldersAsked).toBeUndefined();
}

/**
 * Move `id` from `from` to the Hatchabot `to`, whose owner is `toOwner`:
 * `from`'s migrateAgent with a peerFetch that answers from `to`'s routes. Its
 * id there, and the move's outcome on `from`.
 */
async function moveTo(from: World, id: string, to: World, toOwner: string, name: string) {
  await from.secrets.put('peer/tok', 'made-up-peer-value');
  const deps = { afterStart: () => {}, store: from.store, operations: quietOperations(from.store), opsDoor: NO_OPS_DOOR, secrets: from.secrets, provider: from.provider, channel: from.channel, sleep: async () => {},
    peerFetch: async (url: string, init?: RequestInit) => {
      const path = new URL(url);
      if (path.pathname.includes('/moves/')) return Response.json({ state: 'unknown' });
      const restore = path.pathname.endsWith('/restore');
      const r = await to.f.inject({ method: 'POST', url: path.pathname + path.search, headers: { ...init?.headers as Record<string, string>, ...as(toOwner) },
        payload: restore ? Buffer.from(init!.body as Uint8Array) : init?.body as string });
      return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
    } };
  const moved = await migrateAgent(deps as never, id, { id: 'peer1', name, url: `http://${name.toLowerCase()}:8080`, secretRef: 'peer/tok' });
  expect(to.store.getAgent(moved.remoteAgentId!)?.state).toBe('RUNNING');
  return { id: moved.remoteAgentId!, outcome: from.store.getOperation(moved.operation!)?.outcome ?? '' };
}

/**
 * What a Hatchabot from before HB-1999 (v2.210.0 and older) would mount from a
 * copy: every folder data source whose path is there, with the access it
 * names (its importAgentInner). Its manifest schema is a plain z.object, which
 * drops a key it does not know, such as `agent.foldersAsked`.
 */
function olderReleaseMounts(manifest: { agent: { dataSources?: Array<{ kind: string; hostPath?: string; access: string }> } }) {
  return (manifest.agent.dataSources ?? []).filter((d) => d.kind === 'folder' && d.hostPath && existsSync(d.hostPath)).map((d) => [d.hostPath, d.access]);
}

/** What the owner's view of an agent lists as asked for. */
async function asked(w: World, owner: string, agentId: string) {
  return (await w.f.inject({ url: `/v1/agents/${agentId}`, headers: as(owner) })).json().foldersAsked;
}

describe('HB-1999: an imported copy mounts a folder only once its owner adds it', () => {
  it('an uploaded copy whose import waits: nothing mounted, the folder that is here listed with the access asked, one that is not left out, and it is added read-only', async () => {
    const dir = tempDir('hb-import-folder-');
    const src = await world();
    const id = await sourceWithFolder(src, dir, [{ hostPath: '/no/such/folder/on/this/machine', access: 'ro' }]);
    const copy = await download(src, id);
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    notMounted(dst, agentId, dir);
    // In its answer, as asked, and only the folder this machine has.
    expect(res.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    // Its owner's view lists it too (the Data tab).
    const view = await dst.f.inject({ url: `/v1/agents/${agentId}`, headers: as('importer') });
    expect(view.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    await addsReadOnly(dst, agentId, dir);
    // Read-only, as added: its next build mounts it so.
    expect(dst.store.listDataSources(agentId)[0]!.access).toBe('ro');
  });

  it('an uploaded copy that goes on in the background: its outcome, Activity\'s row of it and the agent\'s timeline name the folder and the access asked', async () => {
    const dir = tempDir('hb-import-folder-bg-');
    const src = await world();
    const id = await sourceWithFolder(src, dir);
    const copy = await download(src, id);
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: copy });
    expect([201, 202], res.body).toContain(res.statusCode);
    const opId = (res.json().operation?.id ?? res.json().operation) as string;
    const op = await until('the import to end', async () => {
      const r = (await dst.f.inject({ url: `/v1/operations/${opId}`, headers: as('importer') })).json();
      return r.status === 'succeeded' || r.status === 'failed' || r.status === 'rolled_back' ? r : undefined;
    });
    expect(op.status, op.outcome).toBe('succeeded');
    expect(op.outcome).toContain(`${dir} (read and write)`);
    expect(op.outcome).toMatch(/given to it only once you add it/);
    const agentId = op.agentId as string;
    notMounted(dst, agentId, dir);
    // Activity: the import's row opens to its steps, its outcome last.
    const feed = (await dst.f.inject({ url: '/v1/events?limit=20', headers: as('importer') })).json() as Array<{ op?: { id: string; steps?: Array<{ event: string; label: string }> } }>;
    const row = feed.find((e) => e.op?.id === opId);
    expect(row?.op?.steps?.find((s) => s.event === 'op.done')?.label).toContain(`${dir} (read and write)`);
    // The agent's own timeline (its Setup log): one line for the folder.
    const timeline = (await dst.f.inject({ url: `/v1/events?agentId=${agentId}&limit=80`, headers: as('importer') })).json() as Array<{ event: string; detail?: Record<string, unknown> }>;
    expect(timeline.filter((e) => e.event === 'import.folder_to_confirm').map((e) => e.detail)).toEqual([{ agentId, path: dir, access: 'rw' }]);
    await addsReadOnly(dst, agentId, dir);
  });

  it('a move from another Hatchabot (the restore route): nothing mounted on the machine it lands on, the folder listed, and it is added read-only', async () => {
    const dir = tempDir('hb-move-folder-');
    const src = await world();
    const id = await sourceWithFolder(src, dir);
    await src.secrets.put('peer/tok', 'made-up-peer-value');
    const dst = await importer();
    const deps = { afterStart: () => {}, store: src.store, operations: quietOperations(src.store), opsDoor: NO_OPS_DOOR, secrets: src.secrets, provider: src.provider, channel: src.channel, sleep: async () => {},
      // The other Hatchabot is the importer's world: its preflight (which checks the folder is there) and its restore route.
      peerFetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url);
        if (path.pathname.includes('/moves/')) return Response.json({ state: 'unknown' });
        const restore = path.pathname.endsWith('/restore');
        const r = await dst.f.inject({ method: 'POST', url: path.pathname + path.search, headers: { ...init?.headers as Record<string, string>, ...as('importer') },
          payload: restore ? Buffer.from(init!.body as Uint8Array) : init?.body as string });
        return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
      } };
    const moved = await migrateAgent(deps as never, id, { id: 'peer1', name: 'Desktop', url: 'http://desktop:8080', secretRef: 'peer/tok' });
    const agentId = moved.remoteAgentId!;
    expect(dst.store.getAgent(agentId)?.state).toBe('RUNNING');
    notMounted(dst, agentId, dir);
    expect((await dst.f.inject({ url: `/v1/agents/${agentId}`, headers: as('importer') })).json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    await addsReadOnly(dst, agentId, dir);
  });

  it('a backup restored on the machine it was made on: its folder is listed, not mounted, and one add gives it back', async () => {
    const dir = tempDir('hb-restore-folder-');
    const w = await world();
    const id = await sourceWithFolder(w, dir);
    const copy = await download(w, id);
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() })).statusCode).toBe(200);
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    notMounted(w, agentId, dir);
    expect(res.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    await addsReadOnly(w, agentId, dir);
  });
});

describe('HB-1999 review: the folders asked for travel on, and the list offers only what Add takes', () => {
  it('a folder at its own path: listed so, and added so it keeps that path', async () => {
    const dir = tempDir('hb-import-own-path-');
    const src = await world();
    const id = await seedRunningAgent(src);
    src.store.insertDataSource({ id: 'd1', agentId: id, kind: 'folder', access: 'ro', mountName: 'own', hostPath: dir, mountAtHostPath: true, createdAt: 'now' });
    const copy = await download(src, id);
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    notMounted(dst, agentId, dir);
    expect(res.json().foldersAsked).toEqual([{ path: dir, access: 'ro', atHostPath: true }]);
    expect(await asked(dst, 'importer', agentId)).toEqual([{ path: dir, access: 'ro', atHostPath: true }]);
    const added = await dst.f.inject({ method: 'POST', url: `/v1/agents/${agentId}/data-sources`, headers: as('importer'), payload: { kind: 'folder', access: 'ro', path: dir, atHostPath: true } });
    expect(added.statusCode, added.body).toBe(200);
    expect(dst.store.listDataSources(agentId).map((d) => [d.hostPath, d.mountAtHostPath])).toEqual([[dir, true]]);
    expect(added.json().foldersAsked).toBeUndefined();
  });

  it('moved on before the folder is added (A to B to C, back to A, then a Download restored): each machine lists it again', async () => {
    const dir = tempDir('hb-move-chain-');
    const a = await world();
    const first = await sourceWithFolder(a, dir);
    const b = await importer();
    const c = await makeWorld('third-owner');
    worlds.push(c);
    const onB = await moveTo(a, first, b, 'importer', 'Desktop');
    expect(await asked(b, 'importer', onB.id)).toEqual([{ path: dir, access: 'rw' }]);
    const onC = await moveTo(b, onB.id, c, 'third-owner', 'Laptop');
    expect(await asked(c, 'third-owner', onC.id)).toEqual([{ path: dir, access: 'rw' }]);
    // Back where it began: the moved copy left there is deleted first, as an owner would.
    expect((await a.f.inject({ method: 'DELETE', url: `/v1/agents/${first}`, headers: as() })).statusCode).toBe(200);
    const home = await moveTo(c, onC.id, a, OWNER, 'Home');
    expect(await asked(a, OWNER, home.id)).toEqual([{ path: dir, access: 'rw' }]);
    // A Download of it, restored on the same machine.
    const copy = await download(a, home.id);
    const manifest = JSON.parse(gunzipSync(copy).toString('utf8'));
    expect(manifest.agent.foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    expect(olderReleaseMounts(manifest)).toEqual([]);
    expect((await a.f.inject({ method: 'DELETE', url: `/v1/agents/${home.id}`, headers: as() })).statusCode).toBe(200);
    const res = await a.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    notMounted(a, res.json().id, dir);
  });

  it('a folder asked for, added and taken away again, is carried in a field of its own that an older release does not read, never as a folder it would mount (release review of HB-1999)', async () => {
    const dir = tempDir('hb-export-asked-');
    const src = await world();
    const id = await sourceWithFolder(src, dir);
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: await download(src, id) });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    await addsReadOnly(dst, agentId, dir);
    const dsId = dst.store.listDataSources(agentId)[0]!.id;
    expect((await dst.f.inject({ method: 'DELETE', url: `/v1/agents/${agentId}/data-sources/${dsId}`, headers: as('importer') })).statusCode).toBe(200);
    expect(await asked(dst, 'importer', agentId)).toEqual([{ path: dir, access: 'rw' }]);
    const copy = await download(dst, agentId);
    const manifest = JSON.parse(gunzipSync(copy).toString('utf8'));
    // Not among its data sources, which every release mounts where the path is there; in a field of its own.
    expect(manifest.agent.dataSources ?? []).toEqual([]);
    expect(olderReleaseMounts(manifest)).toEqual([]);
    expect(manifest.agent.foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    // This release reads the field back: imported here, the folder is asked for again, and mounted by nothing.
    const again = await importer();
    const back = await again.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(back.statusCode, back.body).toBe(201);
    expect(back.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }]);
    notMounted(again, back.json().id, dir);
  });

  it('a move says on the machine it left how many folders wait on the other one, and which are not there, which no longer stop it', async () => {
    const dir = tempDir('hb-move-outcome-');
    const src = await world();
    const id = await sourceWithFolder(src, dir, [{ hostPath: '/no/such/folder/on/desktop', access: 'ro' }]);
    const dst = await importer();
    const moved = await moveTo(src, id, dst, 'importer', 'Desktop');
    expect(moved.outcome).toContain('Moved to Desktop.');
    expect(moved.outcome).toContain('1 of its folders waits on Desktop: add it on its Data tab there.');
    expect(moved.outcome).toContain('1 is not on Desktop (/no/such/folder/on/desktop).');
    expect(await asked(dst, 'importer', moved.id)).toEqual([{ path: dir, access: 'rw' }]);
  });

  it('a move whose answer was lost, found to have arrived when asked again: its outcome says the same of its folders', async () => {
    const dir = tempDir('hb-move-resume-');
    const src = await world();
    const id = await sourceWithFolder(src, dir, [{ hostPath: '/no/such/folder/on/desktop', access: 'ro' }]);
    const dst = await importer();
    await src.secrets.put('peer/tok', 'made-up-peer-value');
    const peer = { id: 'peer1', name: 'Desktop', url: 'http://desktop:8080', secretRef: 'peer/tok' };
    let online = false;
    const deps = { afterStart: () => {}, store: src.store, operations: quietOperations(src.store), opsDoor: NO_OPS_DOOR, secrets: src.secrets, provider: src.provider, channel: src.channel, sleep: async () => {},
      peerFetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url);
        const ask = (payload?: string | Buffer) => dst.f.inject({ method: (init?.method ?? 'GET') as 'GET' | 'POST', url: path.pathname + path.search,
          headers: { ...Object.fromEntries(new Headers(init?.headers)), ...as('importer') }, ...(payload !== undefined ? { payload } : {}) });
        if (path.pathname.endsWith('/preflight')) { const r = await ask(init!.body as string); return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } }); }
        // The copy arrives, and its answer is lost on the way back.
        if (path.pathname.endsWith('/restore')) { await ask(Buffer.from(init!.body as Uint8Array)); return new Response(null, { status: 504 }); }
        if (!online) return path.pathname.includes('/moves/') ? Response.json({ state: 'unknown' }) : new Response(null, { status: 503 });
        const r = await ask();
        return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
      } };
    await expect(migrateAgent(deps as never, id, peer)).rejects.toThrow(/couldn't confirm/);
    const op = src.store.listOperations([id])[0]!;
    expect(op.status).toBe('held');
    online = true;
    src.store.insertPeer({ ...peer, ownerId: OWNER, createdAt: 'now' });
    await resumeMigrate(deps as never, op.id, 1);
    const outcome = src.store.getOperation(op.id)?.outcome ?? '';
    expect(src.store.getOperation(op.id)?.status, outcome).toBe('succeeded');
    expect(outcome).toContain('1 of its folders waits on Desktop: add it on its Data tab there.');
    expect(outcome).toContain('1 is not on Desktop (/no/such/folder/on/desktop).');
  });

  it('the list offers nothing once the agent runs on a runner, and drops a folder that is gone', async () => {
    const dir = tempDir('hb-import-gone-');
    const kept = tempDir('hb-import-kept-');
    const src = await world();
    const id = await sourceWithFolder(src, dir, [{ hostPath: kept, access: 'ro' }]);
    const copy = await download(src, id);
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: copy });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    expect(res.json().foldersAsked).toEqual([{ path: dir, access: 'rw' }, { path: kept, access: 'ro' }]);
    rmSync(dir, { recursive: true, force: true });
    expect(await asked(dst, 'importer', agentId)).toEqual([{ path: kept, access: 'ro' }]);
    dst.store.insertHost({ id: 'h-runner', ownerId: 'importer', kind: 'cloud', provider: 'mock', name: 'garage runner', settings: {}, createdAt: 'now' });
    dst.store.setAgentHost(agentId, 'h-runner');
    expect(await asked(dst, 'importer', agentId)).toBeUndefined();
  });

  it('a copy is judged by the name the add route would give the folder, not the name the copy wrote, and its legacy folders are listed read-only', async () => {
    const good = tempDir('hb-import-label-');
    const legacy = tempDir('hb-import-legacy-');
    const long = join(tempDir('hb-import-long-'), 'x'.repeat(129));
    mkdirSync(long);
    const src = await world();
    const id = await seedRunningAgent(src);
    const copy = await download(src, id);
    const manifest = JSON.parse(gunzipSync(copy).toString('utf8'));
    manifest.agent.dataSources = [
      { kind: 'folder', access: 'rw', mountName: '../etc', hostPath: good },
      { kind: 'folder', access: 'ro', mountName: 'short', hostPath: long },
    ];
    manifest.agent.sharedPaths = [legacy, '/no/such/legacy/folder'];
    const dst = await importer();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as('importer'), 'content-type': 'application/octet-stream' }, payload: gzipSync(Buffer.from(JSON.stringify(manifest))) });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = res.json().id as string;
    expect(res.json().foldersAsked).toEqual([{ path: good, access: 'rw' }, { path: legacy, access: 'ro' }]);
    expect(dst.store.listDataSources(agentId)).toEqual([]);
    const timeline = (await dst.f.inject({ url: `/v1/events?agentId=${agentId}&limit=80`, headers: as('importer') })).json() as Array<{ event: string; detail?: Record<string, unknown> }>;
    expect(timeline.find((e) => e.event === 'import.folders_not_here')?.detail?.folders).toEqual([long, '/no/such/legacy/folder']);
  });
});
