/**
 * What the operations' journal says is on the disk before the step it leads to
 * (src/store/journalSync.ts, HB-2189). SQLite writes a commit to its log and,
 * as better-sqlite3 opens it, does not sync it: a power cut takes back what
 * was written since, up to half a minute, while what Docker did stays done.
 *
 * The disk here is a copy of the database's files: as they were when Linux last
 * wrote them out by itself (a test says when), then as they are at each sync.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MockProvider } from '../src/providers/mockProvider.js';
import { agentArchiveName, restoreAgentFromBackup } from '../src/orchestrator/backups/backupFiles.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { beginOperation, newBootForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import { recoverOperation, resumeOperations, type ResumeContext } from '../src/orchestrator/lifecycle/operationsResume.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { Store } from '../src/store/store.js';
import { seedRunningAgent, OWNER, type World } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { testWorld } from './helpers/testWorld.js';

const onSync = vi.hoisted(() => ({ call: undefined as ((fd: number) => void) | undefined }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fdatasyncSync = (fd: number) => { onSync.call?.(fd); fs.fdatasyncSync(fd); };
  return { ...fs, fdatasyncSync, default: { ...fs, fdatasyncSync } };
});

const dirs: string[] = [];
afterEach(() => {
  onSync.call = undefined;
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'hb-journal-')); dirs.push(d); return d; };

/** The database at `home`, and what the disk has of it. */
function disk() {
  const dir = folder(), home = join(dir, 'home'), kept = join(dir, 'disk');
  mkdirSync(home);
  const written = () => { rmSync(kept, { recursive: true, force: true }); cpSync(home, kept, { recursive: true }); };
  onSync.call = written;
  return { path: join(home, 'fleet.sqlite'), written, afterThePowerCut: () => new Database(join(kept, 'fleet.sqlite')) };
}

/** One agent with a memory, in an installation whose database is a file. */
async function household(running: boolean) {
  const d = disk();
  const w = { ...testWorld({ localOwner: OWNER, db: new Database(d.path) }), owner: OWNER } as unknown as World;
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up');
  const id = await seedRunningAgent(w, { name: 'Garden Notes', slug: 'garden-notes', accountId: 'gardennotesbot', memory: 'remembered' });
  const ref = w.store.getAgent(id)!.runtimeRef!;
  if (!running) { await w.provider.stop(ref); w.store.setAgentState(id, 'STOPPED'); }
  const common = { afterStart: () => {}, opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, sleep: async () => {} };
  const target = new MockProvider();
  /** The power goes in the middle of a call: nothing after it happens, and nothing more reaches the disk. */
  const powerGoes = () => { onSync.call = undefined; throw new SimulatedCrash(); };
  /** Hatchabot started again on what the disk kept; the machines are as they were left. */
  const nextStart = () => {
    clearBusy(id); newBootForTests();
    const store = new Store(d.afterThePowerCut());
    const ctx: ResumeContext = { ...common, store, operations: quietOperations(store), answers: async () => true, providerForHost: (h) => (h === 'h2' ? target : w.provider) };
    return { store, ctx };
  };
  return { d, w, id, ref, common, target, powerGoes, nextStart };
}

describe('a power cut in the middle of an operation', () => {
  it('a move that has just deleted the copy it left goes on where the agent is, not back to the copy that is gone', async () => {
    const { d, w, id, ref, common, target, powerGoes, nextStart } = await household(false);
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock2', name: 'Attic', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', target);
    // Linux writes the log out by itself as the copy arrives; nothing after that but what is synced.
    const copyIn = target.importStateFromFile.bind(target);
    target.importStateFromFile = async (...a) => { await copyIn(...a); d.written(); };
    const destroy = w.provider.destroy.bind(w.provider);
    w.provider.destroy = async (...a) => { await destroy(...a); powerGoes(); };
    await expect(moveAgentToHost({ ...common, store: w.store, operations: quietOperations(w.store), source: w.provider, target }, id, 'h2'))
      .rejects.toBeInstanceOf(SimulatedCrash);
    expect(target.stateStore.get(ref)?.toString()).toBe('remembered');
    w.provider.destroy = destroy;

    const { store, ctx } = nextStart();
    await resumeOperations(ctx);
    expect(target.stateStore.get(ref)?.toString(), 'its memory, on the only machine that had it').toBe('remembered');
    expect(store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'STOPPED' });
    expect(store.listOperations([id])[0]).toMatchObject({ kind: 'move-host', status: 'succeeded', outcome: 'Moved to Attic.' });
  });

  it('a restore from a backup cut off as it writes that night in still has the copy of how it was', async () => {
    const { d, w, id, ref, common, powerGoes, nextStart } = await household(true);
    const backups = folder(), before = process.env.HATCHABOT_BACKUP_DIR;
    process.env.HATCHABOT_BACKUP_DIR = backups;
    try {
      mkdirSync(join(backups, '2026-12-26'));
      writeFileSync(join(backups, '2026-12-26', agentArchiveName(ref)), 'that night');
      // Linux writes the log out by itself as the agent has stopped for it.
      const copyOut = w.provider.exportStateToFile.bind(w.provider);
      w.provider.exportStateToFile = async (...a) => { d.written(); await copyOut(...a); };
      const copyIn = w.provider.importStateFromFile.bind(w.provider);
      w.provider.importStateFromFile = async () => { w.provider.stateStore.set(ref, Buffer.from('half of that night')); powerGoes(); };
      await expect(restoreAgentFromBackup({ ...common, store: w.store, operations: quietOperations(w.store), provider: w.provider }, id, '2026-12-26'))
        .rejects.toBeInstanceOf(SimulatedCrash);
      w.provider.importStateFromFile = copyIn;

      const { store, ctx } = nextStart();
      await resumeOperations(ctx);
      const op = store.listOperations([id])[0]!;
      expect(op, 'half written: not started, and the owner is asked').toMatchObject({ kind: 'restore-backup', status: 'held' });
      expect((await w.provider.status(ref)).phase).toBe('stopped');
      await recoverOperation(ctx, op.id, 'put-back');
      expect(w.provider.stateStore.get(ref)?.toString()).toBe('remembered');
    } finally {
      if (before === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = before;
    }
  });
});

