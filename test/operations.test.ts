/**
 * Durable operations (src/orchestrator/coordination/operations.ts, operationsResume.ts):
 * a long change records its steps on disk, and a restart in the middle is
 * finished, undone or held on purpose.
 *
 * The kill-at-every-step tests run each operation against mock daemons, stop
 * it at step n the way a dead process would (no rollback runs, the in-memory
 * busy flag is gone), start a "new process" (a new boot id), run
 * resumeOperations(), and check what must always hold:
 *  - never two running copies of an agent;
 *  - never a half-imported agent started;
 *  - the agent either running where its record says, undone, finished, or
 *    held with Start refused.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { migrateAgent } from '../src/orchestrator/transfer/migrate.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { reconcileAgents, reconcileEventLog } from '../src/orchestrator/lifecycle/reconcile.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import {
  beginOperation, currentBootId, markInterrupted, newBootForTests, operationRefusal, setStepHookForTests, SimulatedCrash, STEPS, handleFor,
} from '../src/orchestrator/coordination/operations.js';
import { recoverOperation, resumeOperations, retryHeldOperations, startOperationRetryLoop, type ResumeContext } from '../src/orchestrator/lifecycle/operationsResume.js';
import { Store } from '../src/store/store.js';
import { MemSecrets, makeWorld, seedRunningAgent, viaGlobalFetch, as } from './support/world.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConsoleAccess } from '../src/orchestrator/console/consoleAccess.js';
import { testWorld } from './helpers/testWorld.js';
import { dirs, closers, world } from './helpers/agentRoutesWorld.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

afterEach(() => {
  setStepHookForTests(undefined);
  vi.restoreAllMocks();
});

/** Die at this step: the work before it is done, the step itself is not recorded. */
const crashAt = (key: string) => setStepHookForTests((_op, k) => { if (k === key) throw new SimulatedCrash(); });
/** The process is gone: no hook, no busy flag, a new boot id. */
const reboot = (agentId: string) => { setStepHookForTests(undefined); clearBusy(agentId); newBootForTests(); };
const keysOf = (kind: 'move-host' | 'migrate' | 'import', last: string) => [...STEPS[kind]!.map((s) => s.key), last];

describe('the operation record', () => {
  it('records each step on disk and as a timeline line carrying the operation id', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const op = beginOperation(quietOperations(w.store), 'move-host', id, { to: 'h2', wasRunning: true }, { hostId: 'h2', requestedBy: w.owner });
    op.step('checked');
    op.step('stopped', { note: 'x' });
    const row = w.store.getOperation(op.id)!;
    expect(row).toMatchObject({ kind: 'move-host', status: 'running', step: 'stopped', hostId: 'h2', requestedBy: w.owner });
    expect(row.params).toMatchObject({ to: 'h2', wasRunning: true, note: 'x' });
    const steps = w.store.listEvents([id], 50).filter((e) => e.event === 'op.step');
    expect(steps.map((e) => e.detail?.op)).toEqual([op.id, op.id]);
    expect(eventLabel('op.step', steps[0]!.detail)).toBe('stopped here (step 2 of 10)');
    // Busy on disk while it is not over, with its own words.
    expect(operationRefusal(w.store, id)).toMatch(/Move to another machine is under way \(step 2 of 10: stopped here\)/);
    op.done('Moved to Test Runner.');
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: 'Moved to Test Runner.' });
    expect(operationRefusal(w.store, id)).toBeUndefined();
  });

  it('a running row from another process is interrupted at boot, and still refuses Start', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const op = beginOperation(quietOperations(w.store), 'import', id, {});
    newBootForTests();
    expect(markInterrupted(quietOperations(w.store)).map((o) => o.id)).toEqual([op.id]);
    expect(w.store.getOperation(op.id)!.status).toBe('interrupted');
    expect(operationRefusal(w.store, id)).toMatch(/interrupted by a restart/);
  });

  it('keeps 90 days, and at least the last 50 per agent; never one that is not over', async () => {
    const store = new Store(new Database(':memory:'));
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const row = (i: number, at: string, status: 'succeeded' | 'held' = 'succeeded') => ({
      id: `op_${i}`, agentId: 'a1', kind: 'import' as const, requestedAt: at, params: {}, status, bootId: 'b', updatedAt: at,
    });
    store.insertOperation(row(0, old, 'held'));
    for (let i = 1; i <= 60; i++) store.insertOperation(row(i, new Date(Date.now() - (100 + i) * 86_400_000).toISOString()));
    store.insertOperation(row(99, new Date().toISOString()));
    const left = store.listOperations(['a1'], 500).map((o) => o.id);
    // Older than 90 days and not among the newest 50: gone. The held one stays whatever its age.
    expect(left).toHaveLength(50);
    expect(left).toContain('op_0');
    expect(left).toContain('op_99');
    expect(left).toContain('op_48');
    expect(left).not.toContain('op_49');
    // Within 90 days nothing goes, however many.
    for (let i = 100; i < 160; i++) store.insertOperation(row(i, new Date(Date.now() - i * 60_000).toISOString()));
    expect(store.listOperations(['a1'], 500).filter((o) => Number(o.id.slice(3)) >= 100)).toHaveLength(60);
  });
});

// ---- move-host -----------------------------------------------------------

async function moveWorld(running = true) {
  const w = await makeWorld();
  w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
  const target = new MockProvider();
  w.providers.set('mock2', target);
  const id = await seedRunningAgent(w, { name: 'Test Agent', slug: 'test-agent', accountId: 'testagentbot', memory: 'remembered' });
  const ref = w.store.getAgent(id)!.runtimeRef!;
  if (!running) {
    await w.provider.stop(ref);
    w.store.setAgentState(id, 'STOPPED');
  }
  const up = { h1: true, h2: true };
  const byHost: Record<string, MockProvider> = { h1: w.provider, h2: target };
  const ctx: ResumeContext = { afterStart: () => {},
    store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, sleep: async () => {},
    providerForHost: (h) => byHost[h],
    answers: async (p: RuntimeProvider) => (p === target ? up.h2 : up.h1),
  };
  const deps = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target, sleep: async () => {}, sourceHostId: 'h1' };
  const running2 = async () => [
    (await w.provider.status(ref)).phase === 'running',
    (await target.status(ref)).phase === 'running',
  ];
  return { w, target, id, ref, up, ctx, deps, running2 };
}

