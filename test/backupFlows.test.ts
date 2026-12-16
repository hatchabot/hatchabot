/**
 * End-to-end coverage of the Backups panel routes: listing (machine-scoped, so
 * every owner's agent resolves), per-agent restore by the host owner, and prune
 * with its path-traversal guard. The backup sets are faked on disk under a temp
 * HATCHABOT_BACKUP_DIR; the tarball name matches MockProvider's volume archive.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { accessSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restartWorld, makeWorld, seedRunningAgent, as, OWNER, type World } from './support/world.js';
import { agentArchiveName, BACKUP_LOCK } from '../src/orchestrator/backups/backupFiles.js';
import { Store } from '../src/store/store.js';
import { until } from './helpers/until.js';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, accessSync: vi.fn(fs.accessSync) };
});

const base = mkdtempSync(join(tmpdir(), 'acl-bkflow-'));
const prevEnv = process.env.HATCHABOT_BACKUP_DIR;
beforeAll(() => { process.env.HATCHABOT_BACKUP_DIR = base; });
afterAll(() => {
  if (prevEnv === undefined) delete process.env.HATCHABOT_BACKUP_DIR;
  else process.env.HATCHABOT_BACKUP_DIR = prevEnv;
  rmSync(base, { recursive: true, force: true });
});
afterEach(() => {
  // clear dated sets between tests
  for (const d of ['2026-08-20', '2026-08-21', '2099-01-01']) rmSync(join(base, d), { recursive: true, force: true });
});

/** Write a backup set for the given agents (by runtimeRef → archive name). */
function writeSet(date: string, w: World, agentIds: string[], opts: { db?: boolean; key?: boolean } = {}) {
  const dir = join(base, date);
  mkdirSync(dir, { recursive: true });
  if (opts.db !== false) writeFileSync(join(dir, 'hatchabot.sqlite'), 'db');
  if (opts.key !== false) writeFileSync(join(dir, 'secret-key.env'), 'k');
  for (const id of agentIds) {
    const ref = w.store.getAgent(id)!.runtimeRef!;
    writeFileSync(join(dir, agentArchiveName(ref)), `backup-of-${id}`);
  }
}

describe('Backups list — GET /v1/backups', () => {
  it('matches every active agent to its volume, across owners (machine-scoped)', async () => {
    const w = await makeWorld(); // host owned by OWNER
    await seedRunningAgent(w, { id: 'a1', slug: 'mine', accountId: 'minebot' });
    // a second agent owned by a DIFFERENT user, on the same host
    await seedRunningAgent(w, { id: 'a2', slug: 'theirs', owner: 'owner-b', accountId: 'theirsbot' });
    writeSet('2026-08-20', w, ['a1', 'a2']);

    const res = await w.f.inject({ method: 'GET', url: '/v1/backups', headers: as() });
    expect(res.statusCode).toBe(200);
    const set = res.json().backups.find((b: any) => b.date === '2026-08-20');
    const byId: Record<string, any> = Object.fromEntries(set.volumes.map((v: any) => [v.agentId, v]));
    // BOTH agents resolved — the cross-owner fix. Neither shows as "deleted".
    expect(byId['a1'].name).toBe('Kitchen'); // default seed name
    expect(byId['a2']).toBeDefined();
    expect(set.volumes.every((v: any) => v.agentId)).toBe(true);
  });

  it('flags a set missing the decryption key', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-21', w, ['a1'], { key: false });
    const res = await w.f.inject({ method: 'GET', url: '/v1/backups', headers: as() });
    const set = res.json().backups.find((b: any) => b.date === '2026-08-21');
    expect(set.hasDb).toBe(true);
    expect(set.hasKey).toBe(false);
  });

  it('?latest=1 answers with the newest set only, without its volume list (the home screen polls it)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, ['a1']);
    writeSet('2026-08-21', w, ['a1']);
    const res = await w.f.inject({ method: 'GET', url: '/v1/backups?latest=1', headers: as() });
    expect(res.statusCode).toBe(200);
    const { backups } = res.json();
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatchObject({ date: '2026-08-21', volumes: [] });
    // Still the machine owner's alone.
    expect((await w.f.inject({ method: 'GET', url: '/v1/backups?latest=1', headers: as('someone-else') })).statusCode).toBe(403);
  });
});