describe('the sync of the journal', () => {
  const row = (id: string) => ({ id, agentId: 'a1', kind: 'rebuild' as const, requestedAt: '2026-12-27T10:00:00.000Z', params: {}, status: 'running' as const, bootId: 'b', updatedAt: '2026-12-27T10:00:00.000Z' });
  /** What another reader of the database finds committed at each sync. */
  function watched(path = join(folder(), 'fleet.sqlite')) {
    const store = new Store(new Database(path));
    const seen: string[] = [];
    const other = new Database(path, { readonly: true });
    onSync.call = () => { seen.push(other.prepare('SELECT id, step FROM operations ORDER BY id').all().map((r) => { const o = r as { id: string; step: string | null }; return `${o.id}:${o.step ?? '-'}`; }).join(' ')); };
    return { store, seen };
  }

  it('comes after each write has committed, and once for all that commits with it', () => {
    const { store, seen } = watched();
    store.insertOperation(row('op1'));
    store.updateOperation('op1', { step: 'stopped' });
    expect(seen).toEqual(['op1:-', 'op1:stopped']);
    seen.length = 0;
    store.transact(() => {
      store.insertOperation(row('op2'));
      store.transact(() => { store.updateOperation('op2', { step: 'stopped' }); store.updateOperation('op1', { step: 'exported' }); });
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(['op1:exported op2:stopped']);
  });

  it('is not asked for by other writes, nor by one that was rolled back; the next one is synced', () => {
    const { store, seen } = watched();
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    expect(() => store.transact(() => { store.insertOperation(row('op1')); throw new Error('no'); })).toThrow('no');
    expect(seen).toEqual([]);
    store.transact(() => {
      expect(() => store.transact(() => { store.insertOperation(row('op1')); throw new Error('no'); })).toThrow('no');
      store.insertOperation(row('op2'));
    });
    expect(seen).toEqual(['op2:-']);
  });

  it('is asked for by every method that writes an operation’s row, but the one always committed with a step', () => {
    const src = join(import.meta.dirname, '../src');
    const asks: Record<string, boolean> = {};
    for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith('.ts') || f.endsWith('schemaVersion.ts')) continue;
      for (const method of readFileSync(join(src, f), 'utf8').split(/^ {2}\}$/m)) {
        if (/(?:INSERT INTO|UPDATE) operations\b/.test(method)) asks[/^ {2}(\w+)\(/m.exec(method)?.[1] ?? f] = method.includes('this.#journal.written(this.db)');
      }
    }
    // recordRebuildPredecessor: rebuild.ts commits it with its `replacing` step.
    expect(asks).toEqual({ insertOperation: true, updateOperation: true, recordRebuildPredecessor: false });
  });

  it('that fails does not fail the operation, and is said once', () => {
    const { store } = watched();
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onSync.call = () => { throw Object.assign(new Error('EIO: i/o error, fdatasync'), { code: 'EIO' }); };
    const op = beginOperation(quietOperations(store), 'rebuild', 'a1', {});
    op.step('replacing');
    op.done('Rebuilt.');
    expect(store.getOperation(op.id)).toMatchObject({ status: 'succeeded', step: 'replacing' });
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('is of the log beside the real database when its path is a link, and there is none in memory', () => {
    const dir = folder(), real = join(dir, 'real.sqlite'), link = join(dir, 'fleet.sqlite');
    new Database(real).close();
    symlinkSync(real, link);
    const store = new Store(new Database(link));
    const synced: number[] = [];
    onSync.call = (fd) => { synced.push(fstatSync(fd).ino); };
    store.insertOperation(row('op1'));
    expect(existsSync(`${link}-wal`)).toBe(false);
    expect(synced).toEqual([statSync(`${real}-wal`).ino]);
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    new Store(new Database(':memory:')).insertOperation(row('op1'));
    expect(synced).toHaveLength(1);
    expect(warned).not.toHaveBeenCalled();
  });
});