describe('move-host: a restart undoes it and the source will not start (HB-0416)', () => {
  const told = () => {
    const said: Array<{ ownerId: string; agentId: string; text: string }> = [];
    return { said, tellOwner: async (ownerId: string, agentId: string, text: string) => { said.push({ ownerId, agentId, text }); return true; } };
  };
  it('undone before the flip: stopped with why, in Alerts, the owner told; Start clears it', async () => {
    const m = await moveWorld();
    crashAt('stopped');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    const start = m.w.provider.start.bind(m.w.provider);
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    const t = told();
    await resumeOperations({ ...m.ctx, tellOwner: t.tellOwner });
    expect(m.w.store.listOperations([m.id])[0]).toMatchObject({ status: 'failed' });
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'STOPPED', hostId: 'h1' });
    expect(m.w.store.getAgent(m.id)!.stateReason).toMatch(/move to Test Runner failed.*did not start again.*press Start, or Rebuild/);
    expect(t.said).toHaveLength(1);
    expect(t.said[0]).toMatchObject({ ownerId: m.w.owner, agentId: m.id });
    expect(t.said[0]!.text).toMatch(/"Test Agent".*not answering.*Press Start/);
    m.w.provider.start = start;
    const r = await m.w.f.inject({ method: 'POST', url: `/v1/agents/${m.id}/start`, headers: { 'x-hatchabot-owner': m.w.owner }, payload: {} });
    expect(r.statusCode, r.body).toBe(200);
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'RUNNING' });
    expect(m.w.store.getAgent(m.id)!.stateReason).toBeUndefined();
  });
  it('could not be finished after the flip: the same, even though the record last said RUNNING', async () => {
    const m = await moveWorld();
    crashAt('target-started');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.target.provision = async () => { throw new Error('the target is full'); };
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    const t = told();
    await resumeOperations({ ...m.ctx, tellOwner: t.tellOwner });
    expect(m.w.store.listOperations([m.id])[0]).toMatchObject({ status: 'failed' });
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'STOPPED', hostId: 'h1' });
    expect(m.w.store.getAgent(m.id)!.stateReason).toMatch(/did not start again/);
    expect(t.said).toHaveLength(1);
  });
  it('a chat app that does not take the message changes nothing', async () => {
    const m = await moveWorld();
    crashAt('stopped');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    await resumeOperations({ ...m.ctx, tellOwner: async () => { throw new Error('no network'); } });
    expect(m.w.store.listOperations([m.id])[0]).toMatchObject({ status: 'failed' });
    expect(m.w.store.getAgent(m.id)!.stateReason).toMatch(/did not start again/);
  });
  it('an undo that starts it says nothing, and tells nobody', async () => {
    const m = await moveWorld();
    crashAt('stopped');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    const t = told();
    await resumeOperations({ ...m.ctx, tellOwner: t.tellOwner });
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'RUNNING' });
    expect(m.w.store.getAgent(m.id)!.stateReason).toBeUndefined();
    expect(t.said).toEqual([]);
  });
});

describe('move-host: killed at every step, then a restart', () => {
  const FLIP = STEPS['move-host']!.findIndex((s) => s.key === 'host-flipped');
  for (const key of keysOf('move-host', '#succeeded')) {
    const i = STEPS['move-host']!.findIndex((s) => s.key === key);
    const flipped = key === '#succeeded' || i >= FLIP;

    it(`at "${key}": ${flipped ? 'finished on the target' : 'undone onto the source'}, running in one place only`, async () => {
      const m = await moveWorld();
      crashAt(key);
      await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(m.id);
      await resumeOperations(m.ctx);

      const [onSource, onTarget] = await m.running2();
      expect(onSource && onTarget).toBe(false);
      const agent = m.w.store.getAgent(m.id)!;
      expect(agent.state).toBe('RUNNING');
      expect(agent.hostId).toBe(flipped ? 'h2' : 'h1');
      expect(flipped ? onTarget : onSource).toBe(true);
      const op = m.w.store.listOperations([m.id])[0]!;
      expect(op.status).toBe(flipped ? 'succeeded' : key === 'checked' ? 'failed' : 'rolled_back');
      expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
      if (flipped) {
        // The memory crossed, the source's stale copy is gone.
        expect(m.target.stateStore.get(m.ref)?.toString()).toBe('remembered');
        expect((await m.w.provider.status(m.ref)).phase).toBe('absent');
      } else {
        expect(m.w.provider.stateStore.get(m.ref)?.toString()).toBe('remembered');
        expect((await m.target.status(m.ref)).phase).toBe('absent');
      }
    });

    it(`at "${key}", with the machine it needs not answering: ${flipped ? 'held, Start refused, then finished or put back' : 'still undone'}`, async () => {
      const m = await moveWorld();
      crashAt(key);
      await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(m.id);
      m.up.h2 = false;
      await resumeOperations(m.ctx);
      const [onSource, onTarget] = await m.running2();
      expect(onSource && onTarget).toBe(false);
      const op = m.w.store.listOperations([m.id])[0]!;
      if (!flipped) {
        expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
        expect(['rolled_back', 'failed']).toContain(op.status);
        return;
      }
      if (key === '#succeeded' || key === 'source-removed') {
        // Everything on the target was done: only the old copy and the record
        // were left, and those need only the machine it left.
        expect(op.status).toBe('succeeded');
        expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
        return;
      }
      expect(op.status).toBe('held');
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['retry', 'put-back', 'copy-removed']);
      expect(operationRefusal(m.w.store, m.id)).toMatch(/isn't answering/);
      // Put back while it is away: only if its copy there never started.
      const mayRun = STEPS['move-host']!.findIndex((s) => s.key === op.step) >= STEPS['move-host']!.findIndex((s) => s.key === 'target-configured');
      if (mayRun) {
        await expect(recoverOperation(m.ctx, op.id, 'put-back')).rejects.toThrow(/may already be running/);
        // It comes back: finish.
        m.up.h2 = true;
        const after = await recoverOperation(m.ctx, op.id, 'retry');
        expect(after.status).toBe('succeeded');
        expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
      } else {
        const after = await recoverOperation(m.ctx, op.id, 'put-back');
        expect(after.status).toBe('rolled_back');
        expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
      }
      const [s2, t2] = await m.running2();
      expect(s2 && t2).toBe(false);
      expect(s2 || t2).toBe(true);
    });
  }

  it('a STOPPED agent stays stopped wherever the restart leaves it', async () => {
    for (const key of keysOf('move-host', '#succeeded')) {
      const m = await moveWorld(false);
      crashAt(key);
      // A stopped agent is not started there, so it has no "target-started" to die at.
      await moveAgentToHost(m.deps, m.id, 'h2').then(
        () => expect(key).toBe('target-started'),
        (e) => expect(e).toBeInstanceOf(SimulatedCrash),
      );
      reboot(m.id);
      await resumeOperations(m.ctx);
      expect(await m.running2(), key).toEqual([false, false]);
      expect(m.w.store.getAgent(m.id)!.state, key).toBe('STOPPED');
      expect(['succeeded', 'rolled_back', 'failed'], key).toContain(m.w.store.listOperations([m.id])[0]!.status);
    }
  });

  it('puts the memory-search key back when it undoes a move', async () => {
    const m = await moveWorld();
    m.w.store.restoreEmbedToken(m.id, { tokenHash: 'hash-before', prevTokenHash: null, hostId: 'h1', createdAt: '2026-10-01T00:00:00.000Z' });
    const synced: Array<Array<string | null>> = [];
    const embedder = {
      credentialsFor: async () => { m.w.store.restoreEmbedToken(m.id, { tokenHash: 'hash-target', prevTokenHash: 'hash-before', hostId: 'h2', createdAt: '2026-10-09T00:00:00.000Z' }); return { baseUrl: 'http://embed.example.org', token: 'x', model: 'm' }; },
      syncKeys: async (hosts: Array<string | null>) => { synced.push(hosts); },
    };
    // The target's build mints its key, then the process dies before the flip.
    m.w.store.restoreEmbedToken(m.id, { tokenHash: 'hash-target', prevTokenHash: 'hash-before', hostId: 'h2', createdAt: '2026-10-09T00:00:00.000Z' });
    crashAt('state-copied');
    const op = beginOperation(quietOperations(m.w.store), 'move-host', m.id, {
      from: 'h1', to: 'h2', fromName: 'box', toName: 'Test Runner', wasRunning: true, oldRef: m.ref,
      keyBefore: { tokenHash: 'hash-before', prevTokenHash: null, hostId: 'h1', createdAt: '2026-10-01T00:00:00.000Z' },
    });
    setStepHookForTests(undefined);
    op.step('checked');
    await m.w.provider.stop(m.ref);
    m.w.store.setAgentState(m.id, 'STOPPED');
    op.step('stopped');
    reboot(m.id);
    await resumeOperations({ ...m.ctx, embedder });
    expect(m.w.store.embedTokenRow(m.id)).toMatchObject({ tokenHash: 'hash-before', hostId: 'h1' });
    expect(synced).toEqual([['h1', 'h2']]);
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'RUNNING', hostId: 'h1' });
  });
});