describe('the home screen\'s backup line (fourteenth review)', () => {
  it('?latest=1 says who the newest set leaves out, as the full list does, so the line never fetches every set', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    await seedRunningAgent(w, { id: 'a2', slug: 'garden', name: 'Garden Planner', accountId: 'gardenbot' });
    writeSet('2099-01-01', w, ['a1']); // a set from after both agents were made, without a2
    const full = (await w.f.inject({ method: 'GET', url: '/v1/backups', headers: as() })).json();
    const latest = (await w.f.inject({ method: 'GET', url: '/v1/backups?latest=1', headers: as() })).json();
    expect(full.missing.map((m: any) => m.agentId)).toEqual(['a2']);
    expect(latest.missing).toEqual(full.missing);
    expect(latest.backups.map((b: any) => [b.date, b.volumes.length])).toEqual([['2099-01-01', 0]]);
  });
});

describe('Backups restore — in the background (v2.156.0)', () => {
  it('answers 202 with its operation and finishes after the answer; a date it cannot use is still a 400', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', memory: 'current' });
    writeSet('2026-08-20', w, ['a1']);
    const bad = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as(), payload: { agentId: 'a1', date: '2026-08-21' } });
    expect(bad.statusCode).toBe(400);
    expect(w.store.listOperations(['a1'])).toEqual([]);
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as(), payload: { agentId: 'a1', date: '2026-08-20' } });
    expect(res.statusCode).toBe(202);
    expect(res.json().operation).toMatchObject({ kind: 'restore-backup', title: 'Restoring from the 2026-08-20 backup', steps: 4 });
    const opId = res.json().operation.id;
    await vi.waitFor(async () => {
      const op = (await w.f.inject({ method: 'GET', url: `/v1/operations/${opId}`, headers: as() })).json();
      expect(op).toMatchObject({ status: 'succeeded', summary: 'Restored from the 2026-08-20 backup' });
    });
    expect(w.provider.stateStore.get(w.store.getAgent('a1')!.runtimeRef!)!.toString()).toBe('backup-of-a1');
  });
});

