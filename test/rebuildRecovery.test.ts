import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { CommandNotStartedError, type ExecResult } from '../src/providers/provider.js';
import { embedKeyHash } from '../src/embedder/embedder.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { createOperationRecorder, beginOperation, newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { recoverOperation, resumeOperations, retryHeldOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import * as connections from '../src/orchestrator/google/googleConnections.js';
import * as readiness from '../src/orchestrator/provisioning/readiness.js';
import { dayKey, machineTz, monthKey } from '../src/orchestrator/usage/budgets.js';
import { onShell } from './helpers/modelCommands.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { createTrace } from '../src/orchestrator/coordination/trace.js';
import { quietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';

afterEach(() => vi.restoreAllMocks());

function context(w: World, store = w.store) {
  return { store, operations: quietOperations(store), secrets: w.secrets, channel: w.channel,
    providerForHost: () => w.provider, sleep: async () => {}, afterStart: () => {}, opsDoor: NO_OPS_DOOR };
}

it.each(['boot', 'retry'] as const)('a %s pass finishing last leaves the earlier completion and the owner’s later Stop alone', async last => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const spec = { ...w.provider.lastSpec!, buildRevision: 'replacement' };
    const { runtimeRef, instanceRef } = await w.provider.provision(spec);
    op.step('replacing', { replacementRef: instanceRef });
    await w.provider.start(runtimeRef);
    newBootForTests();
    let release!: () => void;
    const waiting = new Promise<void>(r => { release = r; });
    vi.spyOn(w.provider, 'status').mockImplementationOnce(async () => { await waiting; return { phase: 'running', healthy: true }; });
    const ctx = context(w);
    // Both entry points see an interrupted record, including when the timer goes first.
    w.store.updateOperation(op.id, { status: 'interrupted' });
    const late = last === 'boot' ? resumeOperations(ctx) : retryHeldOperations(ctx);
    try {
      await (last === 'boot' ? retryHeldOperations(ctx) : resumeOperations(ctx));
      expect(op.get().status).toBe('succeeded');
      const outcome = op.get().outcome;
      const stopped = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() });
      expect(stopped.statusCode).toBe(200);
      release();
      await late;
      expect(op.get().outcome).toBe(outcome);
      expect(w.store.getAgent(id)?.state).toBe('STOPPED');
      expect((await w.provider.status(w.store.getAgent(id)!.runtimeRef!)).phase).toBe('stopped');
    } finally { release(); await late; }
  } finally { await w.f.close(); }
});

it.each(['absent', 'error'])('a stale %s reply cannot fail a healthy rebuild while the other pass is finishing it', async reply => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const spec = { ...w.provider.lastSpec!, buildRevision: 'replacement' };
    const { runtimeRef, instanceRef } = await w.provider.provision(spec);
    op.step('replacing', { replacementRef: instanceRef });
    await w.provider.start(runtimeRef);
    newBootForTests();
    const absent = deferred(), finishing = deferred(), resumeHook = deferred();
    vi.spyOn(w.provider, 'status').mockImplementationOnce(async () => {
      await absent.promise;
      if (reply === 'error') throw new Error('fixture provider unavailable');
      return { phase: 'absent' };
    });
    const hook = readiness.runRebuildHook;
    vi.spyOn(readiness, 'runRebuildHook').mockImplementationOnce(async (...args) => {
      finishing.resolve();
      await resumeHook.promise;
      return hook(...args);
    });
    const boot = resumeOperations(context(w));
    const retry = retryHeldOperations(context(w));
    try {
      await finishing.promise;
      absent.resolve();
      await boot;
      expect(op.get().status).toBe('interrupted');
      expect(w.store.getAgent(id)?.state).toBe('REBUILDING');
    } finally { absent.resolve(); resumeHook.resolve(); await Promise.all([boot, retry]); }
    expect(op.get().status).toBe('succeeded');
  } finally { await w.f.close(); }
});

it.each(["NEW.status = 'succeeded'", "NEW.step = 'rebuilt'"])('reopens SQLite after finishing the healthy container and losing the write at %s', async failsWhen => {
  const w = await makeWorld();
  const dir = mkdtempSync(join(tmpdir(), 'hb-rebuild-'));
  const path = join(dir, 'store.sqlite');
  let db: Database.Database | undefined;
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const spec = { ...w.provider.lastSpec!, buildRevision: 'replacement' };
    const { runtimeRef, instanceRef } = await w.provider.provision(spec);
    op.step('replacing', { replacementRef: instanceRef });
    await w.provider.start(runtimeRef);
    await w.db!.backup(path);
    db = new Database(path);
    let store = new Store(db);
    db.exec(`CREATE TEMP TRIGGER fail_result BEFORE UPDATE ON operations WHEN ${failsWhen}
      BEGIN SELECT RAISE(ABORT, 'fixture outcome write failed'); END`);
    newBootForTests();
    const hook = vi.spyOn(readiness, 'runRebuildHook');
    await resumeOperations(context(w, store));
    expect((await w.provider.status(store.getAgent(id)!.runtimeRef!)).phase).toBe('running');
    expect(store.getOperation(op.id)?.status).toBe('held');
    expect(store.getOperation(op.id)?.outcome).toContain('fixture outcome write failed');
    db.close();
    db = new Database(path);
    store = new Store(db);
    newBootForTests();
    const provision = vi.spyOn(w.provider, 'provision');
    const start = vi.spyOn(w.provider, 'start');
    const settled = await recoverOperation(context(w, store), op.id, 'retry');
    expect(settled.status).toBe('succeeded');
    expect(store.getAgent(id)?.state).toBe('RUNNING');
    expect(provision).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(hook).toHaveBeenCalledTimes(1);
  } finally { db?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('a rebuild applies only the next-start request present when its spec was rendered', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const queue = w.routes!.services.lifecycle.queue;
    queue.oweRebuild(id);
    let newer: string | undefined;
    const make = w.provider.provision.bind(w.provider);
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      newer = queue.oweRebuild(id);
      return make(spec);
    });
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    expect(w.store.listOperations([id])[0]?.status).toBe('succeeded');
    expect(newer).toBeTruthy();
    expect(w.store.getAgent(id)?.rebuildOnStart).toBe(newer);
  } finally { await w.f.close(); }
});