describe('move-host: what follows a start, after a restart (HB-1756)', () => {
  it.each([['state-copied', 'h1'], ['host-flipped', 'h2']] as const)('cut off at "%s", the boot\'s pass leaves it running on %s and hands it to what follows a start, once', async (key, where) => {
    const m = await moveWorld();
    crashAt(key);
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    const started: Array<[string, string | undefined, string | undefined]> = [];
    await resumeOperations({ ...m.ctx, afterStart: (id) => { const a = m.w.store.getAgent(id); started.push([id, a?.state, a?.hostId]); } });
    expect(m.w.store.getAgent(m.id)).toMatchObject({ state: 'RUNNING', hostId: where });
    expect(started).toEqual([[m.id, 'RUNNING', where]]);
  });
});

describe('move-host: undone after a restart, and its source will not start again (HB-0416)', () => {
  const over = (m: Awaited<ReturnType<typeof moveWorld>>) => {
    const op = m.w.store.listOperations([m.id])[0]!;
    expect(op.status).toBe('failed');
    expect(op.recovery).toBeFalsy();
    expect(op.outcome).toMatch(/did not start .*stopped.*Start.*Rebuild/);
    expect(op.outcome).not.toMatch(/Try again|stays on/);
    expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'STOPPED' });
  };

  it('before the flip: over, not held', async () => {
    const m = await moveWorld();
    crashAt('exported');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    await resumeOperations(m.ctx);
    over(m);
  });

  it('after the flip, when the target will not come up and the undo does not start it: not "stays on"', async () => {
    const m = await moveWorld();
    crashAt('host-flipped');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.target.start = async () => { throw new Error('no room'); };
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    await resumeOperations(m.ctx);
    over(m);
  });

  it('Put it back, and it does not start there: over, not held', async () => {
    const m = await moveWorld();
    crashAt('host-flipped');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.up.h2 = false;
    await resumeOperations(m.ctx);
    const op = m.w.store.listOperations([m.id])[0]!;
    expect(op.status).toBe('held');
    m.w.provider.start = async () => { throw new Error('the port is taken'); };
    await recoverOperation(m.ctx, op.id, 'put-back');
    over(m);
  });

  it('a hold left by an older release: Try again ends it either way', async () => {
    const m = await moveWorld();
    crashAt('exported');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    const row = m.w.store.listOperations([m.id])[0]!;
    m.w.store.updateOperation(row.id, { status: 'held', outcome: 'It did not start it again.', recovery: { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' } });
    const after = await recoverOperation(m.ctx, row.id, 'retry');
    expect(after.status).toBe('rolled_back');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
  });
});

describe('move-host: an undo deletes no copy it cannot replace (HB-2189)', () => {
  const memory = (m: Awaited<ReturnType<typeof moveWorld>>) => m.target.stateStore.get(m.ref)?.toString();
  /** Cut off at `key`, and the copy on the machine it left is gone: this record is older than the end of the move. */
  async function cutOff(key: string, running = true, sourceSays: 'gone' | 'nothing' = 'gone') {
    const m = await moveWorld(running);
    crashAt(key);
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    if (sourceSays === 'gone') await m.w.provider.destroy(m.ref, { purge: true });
    else m.w.provider.statusUnavailable = true;
    return m;
  }
  const last = (m: Awaited<ReturnType<typeof moveWorld>>) => m.w.store.listOperations([m.id])[0]!;

  it('copied over whole: the move is finished with it', async () => {
    const m = await cutOff('host-flipped');
    expect(last(m).step).toBe('state-copied');
    m.w.store.setAgentHost(m.id, 'h1'); // the record of the flip was lost with the power
    await resumeOperations(m.ctx);
    expect(memory(m)).toBe('remembered');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
    expect(last(m)).toMatchObject({ status: 'succeeded', outcome: 'Moved to Test Runner.' });
    expect(await m.running2()).toEqual([false, true]);
  });

  it('copied over whole, onto a machine that does not answer now: held there until it does, never put back', async () => {
    const m = await cutOff('host-flipped');
    m.w.store.setAgentHost(m.id, 'h1');
    m.up.h2 = false;
    await resumeOperations(m.ctx);
    expect(last(m)).toMatchObject({ status: 'held', outcome: "The move to Test Runner was interrupted, and Test Runner isn't answering." });
    await expect(recoverOperation(m.ctx, last(m).id, 'put-back')).rejects.toThrow(/can't go back to box: box has no copy of it any more/);
    expect(memory(m)).toBe('remembered');
    m.up.h2 = true;
    await recoverOperation(m.ctx, last(m).id, 'retry');
    expect(memory(m)).toBe('remembered');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
    expect(last(m).status).toBe('succeeded');
  });

  it('not known to be whole: left there, over and not held, with words that name both machines', async () => {
    const m = await cutOff('state-copied', false);
    await resumeOperations(m.ctx);
    expect(memory(m)).toBe('remembered');
    expect(last(m).status).toBe('failed');
    expect(last(m).outcome).toMatch(/box has no copy of it any more\. Nothing was deleted.*still on Test Runner.*"Rebuild here, empty".*restore its newest backup/);
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'STOPPED', stateReason: last(m).outcome });
    expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
  });

  it('the machine it goes back to does not say: undone, and the copy stays where it is', async () => {
    const m = await cutOff('state-copied', false, 'nothing');
    await resumeOperations(m.ctx);
    expect(memory(m)).toBe('remembered');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'STOPPED' });
    expect(last(m).outcome).toMatch(/stays on box.*A copy that never started may be left on Test Runner/);
  });

  for (const says of ['gone', 'nothing'] as const) {
    it(`recorded there already and it will not start there, the other machine ${says === 'gone' ? 'without a copy' : 'not answering'}: it stays there`, async () => {
      const m = await cutOff('target-configured', true, says);
      m.target.start = async () => { throw new Error('no room'); };
      const told: string[] = [];
      await resumeOperations({ ...m.ctx, tellOwner: async (_owner, _agent, text) => { told.push(text); return true; } });
      expect(told).toEqual([expect.stringMatching(/"Test Agent" is not answering.*stays on Test Runner/)]);
      expect(memory(m)).toBe('remembered');
      expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'STOPPED' });
      expect(last(m).status).toBe('failed');
      expect(last(m).outcome).toMatch(says === 'gone' ? /box has no copy of it any more/ : /box isn't answering/);
      expect(m.w.store.getAgent(m.id)!.stateReason).toMatch(/stays on Test Runner.*press Start, or Rebuild/);
      expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
    });
  }

  it('in the same process too: the machine it left stops answering as the other one fails', async () => {
    const m = await moveWorld();
    const start = m.target.start.bind(m.target);
    m.target.start = async (ref) => { await start(ref); m.w.provider.statusUnavailable = true; throw new Error('no answer'); };
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toThrow(/failed \(no answer\), and it cannot go back: box isn't answering\. Nothing was deleted\. It stays on Test Runner/);
    expect(memory(m)).toBe('remembered');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'STOPPED' });
    expect((await m.target.status(m.ref)).phase, 'its start may still have gone through').toBe('stopped');
  });

  it('Put it back is refused while that copy is the only one', async () => {
    const m = await cutOff('target-started');
    m.up.h2 = false;
    await resumeOperations(m.ctx);
    const op = last(m);
    expect(op.status).toBe('held');
    m.up.h2 = true;
    await expect(recoverOperation(m.ctx, op.id, 'put-back')).rejects.toThrow(/can't go back to box: box has no copy of it any more\. Nothing was deleted, and its copy on Test Runner may be the only one/);
    expect(memory(m)).toBe('remembered');
    expect((await recoverOperation(m.ctx, op.id, 'retry')).status).toBe('succeeded');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
  });
});

