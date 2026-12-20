import { buffer } from 'node:stream/consumers';
/**
 * The full copy's file made through a stream (packExport, HB-0925): what a
 * large one and a failing gzip do to the process around it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { Transform } from 'node:stream';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { createCopies } from '../src/orchestrator/transfer/copies.js';
import type { ProvisionDeps } from '../src/orchestrator/provisioning/provisionDeps.js';
import { until } from './helpers/until.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { quietOperations } from './helpers/quietOperations.js';

/** When set, the gzip the export makes fails at its nth piece. */
const failing = vi.hoisted(() => ({ atPiece: 0, error: undefined as Error | undefined, made: [] as Transform[] }));
vi.mock('node:zlib', async (load) => {
  const real = await load<typeof import('node:zlib')>();
  return {
    ...real,
    createGzip: (...args: Parameters<typeof real.createGzip>) => {
      const gz = real.createGzip(...args) as Transform;
      failing.made.push(gz);
      if (!failing.atPiece) return gz;
      let n = 0;
      const transform = gz._transform.bind(gz);
      gz._transform = (chunk, enc, done) => (++n === failing.atPiece ? done(failing.error ?? new Error('made-up compression failure')) : transform(chunk, enc, done));
      return gz;
    },
  };
});

const { exportAgent, packExport, TransferError } = await import('../src/orchestrator/transfer/transfer.js');
type Manifest = Parameters<typeof packExport>[0];
const meta = { format: 'hatchabot-export', version: 1, agent: { name: 'Kitchen' }, state: '' } as unknown as Manifest;

/**
 * What the process says while `fn` runs, and once every gzip it made has closed and the loop has turned:
 * its warnings and the rejections nothing handled (a warning is emitted on the next tick, and a rejection
 * found unhandled once the microtasks run out). Not a time after (HB-1631).
 */