it.each([
  ['result marker', "NEW.step = 'rebuilt'"],
  ['final outcome', "NEW.status = 'succeeded'"],
  ['both outcomes', "NEW.status IN ('succeeded','interrupted')"],
])('a queued rebuild can recover a failed %s write', async (write, condition) => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.db!.exec(`CREATE TEMP TRIGGER fail_result BEFORE UPDATE ON operations WHEN ${condition}
      BEGIN SELECT RAISE(ABORT, 'fixture outcome write failed'); END`);
    const provision = vi.spyOn(w.provider, 'provision');
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id)?.catch(() => {});
    const op = w.store.listOperations([id])[0]!;
    w.db!.exec('DROP TRIGGER fail_result');
    if (write === 'result marker') {
      expect(op.status).toBe('held');
      const page = (await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() })).json();
      expect(page.operation).toMatchObject({ id: op.id, status: 'held', recovery: { recommended: 'retry' } });
      const activity = (await w.f.inject({ method: 'GET', url: '/v1/events', headers: as() })).json();
      expect(JSON.stringify(activity)).not.toContain(op.id);
      const entry = readFileSync('docs/troubleshooting/agents-builds-and-rebuilds-1.md', 'utf8')
        .split('### A rebuild finishes, then a restart')[1]!.split('###')[0]!;
      expect(entry.match(/- \*\*Check:.*$/m)?.[0]).toMatch(/Alerts.*journal/i);
      expect(w.store.getAgent(id)?.state).toBe('REBUILDING');
      await recoverOperation(context(w), op.id, 'retry');
    } else {
      expect(op).toMatchObject({ status: write === 'both outcomes' ? 'running' : 'interrupted', step: 'rebuilt' });
      await retryHeldOperations(context(w));
    }
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
    expect(provision).toHaveBeenCalledTimes(1);
  } finally { await w.f.close(); }
});

it('a budget stop observed during rebuild recovery still settles after a failed outcome write', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!;
    const now = Date.now(), at = new Date(now).toISOString(), tz = machineTz();
    w.store.setCostDays(id, new Map([[dayKey(now, tz), 25]]));
    w.store.setBudget(id, agent.ownerId, 20, 'pause', at);
    w.store.addBudgetPause(id, monthKey(now, tz), id, at);
    w.store.setAgentState(id, 'REBUILDING');
    await w.provider.stop(agent.runtimeRef!);
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { budgetResume: true });
    w.store.recordRebuildPredecessor(op.id, w.provider.runtimes.get(agent.runtimeRef!)!.instanceRef);
    w.db!.exec(`CREATE TEMP TRIGGER fail_result BEFORE UPDATE OF status ON operations WHEN NEW.status = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'fixture outcome write failed'); END`);
    newBootForTests();
    await resumeOperations(context(w));
    expect(op.get().status).toBe('held');
    w.db!.exec('DROP TRIGGER fail_result');
    const settled = await recoverOperation(context(w), op.id, 'retry');
    expect(settled).toMatchObject({ status: 'succeeded', outcome: expect.stringContaining('rebuilt at its next start') });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', rebuildOnStart: expect.any(String) });
    expect((await w.provider.status(agent.runtimeRef!)).phase).toBe('stopped');
  } finally { await w.f.close(); }
});


it('waits for a gateway that is away for a moment as the finish of a rebuild a restart cut off ends (HB-2098)', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const { runtimeRef, instanceRef } = await w.provider.provision({ ...w.provider.lastSpec!, buildRevision: 'replacement' });
    op.step('replacing', { replacementRef: instanceRef });
    await w.provider.start(runtimeRef);
    const rt = w.provider.runtimes.get(runtimeRef)!;
    let waits = 0;
    newBootForTests();
    await resumeOperations({ ...context(w),
      logFor: () => (event) => { if (event === 'runtime.rebuilt') rt.phase = 'restarting'; },
      sleep: async () => { if (rt.phase === 'restarting' && ++waits === 60) rt.phase = 'running'; } });
    expect(waits).toBe(60);
    expect(op.get().status).toBe('succeeded');
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  } finally { await w.f.close(); }
});

/**
 * A rebuild or a setup cut off with its container up and its gateway away: too
 * busy to answer, or it quit and Docker is starting it again. `back`: it answers.
 */
async function cutOff(w: World, what: 'a rebuild' | 'a rebuild not begun' | 'a setup', how: 'busy' | 'restarting', seed: Parameters<typeof seedRunningAgent>[1] = {}) {
  const id = await seedRunningAgent(w, seed);
  const ref = w.store.getAgent(id)!.runtimeRef!;
  const op = beginOperation(quietOperations(w.store), what === 'a setup' ? 'provision' : 'rebuild', id, what === 'a setup' ? {} : { buildRevision: 'replacement' });
  if (what === 'a setup') w.db!.prepare("UPDATE agents SET state = 'PROVISIONING' WHERE id = ?").run(id);
  else {
    w.store.setAgentState(id, 'REBUILDING');
    w.store.recordRebuildPredecessor(op.id, w.provider.runtimes.get(ref)!.instanceRef);
  }
  if (what === 'a rebuild') {
    const { instanceRef } = await w.provider.provision({ ...w.provider.lastSpec!, buildRevision: 'replacement' });
    op.step('replacing', { replacementRef: instanceRef });
    await w.provider.start(ref);
  }
  const container = w.provider.runtimes.get(ref)!;
  let answers = false;
  if (how === 'restarting') container.phase = 'restarting';
  else {
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (at, ...rest) => {
      const s = await status(at, ...rest);
      return !answers && at.split('#')[0] === ref && s.phase === 'running' ? { ...s, healthy: false } : s;
    });
  }
  w.store.updateOperation(op.id, { status: 'interrupted' });
  newBootForTests();
  return { id, op, container, back: () => { answers = true; if (how === 'restarting') container.phase = 'running'; } };
}
const cutOffs = (['a rebuild', 'a rebuild not begun', 'a setup'] as const).flatMap((what) => (['busy', 'restarting'] as const).map((how) => [what, how] as const));