describe('move-host: a copy on the target that could not be removed is held, not failed (A087)', () => {
  it('a target lost after the flip can be recovered after its owner removes the copy (HB-0481)', async () => {
    const m = await moveWorld();
    crashAt('target-started');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    m.up.h2 = false;
    await resumeOperations(m.ctx);
    const op = m.w.store.listOperations([m.id])[0]!;
    expect(op.status).toBe('held');
    expect(op.recovery!.actions.map((a) => a.action)).toContain('copy-removed');
    expect(m.w.provider.stateStore.get(m.ref)?.toString()).toBe('remembered');
    await expect(recoverOperation(m.ctx, op.id, 'put-back')).rejects.toThrow(/may already be running/);
    expect((await m.w.provider.status(m.ref)).phase).toBe('stopped');
    // A target that answers is checked even when the owner clicks this choice.
    m.up.h2 = true;
    await expect(recoverOperation(m.ctx, op.id, 'copy-removed')).rejects.toThrow(/still there/);
    expect((await m.w.provider.status(m.ref)).phase).toBe('stopped');
    // The owner removed the target offline; only that explicit acknowledgement
    // can recover onto the intact source when the machine is gone for good.
    await m.target.destroy(m.w.store.getAgent(m.id)!.runtimeRef!, { purge: true });
    m.up.h2 = false;
    const after = await recoverOperation(m.ctx, op.id, 'copy-removed');
    expect(after.status).toBe('rolled_back');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
    expect(await m.running2()).toEqual([true, false]);
    expect(m.w.provider.stateStore.get(m.ref)?.toString()).toBe('remembered');
    expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
  });

  /** The target starts it, never comes up healthy, and will not be removed. */
  const stuckTarget = (m: Awaited<ReturnType<typeof moveWorld>>) => {
    const status = m.target.status.bind(m.target);
    const destroy = m.target.destroy.bind(m.target);
    m.target.status = async () => ({ phase: 'running', healthy: false });
    m.target.destroy = async () => { throw new Error('daemon hung'); };
    return () => { m.target.status = status; m.target.destroy = destroy; };
  };

  it('held with its two choices, while the machine it goes back to does not answer, then has no copy: nothing is removed, and the move can be finished (HB-2189)', async () => {
    const m = await moveWorld();
    const unstick = stuckTarget(m);
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toThrow(/STOPPED to avoid two bots/);
    const op = m.w.store.listOperations([m.id])[0]!;
    const memory = () => m.target.stateStore.get(m.w.store.getAgent(m.id)!.runtimeRef!)?.toString();
    unstick();
    m.w.provider.statusUnavailable = true;
    await expect(recoverOperation(m.ctx, op.id, 'remove-copy')).rejects.toThrow(/can't go back to box: box isn't answering\..*may be the only one\. Try again when box answers/);
    expect(memory()).toBe('remembered');
    m.w.provider.statusUnavailable = false;
    await m.w.provider.destroy(m.ref, { purge: true });
    const again = await recoverOperation(m.ctx, op.id, 'remove-copy');
    expect(memory()).toBe('remembered');
    expect(again).toMatchObject({ status: 'held', outcome: expect.stringMatching(/box has no copy of it any more.*Choose "Try again"/) });
    expect((await recoverOperation(m.ctx, op.id, 'retry')).status).toBe('succeeded');
    expect(memory()).toBe('remembered');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
  });

  it('in one go: held with its two choices, Start refused, then removed and started on the source', async () => {
    const m = await moveWorld();
    const unstick = stuckTarget(m);
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toThrow(/STOPPED to avoid two bots/);
    const op = m.w.store.listOperations([m.id])[0]!;
    // Failed is over, and Start was allowed while the target's copy polled the bot.
    expect(op.status).toBe('held');
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['remove-copy', 'copy-removed']);
    expect(operationRefusal(m.w.store, m.id)).toMatch(/could not be removed/);
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'STOPPED' });
    expect((await m.w.provider.status(m.ref)).phase).toBe('stopped');

    // The owner's word is checked when that machine answers.
    await expect(recoverOperation(m.ctx, op.id, 'copy-removed')).rejects.toThrow(/still there/);
    // Still stuck: removing it fails again, and it stays held.
    await expect(recoverOperation(m.ctx, op.id, 'remove-copy')).rejects.toThrow(/could not be removed/);
    expect(m.w.store.getOperation(op.id)!.status).toBe('held');
    expect((await m.w.provider.status(m.ref)).phase).toBe('stopped');

    unstick();
    const after = await recoverOperation(m.ctx, op.id, 'remove-copy');
    expect(after.status).toBe('rolled_back');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
    expect(await m.running2()).toEqual([true, false]);
    expect(operationRefusal(m.w.store, m.id)).toBeUndefined();
  });

  it('a target that no longer answers: Hatchabot cannot remove it, the owner may say they did', async () => {
    const m = await moveWorld();
    stuckTarget(m);
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toThrow(/STOPPED to avoid two bots/);
    const op = m.w.store.listOperations([m.id])[0]!;
    m.up.h2 = false;
    await expect(recoverOperation(m.ctx, op.id, 'remove-copy')).rejects.toThrow(/isn't answering/);
    expect(m.w.store.getOperation(op.id)!.status).toBe('held');
    const after = await recoverOperation(m.ctx, op.id, 'copy-removed');
    expect(after.status).toBe('rolled_back');
    expect(m.w.store.getAgent(m.id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
  });

  it('finishing after a restart that cannot remove the copy there is held too', async () => {
    const m = await moveWorld();
    crashAt('target-started');
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
    reboot(m.id);
    stuckTarget(m);
    await resumeOperations(m.ctx);
    const op = m.w.store.listOperations([m.id])[0]!;
    expect(op.status).toBe('held');
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['remove-copy', 'copy-removed']);
    expect(operationRefusal(m.w.store, m.id)).toMatch(/could not be removed/);
    expect((await m.w.provider.status(m.ref)).phase).not.toBe('running');
  });

  it('a copy restarting in a loop is not taken for stopped', async () => {
    const m = await moveWorld();
    stuckTarget(m);
    // Removal fails, and the copy says it is restarting, not running.
    m.target.status = async () => ({ phase: 'starting' });
    await expect(moveAgentToHost(m.deps, m.id, 'h2')).rejects.toThrow();
    expect(m.w.store.listOperations([m.id])[0]!.status).toBe('held');
    expect((await m.w.provider.status(m.ref)).phase).toBe('stopped');
  });
});