async function watch(fn: () => Promise<unknown>) {
  const warnings: string[] = [];
  const unhandled: unknown[] = [];
  const warned = (w: Error) => { warnings.push(`${w.name}: ${w.message}`); };
  const rejected = (r: unknown) => { unhandled.push(r); };
  process.on('warning', warned);
  process.on('unhandledRejection', rejected);
  try {
    const made = failing.made.length;
    const outcome = await fn().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
    await until('every gzip the export made to close', () => failing.made.slice(made).every((gz) => gz.closed));
    await new Promise((r) => setImmediate(r));
    return { outcome, warnings, unhandled };
  } finally {
    process.off('warning', warned);
    process.off('unhandledRejection', rejected);
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => { failing.atPiece = 0; failing.error = undefined; failing.made.length = 0; for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

/** Real pack/Store/copies code, with every runtime and secret boundary fake. */
async function exportWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-export-failure-'));
  const file = join(dir, 'state.db');
  let db = new Database(file);
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new Store(db), provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: 'owner', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: 'owner', name: 'Fixture source', vendor: 'anthropic', kind: 'api_key', model: 'fixture-model', secretRef: 'fixture/source', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: 'owner', name: 'Kitchen', slug: 'kitchen', aiProfileId: 'p1', hostId: 'h1', state: 'PROVISIONING', webOnly: true, sharedMemory: true, persona: 'helps cook', createdAt: 'now', updatedAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
  store.setAgentRuntimeRef('a1', runtimeRef);
  await provider.start(runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  provider.stateStore.set(runtimeRef, Buffer.from('made-up saved state'));
  const events: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const deps: ProvisionDeps & { afterStart: (agentId: string) => void } = { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, provider, secrets: { get: async () => { throw new Error('Unexpected secret read'); }, put: async () => {}, delete: async () => {} },
    channel: { kind: 'telegram' } as ProvisionDeps['channel'], sleep: async () => {}, log: (event, detail) => { events.push({ event, detail }); } };
  const copies = createCopies({ ...deps, channel: deps.channel as never, providerFor: () => provider, trace: () => deps.log!, embedder: () => undefined,
    kickProvision: () => {}, forgetAgent: () => {}, logError: () => {}, withCoreFilesTurn: (_id, fn) => fn(), afterStart: () => {} });
  const reopen = () => { db.close(); db = new Database(file); return new Store(db); };
  return { store, provider, deps, events, copies, runtimeRef, reopen };
}

describe('export recovers from packing failures (HB-1502)', () => {
  it('restarts a running agent exactly once after the gzip fails, preserving the original error', async () => {
    const w = await exportWorld();
    const start = vi.spyOn(w.provider, 'start');
    failing.atPiece = 2;
    failing.error = new Error('made-up compression failure');
    await expect(exportAgent(w.deps, 'a1')).rejects.toBe(failing.error);
    expect(start).toHaveBeenCalledExactlyOnceWith(w.runtimeRef);
    expect(w.store.getAgent('a1')).toMatchObject({ state: 'RUNNING' });
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('running');
    expect(w.store.getAgent('a1')?.exportedAt).toBeUndefined();
    expect(w.events.some(({ event }) => event === 'agent.exported')).toBe(false);
  });

  it.each([false, true])('leaves an originally stopped agent stopped, preserving its sleep mark: asleep=%s', async (asleep) => {
    const w = await exportWorld();
    await w.provider.stop(w.runtimeRef);
    w.store.setAgentState('a1', 'STOPPED');
    if (asleep) w.store.setHibernated('a1', '2026-01-01T00:00:00.000Z', 3);
    const before = w.store.getAgent('a1')!;
    const start = vi.spyOn(w.provider, 'start');
    failing.atPiece = 2;
    await expect(exportAgent(w.deps, 'a1')).rejects.toThrow('made-up compression failure');
    expect(start).not.toHaveBeenCalled();
    const after = w.store.getAgent('a1')!;
    expect(after.state).toBe('STOPPED');
    expect(after.hibernatedAt).toBe(before.hibernatedAt);
    expect(after.hibernateMark).toBe(before.hibernateMark);
    expect(after.exportedAt).toBeUndefined();
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('stopped');
  });

  it('a failed restart is visible after the download releases its hold and the Store reopens', async () => {
    const w = await exportWorld();
    const start = vi.spyOn(w.provider, 'start').mockRejectedValue(new Error('made-up runtime unavailable'));
    failing.atPiece = 2;
    failing.error = new Error('made-up compression failure');
    const error = await w.copies.download(w.store.getAgent('a1')!).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TransferError);
    expect(error).toMatchObject({ cause: failing.error, message: expect.stringMatching(/compression failure.*could not be started again.*runtime unavailable.*Press Start/s) });
    expect(start).toHaveBeenCalledExactlyOnceWith(w.runtimeRef);
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('stopped');
    expect(w.store.agentHold('a1', 'download-stop')).toBeUndefined();
    expect(isBusy('a1')).toBe(false);
    const reopened = w.reopen();
    expect(reopened.getAgent('a1')).toMatchObject({ state: 'STOPPED', stateReason: expect.stringMatching(/copy failed.*did not start again.*Press Start/s) });
    expect(reopened.getAgent('a1')?.exportedAt).toBeUndefined();
    expect(w.events).toContainEqual({ event: 'export.restart_failed', detail: expect.objectContaining({ agentId: 'a1', error: expect.stringContaining('runtime unavailable') }) });
  });

  it.each(['stopped-state', 'exported-at'] as const)('also restores the running source if saving %s fails after the stop', async (where) => {
    const w = await exportWorld();
    const error = new Error('made-up record write failure');
    const setState = w.store.setAgentState.bind(w.store);
    if (where === 'stopped-state') vi.spyOn(w.store, 'setAgentState').mockImplementation((id, next, reason) => {
      if (next === 'STOPPED') throw error;
      return setState(id, next, reason);
    });
    else vi.spyOn(w.store, 'setAgentExportedAt').mockImplementation(() => { throw error; });
    const start = vi.spyOn(w.provider, 'start');
    await expect(exportAgent(w.deps, 'a1', { purpose: 'run-elsewhere' })).rejects.toBe(error);
    expect(start).toHaveBeenCalledExactlyOnceWith(w.runtimeRef);
    expect(w.store.getAgent('a1')?.state).toBe('RUNNING');
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('running');
    expect(w.store.getAgent('a1')?.exportedAt).toBeUndefined();
  });

  it.each(['exported-at', 'timeline'] as const)('rolls back a sleeper’s final metadata and event if the %s write fails', async (where) => {
    const w = await exportWorld();
    await w.provider.stop(w.runtimeRef);
    w.store.setAgentState('a1', 'STOPPED');
    // An earlier wake and export must come back exactly, including wokenAt,
    // which clearing hibernation changes even when the runtime stays down.
    w.store.setHibernated('a1', null);
    w.store.setHibernated('a1', '2026-01-01T00:00:00.000Z', 3);
    w.store.setAgentExportedAt('a1', '2025-12-01T00:00:00.000Z');
    const before = w.store.getAgent('a1')!;
    const start = vi.spyOn(w.provider, 'start');
    const error = new Error('made-up final metadata failure');
    if (where === 'exported-at') {
      const save = w.store.setAgentExportedAt.bind(w.store);
      vi.spyOn(w.store, 'setAgentExportedAt').mockImplementation((id, at) => { save(id, at); throw error; });
    } else w.deps.log = (event, detail) => { w.store.recordEvent('a1', event, detail); throw error; };
    await expect(w.copies.download(w.store.getAgent('a1')!, false, 'run-elsewhere')).rejects.toBe(error);
    expect(start).not.toHaveBeenCalled();
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('stopped');
    expect(isBusy('a1')).toBe(false);
    // Read from a fresh Store/connection: rollback is persisted, not repaired
    // only on the object the exporter held.
    const reopened = w.reopen();
    const after = reopened.getAgent('a1')!;
    for (const key of ['state', 'hibernatedAt', 'hibernateMark', 'wokenAt', 'exportedAt'] as const) expect(after[key], key).toBe(before[key]);
    expect(reopened.listEvents(['a1']).some(({ event }) => event === 'agent.exported')).toBe(false);
  });

  it('does not mark a restarted runtime stopped if saving RUNNING fails, and keeps the packing failure as its cause', async () => {
    const w = await exportWorld();
    const setState = w.store.setAgentState.bind(w.store);
    vi.spyOn(w.store, 'setAgentState').mockImplementation((id, next, reason) => {
      if (next === 'RUNNING') throw new Error('made-up status write failure');
      return setState(id, next, reason);
    });
    const mark = vi.spyOn(w.store, 'markNotStarted');
    const start = vi.spyOn(w.provider, 'start');
    failing.atPiece = 2;
    failing.error = new Error('made-up compression failure');
    await expect(exportAgent(w.deps, 'a1')).rejects.toMatchObject({ cause: failing.error,
      message: expect.stringMatching(/compression failure.*agent restarted, but its status could not be saved.*status write failure/s) });
    expect(start).toHaveBeenCalledExactlyOnceWith(w.runtimeRef);
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('running');
    expect(mark).not.toHaveBeenCalled();
    expect(w.store.getAgent('a1')?.stateReason).toBeUndefined();
    expect(w.events.some(({ event }) => event === 'export.restart_failed')).toBe(false);
  });

  it('preserves both failure causes even when recording the failed restart also fails', async () => {
    const w = await exportWorld();
    vi.spyOn(w.provider, 'start').mockRejectedValue(new Error('made-up runtime unavailable; password=fixture-only'));
    vi.spyOn(w.store, 'markNotStarted').mockImplementation(() => { throw new Error('made-up marker write failure'); });
    w.deps.log = () => { throw new Error('made-up timeline write failure'); };
    failing.atPiece = 2;
    failing.error = new Error('made-up compression failure');
    const error = await exportAgent(w.deps, 'a1').catch((err: unknown) => err);
    expect(error).toMatchObject({ cause: failing.error, message: expect.stringMatching(/compression failure.*runtime unavailable.*Press Start/s) });
    expect((error as Error).message).not.toContain('fixture-only');
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('stopped');
  });

  it('a simulated process death during packing does not run ordinary failure recovery', async () => {
    const w = await exportWorld();
    const start = vi.spyOn(w.provider, 'start');
    failing.atPiece = 2;
    failing.error = new SimulatedCrash();
    await expect(exportAgent(w.deps, 'a1')).rejects.toBe(failing.error);
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
  });

  it('keeps a successful export stopped without attempting recovery', async () => {
    const w = await exportWorld();
    const start = vi.spyOn(w.provider, 'start');
    const file = await w.copies.download(w.store.getAgent('a1')!, false, 'run-elsewhere');
    expect((await buffer(file.data)).length).toBe(file.length);
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getAgent('a1')).toMatchObject({ state: 'STOPPED', exportedAt: expect.any(String) });
    expect((await w.provider.status(w.runtimeRef)).phase).toBe('stopped');
    expect(w.store.agentHold('a1', 'download-stop')).toBeUndefined();
    expect(isBusy('a1')).toBe(false);
  });
});

describe('the full copy\'s file through a stream (review of HB-0925)', () => {
  it('a large export makes it with no warning from the process', async () => {
    // 16 MiB: some thirty pieces, many of them waiting for the gzip to drain.
    const seen = await watch(() => packExport(meta, randomBytes(16 * 1024 * 1024)));
    expect(seen.outcome.ok).toBe(true);
    expect(seen.warnings).toEqual([]);
  });

  it('a gzip that fails part way rejects the export, and leaves no rejection unhandled', async () => {
    failing.atPiece = 12;
    const seen = await watch(() => packExport(meta, randomBytes(16 * 1024 * 1024)));
    expect(seen.outcome).toMatchObject({ ok: false, e: { message: 'made-up compression failure' } });
    expect(seen.unhandled).toEqual([]);
    expect(seen.warnings).toEqual([]);
  });
});
