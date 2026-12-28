/**
 * Durable operations, phase 2 (docs/operations-and-one-interface-design.md,
 * "Order of work" item 2): restores, archive, the rebuild queue, setup, a
 * runner's image copy and Back up now.
 *
 * The kill-at-every-step tests run each operation against the mock provider,
 * stop it at step n as a dead process would (no rollback, no busy flag), start
 * a "new process" (new boot id), run resumeOperations(), and check:
 *  - never two running copies, and never a container polling a bot it gave back;
 *  - a volume possibly half-replaced is never started without the owner's choice;
 *  - a held agent refuses Start.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { agentArchiveName, restoreAgentFromBackup, restoreSafetyDir } from '../src/orchestrator/backups/backupFiles.js';
import { captureSnapshot, restoreSnapshot, resumeSnapshotRestore } from '../src/orchestrator/files/snapshots.js';
import { archiveAgent } from '../src/orchestrator/lifecycle/archive.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import {
  beginOperation, markInterrupted, newBootForTests, operationRefusal, setStepHookForTests, SimulatedCrash, STEPS,
} from '../src/orchestrator/coordination/operations.js';
import { recoverOperation, resumeOperations, retryHeldOperations, type ResumeContext } from '../src/orchestrator/lifecycle/operationsResume.js';
import { dayKey, machineTz, monthKey, MACHINE } from '../src/orchestrator/usage/budgets.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { answerSnapshotRead, as, MemSecrets, makeWorld, restartWorld, seedRunningAgent, type World } from './support/world.js';
import { dirs, worlds, world } from './helpers/trackedWorlds.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

const crashAt = (key: string) => setStepHookForTests((_op, k) => { if (k === key) throw new SimulatedCrash(); });
const reboot = (agentId: string) => { setStepHookForTests(undefined); clearBusy(agentId); newBootForTests(); };
const keysOf = (kind: keyof typeof STEPS, last = '#succeeded') => [...STEPS[kind]!.map((s) => s.key), last];
const ctxFor = (w: Pick<World, 'store' | 'secrets' | 'channel' | 'provider'>): ResumeContext => ({
  afterStart: () => {},
  store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, sleep: async () => {}, providerForHost: () => w.provider,
});

const bdir = mkdtempSync(join(tmpdir(), 'hb-ops2-bk-'));
const prevDir = process.env.HATCHABOT_BACKUP_DIR;
beforeAll(() => { process.env.HATCHABOT_BACKUP_DIR = bdir; });
afterAll(() => {
  if (prevDir === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = prevDir;
  rmSync(bdir, { recursive: true, force: true });
});
afterEach(() => { setStepHookForTests(undefined); vi.restoreAllMocks(); });


// ---- restore from a backup ---------------------------------------------------

let nights = 0;
async function backupWorld() {
  const w = await makeWorld();
  const id = await seedRunningAgent(w, { name: 'Test Agent', slug: 'test-agent', accountId: 'testagentbot', memory: 'current-memory' });
  const ref = w.store.getAgent(id)!.runtimeRef!;
  const date = `2026-09-${String(++nights).padStart(2, '0')}`;
  mkdirSync(join(bdir, date), { recursive: true });
  writeFileSync(join(bdir, date, agentArchiveName(ref)), 'that-night');
  const volume = () => w.provider.stateStore.get(ref)?.toString();
  const phase = async () => (await w.provider.status(ref)).phase;
  return { w, id, ref, date, ctx: ctxFor(w), volume, phase };
}

describe('restore from a backup: killed at every step, then a restart', () => {
  for (const key of keysOf('restore-backup')) {
    const before = key === 'stopped' || key === 'safety-taken';
    it(`at "${key}": ${before ? 'undone, started again as it was' : key === '#succeeded' ? 'finished' : 'held, stopped, Start refused'}`, async () => {
      const r = await backupWorld();
      crashAt(key);
      await expect(restoreAgentFromBackup({ afterStart: () => {}, store: r.w.store, operations: quietOperations(r.w.store), provider: r.w.provider }, r.id, r.date)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(r.id);
      await resumeOperations(r.ctx);
      const op = r.w.store.listOperations([r.id])[0]!;
      if (before) {
        expect(op.status).toBe('rolled_back');
        expect(r.volume()).toBe('current-memory');
        expect(await r.phase()).toBe('running');
        expect(r.w.store.getAgent(r.id)!.state).toBe('RUNNING');
        expect(existsSync(String(op.params.safetyFile))).toBe(false);
        return;
      }
      if (key === '#succeeded') {
        expect(op.status).toBe('succeeded');
        expect(r.volume()).toBe('that-night');
        expect(await r.phase()).toBe('running');
        return;
      }
      // Its volume may be half-replaced: never started without a choice.
      expect(op.status).toBe('held');
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['finish', 'put-back']);
      expect(await r.phase()).toBe('stopped');
      expect(r.w.store.getAgent(r.id)!.state).toBe('STOPPED');
      expect(operationRefusal(r.w.store, r.id)).toMatch(/interrupted by a restart.*Choose what to do/s);
      // The copy of how it was is ON DISK (it was in memory only, lost with the process).
      const kept = String(op.params.safetyFile);
      expect(readFileSync(kept, 'utf8')).toBe('current-memory');
      expect(kept.startsWith(restoreSafetyDir())).toBe(true);
    });
  }

  for (const action of ['put-back', 'finish'] as const) {
    it(`held, the owner chooses "${action}": ${action === 'put-back' ? 'the copy from before goes back' : "that night's copy, with today's settings"}, started again`, async () => {
      const r = await backupWorld();
      crashAt('reapplied');
      await expect(restoreAgentFromBackup({ afterStart: () => {}, store: r.w.store, operations: quietOperations(r.w.store), provider: r.w.provider }, r.id, r.date)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(r.id);
      await resumeOperations(r.ctx);
      const op = r.w.store.listOperations([r.id])[0]!;
      const after = await recoverOperation(r.ctx, op.id, action);
      expect(after.status).toBe(action === 'put-back' ? 'rolled_back' : 'succeeded');
      expect(r.volume()).toBe(action === 'put-back' ? 'current-memory' : 'that-night');
      expect(await r.phase()).toBe('running');
      expect(r.w.store.getAgent(r.id)!.state).toBe('RUNNING');
      expect(existsSync(String(op.params.safetyFile))).toBe(false); // it holds secrets: gone once settled
      expect(operationRefusal(r.w.store, r.id)).toBeUndefined();
    });
  }

  it('the API: a held restore refuses Start, offers its choices, and Put back works', async () => {
    const r = await backupWorld();
    crashAt('replaced');
    await expect(restoreAgentFromBackup({ afterStart: () => {}, store: r.w.store, operations: quietOperations(r.w.store), provider: r.w.provider }, r.id, r.date)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(r.id);
    await r.w.routes!.resumeOperations();
    const start = await r.w.f.inject({ method: 'POST', url: `/v1/agents/${r.id}/start`, headers: as() });
    expect(start.statusCode).toBe(409);
    expect(start.json().error).toMatch(/Choose what to do on its page first/);
    const agent = (await r.w.f.inject({ method: 'GET', url: `/v1/agents/${r.id}`, headers: as() })).json();
    expect(agent.operation).toMatchObject({ kind: 'restore-backup', status: 'held' });
    const opId = agent.operation.id;
    const wrong = await r.w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: { action: 'undo' } });
    expect(wrong.statusCode).toBe(400);
    const ok = await r.w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: { action: 'put-back' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().operation.status).toBe('rolled_back');
    expect(r.volume()).toBe('current-memory');
    expect((await r.w.f.inject({ method: 'GET', url: `/v1/agents/${r.id}`, headers: as() })).json().state).toBe('RUNNING');
  });

  it('a restore that finishes leaves no copy on disk; one whose undo fails keeps it (issue #12 unchanged)', async () => {
    const r = await backupWorld();
    await restoreAgentFromBackup({ afterStart: () => {}, store: r.w.store, operations: quietOperations(r.w.store), provider: r.w.provider }, r.id, r.date);
    const done = r.w.store.listOperations([r.id])[0]!;
    expect(done).toMatchObject({ kind: 'restore-backup', status: 'succeeded' });
    expect(existsSync(String(done.params.safetyFile))).toBe(false);
    // The extract and the put-back both fail: stopped, FAILED, the copy kept, the record failed (not held).
    const r2 = await backupWorld();
    r2.w.provider.importState = async () => { throw new Error('disk failure'); };
    await expect(restoreAgentFromBackup({ afterStart: () => {}, store: r2.w.store, operations: quietOperations(r2.w.store), provider: r2.w.provider }, r2.id, r2.date)).rejects.toThrow(/could not be put back/);
    const op = r2.w.store.listOperations([r2.id])[0]!;
    expect(op.status).toBe('failed');
    expect(readFileSync(String(op.params.safetyFile), 'utf8')).toBe('current-memory');
    expect(r2.w.store.getAgent(r2.id)!.state).toBe('FAILED');
    rmSync(String(op.params.safetyFile));
  });
});

// ---- restore a snapshot --------------------------------------------------------

const OLD = { 'SOUL.md': 'soul v1\n', 'AGENTS.md': 'agents v1\n', 'MEMORY.md': 'memory v1\n' };
const NEW = { 'SOUL.md': 'soul v2\n', 'AGENTS.md': 'agents v2\n', 'MEMORY.md': 'memory v2\n' };

async function snapshotWorld() {
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  const files: Record<string, string> = { ...OLD };
  (provider as any).execShell = async (_ref: string, script: string) => {
    const name = script.match(/agents\/[^/]+\/agent\/([A-Za-z.]+)/)?.[1] ?? '';
    // A snapshot reads through the checked descriptor (`node - …`, HB-2041); `head -c` before.
    if (script.startsWith('head -c') || script.startsWith('node - ')) return { code: 0, stdout: files[name] ?? '', stderr: '' };
    const b64 = script.match(/echo "([^"]*)"/)?.[1] ?? '';
    files[name] = Buffer.from(b64, 'base64').toString('utf8');
    return { code: 0, stdout: '', stderr: '' };
  };
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.setAgentRuntimeRef('a1', 'mock://a1');
  store.setAgentState('a1', 'RUNNING');
  const good = await captureSnapshot({ store, provider }, 'a1', { label: 'good state' });
  Object.assign(files, NEW);
  const ctx: ResumeContext = { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets: new MemSecrets(), channel: {} as never, providerForHost: () => provider };
  return { store, provider, files, snapId: good.id, ctx };
}

describe('restore a snapshot: killed at every step, then a restart', () => {
  for (const key of keysOf('restore-snapshot')) {
    it(`at "${key}"`, async () => {
      const s = await snapshotWorld();
      crashAt(key);
      await expect(restoreSnapshot({ store: s.store, operations: quietOperations(s.store), provider: s.provider }, 'a1', s.snapId)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot('a1');
      await resumeOperations(s.ctx);
      const op = s.store.listOperations(['a1'])[0]!;
      if (key === 'safety-taken') {
        expect(op.status).toBe('rolled_back');
        expect(s.files).toEqual(NEW);
      } else if (key === 'file-written') {
        // One file is the snapshot's, the others not: only the owner knows which way.
        expect(op.status).toBe('held');
        expect(op.recovery!.actions.map((a) => a.action)).toEqual(['finish', 'revert']);
        expect(operationRefusal(s.store, 'a1')).toMatch(/part-way through its files/);
      } else {
        expect(op.status).toBe('succeeded');
        expect(s.files).toEqual(OLD);
      }
    });
  }

  it('a restore that made an empty file the copy taken before did not have is held, not "nothing was changed" (review R06)', async () => {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentRuntimeRef('a1', 'mock://a1');
    store.setAgentState('a1', 'RUNNING');
    const snaps: Array<[string, Record<string, string>]> = [['target', { 'SOUL.md': 'new', 'MEMORY.md': '' }], ['safety', { 'SOUL.md': 'old' }]];
    for (const [id, files] of snaps) store.insertSnapshot({ id, agentId: 'a1', label: id, reason: 'manual', files, createdAt: 'now' });
    const op = beginOperation(quietOperations(store), 'restore-snapshot', 'a1', { snapshotId: 'target', safetySnapshotId: 'safety' });
    op.step('file-written');
    // On disk now: SOUL.md still the old text; MEMORY.md there and empty (the restore made it, then the restart came).
    (provider as any).execShell = async (_ref: string, script: string) => ({
      code: 0, stdout: script.includes('SOUL.md') ? 'old' : '', stderr: script.includes('MEMORY.md') ? 'hatchabot:empty-file' : '',
    });
    await resumeSnapshotRestore({ store, operations: quietOperations(store), provider }, op.id);
    expect(store.getOperation(op.id)!.status).toBe('held');
    expect(operationRefusal(store, 'a1')).toMatch(/part-way through its files/);
  });

  for (const action of ['finish', 'revert'] as const) {
    it(`held, the owner chooses "${action}"`, async () => {
      const s = await snapshotWorld();
      crashAt('file-written');
      await expect(restoreSnapshot({ store: s.store, operations: quietOperations(s.store), provider: s.provider }, 'a1', s.snapId)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot('a1');
      await resumeOperations(s.ctx);
      const op = s.store.listOperations(['a1'])[0]!;
      const after = await recoverOperation(s.ctx, op.id, action);
      expect(after.status).toBe(action === 'finish' ? 'succeeded' : 'rolled_back');
      expect(s.files).toEqual(action === 'finish' ? OLD : NEW);
      expect(operationRefusal(s.store, 'a1')).toBeUndefined();
    });
  }

  for (const action of ['finish', 'revert'] as const) {
    it(`held on a STOPPED agent (Start is refused meanwhile): "${action}" writes on its volume (#86)`, async () => {
      const s = await snapshotWorld();
      crashAt('file-written');
      await expect(restoreSnapshot({ store: s.store, operations: quietOperations(s.store), provider: s.provider }, 'a1', s.snapId)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot('a1');
      s.store.setAgentState('a1', 'STOPPED');
      // A stopped container cannot exec; its volume can be worked on.
      const onVolume = (s.provider as any).execShell;
      (s.provider as any).execShell = async () => { throw new Error('container is not running'); };
      (s.provider as any).execShellOnVolume = onVolume;
      await resumeOperations(s.ctx);
      const op = s.store.listOperations(['a1'])[0]!;
      expect(op.status).toBe('held');
      expect(operationRefusal(s.store, 'a1')).toMatch(/part-way through its files/);
      const after = await recoverOperation(s.ctx, op.id, action);
      expect(after.status).toBe(action === 'finish' ? 'succeeded' : 'rolled_back');
      expect(s.files).toEqual(action === 'finish' ? OLD : NEW);
      expect(operationRefusal(s.store, 'a1')).toBeUndefined();
      expect(s.store.getAgent('a1')!.state).toBe('STOPPED');
    });
  }
});

// ---- archive -------------------------------------------------------------------

async function archiveWorld(pooled: boolean) {
  const w = await makeWorld();
  const id = await seedRunningAgent(w, { name: 'Test Agent', slug: 'test-agent', accountId: 'testagentbot' });
  const ref = w.store.getAgent(id)!.runtimeRef!;
  if (pooled) w.channel.pool.entries.push({ username: 'testagentbot', token: 'not-a-token', leasedTo: id, ownerId: w.owner });
  // Releasing a bot frees its lease, as the real pool does.
  w.channel.release = async (accountId: string) => {
    const e = w.channel.pool.entries.find((x: { username: string }) => x.username === accountId);
    if (e) e.leasedTo = undefined;
  };
  const deps = { store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, log: () => {} };
  const botFree = () => w.channel.pool.entries.some((e: { username: string; leasedTo?: string }) => e.username === 'testagentbot' && !e.leasedTo);
  return { w, id, ref, deps, ctx: ctxFor(w), botFree };
}

describe('archive: killed at every step, then a restart', () => {
  for (const pooled of [false, true]) {
    for (const key of keysOf('archive')) {
      const given = key !== 'stopped';
      it(`${pooled ? 'a pool bot' : 'a pasted bot'}, at "${key}": ${given ? 'finished — archived, stopped' : 'undone — running again'}`, async () => {
        const a = await archiveWorld(pooled);
        crashAt(key);
        await expect(archiveAgent(a.deps, a.id)).rejects.toBeInstanceOf(SimulatedCrash);
        reboot(a.id);
        await resumeOperations(a.ctx);
        const op = a.w.store.listOperations([a.id])[0]!;
        const phase = (await a.w.provider.status(a.ref)).phase;
        // Never a container polling a bot that is free for someone else.
        expect(a.botFree() && phase === 'running').toBe(false);
        if (given) {
          expect(op.status).toBe('succeeded');
          expect(a.w.store.getAgent(a.id)!.state).toBe('ARCHIVED');
          expect(phase).toBe('stopped');
          expect(a.w.store.getChannelForAgent(a.id)).toBeUndefined();
        } else {
          expect(op.status).toBe('rolled_back');
          expect(a.w.store.getAgent(a.id)!.state).toBe('RUNNING');
          expect(phase).toBe('running');
          expect(a.w.store.getChannelForAgent(a.id)?.accountId).toBe('testagentbot');
        }
        expect(operationRefusal(a.w.store, a.id)).toBeUndefined();
      });
    }
  }

  it('its bot given back, a stop that cannot be confirmed: held, not archived, Start refused; Try again finishes it (B025)', async () => {
    const a = await archiveWorld(true);
    crashAt('bot-released'); // given back to the pool; not yet recorded, nor archived
    await expect(archiveAgent(a.deps, a.id)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(a.id);
    // Up again before the boot pass (its restart policy), and its machine stops answering.
    await a.w.provider.start(a.ref);
    const realStop = a.w.provider.stop.bind(a.w.provider);
    const realStatus = a.w.provider.status.bind(a.w.provider);
    a.w.provider.stop = async () => { throw new Error('cannot connect to the docker daemon'); };
    a.w.provider.status = async () => ({ phase: 'unknown' });
    await resumeOperations(a.ctx);
    const op = a.w.store.listOperations([a.id])[0]!;
    expect(op.status).toBe('held');
    expect(op.outcome).toMatch(/could not be confirmed stopped/);
    expect(a.w.store.getAgent(a.id)!.state).not.toBe('ARCHIVED');
    expect(a.w.store.getChannelForAgent(a.id)?.accountId).toBe('testagentbot');
    expect(operationRefusal(a.w.store, a.id)).toMatch(/could not be confirmed stopped/);

    a.w.provider.stop = realStop;
    a.w.provider.status = realStatus;
    const after = await recoverOperation(a.ctx, op.id, 'retry');
    expect(after.status).toBe('succeeded');
    expect(a.w.store.getAgent(a.id)!.state).toBe('ARCHIVED');
    expect((await a.w.provider.status(a.ref)).phase).toBe('stopped');
    expect(a.w.store.getChannelForAgent(a.id)).toBeUndefined();
  });
});

describe('archive of a stopped agent whose copy was downloaded, killed after its bot left (HB-0233)', () => {
  for (const pooled of [false, true]) {
    it(`${pooled ? 'a pool bot' : 'a pasted bot'}: the restart finishes it — archived, stopped, no channel row for a bot that is gone`, async () => {
      const a = await archiveWorld(pooled);
      await a.w.provider.stop(a.ref);
      a.w.store.setAgentState(a.id, 'STOPPED');
      a.w.store.setAgentExportedAt(a.id, '2026-10-20T08:00:00.000Z');
      crashAt('bot-released'); // left to the copy (a pool bot taken out of the pool); not yet recorded
      await expect(archiveAgent(a.deps, a.id)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(a.id);
      await resumeOperations(a.ctx);
      const op = a.w.store.listOperations([a.id])[0]!;
      expect(op.status).toBe('succeeded');
      expect(a.w.store.getAgent(a.id)!.state).toBe('ARCHIVED');
      expect((await a.w.provider.status(a.ref)).phase).toBe('stopped');
      expect(a.w.store.getChannelForAgent(a.id)).toBeUndefined();
      expect(a.w.channel.pool.entries.some((e: { username: string }) => e.username === 'testagentbot')).toBe(false);
    });
  }
});

// ---- the rebuild queue and setup ----------------------------------------------

describe('the rebuild queue survives a restart', () => {
  it('a rebuild still waiting its turn is queued again and runs; it never refuses Start meanwhile', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { checkpoint: false, was: { state: 'RUNNING', hostId: 'h1', runtimeRef: ref, migratedTo: null } }, { queued: true });
    expect(operationRefusal(w.store, id)).toBeUndefined();
    newBootForTests();
    // Boot: a queued row is not interrupted; reconcile still judges the agent.
    markInterrupted(quietOperations(w.store));
    expect(w.store.getOperation(op.id)!.status).toBe('queued');
    await w.routes!.resumeOperations();
    await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('succeeded'));
    expect(w.store.listEvents([id], 50).some((e) => e.event === 'runtime.rebuilt')).toBe(true);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  // A previous boot's queued rebuild a budget pause holds back has no worker
  // here, only its row: a restore, a snapshot restore or a move that began
  // meanwhile made it roll itself back once the pause settled, the change it
  // carried lost. None begins under it (HB-0489 review, 7).
  it('a rebuild a budget pause holds back after a restart keeps a restore and a move from beginning, then applies its change', async () => {
    const CHANGED = 'claude-sonnet-5', date = '2026-09-28';
    const peerFetch = vi.fn(async () => { throw new Error('the other server is made up'); });
    let w = await makeWorld(undefined, 0, { peerFetch: peerFetch as never });
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.insertPeer({ id: 'peer', ownerId: w.owner, name: 'Other', url: 'https://example.invalid', secretRef: 'peer/other', createdAt: 'now' });
    await w.secrets.put('peer/other', 'made-up-peer-key');
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Spare Box', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', new MockProvider());
    mkdirSync(join(bdir, date), { recursive: true });
    writeFileSync(join(bdir, date, agentArchiveName(ref)), 'that-night');
    answerSnapshotRead(w.provider);
    const snap = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots`, headers: as(), payload: { label: 'before the change' } });
    expect(snap.statusCode, snap.body).toBe(201);
    // The change the rebuild carries, and the rebuild queued for it.
    w.store.setAIProfileModels('p1', [CHANGED]);
    w.store.setAgentModel(id, CHANGED);
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { checkpoint: false, was: { state: 'RUNNING', hostId: 'h1', runtimeRef: ref, migratedTo: null } }, { queued: true });
    // A budget's stop under way as the service stopped: its pause holds the rebuild back after the restart.
    const now = Date.now();
    w.store.setAgentHold(id, 'budget-pause', JSON.stringify({ month: monthKey(now, machineTz()), scope: MACHINE, at: new Date(now).toISOString() }));
    w = await restartWorld(w);
    newBootForTests();
    await w.routes!.resumeOperations();
    const queue = w.routes!.services.lifecycle.queue;
    expect(w.store.getOperation(op.id)!.status).toBe('queued');
    expect(queue.isInFlight(id)).toBe(false);
    const stops = vi.spyOn(w.provider, 'stop');
    const asks = {
      restore: () => w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: id, date } }),
      snapshot: () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots/${snap.json().id}/restore?wait=1`, headers: as() }),
      rehost: () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rehost?wait=1`, headers: as(), payload: { peerId: 'peer' } }),
      moveHost: () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2' } }),
    };
    for (const [what, ask] of Object.entries(asks)) {
      const r = await ask();
      expect([r.statusCode, r.json().error], what).toEqual([what === 'snapshot' ? 409 : 400, expect.stringMatching(/^A rebuild of this agent is not over yet\./)]);
    }
    expect(peerFetch).not.toHaveBeenCalled();
    expect(stops).not.toHaveBeenCalled();
    expect(w.store.listOperations([id], 20).map((o) => o.kind)).toEqual(['rebuild']);
    expect(w.store.getAgent(id)!.appliedModel).not.toBe(CHANGED);
    // The budget pass finds it running, so the pause never took: the hold
    // goes, and the rebuild runs, with the change it carried.
    await w.routes!.services.usage.budgets.runPass({ record: false });
    expect(w.store.agentHold(id, 'budget-pause')).toBeUndefined();
    const timer = w.routes!.startOperationRetryLoop(5);
    try {
      await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('succeeded'));
      await vi.waitFor(() => expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', appliedModel: CHANGED }));
    } finally { clearInterval(timer); }
    // Then a restore begins.
    expect((await asks.restore()).statusCode).toBe(200);
  });

  it.each([false, true])('retries a previous boot’s queued rebuild when its hold settles (paused=%s)', async paused => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!, ref = agent.runtimeRef!;
    const now = Date.now(), tz = machineTz(), month = monthKey(now, tz), at = new Date(now).toISOString();
    const intent = JSON.stringify({ month, scope: MACHINE, at });
    const budgets = w.routes!.services.usage.budgets, queue = w.routes!.services.lifecycle.queue;
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { was: agent }, { queued: true });
    const start = vi.spyOn(w.provider, 'start');
    newBootForTests();
    w.store.setAgentHold(id, 'budget-pause', intent);
    const requeue = vi.fn(() => {
      const queued = queue.kickRebuild(id, { resume: { opId: op.id, was: agent } });
      // A second budget stop claims the agent between queue admission and its slot.
      if (requeue.mock.calls.length === 1) w.store.setAgentHold(id, 'budget-pause', intent);
      return queued;
    });
    const ctx = { ...ctxFor(w), requeueRebuild: requeue };
    await resumeOperations(ctx);
    await retryHeldOperations(ctx);
    expect(requeue).not.toHaveBeenCalled();
    // The first stop never took. A budget pass observes the running runtime.
    await budgets.runPass({ record: false });
    expect(w.store.agentHold(id, 'budget-pause')).toBeUndefined();
    if (paused) {
      w.store.setBudget(MACHINE, w.owner, 1, 'pause', at);
      w.store.setCostDays(id, new Map([[dayKey(now, tz), 2]]));
    }
    await retryHeldOperations(ctx);
    await queue.inFlight(id);
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(w.store.agentHold(id, 'budget-pause')).toBe(intent);
    if (paused) {
      // The second stop took, but its status reply was lost before the SQLite write.
      await w.provider.stop(ref);
      expect(w.store.getAgent(id)?.state).toBe('RUNNING');
      await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {} });
      expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    }
    await budgets.runPass({ record: false });
    expect(w.store.agentHold(id, 'budget-pause')).toBeUndefined();
    await retryHeldOperations(ctx);
    await queue.inFlight(id);
    expect(w.store.getOperation(op.id)?.status).toBe(paused ? 'rolled_back' : 'succeeded');
    expect(w.store.getAgent(id)?.state).toBe(paused ? 'STOPPED' : 'RUNNING');
    if (paused) {
      expect(start).not.toHaveBeenCalled();
      expect(w.store.getAgent(id)?.rebuildOnStart).toBeTruthy();
      expect(w.store.openBudgetPauses(id)).toMatchObject([{ month, kind: 'pause' }]);
      await budgets.setMachineBudget(w.owner, 10, 'pause', w.owner);
      await queue.inFlight(id);
      await budgets.runPass({ record: false });
      expect(w.store.getAgent(id)?.state).toBe('RUNNING');
      expect(w.store.getAgent(id)?.rebuildOnStart).toBeUndefined();
      expect(w.store.openBudgetPauses(id)).toHaveLength(0);
      expect(start).toHaveBeenCalledTimes(1);
    }
  });

  it("one queued again is judged by staleRebuild against the agent as it was asked for", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { was: { state: 'RUNNING', hostId: 'h-elsewhere', runtimeRef: 'mock://elsewhere', migratedTo: null } }, { queued: true });
    newBootForTests();
    await w.routes!.resumeOperations();
    await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('rolled_back'));
    expect(w.store.getOperation(op.id)!.outcome).toMatch(/Not rebuilt: moved to another machine/);
  });

  it('Rebuild records a queued, then running, then finished operation, and Start is not refused by it', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as() });
    expect(res.statusCode).toBe(202);
    const op = w.store.listOperations([id])[0]!;
    expect(op.kind).toBe('rebuild');
    expect(w.store.activeOperationFor(id)).toBeUndefined();
    await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('succeeded'));
    // Its lines stay in the journal: the timeline has the rebuild's own events, not op.*.
    expect(w.store.listEvents([id], 50).filter((e) => e.event.startsWith('op.'))).toEqual([]);
  });

  // `restarting`: its gateway keeps quitting (HB-2095). Left REBUILDING, with its operation over, it had no Retry.
  for (const phase of ['running', 'stopped', 'restarting'] as const) {
    it(`a rebuild cut off after REBUILDING, its container ${phase}: reconcile's rule, recorded on the operation`, async () => {
      const w = await makeWorld();
      const id = await seedRunningAgent(w);
      const ref = w.store.getAgent(id)!.runtimeRef!;
      const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
      const runtime = w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)!;
      runtime.spec.buildRevision = 'replacement';
      op.step('replacing', { replacementRef: runtime.instanceRef });
      w.store.setAgentState(id, 'REBUILDING');
      if (phase === 'stopped') await w.provider.stop(ref);
      runtime.phase = phase;
      newBootForTests();
      markInterrupted(quietOperations(w.store));
      // Reconcile leaves it to the recovery (the operation is not over).
      await reconcileAgents(w.store, new Map([['mock', w.provider]]), () => {}, { markedRunning: () => {} });
      expect(w.store.getAgent(id)!.state).toBe('REBUILDING');
      await resumeOperations(ctxFor(w));
      const after = w.store.getOperation(op.id)!;
      if (phase === 'running') {
        expect(w.store.getAgent(id)!.state).toBe('RUNNING');
        expect(after.status).toBe('succeeded');
      } else {
        expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: 'The rebuild was interrupted — tap Retry.' });
        expect(after).toMatchObject({ status: 'failed', outcome: 'The rebuild was interrupted — tap Retry.' });
      }
      // Under a FAILED card nothing runs on (HB-2096).
      expect(runtime.phase).toBe(phase === 'running' ? 'running' : 'stopped');
    });
  }

  it("a rebuild cut off with its machine not answering stays interrupted (Start refused), and is settled when it answers", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const runtime = w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)!;
    runtime.spec.buildRevision = 'replacement';
    op.step('replacing', { replacementRef: runtime.instanceRef });
    w.store.setAgentState(id, 'REBUILDING');
    newBootForTests();
    const status = w.provider.status.bind(w.provider);
    w.provider.status = async () => ({ phase: 'unknown' }) as never;
    await resumeOperations(ctxFor(w));
    expect(w.store.getOperation(op.id)!.status).toBe('interrupted');
    expect(operationRefusal(w.store, id)).toMatch(/Rebuild was interrupted by a restart/);
    w.provider.status = status;
    await retryHeldOperations(ctxFor(w));
    expect(w.store.getOperation(op.id)!.status).toBe('succeeded');
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('a setup cut off before its container existed: FAILED "Setup was interrupted — tap Retry", on the record too', async () => {
    const w = await makeWorld();
    w.store.insertAgent({ id: 'a2', ownerId: w.owner, name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const op = beginOperation(quietOperations(w.store), 'provision', 'a2', {});
    newBootForTests();
    markInterrupted(quietOperations(w.store));
    await reconcileAgents(w.store, new Map([['mock', w.provider]]), () => {}, { markedRunning: () => {} });
    expect(w.store.getAgent('a2')!.state).toBe('PROVISIONING');
    await resumeOperations(ctxFor(w));
    expect(w.store.getAgent('a2')).toMatchObject({ state: 'FAILED', stateReason: 'Setup was interrupted — tap Retry.' });
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed', outcome: 'Setup was interrupted — tap Retry.' });
  });

  it('Retry records a setup operation with its outcome', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'FAILED', 'made up');
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/provision`, headers: as() });
    expect(res.statusCode).toBe(202);
    const op = w.store.listOperations([id])[0]!;
    expect(op.kind).toBe('provision');
    await vi.waitFor(() => expect(['succeeded', 'failed']).toContain(w.store.getOperation(op.id)!.status));
    const agent = w.store.getAgent(id)!;
    expect(w.store.getOperation(op.id)!.status).toBe(agent.state === 'FAILED' ? 'failed' : 'succeeded');
  });
});

// ---- a machine's operations: image copy, Back up now --------------------------

describe("a machine's operations", () => {
  async function runnerWorld() {
    const w = await makeWorld();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: { dockerHost: 'ssh://runner.example.org' }, createdAt: 'now' });
    return w;
  }

  it('an image copy cut off by a restart: failed with [Install again]; the page reads "interrupted", not idle', async () => {
    const w = await runnerWorld();
    const before = await w.f.inject({ method: 'GET', url: '/v1/hosts/h2/install-image', headers: as() });
    expect(before.json()).toEqual({ idle: true });
    const op = beginOperation(quietOperations(w.store), 'install-image', null, { image: 'hatchabot-runtime:latest', host: 'Test Runner' }, { hostId: 'h2', requestedBy: w.owner });
    newBootForTests();
    await w.routes!.resumeOperations();
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed', recovery: { actions: [{ action: 'install-again', label: 'Install again' }] } });
    const after = (await w.f.inject({ method: 'GET', url: '/v1/hosts/h2/install-image', headers: as() })).json();
    expect(after).toMatchObject({ done: true, ok: false, interrupted: true, operation: op.id });
    expect(after.error).toMatch(/interrupted by a restart/);
  });

  it("the Activity list shows a machine's operations to that machine's owner only", async () => {
    const w = await runnerWorld();
    const op = beginOperation(quietOperations(w.store), 'install-image', null, { host: 'Test Runner' }, { hostId: 'h2' });
    op.done('The runtime image was copied to Test Runner (1.0 GB).');
    const mine = (await w.f.inject({ method: 'GET', url: '/v1/events', headers: as() })).json();
    expect(mine).toContainEqual(expect.objectContaining({
      agentId: null, agentName: 'Test Runner', event: 'op.done', label: 'Image install: The runtime image was copied to Test Runner (1.0 GB).',
    }));
    const theirs = (await w.f.inject({ method: 'GET', url: '/v1/events', headers: as('someone-else') })).json();
    expect(theirs.some((e: { agentId: string | null }) => e.agentId === null)).toBe(false);
    // One agent's timeline never carries them.
    const id = await seedRunningAgent(w);
    const one = (await w.f.inject({ method: 'GET', url: `/v1/events?agentId=${id}`, headers: as() })).json();
    expect(one.some((e: { agentId: string | null }) => e.agentId === null)).toBe(false);
  });

  it('Back up now is recorded as an operation of this machine, and how it ended', async () => {
    const w = await makeWorld();
    const scripts = mkdtempSync(join(tmpdir(), 'hb-ops2-script-'));
    const script = join(scripts, 'backup.sh');
    writeFileSync(script, '#!/bin/sh\necho "made-up backup done"\n');
    chmodSync(script, 0o700);
    const prev = process.env.HATCHABOT_BACKUP_SCRIPT;
    process.env.HATCHABOT_BACKUP_SCRIPT = script;
    try {
      const res = await w.f.inject({ method: 'POST', url: '/v1/backups/run', headers: as() });
      expect(res.statusCode).toBe(200);
      const op = w.store.listMachineOperations(['h1'])[0]!;
      expect(op.kind).toBe('backup-run');
      await vi.waitFor(() => expect(w.store.getOperation(op.id)!.status).toBe('succeeded'));
      const evs = (await w.f.inject({ method: 'GET', url: '/v1/events', headers: as() })).json();
      expect(evs).toContainEqual(expect.objectContaining({ agentId: null, agentName: 'This machine', label: 'Backup: Backed up.' }));
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_BACKUP_SCRIPT; else process.env.HATCHABOT_BACKUP_SCRIPT = prev;
      rmSync(scripts, { recursive: true, force: true });
    }
  });

  it('a backup run cut off by a restart is recorded as failed (its set is incomplete)', async () => {
    const w = await makeWorld();
    const op = beginOperation(quietOperations(w.store), 'backup-run', null, {}, { hostId: 'h1' });
    newBootForTests();
    await w.routes!.resumeOperations();
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed' });
    expect(w.store.getOperation(op.id)!.outcome).toMatch(/interrupted by a restart/);
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const resumeCtx = (w: World): ResumeContext => ({
  afterStart: () => {},
  store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, sleep: async () => {}, providerForHost: () => w.provider,
});

/** The agent as a restart found it: still PROVISIONING, whatever its container did. */
const cutOffInSetup = (w: World, id: string) => (w.store as unknown as { db: { prepare(s: string): { run(...a: unknown[]): void } } })
  .db.prepare("UPDATE agents SET state = 'PROVISIONING' WHERE id = ?").run(id);