// ---- migrate ---------------------------------------------------------------

const PEER = { id: 'peer1', name: 'Test Peer', url: 'http://peer.example.org:8080', secretRef: 'peer/tok' };

async function migrateWorld() {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
  await secrets.put('ai/p1', 'not-a-key');
  await secrets.put('chan/a1', 'not-a-token');
  await secrets.put('peer/tok', 'not-a-peer-token');
  store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
  store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'testagentbot', secretRef: 'chan/a1', deepLink: 'https://t.me/testagentbot', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'test-agent', workspace: { files: {}, configPatch: { agentId: 'test-agent', authMode: 'api-key' } }, env: {} });
  store.setAgentRuntimeRef('a1', runtimeRef);
  await provider.start(runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  const channel = { kind: 'telegram' } as any;
  const deps = { store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel, sleep: async () => {}, peerFetch: viaGlobalFetch };
  const ctx: ResumeContext = { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, channel, sleep: async () => {}, peerFetch: viaGlobalFetch, providerForHost: (h) => (h === 'h1' ? provider : undefined) };
  // The other server: did the import reach it, and does it answer now?
  const moveId = store.moveReceipts.offerMove('peer-owner');
  const peer = { received: false, answers: 'yes' as 'yes' | 'no' | 'down' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
    const u = String(url);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.includes('/moves/') && init?.method === 'DELETE' && peer.answers !== 'down') {
      return json({ closedForMs: 86_400_000, state: peer.received ? 'landed' : 'failed', move: u.split('/').at(-1), ownerId: 'peer-owner' });
    }
    if (u.includes('/moves/')) return peer.answers === 'down'
      ? new Response(null, { status: 503 }) : json({ state: 'unknown' });
    if (u.endsWith('/v1/agents/preflight')) return json({ ok: true, reasons: [], ownerId: 'peer-owner', moveId });
    if (u.includes('/v1/agents/restore')) { peer.received = true; return json({ id: 'remote1', name: 'Test Agent', state: 'RUNNING' }, 201); }
    if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
      if (peer.answers === 'down') throw new Error('connect ECONNREFUSED');
      return json(peer.received && peer.answers === 'yes' ? [{ slug: 'test-agent', state: 'RUNNING', ownerId: 'peer-owner', botUsername: 'testagentbot' }] : []);
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  const localRunning = async () => (await provider.status(runtimeRef)).phase === 'running';
  return { store, provider, deps, ctx, peer, localRunning };
}

