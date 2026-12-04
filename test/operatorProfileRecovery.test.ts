import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { registerRoutes } from '../src/api/routes.js';
import { busyWaiters, isBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { as, makeWorld, seedRunningAgent, viaGlobalFetch, type World } from './support/world.js';
import { telegramRefuses } from './support/telegramStandIn.js';

/** HB-1408: the real profile route and docs-sync worker, with fake runtime files. */
const worlds: World[] = [];
const folders: string[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const w of worlds) w.routes?.stop();
  for (const release of releases.splice(0)) release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const w of worlds.splice(0)) { await w.f.close(); if (w.db?.open) w.db.close(); }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function world() {
  const w = await makeWorld();
  worlds.push(w);
  const id = await seedRunningAgent(w);
  return { w, id };
}

function gate() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  releases.push(open);
  return { held, open };
}

function hold(id: string) { const release = markBusy(id); releases.push(release); return release; }
const save = (w: World, content: string) => w.f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: as(), payload: { content } });

/** Keep the actual bytes the real sync reads and writes; no shell is executed. */
function file(w: World, id: string) {
  const ref = w.store.getAgent(id)!.runtimeRef!;
  const state = { text: '# Playbook\nKeep the owner\'s notes.\n', reads: 0, writes: [] as string[], failWrite: false,
    beforeWrite: async (_text: string) => {} };
  const shell = w.provider.execShell.bind(w.provider);
  w.provider.execShell = async (runtime, script, opts) => {
    if (runtime === ref && /^cat "[^\"]*\/AGENTS\.md" 2>\/dev\/null \|\| true$/.test(script)) {
      state.reads++;
      return { code: 0, stdout: state.text, stderr: '' };
    }
    const encoded = runtime === ref && script.includes('AGENTS.md') && /echo "([A-Za-z0-9+/=]+)" \| base64 -d/.exec(script)?.[1];
    if (encoded) {
      const text = Buffer.from(encoded, 'base64').toString('utf8');
      await state.beforeWrite(text);
      if (state.failWrite) return { code: 1, stdout: '', stderr: 'The fake runtime refused the write.' };
      state.text = text;
      state.writes.push(text);
      return { code: 0, stdout: '', stderr: '' };
    }
    return shell(runtime, script, opts);
  };
  return state;
}

/** Shut down its waiters, close the database, and open the persisted bytes in new services. */
async function reopen(w: World): Promise<World> {
  w.routes!.stop();
  await w.f.close();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const folder = mkdtempSync(join(tmpdir(), 'hb-profile-recovery-'));
  folders.push(folder);
  const path = join(folder, 'store.db');
  await w.db!.backup(path);
  w.db!.close();
  const db = new Database(path), store = new Store(db), f = Fastify();
  const routes = await registerRoutes(f, { store, secrets: w.secrets, providers: w.providers, channel: w.channel,
    oauthFetch: w.oauthFetch, pushFetch: telegramRefuses, peerFetch: viaGlobalFetch });
  const next = { ...w, db, store, f, routes };
  worlds.push(next);
  return next;
}