it.each(cutOffs)('%s a restart cut off waits for its gateway (%s), and goes on once it answers', async (what, how) => {
  const w = await makeWorld();
  try {
    const { id, op, container, back } = await cutOff(w, what, how);
    const hook = vi.spyOn(readiness, 'runRebuildHook');
    let waits = 0;
    await resumeOperations({ ...context(w), sleep: async () => { if (++waits === 60) back(); } });
    expect(waits).toBeGreaterThanOrEqual(60);
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    expect(container.phase).toBe('running');
    // A rebuild not begun runs on as it was, and is owed; the others' last steps ran.
    expect(op.get().status).toBe(what === 'a rebuild not begun' ? 'rolled_back' : 'succeeded');
    expect(!!w.store.getAgent(id)?.rebuildOnStart).toBe(what === 'a rebuild not begun');
    expect(hook).toHaveBeenCalledTimes(what === 'a rebuild not begun' ? 0 : 1);
  } finally { await w.f.close(); }
});

it.each(cutOffs.flatMap(([what, how]) => (['the start', 'the ten-minute pass'] as const).map((by) => [what, how, by] as const)))(
  '%s cut off whose gateway stays away (%s) is stopped before its card says so, by %s', async (what, how, by) => {
    const w = await makeWorld();
    try {
      const { id, op, container } = await cutOff(w, what, how);
      let waits = 0;
      await (by === 'the start' ? resumeOperations : retryHeldOperations)({ ...context(w), sleep: async () => { waits++; } });
      expect(waits).toBe(120);
      expect(container.phase).toBe('stopped');
      const why = what === 'a setup' ? 'Setup was interrupted — tap Retry.' : 'The rebuild was interrupted — tap Retry.';
      expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: why });
      expect(op.get()).toMatchObject({ status: 'failed', outcome: why });
      expect(isBusy(id)).toBe(false);
    } finally { await w.f.close(); }
  });

it('a setup that waits for a step from its owner is not waited for, nor stopped, when its gateway is away', async () => {
  const w = await makeWorld();
  try {
    const { id, container } = await cutOff(w, 'a setup', 'restarting');
    w.store.setAgentPendingAction(id, { type: 'bot_token', instructions: 'paste it' });
    const sleep = vi.fn(async () => {});
    await resumeOperations({ ...context(w), sleep });
    expect(sleep).not.toHaveBeenCalled();
    expect(container.phase).toBe('restarting');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'PROVISIONING', pendingAction: { type: 'bot_token' } });
  } finally { await w.f.close(); }
});

it('another container that takes the name of a cut-off rebuild while it is waited for is left alone', async () => {
  const w = await makeWorld();
  try {
    const { id, op, container } = await cutOff(w, 'a rebuild', 'restarting');
    const other = { ...container.spec, buildRevision: 'another' };
    let waits = 0;
    await resumeOperations({ ...context(w), sleep: async () => {
      if (waits++) return;
      const { runtimeRef } = await w.provider.provision(other);
      w.provider.runtimes.get(runtimeRef)!.phase = 'restarting';
    } });
    expect(op.get()).toMatchObject({ status: 'failed', outcome: expect.stringContaining('could not be identified') });
    expect(w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)).toMatchObject({ phase: 'restarting', spec: { buildRevision: 'another' } });
  } finally { await w.f.close(); }
});

it('a cut-off rebuild whose machine stops answering while it is waited for is left for the next pass', async () => {
  const w = await makeWorld();
  try {
    const { id, op, container, back } = await cutOff(w, 'a rebuild', 'restarting');
    await resumeOperations({ ...context(w), sleep: async () => { w.provider.statusUnavailable = true; } });
    expect(op.get().status).toBe('interrupted');
    expect(w.store.getAgent(id)?.state).toBe('REBUILDING');
    expect(container.phase).toBe('restarting');
    w.provider.statusUnavailable = false;
    back();
    await retryHeldOperations(context(w));
    expect(op.get().status).toBe('succeeded');
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  } finally { await w.f.close(); }
});

it('a cut-off rebuild is held while its gateway is waited for: the other pass leaves it alone', async () => {
  const w = await makeWorld();
  try {
    const { id, op, container, back } = await cutOff(w, 'a rebuild', 'restarting');
    const hook = vi.spyOn(readiness, 'runRebuildHook');
    let other = 0;
    await resumeOperations({ ...context(w), sleep: async () => {
      if (other++) return;
      await retryHeldOperations(context(w));
      expect(op.get().status).toBe('interrupted');
      expect(container.phase).toBe('restarting');
      back();
    } });
    expect(op.get().status).toBe('succeeded');
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    expect(hook).toHaveBeenCalledTimes(1);
  } finally { await w.f.close(); }
});

it('two cut-off rebuilds wait for their gateways side by side in the ten-minute pass', async () => {
  const w = await makeWorld();
  try {
    const one = await cutOff(w, 'a rebuild', 'restarting');
    const two = await cutOff(w, 'a rebuild', 'restarting', { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    const asked = new Set<string>();
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (at, ...rest) => { asked.add(at.split('#')[0]!); return status(at, ...rest); });
    await retryHeldOperations({ ...context(w), sleep: async () => {
      await until('both to be waited for', () => asked.size === 2, { ms: 3000 });
      one.back();
      two.back();
    } });
    for (const { id, op } of [one, two]) {
      expect(op.get().status).toBe('succeeded');
      expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    }
  } finally { await w.f.close(); }
});

it('a cut-off rebuild whose container cannot be stopped is held, not called stopped, and Try again stops it', async () => {
  const w = await makeWorld();
  try {
    const { id, op, container } = await cutOff(w, 'a rebuild', 'restarting');
    const stop = vi.spyOn(w.provider, 'stop').mockRejectedValue(new Error('fixture stop refused'));
    await resumeOperations(context(w));
    expect(op.get()).toMatchObject({ status: 'held', outcome: expect.stringContaining('Could not confirm the runtime stopped'), recovery: { recommended: 'retry' } });
    expect(w.store.getAgent(id)?.state).toBe('REBUILDING');
    expect(container.phase).toBe('restarting');
    await expect(recoverOperation(context(w), op.id, 'retry')).rejects.toMatchObject({ userMessage: expect.stringContaining('Could not confirm the runtime stopped') });
    expect(op.get().status).toBe('held');
    stop.mockRestore();
    await recoverOperation(context(w), op.id, 'retry');
    expect(container.phase).toBe('stopped');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: 'The rebuild was interrupted — tap Retry.' });
  } finally { await w.f.close(); }
});