describe('migrate: killed at every step, then a restart', () => {
  it.each([['running', 'outcome'], ['stopped', 'outcome'], ['running', 'start reply'], ['running', 'rollback receipt'], ['running', 'unavailable verification'], ['running', 'pending handoff'], ['running', 'later Stop']])('a move undone after two restarts preserves its %s source after losing the %s and hands off its start once', async (state, cut) => {
    const w = await makeWorld();
    const dir = mkdtempSync(join(tmpdir(), 'hb-move-'));
    const path = join(dir, 'move.sqlite');
    let db: Database.Database | undefined;
    try {
      const id = await seedRunningAgent(w);
      if (state === 'stopped') expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() })).statusCode).toBe(200);
      const startSource = w.provider.start.bind(w.provider);
      const start = vi.spyOn(w.provider, 'start');
      w.store.insertPeer({ ...PEER, ownerId: w.owner, createdAt: 'now' });
      await w.secrets.put(PEER.secretRef, 'fixture');
      const moveId = w.store.moveReceipts.offerMove('peer-owner');
      const peerFetch = async (url: string) => Response.json(url.endsWith('/preflight') ? { ok: true, ownerId: 'peer-owner', moveId }
        : url.includes('/restore') ? { id: 'copy', state: 'RUNNING' } : { state: 'failed', move: url.split('/').at(-1), ownerId: 'peer-owner', closedForMs: 86_400_000 });
      const deps = { ...w, afterStart: vi.fn(), operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, peerFetch };
      crashAt(cut === 'rollback receipt' ? 'answered' : 'exported');
      await expect(migrateAgent(deps, id, PEER)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot(id);
      await w.db!.backup(path);
      db = new Database(path);
      const context = (store: Store): ResumeContext => ({ ...deps, store, operations: quietOperations(store), providerForHost: () => w.provider });
      let ctx = context(new Store(db));
      const op = ctx.store.listOperations([id])[0]!;
      // The first recovery undoes the export, then dies before recording the result.
      if (cut === 'start reply') {
        start.mockImplementationOnce(async ref => { await startSource(ref); throw new SimulatedCrash(); });
      } else if (cut === 'unavailable verification') {
        start.mockImplementationOnce(async ref => {
          await startSource(ref);
          vi.spyOn(w.provider, 'status').mockResolvedValueOnce({ phase: 'unknown' });
        });
      } else if (cut === 'pending handoff') {
        deps.afterStart.mockImplementationOnce(() => { throw new SimulatedCrash(); });
      } else crashAt(cut === 'rollback receipt' ? '#rolled_back' : '#failed');
      await resumeOperations(ctx);
      expect(ctx.store.getOperation(op.id)?.status).toBe('interrupted');
      if (cut === 'pending handoff') {
        expect(ctx.store.getOperation(op.id)?.params.undoStart).toBe('pending');
        deps.afterStart.mockClear();
      }
      if (cut === 'later Stop') {
        await w.provider.stop(ctx.store.getAgent(id)!.runtimeRef!);
        ctx.store.setAgentState(id, 'STOPPED');
      }
      db.close();
      reboot(id);
      db = new Database(path);
      ctx = context(new Store(db));
      if (cut === 'pending handoff') {
        const app = testWorld({ store: ctx.store, machine: w });
        const routes = await app.register();
        const sync = vi.spyOn(ConsoleAccess.prototype, 'syncWhenUp');
        try {
          await routes.resumeOperations();
          expect(sync).toHaveBeenCalledWith(id, expect.objectContaining({ stopped: expect.any(AbortSignal) }));
          expect(ctx.store.getOperation(op.id)?.params.undoStart).toBe('handed-off');
          expect(start).toHaveBeenCalledTimes(1);
        } finally { await routes.stop(); await app.f.close(); }
        return;
      }
      if (cut === 'rollback receipt') ctx.store.deletePeer(w.owner, PEER.id);
      await resumeOperations(ctx);
      expect(ctx.store.getOperation(op.id)).toMatchObject(cut === 'rollback receipt'
        ? { status: 'rolled_back', outcome: expect.stringContaining('running again') }
        : { status: 'failed', outcome: expect.stringContaining('before anything was sent') });
      const finalState = cut === 'later Stop' ? 'stopped' : state;
      expect(ctx.store.getAgent(id)?.state).toBe(finalState.toUpperCase());
      expect((await w.provider.status(ctx.store.getAgent(id)!.runtimeRef!)).phase).toBe(finalState);
      expect(start).toHaveBeenCalledTimes(state === 'running' ? 1 : 0);
      expect(deps.afterStart).toHaveBeenCalledTimes(state === 'running' ? 1 : 0);
    } finally { db?.close(); await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['never requested', 'legacy unrecorded start', 'lost reply', 'refused start'])('recovery holds a legacy refusal until it can confirm arrival (earlier start: %s)', async previousStart => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    const op = m.store.listOperations(['a1'])[0]!;
    if (previousStart === 'lost reply' || previousStart === 'legacy unrecorded start') await m.provider.start(String(op.params.runtimeRef));
    m.store.updateOperation(op.id, { params: { ...op.params, noReceipts: true, refusal: 'refused', undoConfirmed: true,
      ...(previousStart === 'never requested' || previousStart === 'legacy unrecorded start' ? {} : { undoStart: 'requested' }) } });
    let delivered = false;
    let unblock!: () => void, reached!: () => void;
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    const firstCall = new Promise<void>(resolve => { reached = resolve; });
    const ctx = { ...m.ctx, peerFetch: async (url: string) => {
      reached();
      await blocked;
      return url.includes('/v1/moves/') ? new Response('', { status: 404 })
        : Response.json(delivered ? [{ slug: op.params.slug, state: 'RUNNING', ownerId: op.params.destinationOwnerId, botUsername: op.params.accountId }] : []);
    } };
    const start = vi.spyOn(m.provider, 'start');
    const recovery = resumeOperations(ctx);
    await firstCall;
    try { expect(await m.localRunning()).toBe(false); }
    finally { unblock(); await recovery; }
    expect(m.store.getOperation(op.id)?.status).toBe('held');
    expect(start).not.toHaveBeenCalled();
    expect(await m.localRunning()).toBe(false);
    delivered = true;
    await retryHeldOperations(ctx);
    expect(m.store.getOperation(op.id)?.status).toBe('succeeded');
    expect(await m.localRunning()).toBe(false);
  });

  it('HB-1836: an unverified stop prevents the first remote recovery call', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    const op = m.store.listOperations(['a1'])[0]!;
    m.store.updateOperation(op.id, { params: { ...op.params, undoStart: 'requested' } });
    vi.spyOn(m.provider, 'status').mockResolvedValue({ phase: 'unknown' });
    const remote = vi.fn(m.ctx.peerFetch!);
    await resumeOperations({ ...m.ctx, peerFetch: remote });
    expect(remote).not.toHaveBeenCalled();
    expect(m.store.getOperation(op.id)).toMatchObject({ status: 'held', outcome: expect.stringMatching(/confirm the runtime stopped/i) });
  });

  it('an unfinished start revalidates after a reboot with the clock set back', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    const op = m.store.listOperations(['a1'])[0]!;
    const now = Date.now();
    m.store.updateOperation(op.id, { params: { ...op.params, undoStart: 'requested', undoAuthority: {
      move: op.params.moveId, ownerId: op.params.destinationOwnerId, bootId: currentBootId(),
      closedUntil: now + 60_000, monotonicDeadline: performance.now() + 60_000,
    } } });
    await m.provider.start(String(op.params.runtimeRef));
    reboot('a1');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now - 300_000);
      m.peer.answers = 'down';
      const remote = vi.fn(m.ctx.peerFetch!);
      await resumeOperations({ ...m.ctx, peerFetch: remote });
      expect(remote).toHaveBeenCalled();
      expect(m.store.getOperation(op.id)?.status).toBe('held');
      expect(await m.localRunning()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each(['ownerId', 'move', 'expired'])('HB-1836: a cached closure with the wrong %s keeps recovery stopped', async field => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    const op = m.store.listOperations(['a1'])[0]!;
    const proof = { move: op.params.moveId, ownerId: op.params.destinationOwnerId, closedUntil: Date.now() + 86400000,
      bootId: currentBootId(), monotonicDeadline: performance.now() + 86400000 };
    m.store.updateOperation(op.id, { params: { ...op.params, undoConfirmed: true,
      undoAuthority: field === 'expired' ? { ...proof, closedUntil: Date.now() - 1 } : { ...proof, [field]: 'different' } } });
    m.peer.answers = 'down';
    const remote = vi.fn(m.ctx.peerFetch!);
    await resumeOperations({ ...m.ctx, peerFetch: remote });
    expect(remote.mock.calls[0]?.[1]?.method).toBe('GET');
    expect(m.store.getOperation(op.id)?.status).toBe('held');
    expect(await m.localRunning()).toBe(false);
  });

  for (const key of keysOf('migrate', '#succeeded')) {
    it(`at "${key}": the other server's answer decides, and two copies never run`, async () => {
      const m = await migrateWorld();
      crashAt(key);
      await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot('a1');
      await resumeOperations(m.ctx);
      const op = m.store.listOperations(['a1'])[0]!;
      const agent = m.store.getAgent('a1')!;
      const remoteRuns = m.peer.received; // the peer answers truthfully here
      // Never both: a copy there means none here.
      expect(remoteRuns && (await m.localRunning())).toBe(false);
      if (remoteRuns) {
        expect(op.status).toBe('succeeded');
        expect(agent.migratedTo).toMatch(/Test Peer/);
        expect(agent.state).toBe('STOPPED');
      } else {
        expect(['failed', 'rolled_back']).toContain(op.status);
        expect(agent.migratedTo).toBeFalsy();
        expect(agent.state).toBe('RUNNING');
        expect(await m.localRunning()).toBe(true);
      }
      expect(operationRefusal(m.store, 'a1')).toBeUndefined();
    });
  }

  for (const key of ['answered', '#succeeded']) {
    it(`at "${key}" with the other server not answering: held, Start refused, asked again until it answers`, async () => {
      const m = await migrateWorld();
      crashAt(key);
      await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
      reboot('a1');
      if (key === '#succeeded') {
        // It had already said yes and the copy here was marked as moved: nothing to ask.
        m.peer.answers = 'down';
        await resumeOperations(m.ctx);
        expect(m.store.listOperations(['a1'])[0]!.status).toBe('succeeded');
        return;
      }
      m.peer.answers = 'down';
      await resumeOperations(m.ctx);
      let op = m.store.listOperations(['a1'])[0]!;
      expect(op.status).toBe('held');
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['retry', 'arrived', 'start-here']);
      expect(m.store.getAgent('a1')!.state).toBe('STOPPED');
      expect(await m.localRunning()).toBe(false);
      expect(operationRefusal(m.store, 'a1')).toMatch(/could not be confirmed|hasn't said/);
      // The 10-minute question, still unanswered: still held, one line in the timeline.
      await retryHeldOperations(m.ctx);
      expect(m.store.listOperations(['a1'])[0]!.status).toBe('held');
      expect(m.store.listEvents(['a1'], 200).filter((e) => e.event === 'op.held')).toHaveLength(1);
      // It answers: it is there.
      m.peer.answers = 'yes';
      await retryHeldOperations(m.ctx);
      op = m.store.listOperations(['a1'])[0]!;
      expect(op.status).toBe('succeeded');
      expect(m.store.getAgent('a1')!.migratedTo).toMatch(/Test Peer/);
      expect(await m.localRunning()).toBe(false);
    });
  }

  it('the retry loop runs one pass at a time: a tick while a pass waits does nothing; the one after it passes again (HB-1622)', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    m.peer.answers = 'down';
    await resumeOperations(m.ctx);
    expect(m.store.listOperations(['a1'])[0]!.status).toBe('held');
    let asks = 0;
    let open!: () => void;
    const held = new Promise<void>((r) => { open = r; });
    const ctx: ResumeContext = { ...m.ctx, peerFetch: (async (...a: unknown[]) => { asks++; await held; return (m.ctx.peerFetch as (...b: unknown[]) => Promise<unknown>)(...a); }) as never };
    // Only the loop's interval is the test's to move on.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timer = startOperationRetryLoop(ctx, 20);
    const ticks = async (n: number, until: () => boolean = () => false) => {
      for (let i = 0; i < n && !until(); i++) { await vi.advanceTimersByTimeAsync(20); await new Promise((r) => setImmediate(r)); }
    };
    const passes = vi.spyOn(m.store, 'operationsWithStatus');
    try {
      await ticks(50, () => asks > 0);
      expect(asks).toBe(1);
      const before = passes.mock.calls.length;
      await ticks(5);
      expect(asks).toBe(1);
      expect(passes.mock.calls.length).toBe(before); // no pass began meanwhile
      open();
      await ticks(50, () => asks > 1);
      expect(asks).toBeGreaterThan(1);
    } finally {
      clearInterval(timer);
      vi.useRealTimers();
    }
  });

  it('held: the owner may say it is not there, and it is started here again', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    m.peer.answers = 'down';
    await resumeOperations(m.ctx);
    const op = m.store.listOperations(['a1'])[0]!;
    await expect(recoverOperation(m.ctx, op.id, 'nonsense')).rejects.toThrow(/not one of this operation's choices/);
    await expect(recoverOperation(m.ctx, op.id, 'delivery-blocked')).rejects.toThrow(/not one of this operation/);
    const cancel = vi.mocked(globalThis.fetch);
    cancel.mockClear();
    const held = await recoverOperation(m.ctx, op.id, 'start-here');
    expect(cancel.mock.calls[0]?.[1]?.method).toBe('DELETE');
    expect(held).toMatchObject({ status: 'held', outcome: expect.stringMatching(/revoke.*token.*queued/i) });
    expect(await m.localRunning()).toBe(false);
    expect(held.outcome).toContain('It is running on Test Peer');
    expect(held.outcome).not.toMatch(/(?:delete|remove).*copy/i);
    await retryHeldOperations(m.ctx);
    expect(m.store.getOperation(op.id)).toMatchObject({ outcome: held.outcome, recovery: held.recovery });
    await retryHeldOperations({ ...m.ctx, peerFetch: async (url) => Response.json({
      move: url.split('/').at(-1), ownerId: 'peer-owner', state: 'failed', closedForMs: 500,
    }) });
    expect(m.store.getOperation(op.id)).toMatchObject({ status: 'held', outcome: held.outcome, recovery: held.recovery });
    vi.spyOn(m.provider, 'status').mockResolvedValueOnce({ phase: 'unknown' });
    await retryHeldOperations(m.ctx);
    expect(m.store.getOperation(op.id)).toMatchObject({ outcome: held.outcome, recovery: held.recovery });
    const after = await recoverOperation(m.ctx, op.id, 'delivery-blocked');
    expect(after.status).toBe('rolled_back');
    expect(m.store.getAgent('a1')!.state).toBe('RUNNING');
    await expect(recoverOperation(m.ctx, op.id, 'start-here')).rejects.toThrow(/not waiting on you/);
  });

  it('a pending manual confirmation is withdrawn when the retry finds a live import', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    m.peer.answers = 'down';
    await resumeOperations(m.ctx);
    const op = m.store.listOperations(['a1'])[0]!;
    await recoverOperation(m.ctx, op.id, 'start-here');
    const ctx = { ...m.ctx, peerFetch: async () => Response.json({ state: 'running' }) };
    await retryHeldOperations(ctx);
    expect(m.store.getOperation(op.id)?.status).toBe('held');
    await expect(recoverOperation(ctx, op.id, 'delivery-blocked')).rejects.toThrow(/not one of this operation/);
    expect(await m.localRunning()).toBe(false);
  });

  it('held: started here again on the owner\'s word, it has what follows a start (HB-1756)', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    m.peer.answers = 'down';
    const afterStart = vi.fn();
    const ctx = { ...m.ctx, afterStart };
    await resumeOperations(ctx);
    expect(afterStart).not.toHaveBeenCalled();
    const op = m.store.listOperations(['a1'])[0]!;
    m.peer.received = false;
    m.peer.answers = 'no';
    expect((await recoverOperation(ctx, op.id, 'start-here')).status).toBe('rolled_back');
    expect(afterStart.mock.calls).toEqual([['a1']]);
  });

  it('the 10-minute question leaves alone a held move the owner settled while it was asking about another (audit, 2026-10-20)', async () => {
    const m = await migrateWorld();
    crashAt('answered');
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(SimulatedCrash);
    reboot('a1');
    m.peer.answers = 'down';
    await resumeOperations(m.ctx);
    // The loop's list is read before the owner chooses; it reaches this one after.
    const listed = m.store.operationsWithStatus(['held']);
    expect(listed).toHaveLength(1);
    const op = listed[0]!;
    m.peer.received = false;
    m.peer.answers = 'no';
    expect((await recoverOperation(m.ctx, op.id, 'start-here')).status).toBe('rolled_back');
    const real = m.store.operationsWithStatus.bind(m.store);
    vi.spyOn(m.store, 'operationsWithStatus').mockImplementation((s) => (s.length === 1 && s[0] === 'held' ? listed : real(s)));
    await retryHeldOperations(m.ctx);
    expect(m.store.getOperation(op.id)!.status).toBe('rolled_back');
    expect(m.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(operationRefusal(m.store, 'a1')).toBeUndefined();
    expect(m.store.listEvents(['a1'], 200).filter((e) => e.event === 'op.held')).toHaveLength(1);
  });

  it('an unconfirmed transfer in one go is held too (it used to leave Start allowed)', async () => {
    const m = await migrateWorld();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/agents/preflight')) return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      if (u.includes('/moves/') && m.store.getAgent('a1')?.state === 'RUNNING') return Response.json({ state: 'unknown' });
      throw new Error('connection reset');
    });
    await expect(migrateAgent(m.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(m.store.listOperations(['a1'])[0]!.status).toBe('held');
    expect(operationRefusal(m.store, 'a1')).toBeTruthy();
  });
});

