import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import type { RuntimeProvider, RuntimeStatus } from '../src/providers/provider.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { refreshOpsAgentTools } from '../src/orchestrator/ops/opsToolsRefresh.js';
import { createPower } from '../src/orchestrator/lifecycle/power.js';
import { createHosts } from '../src/orchestrator/machines/hosts.js';
import { settleStartsOwedOn } from '../src/orchestrator/coordination/operations.js';
import { isBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { rollbackMarkPath, takeRollbackMark } from '../src/store/rollbackMark.js';

const clean: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); while (clean.length) clean.pop()!(); });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'hatchabot-tools-recovery-'));
  let db = new Database(join(dir, 'store.db'));
  let store = new Store(db);
  clean.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  store.insertAgent({ id: 'ops1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'mock://ops1', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now' } as never);
  store.setAppliedAppVersion('ops1', 'old-tools');
  let status: RuntimeStatus = { phase: 'running', healthy: true };
  const provider = {
    status: vi.fn(async () => status),
    stop: vi.fn(async () => { status = { phase: 'stopped' }; }),
    start: vi.fn(async () => { status = { phase: 'running', healthy: true }; }),
  };
  const providerFor = () => provider as unknown as RuntimeProvider;
  return {
    get store() { return store; }, get db() { return db; }, dbPath: join(dir, 'store.db'), provider, providerFor,
    get status() { return status; }, set status(next: RuntimeStatus) { status = next; },
    refresh: (key = 'new-tools') => refreshOpsAgentTools(store, providerFor, 'ops1', key),
    restart: async () => {
      db.close(); db = new Database(join(dir, 'store.db')); store = new Store(db);
      await reconcileAgents(store, providerFor, () => {});
    },
  };
}

describe('manager tool refresh survives interruption (HB-1478)', () => {
  it('reopens the stored intent after the stop took effect, reconciles, and starts the manager', async () => {
    const w = world();
    w.provider.stop.mockImplementationOnce(async () => { w.status = { phase: 'stopped' }; throw new Error('simulated process exit'); });
    await expect(w.refresh()).rejects.toThrow('simulated process exit');
    await w.restart();
    expect(w.store.getAgent('ops1')?.state).toBe('STOPPED');
    expect(await w.refresh()).toBe(true);
    expect(w.status.phase).toBe('running');
    expect(w.store.getAgent('ops1')?.state).toBe('RUNNING');
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
  });
});

describe('manager tools recovery keeps its ownership through final writes', () => {
  const hold = (w: ReturnType<typeof world>) => w.store.agentHold('ops1', 'ops-tools-restart');
  const owe = (w: ReturnType<typeof world>) => w.store.setAgentHold('ops1', 'ops-tools-restart', JSON.stringify({ hostId: 'h1', runtimeRef: 'mock://ops1' }));

  it('refreshes once and does not restart an already current manager', async () => {
    const w = world();
    expect(await w.refresh()).toBe(true);
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    expect(w.provider.start).toHaveBeenCalledTimes(1);
    expect(hold(w)).toBeUndefined();
  });

  it('forced (the boot\'s door opened only once Docker answered, HB-1718): restarts a running manager whose tools are current, through the same hold, and never a stopped one', async () => {
    const w = world();
    expect(await w.refresh()).toBe(true);
    expect(await refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { force: true })).toBe(true);
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    expect(w.provider.start).toHaveBeenCalledTimes(2);
    expect(hold(w)).toBeUndefined();
    // A Stop the owner pressed is still theirs.
    w.status = { phase: 'stopped' };
    w.store.setAgentState('ops1', 'STOPPED');
    expect(await refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { force: true })).toBe(false);
    expect(w.provider.start).toHaveBeenCalledTimes(2);
  });

  it.each(['RUNNING', 'STOPPED'] as const)('does not start a deliberately stopped container with a %s record and no owed restart', async (state) => {
    const w = world();
    w.status = { phase: 'stopped' };
    w.store.setAgentState('ops1', state);
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
    expect(hold(w)).toBeUndefined();
  });

  it('does not stop anything when the durable intent cannot be saved', async () => {
    const w = world();
    vi.spyOn(w.store, 'setAgentHold').mockImplementationOnce(() => { throw new Error('intent write refused'); });
    await expect(w.refresh()).rejects.toThrow('intent write refused');
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('retries an interruption before the stop acted and leaves the reservation free after failure', async () => {
    const w = world();
    w.provider.stop.mockRejectedValueOnce(new Error('exit before stop'));
    await expect(w.refresh()).rejects.toThrow('exit before stop');
    expect(hold(w)).toBeDefined();
    expect(isBusy('ops1')).toBe(false);
    await w.restart();
    expect(await w.refresh()).toBe(true);
    expect(hold(w)).toBeUndefined();
  });

  it('keeps a failed start owed and uses the next boot\'s current tool list', async () => {
    const w = world();
    w.provider.start.mockRejectedValueOnce(new Error('start refused'));
    await expect(w.refresh()).rejects.toThrow('start refused');
    expect(hold(w)).toBeDefined();
    await w.restart();
    expect(await w.refresh('newer-tools')).toBe(true);
    expect(w.store.appliedAppVersion('ops1')).toBe('newer-tools');
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    expect(hold(w)).toBeUndefined();
  });

  it.each(['setAppliedAppVersion', 'clearAgentHold'] as const)('a final %s failure rolls back the records and leaves recovery possible after reopening the database', async (method) => {
    const w = world();
    vi.spyOn(w.store, method).mockImplementationOnce(() => { throw new Error('final write refused'); });
    await expect(w.refresh()).rejects.toThrow('final write refused');
    expect(w.status.phase).toBe('running');
    expect(w.store.appliedAppVersion('ops1')).toBe('old-tools');
    expect(hold(w)).toBeDefined();
    await w.restart();
    expect(await w.refresh()).toBe(true);
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
    expect(hold(w)).toBeUndefined();
  });

  it('an interrupted owner Stop cancels the owed restart before Docker stops it', async () => {
    const w = world(); owe(w);
    const power = createPower({ store: w.store, providerFor: w.providerFor, disownPauseOnStop: () => {} } as never);
    w.provider.stop.mockImplementationOnce(async () => {
      expect(hold(w)).toBeUndefined();
      w.status = { phase: 'stopped' };
      throw new Error('exit during owner stop');
    });
    await expect(power.stopRunning('ops1', (a) => a)).rejects.toThrow('exit during owner stop');
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('an interrupted host drain cancels the owed restart before Docker stops it', async () => {
    const w = world(); owe(w);
    const hosts = createHosts({ store: w.store, providerFor: w.providerFor, disownPauseOnStop: () => {}, trace: () => () => {} } as never, {} as never);
    w.provider.stop.mockImplementationOnce(async () => {
      expect(hold(w)).toBeUndefined();
      w.status = { phase: 'stopped' };
      throw new Error('exit during drain');
    });
    const result = await hosts.drain(w.store.getHost('h1')!);
    expect(result.stopped).toBe(0);
    expect(result.skipped).toHaveLength(1);
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it.each(['owner-start', 'owner-stop', 'host-drain', 'budget-pause'] as const)('%s takes over the owed start', async (by) => {
    const w = world(); owe(w);
    w.status = { phase: 'stopped' };
    settleStartsOwedOn(w.store, 'ops1', by);
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('a rollback discards a start an older release might have superseded', async () => {
    const w = world(); owe(w);
    w.status = { phase: 'stopped' };
    writeFileSync(rollbackMarkPath(w.dbPath), new Date(Date.now() + 1000).toISOString());
    expect(takeRollbackMark(w.store, w.dbPath)?.dropped.map((k) => k.kind)).toContain('ops-tools-restart');
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('does not apply old restart intent to a replacement container', async () => {
    const w = world(); owe(w);
    w.db.prepare('UPDATE agents SET runtime_ref = ? WHERE id = ?').run('mock://replacement', 'ops1');
    expect(await w.refresh()).toBe(false);
    expect(hold(w)).toBeUndefined();
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('does not act on a record changed while its status was being read', async () => {
    const w = world(); owe(w);
    w.provider.status.mockImplementationOnce(async () => {
      w.db.prepare('UPDATE agents SET runtime_ref = ? WHERE id = ?').run('mock://replacement', 'ops1');
      return { phase: 'running', healthy: true };
    });
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('does not interfere with a lifecycle reservation already held', async () => {
    const w = world();
    const release = markBusy('ops1', 'rebuild');
    try { await expect(w.refresh()).rejects.toThrow('Another operation'); }
    finally { release(); }
    expect(hold(w)).toBeUndefined();
    expect(w.provider.stop).not.toHaveBeenCalled();
  });
});