it('a cut-off rebuild under its budget pause, its gateway away for good, is stopped as its pause has it', async () => {
  const w = await makeWorld();
  try {
    const { id, op, container } = await cutOff(w, 'a rebuild', 'restarting');
    const agent = w.store.getAgent(id)!;
    const now = Date.now(), at = new Date(now).toISOString(), tz = machineTz();
    w.store.setCostDays(id, new Map([[dayKey(now, tz), 25]]));
    w.store.setBudget(id, agent.ownerId, 20, 'pause', at);
    w.store.addBudgetPause(id, monthKey(now, tz), id, at);
    op.step('replacing', { budgetResume: true });
    w.store.updateOperation(op.id, { status: 'interrupted' });
    await resumeOperations(context(w));
    expect(op.get()).toMatchObject({ status: 'succeeded', outcome: expect.stringContaining('rebuilt at its next start') });
    expect(container.phase).toBe('stopped');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', rebuildOnStart: expect.any(String) });
  } finally { await w.f.close(); }
});

it.each([
  ['running', false], ['running', true], ['restarting', true], ['paused', true],
] as const)('an old container at the replacement name (%s) cannot finish a rebuild (matching label %s)', async (phase, matching) => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'REBUILDING');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { buildRevision: 'replacement' });
    const old = w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)!;
    if (matching) old.spec.buildRevision = 'replacement';
    old.phase = phase;
    const hook = vi.spyOn(readiness, 'runRebuildHook');
    newBootForTests();
    await resumeOperations(context(w));
    expect(op.get()).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/Try again.*rebuild/i) });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', rebuildOnStart: expect.any(String) });
    expect(hook).not.toHaveBeenCalled();
    expect(old.phase).toBe(phase);
    const retry = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/provision`, headers: as() });
    expect(retry.statusCode).toBe(202);
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(w.store.listOperations([id])[0]).toMatchObject({ kind: 'rebuild', status: 'succeeded' });
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeUndefined();
  } finally { await w.f.close(); }
});

it.each(['before the hook', 'during syncing', 'after the hook'])('a different healthy container taking the name %s cannot commit the rebuild', async cut => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    const original = w.provider.lastSpec!;
    const start = w.provider.start.bind(w.provider);
    const replace = async () => {
      const { runtimeRef } = await w.provider.provision(original);
      expect(runtimeRef).toBe(ref);
      await start(runtimeRef);
    };
    const hook = readiness.runRebuildHook;
    const calls = vi.spyOn(readiness, 'runRebuildHook');
    let syncTarget: string | undefined;
    const shell = vi.spyOn(w.provider, 'execShell');
    if (cut === 'before the hook') {
      vi.spyOn(w.provider, 'start').mockImplementationOnce(async runtimeRef => {
        await start(runtimeRef);
        await replace();
      });
    } else if (cut === 'during syncing') {
      const ownerId = w.store.getAgent(id)!.ownerId;
      w.store.insertConnection({ id: 'fixture-mail', ownerId, kind: 'google', email: 'garden@example.org', services: ['gmail'], secretRef: 'connection/fixture-mail' });
      w.store.attachConnection(id, 'fixture-mail', false);
      await w.secrets.put('connection/fixture-mail', 'fixture refresh value');
      await w.secrets.put(connections.GOOGLE_CLIENT_REF, JSON.stringify({ clientId: 'fixture-client', clientSecret: 'fixture client value' }));
      const sync = connections.syncConnections;
      vi.spyOn(connections, 'syncConnections').mockImplementationOnce(async (...args) => {
        await replace();
        // Even a fresh lookup cannot send credentials or a hook to the new occupant.
        syncTarget = args[2];
        return sync(...args);
      });
    } else {
      calls.mockImplementationOnce(async (...args) => { await hook(...args); await replace(); });
    }
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const op = w.store.listOperations([id])[0]!;
    expect(op).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/Try again.*rebuild/i) });
    expect(op.params.rebuildOutcome).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(cut === 'before the hook' ? 0 : 1);
    if (cut === 'during syncing') {
      expect(syncTarget).toBe(op.params.replacementRef);
      expect(calls.mock.calls[0]![2]).toBe(syncTarget);
      const imports = shell.mock.calls.filter(([, script, opts]) => opts?.secret && script.includes('IMPORTED'));
      const hooks = shell.mock.calls.filter(([, script]) => script.includes('300 bash'));
      expect(imports.map(([target]) => target)).toEqual([syncTarget]);
      expect(hooks.map(([target]) => target)).toEqual([syncTarget]);
      expect((await w.provider.status(syncTarget!)).phase).toBe('absent');
    }
    expect(w.store.getAgent(id)?.state).toBe('FAILED');
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeTruthy();
    expect((await w.provider.status(ref)).phase).toBe('running');
  } finally { await w.f.close(); }
});

it('a first peer granted during provision waits while the rendered next-start obligation clears', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const peer = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    const queue = w.routes!.services.lifecycle.queue;
    queue.oweRebuild(id);
    const make = w.provider.provision.bind(w.provider);
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      const grant = await w.f.inject({ method: 'PUT', url: `/v1/agents/${id}/peers/${peer}`, headers: as(),
        payload: { allowActions: false, asksBack: false } });
      expect(grant.statusCode).toBe(200);
      expect(await w.secrets.get(`agent-call-token/${id}`)).toBeTruthy();
      expect(spec.env.HATCHABOT_AGENT_TOKEN).toBeUndefined();
      return make(spec);
    });
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const agent = (await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() })).json();
    expect(agent.peersPending).toBe(true);
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeUndefined();
    const get = w.secrets.get.bind(w.secrets);
    const refused = vi.spyOn(w.secrets, 'get').mockImplementation(async key => {
      if (key === `agent-call-token/${id}`) throw new Error('fixture token read failed');
      return get(key);
    });
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    expect((await w.f.inject({ url: `/v1/agents/${id}`, headers: as() })).json().peersPending).toBe(true);
    refused.mockRestore();
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    expect(w.provider.lastSpec?.env.HATCHABOT_AGENT_TOKEN).toBeTruthy();
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() })).json().peersPending).toBe(false);
  } finally { await w.f.close(); }
});

it.each([true, false])('a saved rebuild hands conversation recovery to the intended running source once (still intended %s)', async intended => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.store.setAgentApplied(id, 'p1', 'model');
    const op = beginOperation(quietOperations(w.store), 'rebuild', id, { recoverOn: intended ? 'p1' : 'another-source' });
    op.step('rebuilt', { rebuildOutcome: 'Rebuilt.' });
    const ctx = { ...context(w), recoverAfterRebuild: vi.fn() };
    newBootForTests();
    await resumeOperations(ctx);
    await retryHeldOperations(ctx);
    expect(op.get().status).toBe('succeeded');
    expect(ctx.recoverAfterRebuild).toHaveBeenCalledTimes(intended ? 1 : 0);
  } finally { await w.f.close(); }
});

function answerRebuildHook(w: World, answer: ExecResult | Error) {
  w.provider.shellAnswers.set('rebuildHook', answer);
}

it.each([0, 7])('masks both console identities before taking the hook output tail on exit %i', async code => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const guest = 'guest-' + 'b'.repeat(24) + '@hatchabot.invalid';
    const owner = 'owner-' + 'a'.repeat(24) + '@hatchabot.invalid';
    const tail = ' garden'.repeat(65);
    w.db!.prepare('UPDATE agents SET gateway_token = ? WHERE id = ?').run('@hatchabot.invalid/private-suffix', id);
    const event = code ? 'rebuild_hook.failed' : 'rebuild_hook.ran';
    const info = vi.spyOn(w.f.log, 'info');
    answerRebuildHook(w, { code: 0, stdout: `${guest} ${owner}/private-suffix${tail}`, stderr: `HB_HOOK_STATUS=${code}` });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const expected = { agentId: id, redacted: true, output: `<redacted> <redacted>${tail}`, ...(code ? { code } : {}) };
    expect(info).toHaveBeenCalledWith(expected, event);
    expect(w.store.listEvents([id]).find(e => e.event === event)?.detail).toEqual(expected);
  } finally { await w.f.close(); }
});

it.each([124, 137])('a hook deadline (%i) logs the masked complete line and discards the credential fragment', async code => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const full = 'made-up-garden-value';
    w.db!.prepare('UPDATE agents SET gateway_token = ? WHERE id = ?').run(full, id);
    const info = vi.spyOn(w.f.log, 'info');
    answerRebuildHook(w, { code: 0, stdout: `complete ${full}\nmade-up-gard`, stderr: `HB_HOOK_STATUS=${code}` });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const detail = { agentId: id, redacted: true, output: 'complete ***\n', code };
    expect(info).toHaveBeenCalledWith(detail, 'rebuild_hook.failed');
    expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.failed').map(e => e.detail)).toEqual([detail]);
  } finally { await w.f.close(); }
});

it('masks a rejected hook in the queue log and timeline, then reports the skipped retry', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const token = '@hatchabot.invalid/garden';
    w.db!.prepare('UPDATE agents SET gateway_token = ? WHERE id = ?').run(token, id);
    const embed = 'made-up-garden-embedding-value-A';
    w.store.setAgentEmbedMode(id, 'shared');
    vi.spyOn(w.routes!.services.memorySearch.forProvision, 'credentialsFor').mockImplementation(async agentId => {
      w.store.setEmbedToken(agentId, embedKeyHash(embed));
      return { token: embed, baseUrl: 'http://garden.invalid/v1', model: 'garden' };
    });
    const identity = 'owner-' + 'a'.repeat(24) + '@hatchabot.invalid';
    const masked = 'hook connection lost: <redacted> *** *** ***';
    const detail = { agentId: id, redacted: true, error: masked };
    const journal: unknown[] = [];
    vi.spyOn(w.f.log, 'info').mockImplementation((detail: unknown, event?: string) => {
      if (event === 'rebuild_hook.error') journal.push(structuredClone(detail));
    });
    const hookErrors = () => w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.error').map(e => e.detail);
    answerRebuildHook(w, new Error(`hook connection lost: ${identity}/garden ${token} ${embed} bot-token-123`));
    const log = vi.spyOn(w.f.log, 'error');
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const op = w.store.listOperations([id])[0]!;
    expect(op).toMatchObject({ status: 'interrupted', step: 'hook-attempted' });
    const failure = log.mock.calls.find(([, message]) => message === 'rebuild task failed');
    expect(failure).toBeDefined();
    const { err } = failure![0] as { err: Error };
    expect.soft(err.message).toBe(masked);
    expect.soft(err.stack).not.toContain(token);
    expect.soft(err.cause).toBeUndefined();

    expect(w.provider.lastSpec?.workspace.configPatch.embed?.token).toBe(embed);
    expect.soft(journal).toEqual([detail]);
    expect.soft(hookErrors()).toEqual([detail]);

    newBootForTests();
    const info = vi.fn((detail: Record<string, unknown>, event: string) => [structuredClone(detail), event]);
    const trace = createTrace({ store: w.store, info });
    const ctx = { ...context(w), logFor: (agentId: string | null) => trace(agentId ?? undefined) };
    await resumeOperations(ctx);
    await retryHeldOperations(ctx);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: expect.stringMatching(/hook.*unknown.*skipped/i) });
    expect(hookErrors()).toEqual([detail]);
    expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(1);
    expect(info.mock.results.map(r => r.value).filter(([, event]) => event === 'rebuild_hook.error')).toEqual([]);
  } finally { await w.f.close(); }
});

it.each(['offline', 'missing client'])('keeps a confirmed undispatched hook owed until Docker can run it (%s)', async cause => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const due = '2026-01-01T00:00:00.000Z';
    w.store.setRebuildHookDue(id, due);
    answerRebuildHook(w, cause === 'offline' ? { code: 1, timedOut: true, unreachable: true, stdout: '', stderr: 'offline' }
      : new CommandNotStartedError('fixture missing', 'The Docker client is missing.'));
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const op = w.store.listOperations([id])[0]!;
    await retryHeldOperations(context(w));
    expect(w.store.getOperation(op.id)?.status).toBe('interrupted');
    expect(w.store.getAgent(id)?.rebuildHookDue).toBe(due);
    answerRebuildHook(w, { code: 0, stdout: 'garden ready', stderr: 'HB_HOOK_STATUS=0' });
    const trace = createTrace({ store: w.store, info: () => {} });
    const ctx = { ...context(w), logFor: () => trace(id) };
    await retryHeldOperations(ctx);
    await retryHeldOperations(ctx);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: expect.stringContaining('it is running') });
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined();
    expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.ran')).toHaveLength(1);
    expect(w.store.listEvents([id]).some(e => e.event === 'rebuild_hook.interrupted')).toBe(false);
  } finally { await w.f.close(); }
});

it.each(['write failure', 'lost reply', 'SSH 255', 'signal', 'timeout'])('a reopened rebuild reports an unknown hook outcome and skips a second run after %s', async cut => {
  const w = await makeWorld();
  const dir = mkdtempSync(join(tmpdir(), 'hb-hook-'));
  let db: Database.Database | undefined;
  try {
    const id = await seedRunningAgent(w);
    w.store.setRebuildHookDue(id, '2026-01-01T00:00:00.000Z');
    const owedAtInvocation: Array<string | undefined> = [];
    const effectFile = join(dir, 'hook-runs');
    const effects = () => readFileSync(effectFile, 'utf8').trim().split('\n');
    const hook = readiness.runRebuildHook;
    vi.spyOn(readiness, 'runRebuildHook').mockImplementation(async (...args) => {
      owedAtInvocation.push(args[0].store?.getAgent(id)?.rebuildHookDue);
      appendFileSync(effectFile, args[2] + '\n');
      if (owedAtInvocation.length === 1 && cut === 'lost reply') throw new Error('fixture lost reply');
      await hook(...args);
    });
    if (cut === 'SSH 255') answerRebuildHook(w, { code: 255, stdout: '', stderr: 'Connection lost' });
    if (cut === 'signal' || cut === 'timeout') answerRebuildHook(w, { code: 1, signalled: cut === 'signal', timedOut: cut === 'timeout', stdout: '', stderr: '' });
    if (cut === 'write failure') w.db!.exec(`CREATE TEMP TRIGGER lose_hook_result BEFORE UPDATE OF step ON operations WHEN NEW.step='hook-finished'
      BEGIN SELECT RAISE(ABORT,'fixture hook result write failed'); END`);
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const op = w.store.listOperations([id])[0]!;
    expect(effects()).toHaveLength(1);
    const path = join(dir, 'rebuild.sqlite');
    await w.db!.backup(path);
    db = new Database(path);
    const ctx = context(w, new Store(db));
    const newerDue = '2026-01-02T00:00:00.000Z';
    ctx.store.setRebuildHookDue(id, newerDue);
    if (cut === 'signal') answerRebuildHook(w, { code: 0, stdout: '', stderr: 'HB_HOOK_STATUS=0' });
    newBootForTests();
    await resumeOperations(ctx);
    await retryHeldOperations(ctx);
    expect(ctx.store.getOperation(op.id)).toMatchObject({ status: 'succeeded' });
    expect(ctx.store.getAgent(id)?.rebuildHookDue).toBe(newerDue);
    expect(effects()).toHaveLength(1);
    expect(owedAtInvocation).toEqual([undefined]);
    expect(ctx.store.getOperation(op.id)?.outcome).toMatch(/hook.*outcome.*unknown.*skipped/i);
  } finally { db?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('a stopped move records the due value and verified instance before dispatch, and a reopened store skips that attempt', async () => {
  const w = await makeWorld();
  const dir = mkdtempSync(join(tmpdir(), 'hb-owed-hook-'));
  let db: Database.Database | undefined;
  try {
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!, due = '2026-01-01T00:00:00.000Z';
    const verified = w.provider.runtimes.get(ref)!.instanceRef;
    w.store.setRebuildHookDue(id, due);
    const path = join(dir, 'at-dispatch.sqlite');
    let runs = 0;
    const shell = w.provider.execShell.bind(w.provider);
    onShell(w.provider, async (...args) => {
      if (args[1].includes('set -o pipefail') && args[1].includes('on-rebuild.sh')) {
        expect(args[0]).toBe(verified);
        if (++runs === 1) await w.db!.backup(path);
      }
      return shell(...args);
    });
    await readiness.runOwedRebuildHook(w, id, ref, () => {});
    db = new Database(path);
    const store = new Store(db);
    expect(JSON.parse(store.agentHold(id, 'owed-hook-attempt') ?? '{}')).toMatchObject({ due, instanceRef: verified });
    expect(store.getAgent(id)?.rebuildHookDue).toBeUndefined();
    newBootForTests();
    await resumeOperations(context(w, store));
    await readiness.runOwedRebuildHook({ ...w, store }, id, ref, () => {});
    await resumeOperations(context(w, store));
    expect(runs).toBe(1);
    expect(store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(1);
    expect(store.agentHold(id, 'owed-hook-attempt')).toBeUndefined();
  } finally { db?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it.each(['claim', 'completion'] as const)('reopens after SQLite refuses the second write at move hook %s', async cut => {
  const w = await makeWorld(), dir = mkdtempSync(join(tmpdir(), 'hb-hook-commit-'));
  let reopened: Database.Database | undefined;
  try {
    const id = await seedRunningAgent(w), ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setRebuildHookDue(id, 'owed');
    const trigger = cut === 'claim' ? 'BEFORE UPDATE OF rebuild_hook_due ON agents'
      : "BEFORE DELETE ON agent_holds WHEN OLD.kind='owed-hook-attempt'";
    w.db!.exec(`CREATE TEMP TRIGGER refuse ${trigger} BEGIN SELECT RAISE(ABORT,'fixture full'); END`);
    answerRebuildHook(w, { code: 0, stdout: 'completed', stderr: 'HB_HOOK_STATUS=0' });
    const journal = vi.fn();
    await expect(readiness.runOwedRebuildHook(w, id, ref, journal)).rejects.toThrow('fixture full');
    const path = join(dir, 'interrupted.sqlite');
    await w.db!.backup(path);
    reopened = new Database(path);
    const store = new Store(reopened);
    const calls = w.provider.execLog.filter(([kind, script]) => kind === 'sh' && script?.includes('300 bash'));
    expect(calls).toHaveLength(cut === 'claim' ? 0 : 1);
    expect(store.getAgent(id)?.rebuildHookDue).toBe(cut === 'claim' ? 'owed' : undefined);
    expect(!!store.agentHold(id, 'owed-hook-attempt')).toBe(cut === 'completion');
    expect(journal.mock.calls).toEqual([]);
    expect(store.listEvents([id]).some(e => e.event === 'rebuild_hook.ran')).toBe(false);
    newBootForTests();
    await resumeOperations(context(w, store));
    expect(store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(cut === 'completion' ? 1 : 0);
    if (cut === 'claim') {
      const trace = createTrace({ store, info: (detail, event) => journal(event, detail) });
      await readiness.runOwedRebuildHook({ ...w, store }, id, ref, trace(id, 'journal'));
      expect(store.listEvents([id]).filter(e => e.event === 'rebuild_hook.ran')).toHaveLength(1);
      expect(store.agentHold(id, 'owed-hook-attempt')).toBeUndefined();
    }
  } finally { reopened?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('a receipt whose Activity write fails leaves boot free to recover others and is retried after storage recovers', async () => {
  const w = await makeWorld();
  try {
    const first = await seedRunningAgent(w);
    const second = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    for (const id of [first, second]) w.store.setAgentHold(id, 'owed-hook-attempt', '{"bootId":"previous"}');
    w.db!.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON agent_events WHEN NEW.agent_id='a1'
      AND NEW.event='rebuild_hook.interrupted' BEGIN SELECT RAISE(ABORT,'fixture full'); END`);
    w.store.setAgentState(second, 'STOPPED');
    w.store.setAgentHold(second, 'download-stop', 'owed');
    const startStopped = vi.fn(async () => ({ ok: true }));
    const ctx = { ...context(w), startStopped };
    await resumeOperations(ctx);
    expect(startStopped).toHaveBeenCalledWith(second, expect.objectContaining({ ownerAsked: false }));
    const warnings = (id: string) => w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted');
    expect(warnings(second)).toHaveLength(1);
    expect(warnings(first)).toHaveLength(0);
    expect(w.store.agentHold(first, 'owed-hook-attempt')).toBeDefined();
    w.db!.exec('DROP TRIGGER refuse');
    await retryHeldOperations(ctx);
    await retryHeldOperations(ctx);
    expect(warnings(first)).toHaveLength(1);
    expect(warnings(second)).toHaveLength(1);
    expect(w.store.agentHold(first, 'owed-hook-attempt')).toBeUndefined();
  } finally { await w.f.close(); }
});