// ---- import ----------------------------------------------------------------

async function importWorlds() {
  const mk = async (owner: string) => {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: owner, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'not-a-key');
    return { store, secrets, provider, deps: { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel: { kind: 'telegram' } as any, sleep: async () => {} } };
  };
  const src = await mk('o');
  src.store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'helps', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
  src.store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'member-x', role: 'user', displayName: 'Test Member', status: 'active', channelUserId: '222' });
  await src.secrets.put('chan/a1', 'not-a-token');
  src.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'testagentbot', secretRef: 'chan/a1', deepLink: 'https://t.me/testagentbot', createdAt: 'now' });
  await src.secrets.put('agent-env/e1', 'made-up-value');
  src.store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'TEST_SETTING', secretRef: 'agent-env/e1', createdAt: 'now' });
  const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'test-agent', workspace: { files: {}, configPatch: { agentId: 'test-agent', authMode: 'api-key' } }, env: {} });
  src.store.setAgentRuntimeRef('a1', runtimeRef);
  await src.provider.start(runtimeRef);
  src.store.setAgentState('a1', 'RUNNING');
  src.provider.stateStore.set(runtimeRef, Buffer.from('remembered'));
  const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
  const dst = await mk('importer');
  const ctx: ResumeContext = { afterStart: () => {}, store: dst.store, operations: quietOperations(dst.store), opsDoor: NO_OPS_DOOR, secrets: dst.secrets, channel: dst.deps.channel, sleep: async () => {}, providerForHost: () => dst.provider };
  return { data, dst, ctx };
}

