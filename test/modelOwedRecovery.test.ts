import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { busyWaiters, clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { createModelRuntime, type ModelRuntime } from '../src/orchestrator/lifecycle/modelRuntime.js';
import type { OwedRefusal } from '../src/domain/sourceRules.js';

const DEFAULT = 'claude-opus-4-8', OTHER = 'claude-haiku-4-5', LATEST = 'claude-sonnet-5';
const AGENT = 'agent-kitchen';
const houses: Array<{ close(): void }> = [];
afterEach(() => { for (const h of houses.splice(0)) h.close(); vi.restoreAllMocks(); });

function gate() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
}

async function house() {
  const dir = mkdtempSync(join(tmpdir(), 'hatchabot-model-owed-'));
  const file = join(dir, 'state.db');
  const provider = new MockProvider();
  const events: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const refusals: Array<{ agentId: string; ask: string; how: OwedRefusal }> = [];
  const flights = new Map<string, Promise<void>>();
  let db = new Database(file), store = new Store(db), models: ModelRuntime;
  let onRefused: ((agentId: string, ask: string, how: OwedRefusal) => void) | undefined;
  const boot = () => createModelRuntime({
    store, providerFor: () => provider, inFlight: (id) => flights.get(id),
    trace: () => (event, detail) => { events.push({ event, detail }); },
    owedRefused: (agentId, ask, how) => { refusals.push({ agentId, ask, how }); onRefused?.(agentId, ask, how); },
    upWait: { tries: 1, everyMs: 0, sleep: async () => {}, stopped: () => false },
  });
  store.insertHost({ id: 'host-home', ownerId: 'owner-house', kind: 'local', provider: 'mock', name: 'Home', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'source-cloud', ownerId: 'owner-house', name: 'Cloud', vendor: 'anthropic', kind: 'api_key', model: DEFAULT, models: [OTHER, LATEST], secretRef: 'ai/example', createdAt: 'now' });
  store.insertAgent({ id: AGENT, ownerId: 'owner-house', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'source-cloud', hostId: 'host-home', persona: 'Helps cook.', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: AGENT, slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
  await provider.start(runtimeRef);
  store.setAgentRuntimeRef(AGENT, runtimeRef);
  store.setAgentState(AGENT, 'RUNNING');
  store.setAgentApplied(AGENT, 'source-cloud', DEFAULT);
  models = boot();
  const h = {
    provider, events, refusals, flights, runtimeRef,
    get store() { return store; },
    get models() { return models; },
    get onRefused() { return onRefused; },
    set onRefused(fn: typeof onRefused) { onRefused = fn; },
    writes: () => provider.execLog.filter((argv) => argv[0] === 'models' && argv[1] === 'set').map((argv) => argv[2]),
    restart() {
      models.stop();
      clearBusy(AGENT);
      flights.clear();
      db.close();
      db = new Database(file);
      store = new Store(db);
      models = boot();
    },
    close() { models.stop(); clearBusy(AGENT); db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
  houses.push(h);
  return h;
}

describe('HB-1410: the latest model ask survives a busy runtime', () => {
  it('the boot waiter serves a newer ask whose own live attempt was deferred', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBeGreaterThan(0));
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    free();
    await resumed;
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
  });

  it('a live save waits for a busy agent and applies the latest of two choices without a restart', async () => {
    const h = await house();
    const free = markBusy(AGENT);
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    expect(h.writes()).toEqual([]);
    free();
    await vi.waitFor(() => expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST));
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
  });

  it('two live saves share one busy waiter, and shutdown leaves the latest ask for a real database reopen', async () => {
    const h = await house();
    markBusy(AGENT);
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    const ask = h.store.agentHold(AGENT, 'model-apply');
    h.models.stop();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(0));
    expect(h.writes()).toEqual([]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBe(ask);
    h.restart();
    await h.models.applyOwed();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('does not recreate an ask cleared while it waits, as a budget rolls back a deferred switch', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: 'budget-example' });
    h.restart();
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    // The budget's busy live call answered 'none', so it puts its old choice back.
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    h.store.setAgentModel(AGENT, null, { hatchabot: true });
    free();
    await resumed;
    expect(h.store.getAgent(AGENT)).toMatchObject({ appliedModel: DEFAULT });
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.writes()).toEqual([]);
    expect(h.refusals).toEqual([]);
  });

  it('a stopped agent gets the latest model staged on its volume without being started', async () => {
    const h = await house();
    await h.provider.stop(h.runtimeRef);
    h.store.setAgentState(AGENT, 'STOPPED');
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const shell = vi.spyOn(h.provider, 'execShellOnVolume');
    const start = vi.spyOn(h.provider, 'start');
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    free();
    await resumed;
    expect(shell).toHaveBeenCalledOnce();
    expect(shell.mock.calls[0]?.[1]).toContain(`anthropic/${LATEST}`);
    expect(start).not.toHaveBeenCalled();
    expect(h.store.getAgent(AGENT)).toMatchObject({ state: 'STOPPED', appliedModel: LATEST });
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('a failed final applied-model write keeps the latest ask for the next process', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    const ask = h.store.agentHold(AGENT, 'model-apply');
    vi.spyOn(h.store, 'setAgentApplied').mockImplementation(() => { throw new Error('database write interrupted'); });
    free();
    await resumed;
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBe(ask);
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(DEFAULT);
    h.restart();
    await h.models.applyOwed();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('a lost response keeps the ask instead of reporting a runtime refusal', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: 'budget-example' });
    h.restart();
    h.provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'connection ended', unreachable: true });
    await h.models.applyOwed();
    expect(h.store.agentHold(AGENT, 'model-apply')).toBe('budget-example');
    expect(h.refusals).toEqual([]);
    h.provider.execResponses.clear();
    h.restart();
    await h.models.applyOwed();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(OTHER);
  });

  it('a runtime refusal of the replaced ask cannot undo a newer choice', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: 'budget-example' });
    h.restart();
    const began = gate(), answer = gate(), exec = h.provider.exec.bind(h.provider);
    let first = true;
    h.provider.exec = async (ref, argv, opts) => {
      if (argv[0] === 'models' && first) {
        first = false;
        began.open();
        await answer.held;
        return { code: 1, stdout: '', stderr: 'model refused' };
      }
      return exec(ref, argv, opts);
    };
    h.onRefused = () => h.store.setAgentModel(AGENT, null, { hatchabot: true });
    const resumed = h.models.applyOwed();
    await began.held;
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    const newer = h.models.applyModelToRuntime(AGENT);
    answer.open();
    await Promise.all([resumed, newer]);
    expect(h.store.getAgent(AGENT)).toMatchObject({ model: LATEST, appliedModel: LATEST });
    expect(h.refusals).toEqual([]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('adopting a newer deferred ask preserves the generation observed by its live attempt', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: 'old-example' });
    h.restart();
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    h.store.setAgentModel(AGENT, LATEST, { hatchabot: true, apply: 'budget-example' });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    // A manual choice of the same model takes ownership without changing the hold.
    h.store.setAgentModel(AGENT, LATEST);
    h.provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'model refused' });
    h.onRefused = () => h.store.setAgentModel(AGENT, null, { hatchabot: true });
    free();
    await resumed;
    expect(h.store.getAgent(AGENT)?.model).toBe(LATEST);
    expect(h.refusals).toEqual([]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('a refusal of the current deferred ask reports that ask, not the boot request it replaced', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: 'old-example' });
    h.restart();
    const free = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    h.store.setAgentModel(AGENT, LATEST, { hatchabot: true, apply: 'latest-example' });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    h.provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'model refused' });
    free();
    await resumed;
    expect(h.refusals).toEqual([{ agentId: AGENT, ask: 'latest-example', how: 'failed' }]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('cancellation during the final version probe cannot recreate or apply the cancelled ask', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const began = gate(), answer = gate(), info = h.provider.info.bind(h.provider);
    h.provider.info = async (ref) => { began.open(); await answer.held; return info(ref); };
    const resumed = h.models.applyOwed();
    await began.held;
    h.store.setAgentModel(AGENT, null);
    answer.open();
    await resumed;
    expect(h.writes()).toEqual([]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(DEFAULT);
  });

  it('a newer ask arriving during the final version probe gets its own runtime write', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const began = gate(), answer = gate(), info = h.provider.info.bind(h.provider);
    let first = true;
    h.provider.info = async (ref) => { if (first) { first = false; began.open(); await answer.held; } return info(ref); };
    const resumed = h.models.applyOwed();
    await began.held;
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    answer.open();
    await resumed;
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });

  it('stopping while an in-flight operation waits returns promptly and preserves the ask', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const flight = gate();
    h.flights.set(AGENT, flight.held);
    const readFlight = vi.spyOn(h.flights, 'get');
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(readFlight).toHaveBeenCalledWith(AGENT));
    h.models.stop();
    await resumed;
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeTruthy();
    expect(h.writes()).toEqual([]);
    flight.open();
  });

  it('a live waiter started before resume still waits for the boot operation to settle', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const free = markBusy(AGENT);
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    const ready = gate(), entered = gate();
    const resumed = h.models.applyOwed(() => { entered.open(); return ready.held; });
    await entered.held;
    free();
    // All provider calls in this fixture resolve immediately. One event-loop
    // turn drains their microtasks and exposes an incorrectly bypassed ready gate.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.writes()).toEqual([]);
    ready.open();
    await resumed;
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
  });

  it('six live waiters behind unfinished rebuilds leave a free slot for another agent', async () => {
    const h = await house();
    const rebuild = gate(), ids: string[] = [];
    for (let n = 0; n < 6; n++) {
      const id = `agent-garden-${n}`, slug = `garden-${n}`;
      ids.push(id);
      h.store.insertAgent({ ...h.store.getAgent(AGENT)!, id, slug, name: 'Garden', state: 'PROVISIONING' });
      const { runtimeRef } = await h.provider.provision({ agentId: id, slug, workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } }, env: {} });
      await h.provider.start(runtimeRef);
      h.store.setAgentRuntimeRef(id, runtimeRef);
      h.store.setAgentState(id, 'RUNNING');
      h.store.setAgentApplied(id, 'source-cloud', DEFAULT);
      h.store.setAgentModel(id, OTHER, { apply: true });
      h.flights.set(id, rebuild.held);
      expect(await h.models.applyModelToRuntime(id)).toBe('none');
    }
    const free = markBusy(AGENT);
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    free();
    await vi.waitFor(() => expect(h.store.getAgent(AGENT)?.appliedModel).toBe(LATEST));
    expect(ids.map((id) => h.store.getAgent(id)?.appliedModel)).toEqual(ids.map(() => DEFAULT));
    h.flights.clear();
    rebuild.open();
    await vi.waitFor(() => expect(ids.map((id) => h.store.getAgent(id)?.appliedModel)).toEqual(ids.map(() => OTHER)));
    expect(h.store.agentHolds('model-apply')).toEqual([]);
  });

  it('failure to clear a completed ask is repaired after reopen without repeating its runtime write', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    vi.spyOn(h.store, 'clearAgentHold').mockImplementationOnce(() => { throw new Error('database clear interrupted'); });
    await h.models.applyOwed();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(OTHER);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeTruthy();
    h.restart();
    await h.models.applyOwed();
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.writes()).toEqual([`anthropic/${OTHER}`]);
  });

  it('a reservation taken again before the waiter runs cannot be bypassed', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const firstFree = markBusy(AGENT);
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    firstFree();
    const secondFree = markBusy(AGENT);
    h.store.setAgentModel(AGENT, LATEST, { apply: true });
    expect(await h.models.applyModelToRuntime(AGENT)).toBe('none');
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    expect(h.writes()).toEqual([]);
    secondFree();
    await resumed;
    expect(h.writes()).toEqual([`anthropic/${LATEST}`]);
  });

  it('replacing the ask repeatedly does not spend the busy-wait allowance', async () => {
    const h = await house();
    h.store.setAgentModel(AGENT, OTHER, { apply: true });
    h.restart();
    const info = h.provider.info.bind(h.provider);
    let changes = 0, free: (() => void) | undefined;
    h.provider.info = async (ref) => {
      if (changes < 7) {
        changes++;
        h.store.setAgentModel(AGENT, OTHER, { apply: true });
        if (changes === 7) free = markBusy(AGENT);
      }
      return info(ref);
    };
    const resumed = h.models.applyOwed();
    await vi.waitFor(() => expect(busyWaiters(AGENT)).toBe(1));
    expect(changes).toBe(7);
    expect(h.writes()).toEqual([]);
    free!();
    await resumed;
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(OTHER);
    expect(h.writes()).toEqual([`anthropic/${OTHER}`]);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
  });
});