describe('Backups restore — POST /v1/backups/restore', () => {
  it.each(['finish', 'put-back'])('keeps a held restore and its volume on %s while the detach is owed (HB-1819)', async action => {
    let w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', memory: 'current' });
    const { store, provider } = w;
    const date = '2026-08-20';
    writeSet(date, w, ['a1']);
    const safetyFile = join(base, date, 'before');
    writeFileSync(safetyFile, 'before the restore');
    store.upsertAgentClass({ id: 'light', ownerId: OWNER, name: 'Light', model: 'claude-sonnet-5' });
    store.setAgentClassIf('a1', null, 'light');
    store.setAgentHold('a1', 'class-detach', 'light');
    store.insertOperation({ id: 'restore', agentId: 'a1', kind: 'restore-backup', status: 'held', step: 'replaced',
      requestedAt: 'then', updatedAt: 'then', bootId: 'previous', params: { date, safetyFile, wasRunning: true },
      recovery: { actions: [{ action: 'finish', label: 'Finish the restore' }, { action: 'put-back', label: 'Put back the copy from before' }] } });
    const decision = vi.spyOn(Store.prototype, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    try {
      w = await restartWorld(w);
      const held = w.store.getOperation('restore');
      const stop = vi.spyOn(provider, 'stop');
      const ref = w.store.getAgent('a1')!.runtimeRef!;
      const response = await w.f.inject({ method: 'POST', url: '/v1/operations/restore/recover', headers: as(), payload: { action } });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error).toBe('This class is busy while Hatchabot recovers a pending detach. Try again in a moment.');
      expect(w.store.getOperation('restore')).toEqual(held);
      expect(stop).not.toHaveBeenCalled();
      expect(provider.stateStore.get(ref)?.toString()).toBe('current');
      expect(existsSync(safetyFile)).toBe(true);
    } finally { decision.mockRestore(); await w.routes?.stop(); await w.f.close(); }
  });

  it('refuses restore, download and move before touching the agent, then restores with its own limits during retry (HB-1819)', async () => {
    let w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', memory: 'current' });
    await seedRunningAgent(w, { id: 'pond', slug: 'pond', accountId: 'pondbot' });
    const { store, provider } = w;
    store.setAgentState('pond', 'ARCHIVED');
    store.upsertAgentClass({ id: 'light', ownerId: OWNER, name: 'Light', model: 'claude-sonnet-5', memoryCap: '4g', swapAllowance: '2g' });
    for (const id of ['a1', 'pond']) {
      store.setAgentClassIf(id, null, 'light');
      store.setAgentHold(id, 'class-detach', 'light');
    }
    store.insertHost({ id: 'runner', ownerId: OWNER, name: 'Runner', kind: 'cloud', provider: 'mock', settings: {}, createdAt: 'then' });
    store.insertPeer({ id: 'peer', ownerId: OWNER, name: 'Peer', url: 'https://peer.example.test', secretRef: 'peer', createdAt: 'then' });
    writeSet('2026-08-20', w, ['a1']);
    const ref = store.getAgent('a1')!.runtimeRef!;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const refuse = () => { throw Error('fixture disk full'); };
    const decision = vi.spyOn(Store.prototype, 'setAgentClassIf').mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    try {
      w = await restartWorld(w);
      await w.routes!.resumeOperations();
      const restore = () => w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-20' } });
      const stop = vi.spyOn(provider, 'stop');
      const provisions = vi.spyOn(provider, 'provision');
      const hold = vi.spyOn(w.store, 'setAgentHold');
      for (const reply of [
        await restore(),
        await w.f.inject({ method: 'POST', url: '/v1/agents/pond/restore', headers: as() }),
        await w.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() }),
        await w.f.inject({ method: 'POST', url: '/v1/agents/a1/move-host', headers: as(), payload: { hostId: 'runner' } }),
        await w.f.inject({ method: 'POST', url: '/v1/agents/a1/rehost', headers: as(), payload: { peerId: 'peer' } }),
      ]) {
        expect(reply.statusCode, String(reply.statusCode)).toBe(409);
        expect(reply.json().error).toBe('This class is busy while Hatchabot recovers a pending detach. Try again in a moment.');
      }
      expect(hold).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(provisions).not.toHaveBeenCalled();
      expect(store.listOperations(['a1'])).toEqual([]);
      expect(store.getAgent('pond')?.state).toBe('ARCHIVED');
      expect(provider.stateStore.get(ref)?.toString()).toBe('current');

      store.setAgentMemoryCap('a1', '6g');
      vi.stubEnv('HATCHABOT_AGENT_SWAP', '1g');
      const update = vi.spyOn(provider, 'updateMemory').mockImplementationOnce(async () => wait);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(update.mock.calls).toEqual([[ref, '6g', '1g']]);
      expect(store.getAgent('a1')?.classId).toBeUndefined();
      const restored = await restore();
      expect(restored.statusCode, restored.body).toBe(200);
      expect(provisions.mock.calls.at(-1)?.[0]).toMatchObject({ memory: '6g', memorySwap: '1g' });
      expect(provider.stateStore.get(ref)?.toString()).toBe('backup-of-a1');
    } finally {
      release();
      decision.mockRestore();
      await w.routes?.stop();
      await w.f.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('a restore by id runs the app install waiting for the agent once the restore lets it go (HB-1737 review)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, ['a1']);
    // A request whose repo cannot be read (this world's git is offline): run, it fails, saying why, for Try again.
    const notARepo = mkdtempSync(join(tmpdir(), 'hb-not-a-repo-'));
    w.store.setAppPending('a1', { source: notARepo, ref: 'HEAD', values: {} });
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-20' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ date: '2026-08-20', running: true });
    await until('the waiting install run after the restore', () => !!w.store.getAppPending('a1')?.error);
    expect(w.store.getAppPending('a1')!.error).toMatch(/test world is offline/);
    rmSync(notARepo, { recursive: true, force: true });
  });

  it('lets the host owner restore ANY agent on the box, overwriting its volume', async () => {
    const w = await makeWorld(); // OWNER owns the host
    await seedRunningAgent(w, { id: 'a2', slug: 'theirs', owner: 'owner-b', memory: 'current' });
    writeSet('2026-08-20', w, ['a2']);
    const ref = w.store.getAgent('a2')!.runtimeRef!;
    expect(w.provider.stateStore.get(ref)!.toString()).toBe('current');

    // OWNER (host owner), NOT owner-b, restores the other user's agent.
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a2', date: '2026-08-20' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ date: '2026-08-20', running: true });
    expect(w.provider.stateStore.get(ref)!.toString()).toBe('backup-of-a2');
    expect(w.store.getAgent('a2')!.state).toBe('RUNNING');
  });

  it.each([
    ['no_runtime', /provision.*retry/i],
    ['not_restorable_state', /retry.*running, stopped or failed/i],
  ] as const)('gives an actionable %s refusal for another account before any restore operation', async (code, message) => {
    const w = await makeWorld();
    w.store.insertAgent({ id: 'garden', slug: 'garden', name: 'Garden', ownerId: 'keeper', state: 'PROVISIONING',
      runtimeRef: code === 'no_runtime' ? undefined : 'docker://garden', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as(),
      payload: { agentId: 'garden', date: '2026-08-20' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code, error: expect.stringMatching(message) });
    expect(w.store.listOperations(['garden'])).toEqual([]);
  });

  it('gives the machine owner a private, actionable unreadable archive refusal', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', owner: 'keeper' });
    const date = '2026-08-20';
    writeSet(date, w, ['a1'], { key: false });
    const { accessSync: realAccess } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const archive = join(base, date, agentArchiveName(w.store.getAgent('a1')!.runtimeRef!));
    vi.mocked(accessSync).mockImplementation((path, mode) => {
      if (path === archive) throw new Error('EACCES on ' + archive);
      realAccess(path, mode);
    });
    try {
      const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as(),
        payload: { agentId: 'a1', date, otherKey: true } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ code: 'archive_unreadable', error: expect.stringMatching(/read.*choose another/i) });
      expect(res.body).not.toContain(archive);
      expect(res.body).not.toContain('EACCES');
      expect(w.store.listOperations(['a1'])).toEqual([]);
    } finally { vi.mocked(accessSync).mockImplementation(realAccess); }
  });

  it.each(['agent_missing', 'backup_running'])('gives the machine owner an actionable %s refusal before starting a foreign restore', async code => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', owner: 'keeper' });
    const date = '2026-08-20';
    const running = code === 'backup_running';
    writeSet(date, w, running ? ['a1'] : [], { key: false });
    const now = new Date();
    const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    const lockSet = join(base, today);
    try {
      if (running) mkdirSync(join(lockSet, BACKUP_LOCK), { recursive: true });
      const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as(),
        payload: { agentId: 'a1', date, otherKey: true } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ code, error: expect.stringMatching(running ? /try again once it finishes/i : /choose another backup/i) });
      expect(w.store.listOperations(['a1'])).toEqual([]);
    } finally { if (running) rmSync(lockSet, { recursive: true, force: true }); }
  });

  it('a re-apply that fails leaves no build decision for a later model change to stamp (2026-10-09)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', memory: 'current' });
    // Its key was set at its first build, and its volume (so the backup) holds it: a restore checks so (HB-1824).
    // Nothing listens: no gateway is opened, the port is only recorded.
    const { token } = w.store.ensureGatewayAccess('a1');
    const made = w.provider.runtimes.get(w.store.getAgent('a1')!.runtimeRef!)!.spec.workspace!;
    made.configPatch = { ...made.configPatch, gatewayToken: token };
    writeSet('2026-08-20', w, ['a1']);
    expect(w.store.getAgent('a1')!.appliedEmbedMode).toBeUndefined();
    const provision = w.provider.provision.bind(w.provider);
    w.provider.provision = async () => { throw new Error('its AI source is gone'); };
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-20' } });
    expect(res.statusCode).toBe(200);
    w.provider.provision = provision;
    // A live model change records what is applied: not the never-accepted build's memory-search choice.
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: as(), payload: { model: null } })).json().live).toBe(true);
    expect(w.store.getAgent('a1')!.appliedEmbedMode).toBeUndefined();
  });

  it('a body of the wrong shape is a 400, after the machine-owner check (HB-0814)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, ['a1']);
    const post = (payload: unknown, who?: string) => w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: { ...as(who), 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    // Not the machine's owner: still the 403 first.
    expect((await post({ agentId: 1, date: '2026-08-20' }, 'someone-else')).statusCode).toBe(403);
    for (const bad of [{ agentId: 1, date: '2026-08-20' }, { agentId: 'a1', date: ['2026-08-20'] }, { agentId: 'a1', date: '2026-08-20', otherKey: 'yes' }, 'a1']) {
      const res = await post(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error).toMatch(/expected/);
    }
    // Missing fields keep their words; nothing was restored meanwhile.
    expect((await post({ agentId: 'a1' })).json()).toEqual({ error: 'agentId and date are required.' });
    expect(w.store.listOperations(['a1'], 10).filter((o) => o.kind === 'restore-backup')).toEqual([]);
  });

  it('404s when the set has no tarball for that agent', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, []); // empty set
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-20' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/doesn't contain/i);
  });

  it('a set made by another install or under an earlier key: listed labelled, not the newest, restored on a yes (review of HB-0540)', async () => {
    const prevKey = process.env.HATCHABOT_SECRET_KEY;
    process.env.HATCHABOT_SECRET_KEY = 'made-up-key-after-a-reinstall';
    try {
      const w = await makeWorld();
      await seedRunningAgent(w, { id: 'a1', memory: 'current' });
      writeSet('2026-08-20', w, ['a1']);
      writeSet('2026-08-21', w, ['a1']);
      writeFileSync(join(base, '2026-08-21', '.backup-owner'), 'feedfacefeedface\n'); // a made-up mark of another key
      const list = (await w.f.inject({ method: 'GET', url: '/v1/backups', headers: as() })).json();
      expect(list.backups.map((b: any) => [b.date, b.foreign === true])).toEqual([['2026-08-21', true], ['2026-08-20', false]]);
      const latest = (await w.f.inject({ method: 'GET', url: '/v1/backups?latest=1', headers: as() })).json();
      expect(latest.backups.map((b: any) => b.date)).toEqual(['2026-08-20']); // this install's own newest
      const asked = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-21' } });
      expect(asked.statusCode).toBe(400);
      expect(asked.json()).toMatchObject({ code: 'other_key', error: expect.stringMatching(/under an earlier key/) });
      const ref = w.store.getAgent('a1')!.runtimeRef!;
      expect(w.provider.stateStore.get(ref)!.toString()).toBe('current');
      const yes = await w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: 'a1', date: '2026-08-21', otherKey: true } });
      expect(yes.statusCode, yes.body).toBe(200);
      expect(w.provider.stateStore.get(ref)!.toString()).toBe('backup-of-a1');
    } finally {
      if (prevKey === undefined) delete process.env.HATCHABOT_SECRET_KEY; else process.env.HATCHABOT_SECRET_KEY = prevKey;
    }
  });

  it('is refused to a non-host-owner (403)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, ['a1']);
    const res = await w.f.inject({ method: 'POST', url: '/v1/backups/restore', headers: as('intruder'), payload: { agentId: 'a1', date: '2026-08-20' } });
    expect(res.statusCode).toBe(403);
  });
});

describe('Backups prune — DELETE /v1/backups/:date', () => {
  it('deletes a dated set', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1' });
    writeSet('2026-08-20', w, ['a1']);
    expect(existsSync(join(base, '2026-08-20'))).toBe(true);
    const res = await w.f.inject({ method: 'DELETE', url: '/v1/backups/2026-08-20', headers: as() });
    expect(res.statusCode).toBe(200);
    expect(existsSync(join(base, '2026-08-20'))).toBe(false);
  });

  it('404s an unknown date and 400s a non-date name (no traversal)', async () => {
    const w = await makeWorld();
    const missing = await w.f.inject({ method: 'DELETE', url: '/v1/backups/2026-01-01', headers: as() });
    expect(missing.statusCode).toBe(404);
    const bad = await w.f.inject({ method: 'DELETE', url: '/v1/backups/not-a-date', headers: as() });
    expect(bad.statusCode).toBe(400);
  });
});