describe('a setup cut off after its runtime came up is finished, not just marked running (audit #082)', () => {
  it('its git source is cloned and its parked schedules go in, then it is RUNNING and the operation succeeded', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    cutOffInSetup(w, id);
    w.store.insertDataSource({ id: 'notes-repo', agentId: id, kind: 'git', access: 'ro', mountName: 'family-notes', repoUrl: 'https://example.com/household/family-notes.git', createdAt: 'now' });
    w.store.setPendingSchedules(id, [{ name: 'Weekly menu', message: 'Plan next week\'s dinners', cron: '0 9 * * 1', tz: 'UTC' }]);
    const op = beginOperation(quietOperations(w.store), 'provision', id, {});
    newBootForTests();
    await resumeOperations(resumeCtx(w));
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded' });
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    expect(w.provider.execLog.some((a) => a[0] === 'sh' && String(a[1] ?? '').includes('clone'))).toBe(true);
    expect(w.store.listDataSources(id)[0]?.syncedAt).toBeTruthy();
    expect(w.store.getPendingSchedules(id)).toHaveLength(0);
  });
});

describe('a setup or rebuild cut off with a dead container is FAILED, not busy for good (audit #083)', () => {
  it('setup: the recovery fails the agent with a Retry, and reconcile has nothing left to judge', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    cutOffInSetup(w, id);
    w.provider.status = async () => ({ phase: 'error', message: 'container state: dead' });
    const op = beginOperation(quietOperations(w.store), 'provision', id, {});
    newBootForTests();
    await resumeOperations(resumeCtx(w));
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: expect.stringMatching(/Setup was interrupted .*dead.* tap Retry/) });
    expect(w.store.getOperation(op.id)?.status).toBe('failed');
  });

  it('rebuild: reconcile fails a REBUILDING agent whose container reports an error', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    w.provider.status = async () => ({ phase: 'error', message: 'container state: dead' });
    await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {} });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: expect.stringMatching(/rebuild was interrupted .* tap Retry/) });
  });
});