it('a replacement write failure preserves the old receipt when SQLite reopens', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    const receipt = JSON.stringify({ bootId: 'previous', due: 'first', instanceRef: 'old' });
    w.store.setAgentHold(id, 'owed-hook-attempt', receipt);
    const rejected = vi.fn(() => 1);
    w.db!.function('attempted_replacement', rejected);
    w.db!.exec(`CREATE TEMP TRIGGER refuse BEFORE UPDATE ON operations
      WHEN json_extract(NEW.params, '$.replacementRef') IS NOT NULL
      BEGIN SELECT attempted_replacement(); SELECT RAISE(ABORT,'fixture replacement write failed'); END`);
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    const reopened = new Database(w.db!.serialize());
    try {
      const store = new Store(reopened);
      expect(rejected).toHaveBeenCalledOnce();
      expect(store.agentHold(id, 'owed-hook-attempt')).toBe(receipt);
      expect(store.listOperations([id])[0]?.params.replacementRef).toBeUndefined();
      expect(store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(0);
    } finally { reopened.close(); }
  } finally { await w.f.close(); }
});

it('Stop then Start during an outstanding hook retries a delayed refusal and reports its success once', async () => {
  const w = await makeWorld(), entered = deferred(), finish = deferred();
  try {
    const id = await seedRunningAgent(w);
    w.store.setRebuildHookDue(id, 'first');
    const journal = vi.spyOn(w.f.log, 'info');
    const shell = w.provider.execShell.bind(w.provider);
    let hooks = 0;
    onShell(w.provider, async (...args) => {
      if (!args[1].includes('300 bash')) return shell(...args);
      if (++hooks === 1) {
        entered.resolve();
        await finish.promise;
        throw new CommandNotStartedError('fixture stopped', 'Stopped');
      }
      return { code: 0, stdout: 'garden ready', stderr: 'HB_HOOK_STATUS=0' };
    });
    const action = async (verb: string) => {
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/${verb}`, headers: as() });
      expect(r.statusCode, r.body).toBe(200);
    };
    await action('stop');
    await action('start');
    await entered.promise;
    await action('stop');
    await action('start');
    finish.resolve();
    await vi.waitFor(() => expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.ran')).toHaveLength(1));
    expect(journal.mock.calls.filter(([, event]) => event === 'rebuild_hook.ran')).toHaveLength(1);
    expect(hooks).toBe(2);
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined();
  } finally { finish.resolve(); await w.f.close(); }
});

it.each(['rebuild', 'confirmed exit after replacement', 'refusal during replacement', 'new obligation'])('a late refusal belongs only to the old container after a %s', async replacement => {
  const w = await makeWorld(), entered = deferred(), finish = deferred();
  const id = await seedRunningAgent(w), ref = w.store.getAgent(id)!.runtimeRef!;
  w.store.setRebuildHookDue(id, 'first');
  const shell = w.provider.execShell.bind(w.provider);
  let hooks = 0;
  onShell(w.provider, async (...args) => {
    if (args[1].includes('300 bash') && ++hooks === 1) {
      entered.resolve();
      await finish.promise;
      if (replacement === 'confirmed exit after replacement') return { code: 0, stdout: 'old garden', stderr: 'HB_HOOK_STATUS=7' };
      throw new CommandNotStartedError('stopped', 'Stopped');
    }
    return shell(...args);
  });
  const first = readiness.runOwedRebuildHook(w, id, ref, () => {});
  try {
    await entered.promise;
    await retryHeldOperations(context(w));
    expect(w.store.agentHold(id, 'owed-hook-attempt')).toBeDefined(); // still in flight this boot
    let next;
    if (replacement !== 'new obligation') {
      if (replacement === 'refusal during replacement') {
        const provision = w.provider.provision.bind(w.provider);
        vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
          finish.resolve();
          await first;
          expect(w.store.getAgent(id)?.rebuildHookDue).toBe('first');
          return provision(spec);
        });
      }
      const queue = w.routes!.services.lifecycle.queue;
      expect(queue.kickRebuild(id)).toBe(true);
      await queue.inFlight(id);
    } else {
      w.store.setRebuildHookDue(id, 'second');
      next = readiness.runOwedRebuildHook(w, id, ref, () => {});
    }
    finish.resolve();
    await Promise.all([first, next]);
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined();
    if (replacement === 'confirmed exit after replacement') {
      const events = w.store.listEvents([id]);
      expect(events.filter(e => e.event === 'rebuild_hook.failed').map(e => e.detail)).toEqual([
        expect.objectContaining({ code: 7, output: 'old garden', due: 'first' }),
      ]);
      expect(events.filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(0);
    }
    expect(hooks).toBe(2);
  } finally { finish.resolve(); await first; await w.f.close(); }
});

it.each([false, true])('a confirmed undispatched move hook is retryable and preserves a newer obligation (%s)', async newer => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w), ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setRebuildHookDue(id, 'first');
    const entered = deferred(), finish = deferred();
    const shell = w.provider.execShell.bind(w.provider);
    let first = true;
    onShell(w.provider, async (...args) => {
      if (!first || !args[1].includes('300 bash')) return shell(...args);
      first = false;
      entered.resolve();
      await finish.promise;
      throw new CommandNotStartedError('fixture offline', 'Offline');
    });
    const attempt = readiness.runOwedRebuildHook(w, id, ref, () => {});
    await entered.promise;
    if (newer) w.store.setRebuildHookDue(id, 'second');
    finish.resolve();
    await attempt;
    expect(w.store.getAgent(id)?.rebuildHookDue).toBe(newer ? 'second' : 'first');
    expect(w.store.agentHold(id, 'owed-hook-attempt')).toBeUndefined();
    answerRebuildHook(w, { code: 0, stdout: '', stderr: 'HB_HOOK_STATUS=0' });
    await readiness.runOwedRebuildHook(w, id, ref, () => {});
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined();
    expect(w.store.listEvents([id]).some(e => e.event === 'rebuild_hook.interrupted')).toBe(false);
  } finally { await w.f.close(); }
});

it.each(['before stop', 'after start'])('reopens a live queue checkpoint %s with the same container name', async cut => {
  const w = await makeWorld();
  const dir = mkdtempSync(join(tmpdir(), 'hb-replacement-'));
  const path = join(dir, 'checkpoint.sqlite');
  let db: Database.Database | undefined;
  try {
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    let atCrash = w.provider.runtimes.get(ref)!;
    const capture = async () => { atCrash = w.provider.runtimes.get(ref)!; await w.db!.backup(path); };
    const stop = w.provider.stop.bind(w.provider), start = w.provider.start.bind(w.provider);
    vi.spyOn(w.provider, 'stop').mockImplementationOnce(async r => {
      if (cut === 'before stop') await capture();
      return stop(r);
    });
    vi.spyOn(w.provider, 'start').mockImplementationOnce(async r => {
      await start(r);
      if (cut === 'after start') await capture();
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    db = new Database(path);
    const store = new Store(db), ctx = context(w, store);
    const op = store.listOperations([id])[0]!;
    expect(op.params.buildRevision).toEqual(expect.any(String));
    expect(store.getAgent(id)?.state).toBe('REBUILDING');
    w.provider.runtimes.set(ref, atCrash);
    await start(ref);
    newBootForTests();
    const hook = vi.spyOn(readiness, 'runRebuildHook');
    await resumeOperations(ctx);
    expect(store.getOperation(op.id)?.status).toBe(cut === 'after start' ? 'succeeded' : 'rolled_back');
    expect(hook).toHaveBeenCalledTimes(cut === 'after start' ? 1 : 0);
  } finally { db?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it.each(['while syncing', 'after completion'])('an after-start waiter waking %s leaves the replacement hook to the tracked rebuild', async cut => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w), ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setRebuildHookDue(id, 'then');
    const release = deferred();
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementationOnce(async (...args) => { await release.promise; return status(...args); });
    const waiter = readiness.runOwedRebuildHook(w, id, ref, () => {});
    if (cut === 'while syncing') {
      const sync = connections.syncConnections;
      vi.spyOn(connections, 'syncConnections').mockImplementationOnce(async (...args) => {
        release.resolve();
        await waiter;
        return sync(...args);
      });
    }
    const queue = w.routes!.services.lifecycle.queue;
    try { expect(queue.kickRebuild(id)).toBe(true); await queue.inFlight(id); }
    finally { release.resolve(); await waiter; }
    expect(w.provider.execLog.filter(c => c[0] === 'sh' && c[1]?.includes('300 bash'))).toHaveLength(1);
  } finally { await w.f.close(); }
});

it('reconcile leaves the exited rebuild worker for the retry timer after SQLite refuses its writes', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.db!.exec(`CREATE TEMP TRIGGER no_result BEFORE UPDATE ON operations
      WHEN OLD.step='hook-attempted' BEGIN SELECT RAISE(ABORT,'fixture full'); END`);
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id)?.catch(() => {});
    const op = w.store.listOperations([id])[0]!;
    expect(op).toMatchObject({ status: 'running', step: 'hook-attempted' });
    const trace = createTrace({ store: w.store, info: () => {} });
    const journal = vi.fn();
    const ctx = { ...context(w), operations: createOperationRecorder(w.store, journal), logFor: () => trace(id) };
    const interruptions = () => w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted');
    for (let i = 0; i < 2; i++) await retryHeldOperations(ctx).catch(() => {});
    expect(interruptions()).toHaveLength(0);
    w.db!.exec('DROP TRIGGER no_result');
    w.db!.exec(`CREATE TEMP TRIGGER no_warning BEFORE INSERT ON agent_events
      WHEN NEW.event='rebuild_hook.interrupted' BEGIN SELECT RAISE(ABORT,'fixture full'); END`);
    await retryHeldOperations(ctx).catch(() => {});
    expect(w.store.getOperation(op.id)?.step).toBe('hook-attempted');
    expect(interruptions()).toHaveLength(0);
    const warnings = () => journal.mock.calls.filter(([event]) => event === 'rebuild_hook.interrupted');
    expect(warnings()).toHaveLength(0);
    w.db!.exec('DROP TRIGGER no_warning');
    await reconcileAgents(w.store, () => w.provider, () => {}, { markedRunning: () => {} });
    expect(w.store.getAgent(id)?.state).toBe('REBUILDING');
    await retryHeldOperations(ctx);
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
    await retryHeldOperations(ctx);
    expect(interruptions()).toHaveLength(1);
    expect(warnings()).toHaveLength(1);
  } finally { await w.f.close(); }
});