describe('import: killed at every step, then a restart', () => {
  for (const key of keysOf('import', '#succeeded')) {
    it(`at "${key}": ${key === '#succeeded' ? 'it was done — kept' : 'undone, never started half-made'}`, async () => {
      const { data, dst, ctx } = await importWorlds();
      crashAt(key);
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).rejects.toBeInstanceOf(SimulatedCrash);
      const op = dst.store.operationsWithStatus(['running'])[0]!;
      const id = op.agentId!;
      reboot(id);
      // Boot order: interrupted rows first, then reconcile (which must leave
      // the half-made agent alone), then the recovery.
      markInterrupted(quietOperations(dst.store));
      await reconcileAgents(dst.store, new Map([['mock', dst.provider]]), () => {}, { markedRunning: () => {} });
      const midway = dst.store.getAgent(id)!.state;
      expect(midway).toBe(key === '#succeeded' ? 'RUNNING' : 'PROVISIONING');
      await resumeOperations(ctx);

      const agent = dst.store.getAgent(id)!;
      const status = (await dst.provider.status(`mock://${id}`)).phase;
      if (key === '#succeeded') {
        expect(agent.state).toBe('RUNNING');
        expect(dst.store.getOperation(op.id)!.status).toBe('succeeded');
        return;
      }
      expect(agent.state).toBe('DELETED');
      expect(status).toBe('absent');
      expect(dst.store.getOperation(op.id)).toMatchObject({ status: 'rolled_back', outcome: 'Import interrupted — import the file again.' });
      expect(dst.store.getChannelForAgent(id)).toBeUndefined();
      expect(dst.store.listMemberships(id)).toHaveLength(0);
      await expect(dst.secrets.get(`channel/${id}/bot-token`)).rejects.toThrow();
      expect([...dst.secrets.map.keys()].filter((k) => k.startsWith('agent-env/'))).toEqual([]);
      // Never a half-made agent left to start, and "import again" works.
      expect(dst.store.listAllActiveAgents()).toHaveLength(0);
      const again = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
      expect(again.state).toBe('RUNNING');
    });
  }

  it('a half-made copy whose machine does not answer is held, refused, and undone on Try again', async () => {
    const { data, dst, ctx } = await importWorlds();
    crashAt('started');
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).rejects.toBeInstanceOf(SimulatedCrash);
    const id = dst.store.operationsWithStatus(['running'])[0]!.agentId!;
    reboot(id);
    const destroy = dst.provider.destroy.bind(dst.provider);
    dst.provider.destroy = async () => { throw new Error('daemon not answering'); };
    await resumeOperations(ctx);
    const op = dst.store.listOperations([id])[0]!;
    expect(op.status).toBe('held');
    expect(operationRefusal(dst.store, id)).toMatch(/could not be removed yet/);
    expect(dst.store.getAgent(id)!.state).toBe('PROVISIONING');
    dst.provider.destroy = destroy;
    const after = await recoverOperation(ctx, op.id, 'retry');
    expect(after.status).toBe('rolled_back');
    expect(dst.store.getAgent(id)!.state).toBe('DELETED');
    expect((await dst.provider.status(`mock://${id}`)).phase).toBe('absent');
  });
});

describe('small fixes', () => {
  it('the agent.moved line names the machine (the event carries toName; the label read toHost)', () => {
    expect(eventLabel('agent.moved', { from: 'h1', to: 'h2', toName: 'Test Runner' })).toBe('moved to Test Runner');
    expect(eventLabel('agent.moved', { from: 'h1', to: 'h2' })).toBe('moved to another host');
  });

  it("a completed move records toName", async () => {
    const m = await moveWorld();
    const logged: Array<[string, Record<string, unknown>]> = [];
    await moveAgentToHost({ ...m.deps, log: (e, d) => logged.push([e, d]) }, m.id, 'h2');
    expect(logged.find(([e]) => e === 'agent.moved')?.[1]).toMatchObject({ to: 'h2', toName: 'Test Runner' });
  });

  it("reconcile's findings about an agent reach its timeline; a repeated one is written once", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const journal: string[] = [];
    const log = reconcileEventLog(w.store, (e) => journal.push(e));
    log('reconcile.marked_stopped', { agentId: id });
    log('reconcile.unhealthy', { agentId: id });
    log('reconcile.unhealthy', { agentId: id });
    log('reconcile.loop_error', { error: 'x' });
    expect(journal).toEqual(['reconcile.marked_stopped', 'reconcile.unhealthy', 'reconcile.unhealthy', 'reconcile.loop_error']);
    expect(w.store.listEvents([id], 10).map((e) => e.event).reverse()).toEqual(['reconcile.marked_stopped', 'reconcile.unhealthy']);
  });
});

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a rebuild cut off after its container came up (HB-0301)', () => {
  it('runs its steps after health on recovery: its parked schedules go in', async () => {
    const w = await world();
    await w.agent('resume', { state: 'REBUILDING' });
    w.store.setPendingSchedules('resume', [{ name: 'Daily', message: 'report', everyMs: 3_600_000 }]);
    const op = beginOperation(quietOperations(w.store), 'rebuild', 'resume', { buildRevision: 'replacement' });
    const runtime = w.provider.runtimes.get(w.store.getAgent('resume')!.runtimeRef!)!;
    runtime.spec.buildRevision = 'replacement';
    op.step('replacing', { replacementRef: runtime.instanceRef });
    newBootForTests();
    await resumeOperations({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel as never, providerForHost: () => w.provider, sleep: async () => {} });
    expect(w.store.getAgent('resume')?.state).toBe('RUNNING');
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: expect.stringMatching(/rest of its rebuild ran again/) });
    expect(w.store.getPendingSchedules('resume')).toHaveLength(0);
    expect(w.provider.execLog.some((a) => a[0] === 'cron' && a[1] === 'add')).toBe(true);
  });

  it('"Try again" on one held after a failed recovery settles it: the owner\'s choice holds the busy flag already', async () => {
    const w = await world();
    await w.agent('held', { state: 'REBUILDING' });
    w.store.setPendingSchedules('held', [{ name: 'Daily', message: 'report', everyMs: 3_600_000 }]);
    const op = beginOperation(quietOperations(w.store), 'rebuild', 'held', { buildRevision: 'replacement' });
    const runtime = w.provider.runtimes.get(w.store.getAgent('held')!.runtimeRef!)!;
    runtime.spec.buildRevision = 'replacement';
    op.step('replacing', { replacementRef: runtime.instanceRef });
    // What resumeOne leaves when putting it right threw (a runner that did not answer).
    handleFor(quietOperations(w.store), op.id).hold('Putting it right after a restart failed: no answer', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
    const ctx = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel as never, providerForHost: () => w.provider, sleep: async () => {} };
    await recoverOperation(ctx, op.id, 'retry');
    expect(w.store.getAgent('held')?.state).toBe('RUNNING');
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
    expect(w.store.getPendingSchedules('held')).toHaveLength(0);
  });

  it('a held setup whose container is up settles on "Try again" too', async () => {
    const w = await world();
    await w.agent('setup', { state: 'PROVISIONING' });
    const op = beginOperation(quietOperations(w.store), 'provision', 'setup', {});
    handleFor(quietOperations(w.store), op.id).hold('Putting it right after a restart failed: no answer', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
    const ctx = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel as never, providerForHost: () => w.provider, sleep: async () => {} };
    await recoverOperation(ctx, op.id, 'retry');
    expect(w.store.getAgent('setup')?.state).toBe('RUNNING');
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
  });
});