describe('operator profile delivery while an agent is busy (HB-1408)', () => {
  it('records both saves while busy and applies the latest profile when the reservation is released', async () => {
    const { w, id } = await world(), docs = file(w, id), release = hold(id);
    expect((await save(w, 'Keeps a vegetable garden.')).json()).toMatchObject({ pushing: 1 });
    await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0));
    const first = w.store.agentHold(id, 'docs-sync');
    expect(first).toBeDefined();
    expect((await save(w, 'Keeps a greenhouse.')).json()).toMatchObject({ pushing: 1 });
    expect(w.store.agentHold(id, 'docs-sync')).not.toBe(first);
    await vi.waitFor(() => expect(busyWaiters(id)).toBe(2));
    expect(docs.reads).toBe(0);
    release();
    await vi.waitFor(() => expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined());
    expect(docs.writes).toHaveLength(1);
    expect(docs.text).toContain('Keeps a greenhouse.');
    expect(docs.text).not.toContain('Keeps a vegetable garden.');
    expect(docs.text).toContain("Keep the owner's notes.");
    expect(w.store.getOperatorProfile(w.owner)).toBe('Keeps a greenhouse.');
  });

  it('a save during an older write survives that write and reaches the file next', async () => {
    const { w, id } = await world(), docs = file(w, id);
    const first = gate(), second = gate();
    let writing = 0;
    docs.beforeWrite = async () => { writing++; await (writing === 1 ? first.held : second.held); };
    await save(w, 'Keeps a vegetable garden.');
    await vi.waitFor(() => expect(writing).toBe(1));
    expect(isBusy(id)).toBe(true);
    expect((await save(w, 'Keeps a greenhouse.')).json()).toMatchObject({ pushing: 1 });
    first.open();
    await vi.waitFor(() => expect(writing).toBe(2));
    expect(docs.text).toContain('Keeps a vegetable garden.');
    expect(w.store.agentHold(id, 'docs-sync')).toBeDefined();
    second.open();
    await vi.waitFor(() => expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined());
    expect(docs.text).toContain('Keeps a greenhouse.');
    expect(docs.text).not.toContain('Keeps a vegetable garden.');
  });

  it('shutdown cancels a busy wait; reopening the database recovers the latest saved profile', async () => {
    let { w, id } = await world();
    const docs = file(w, id), release = hold(id);
    await save(w, 'Keeps a vegetable garden.');
    await save(w, 'Keeps a greenhouse.');
    await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0));
    const owed = w.store.agentHold(id, 'docs-sync');
    w = await reopen(w);
    expect(w.store.agentHold(id, 'docs-sync')).toBe(owed);
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(docs.reads).toBe(0);
    await w.routes!.resumeOperations();
    await vi.waitFor(() => expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined());
    expect(docs.text).toContain('Keeps a greenhouse.');
    expect(docs.text).not.toContain('Keeps a vegetable garden.');
  });

  it.each(['runtime write', 'final hold removal'] as const)('a failed %s retains the obligation for recovery after database reopen', async (failure) => {
    let { w, id } = await world();
    const docs = file(w, id), release = hold(id);
    docs.failWrite = failure === 'runtime write';
    const clear = w.store.clearAgentHold.bind(w.store);
    const removal = vi.spyOn(w.store, 'clearAgentHold').mockImplementation((agentId, kind, value) => {
      if (failure === 'final hold removal' && agentId === id && kind === 'docs-sync') throw new Error('The database write failed.');
      return clear(agentId, kind, value);
    });
    await save(w, 'Keeps a greenhouse.');
    await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0));
    release();
    await vi.waitFor(() => { expect(docs.reads).toBe(1); expect(isBusy(id)).toBe(false); });
    expect(w.store.agentHold(id, 'docs-sync')).toBeDefined();
    removal.mockRestore();
    docs.failWrite = false;
    w = await reopen(w);
    await w.routes!.resumeOperations();
    await vi.waitFor(() => expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined());
    expect(docs.text).toContain('Keeps a greenhouse.');
    expect(docs.writes).toHaveLength(1); // A successful write before a failed clear needs no duplicate rewrite.
  });

  it.each(['stopped', 'rebuilding', 'replaced'] as const)('does not write the old runtime when it is %s during the wait', async (change) => {
    const { w, id } = await world(), docs = file(w, id), release = hold(id);
    await save(w, 'Keeps a greenhouse.');
    await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0));
    if (change === 'replaced') w.store.setAgentRuntimeRef(id, 'replacement-runtime');
    else w.store.setAgentState(id, change === 'stopped' ? 'STOPPED' : 'REBUILDING');
    release();
    await vi.waitFor(() => expect(busyWaiters(id)).toBe(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(docs.reads).toBe(0);
    expect(w.store.agentHold(id, 'docs-sync')).toBeDefined();
  });

  it('a profile save does not start or sync an agent that was already stopped', async () => {
    const { w, id } = await world(), docs = file(w, id);
    await w.provider.stop(w.store.getAgent(id)!.runtimeRef!);
    w.store.setAgentState(id, 'STOPPED');
    expect((await save(w, 'Keeps a greenhouse.')).json()).toMatchObject({ pushing: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(docs.reads).toBe(0);
    expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined();
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    expect(w.store.getOperatorProfile(w.owner)).toBe('Keeps a greenhouse.');
  });
});