describe('an archive a restart cut off parks its Discord bot too (audit #093)', () => {
  it('the finish after the restart parks it for the agent and takes the row off', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    await w.secrets.put('chan/discord-kitchen', 'made-up-discord-credential');
    w.store.insertChannel({ id: 'c-discord', agentId: id, kind: 'discord', accountId: 'kitchen-discord-app', secretRef: 'chan/discord-kitchen', deepLink: 'https://discord.com', createdAt: 'now' });
    setStepHookForTests((_op, step) => { if (step === 'archived') throw new SimulatedCrash(); });
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, headers: as() })).statusCode).toBe(502);
    setStepHookForTests(undefined);
    newBootForTests();
    await w.routes!.resumeOperations();
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'archive', status: 'succeeded' });
    expect(w.store.getAgent(id)?.state).toBe('ARCHIVED');
    expect(w.store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(w.store.discordBotArchivedFor(id, 'discord')?.applicationId).toBe('kitchen-discord-app');
  });

  it('a plain archive still parks it', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    await w.secrets.put('chan/discord-kitchen', 'made-up-discord-credential');
    w.store.insertChannel({ id: 'c-discord', agentId: id, kind: 'discord', accountId: 'kitchen-discord-app', secretRef: 'chan/discord-kitchen', deepLink: 'https://discord.com', createdAt: 'now' });
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, headers: as() })).statusCode).toBe(200);
    expect(w.store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(w.store.discordBotArchivedFor(id, 'discord')?.applicationId).toBe('kitchen-discord-app');
  });
});
