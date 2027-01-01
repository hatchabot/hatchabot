import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { resumeOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { MACHINE, ownCheaperSwitches, runBudgets } from '../src/orchestrator/usage/budgets.js';
import { createMonthlyBudgets } from '../src/orchestrator/usage/monthlyBudgets.js';
import type { ModelApplied } from '../src/domain/sourceRules.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';

const id = 'kitchen', owner = 'household', month = '2026-10';
const own = 'claude-opus-4-8', cheap = 'claude-haiku-4-5';
const at = '2026-10-12T12:00:00Z';

async function house() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
  const dir = mkdtempSync(join(tmpdir(), 'hb-budget-decisions-'));
  const path = join(dir, 'house.sqlite');
  const db = new Database(path), writer = new Database(path, { timeout: 0 });
  const store = new Store(db), other = new Store(writer);
  const provider = new MockProvider();
  onTestFinished(() => { db.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });
  store.insertAIProfile({ id: 'source', ownerId: owner, name: 'Kitchen source', vendor: 'anthropic', kind: 'api_key',
    model: own, models: [cheap], secretRef: 'example', createdAt: at });
  const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
  await provider.start(runtimeRef);
  store.insertAgent({ id, name: 'Kitchen', slug: id, ownerId: owner, aiProfileId: 'source', hostId: 'h1',
    state: 'RUNNING', runtimeRef, persona: '', sharedMemory: true, createdAt: at, updatedAt: at });
  store.setCostDays(id, new Map([['2026-10-10', 25]]));
  const apply = vi.fn(async (): Promise<ModelApplied> => 'live');
  const warn = vi.fn();
  const service = createMonthlyBudgets({ store, providerFor: () => provider, trace: () => () => {}, inFlight: () => false,
    tell: async () => true, chatReaches: () => false, secretOf: async () => '', startStopped: async () => ({ ok: true }),
    applyModelToRuntime: apply, subscriptionRuntimeProblem: async () => undefined, pausedReplyEveryMs: 0, warn });
  onTestFinished(() => service.stop());
  return { db, store, other, provider, service, apply, warn };
}

// The hook runs immediately before SQLite prepares the chosen write, after
// the service read the inputs that authorized it. A deferred snapshot lets
// the Activity writer commit here, then cannot upgrade itself to a writer.
function competeAt(db: Database.Database, other: Store, pattern: RegExp) {
  const outcomes: string[] = [];
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    if (pattern.test(sql)) {
      try { other.recordEvent(id, 'agent.checked'); outcomes.push('committed'); }
      catch (err) {
        if (!(err instanceof Database.SqliteError)) throw err;
        outcomes.push(err.code);
      }
    }
    return prepare(sql);
  });
  return (count: number) => {
    expect(outcomes).toEqual(Array(count).fill('SQLITE_BUSY'));
    other.recordEvent(id, 'agent.checked');
    expect(other.listEvents([id]).filter(e => e.event === 'agent.checked')).toHaveLength(1);
  };
}

// Each list belongs to one transaction. Try a real second writer as soon as
// each deciding getter returns, including preliminary reads outside the lock.
function probeDecisionReads(store: Store, other: Store) {
  const transactions: string[][] = [];
  let current: string[] | undefined;
  const transact = store.transact.bind(store);
  vi.spyOn(store, 'transact').mockImplementation(<T>(fn: () => T, mode?: 'immediate' | 'deferred') => transact(() => {
    const parent = current;
    current = [];
    transactions.push(current);
    try { return fn(); } finally { current = parent; }
  }, mode));
  function probe<T extends object>(target: T, key: keyof T & string) {
    const read = target[key];
    if (typeof read !== 'function') throw new Error(`Expected a getter for ${key}`);
    target[key] = new Proxy(read, {
      apply(fn, self, args) {
        const result = Reflect.apply(fn, self, args);
        try { other.recordEvent(id, 'budget.read_probe'); }
        catch (err) {
          if (!(err instanceof Database.SqliteError) || err.code !== 'SQLITE_BUSY') throw err;
          current?.push(key);
        }
        return result;
      },
    });
  }
  for (const key of ['getAgent', 'getAIProfile', 'getBudget', 'getBudgetPause', 'openBudgetPauses', 'openCheaperPause',
    'agentHold', 'operationsOwingStart', 'getSpendAlert', 'costBetween', 'modelGeneration'] as const) probe(store, key);
  probe(store.budgets, 'spendAlertState');
  return () => transactions.filter(reads => reads.length);
}

it('does not call an agent paused when other work took it while its own model went back on', async () => {
  const { store, service, provider, apply } = await house();
  store.setAgentModel(id, cheap);
  store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
  store.setBudget(id, owner, 20, 'cheaper', at);
  store.setBudget(MACHINE, owner, 20, 'pause', at);
  const stop = vi.spyOn(provider, 'stop');
  onTestFinished(() => clearBusy(id));
  apply.mockImplementationOnce(async () => { markBusy(id); return 'live'; }); // a rebuild began meanwhile
  await service.runPass({ record: false });
  expect(stop).not.toHaveBeenCalled();
  expect(store.getAgent(id)!.state).toBe('RUNNING');
  expect(store.getBudgetPause(id, month)?.kind).not.toBe('pause');
  expect(store.agentHold(id, 'budget-pause')).toBeUndefined();
  // Free again: the next pass pauses it.
  clearBusy(id);
  await service.runPass({ record: false });
  expect(stop).toHaveBeenCalled();
  expect(store.getAgent(id)!.state).toBe('STOPPED');
  expect(store.getBudgetPause(id, month)?.kind).toBe('pause');
});

it.each(['pause', 'already stopped', 'cheaper', 'refusal', 'restore', 'reapply refusal'] as const)(
  'locks the %s decision before reading what it will write', async (action) => {
    const { db, store, other, service, provider, apply, warn } = await house();
    const pause = action === 'pause' || action === 'already stopped';
    if (action === 'already stopped') store.setAgentState(id, 'STOPPED');
    if (action === 'restore' || action === 'reapply refusal') {
      store.setAgentModel(id, cheap);
      store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
    }
    if (action !== 'restore') store.setBudget(id, owner, 20, pause ? 'pause' : 'cheaper', at);
    if (action === 'refusal') apply.mockResolvedValue('failed');
    if (action === 'reapply refusal') {
      store.setBudget(MACHINE, owner, 20, 'pause', at);
      vi.spyOn(provider, 'stop').mockRejectedValue(new Error('still running'));
      apply.mockResolvedValueOnce('live').mockResolvedValue('failed');
    }
    const reads = probeDecisionReads(store, other);
    const verify = competeAt(db, other, pause
      ? /INSERT INTO (?:budget_pauses|agent_holds)\b|UPDATE agents SET (?:state|hibernated_at) =|DELETE FROM agent_holds/
      : /UPDATE agents SET model =/);
    await service.runPass({ record: false });
    const writes = { pause: 7, 'already stopped': 1, cheaper: 1, refusal: 2, restore: 1, 'reapply refusal': 3 };
    verify(writes[action]);
    // Its owner's Start a restart cut off is read too, under the lock (HB-1709).
    const claim = ['getBudgetPause', 'getBudget', 'agentHold', 'agentHold'];
    const downgrade = ['getAgent', 'getBudgetPause', 'getAIProfile', 'getAgent', 'getAIProfile', 'getBudget', 'modelGeneration'];
    const refusal = ['getBudgetPause', 'getAgent', 'agentHold', 'getAIProfile'];
    const restore = ['getAgent', 'getAIProfile', 'openCheaperPause', 'getAgent', 'getAIProfile', 'modelGeneration'];
    const decisions = {
      pause: [claim, ['agentHold', 'getAgent', 'getAgent'], ['agentHold', 'operationsOwingStart']],
      'already stopped': [['getBudgetPause', 'getBudget', 'getAgent', 'openBudgetPauses']],
      cheaper: [downgrade],
      refusal: [downgrade, refusal],
      restore: [restore],
      'reapply refusal': [restore, claim, ['getAgent', 'getBudgetPause', 'getAIProfile', 'modelGeneration', 'getAgent', 'getAIProfile'], refusal],
    };
    expect(reads()).toEqual(decisions[action]);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'budget.pass_failed');
    if (pause) expect(store.getBudgetPause(id, month)?.kind).toBe('pause');
    else expect(store.getAgent(id)?.model ?? null).toBe(action === 'cheaper' ? cheap : null);
  },
);

it('a completed choice of the same model survives a live refusal from a different connection', async () => {
  const { store, other, service, apply } = await house();
  store.setBudget(id, owner, 20, 'cheaper', at);
  apply.mockImplementation(async () => {
    other.setAgentModel(id, cheap, { apply: 'later-choice' });
    other.setAgentApplied(id, 'source', cheap);
    other.clearAgentHold(id, 'model-apply', 'later-choice');
    return 'failed';
  });
  await service.runPass({ record: false });
  expect(store.getAgent(id)?.model).toBe(cheap);
  expect(store.openCheaperPause(id)?.toModel).toBe(cheap);
});

// HB-1709 (4): the budget put its own model back for a stop that then did
// not take. Its owner chose that same model meanwhile, through another
// connection, as the model routes write it: the switch closes as theirs in
// the write (ownCheaperSwitches, point 5), and the reapply, seeing the row
// closed and the revision moved, leaves their choice; the next pass too.
it('a same-model choice from another connection during the stop survives reapply and the next pass', async () => {
  const { store, other, provider, service, apply } = await house();
  store.setAgentModel(id, cheap);
  store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
  store.setBudget(id, owner, 20, 'cheaper', at);
  store.setBudget(MACHINE, owner, 20, 'pause', at);
  vi.spyOn(provider, 'stop').mockImplementation(async () => {
    // POST /v1/agents/:id/model and PATCH write so (modelRoutes.ts, agentEdits.ts).
    other.transact(() => { ownCheaperSwitches(other, id); other.setAgentModel(id, null, { apply: true }); }, 'immediate');
    throw new Error('still running');
  });
  await service.runPass({ record: false });
  expect(store.getAgent(id)?.model).toBeUndefined();
  expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'cheaper', resumedBy: 'owner' });
  expect(store.agentHold(id, 'budget-pause')).toBeUndefined();
  store.setBudget(MACHINE, owner, null, 'pause', at);
  await service.runPass({ record: false });
  expect(store.getAgent(id)?.model).toBeUndefined();
  expect(apply).toHaveBeenCalledTimes(1); // its own model's restore, and nothing after it
});

// Review 1, finding 2, and review 2, finding 1: a model written during the
// stop that is not its owner's choice (theirs closes the switch itself) is
// the budget's to judge again (HB-1477): a class's model, the restored pin
// written again by its class (a class edit writes its model to every member,
// whatever was edited), or a pin dropped by a source change. The reapply
// sees the revision moved and does not put the cheaper model back; the
// switch closes as the budget's, and the next pass switches it down again,
// with what the class wrote as the model that comes back.
it.each(['class model', 'class model that is the restored pin', 'source change'] as const)('a %s written during the stop closes the switch as the budget\'s, and the next pass judges it again', async change => {
  const { store, other, provider, service } = await house();
  store.insertAIProfile({ id: 'source2', ownerId: owner, name: 'Second source', vendor: 'anthropic', kind: 'api_key',
    model: own, models: [cheap], secretRef: 'example-2', createdAt: at });
  const from = change === 'class model that is the restored pin' ? own : null;
  store.setAgentModel(id, cheap);
  store.addBudgetPause(id, month, id, at, { fromModel: from, toModel: cheap });
  store.setBudget(id, owner, 20, 'cheaper', at);
  store.setBudget(MACHINE, owner, 20, 'pause', at);
  const stop = vi.spyOn(provider, 'stop').mockImplementationOnce(async () => {
    if (change === 'source change') { other.setAgentAIProfile(id, 'source2'); other.setAgentModel(id, null); } // moved, its pin dropped
    else other.setAgentModel(id, own, { apply: true }); // classChanges.ts applyClassToAgent: its class's model
    throw new Error('still running');
  });
  await service.runPass({ record: false });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'cheaper', resumedBy: 'budget-changed' });
  expect(store.getAgent(id)?.model ?? null).toBe(change === 'source change' ? null : own);
  store.setBudget(MACHINE, owner, null, 'pause', at);
  await service.runPass({ record: false });
  expect(store.getAgent(id)?.model).toBe(cheap);
  expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'cheaper', toModel: cheap, fromModel: change === 'source change' ? null : own });
  expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
});

it('a pause replaced during a budget resume stays open', async () => {
  const { store, other } = await house();
  store.setAgentState(id, 'STOPPED');
  store.addBudgetPause(id, month, id, at);
  const result = await runBudgets({
    store, isBusy: () => false, tell: async () => true, pause: async () => false,
    resume: async () => {
      other.addBudgetPause(id, month, id, 'later');
      return true;
    },
  }, Date.parse(at), { record: false });
  expect(store.openBudgetPauses(id)).toMatchObject([{ pausedAt: 'later' }]);
  expect(result.resumed).toEqual([]);
});

it('a spend alert changed while its message is being delivered keeps its new progress', async () => {
  const { store, other } = await house();
  store.setSpendAlert(id, owner, 10, at);
  await runBudgets({
    store, isBusy: () => false, pause: async () => false, resume: async () => false,
    tell: async () => {
      other.setSpendAlert(id, owner, 5, 'later');
      other.setSpendAlertState(id, month, 5, 5, null);
      return true;
    },
  }, Date.parse(at), { record: false });
  expect(store.spendAlertState(id, month)).toEqual({ stepUsd: 5, kTold: 5 });
});

it.each(['changed step', 'message delivered'])('locks spending progress for %s', async action => {
  const { db, other, store, service } = await house();
  store.setSpendAlert(id, owner, 10, at);
  if (action === 'changed step') store.setSpendAlertState(id, month, 5, 1, null);
  const reads = probeDecisionReads(store, other);
  const verify = competeAt(db, other, /INSERT INTO spend_alert_state/);
  await service.runPass({ record: false });
  verify(1);
  const progress = ['getSpendAlert', 'spendAlertState'];
  expect(reads()).toEqual(action === 'changed step' ? [progress] : [progress, progress]);
  expect(store.spendAlertState(id, month)?.kTold).toBe(2);
});

it.each(['agent', 'machine'] as const)('locks the %s spending alert and its initial step together', async scope => {
  const { db, store, other, service } = await house();
  const reads = probeDecisionReads(store, other);
  const verify = competeAt(db, other, /INSERT INTO spend_alert(?:s|_state)/);
  if (scope === 'agent') service.setAgentSpendAlert(store.getAgent(id)!, 10, { by: 'owner', via: 'app', source: 'budget' });
  else service.setMachineSpendAlert(owner, 10, owner);
  verify(2);
  expect(reads()).toEqual([scope === 'agent' ? ['getSpendAlert', 'costBetween'] : ['costBetween']]);
  expect(store.spendAlertState(scope === 'agent' ? id : MACHINE, month)?.kTold).toBe(2);
});

it.each(['POST', 'PATCH'] as const)('locks the owner model write and class-ended switch for %s', async method => {
  const { db, store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
    store.resumeBudgetPause(id, month, at, 'class-source');
    const reads = probeDecisionReads(store, other);
    const verify = competeAt(db, other, /UPDATE budget_pauses SET resumed_by/);
    const url = `/v1/agents/${id}${method === 'POST' ? '/model' : ''}`;
    const response = await w.f.inject({ method, url, headers: { 'x-hatchabot-owner': owner }, payload: { model: cheap } });
    verify(2);
    // The model write's revision is written in its UPDATE (HB-1709), so it is
    // no read at all; the switches still open on it are read to become theirs.
    const ownerReads = ['getAgent', 'getAIProfile', 'getBudgetPause', 'openBudgetPauses', 'getAgent'];
    expect(reads()).toEqual([method === 'POST' ? ownerReads : ['getAgent', ...ownerReads]]);
    expect(response.statusCode, response.body).toBe(200);
    expect(store.getBudgetPause(id, month)?.resumedBy).toBe('owner');
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1709 (5): the owner picks, by hand, the very cheaper model its budget's
// switch put on. A raise, and then the 1st, used to put back the model the
// switch had replaced over that choice: the switch kept its earlier original.
it.each(['POST', 'PATCH'] as const)('an owner %s of the budget\'s own cheaper model outlives a raise and the 1st', async method => {
  const { store, provider, service } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    store.setAgentModel(id, cheap, { hatchabot: true });
    store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
    store.setBudget(id, owner, 20, 'cheaper', at);
    const url = `/v1/agents/${id}${method === 'POST' ? '/model' : ''}`;
    const response = await w.f.inject({ method, url, headers: { 'x-hatchabot-owner': owner }, payload: { model: cheap } });
    expect(response.statusCode, response.body).toBe(200);
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'cheaper', resumedBy: 'owner' });
    store.setBudget(id, owner, 100, 'cheaper', at);
    await service.runPass({ record: false });
    expect(store.getAgent(id)?.model).toBe(cheap);
    vi.setSystemTime(new Date('2026-11-02T12:00:00Z'));
    await service.runPass({ record: false });
    expect(store.getAgent(id)?.model).toBe(cheap);
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1709 (6): an amount saved without an action keeps the action stored.
// That action was read outside the write, so one another request set in
// between was written back over. Here another connection changes only the
// action, to "pause", the moment the request reads it: it must wait for the
// write (SQLITE_BUSY with no timeout), and its retry then lands on top.
// The other half (HB-2206): what happens at the limit, saved alone, keeps an amount set meanwhile.
it.each([
  ['agent', 'an amount', 'an action', { usd: 30 }, { usd: 30, atLimit: 'pause' }],
  ['machine', 'an amount', 'an action', { usd: 30 }, { usd: 30, atLimit: 'pause' }],
  ['agent', 'an action', 'an amount', { atLimit: 'cheaper' }, { usd: 100, atLimit: 'cheaper' }],
  ['machine', 'an action', 'an amount', { atLimit: 'cheaper' }, { usd: 100, atLimit: 'cheaper' }],
] as const)('the %s budget: %s saved alone keeps %s set meanwhile on another connection', async (scope, _saved, kept, payload, both) => {
  const { db, store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    const key = scope === 'agent' ? id : MACHINE;
    store.setBudget(key, owner, 20, 'warn', at);
    const theirs = () => other.transact(() => {
      const now = other.getBudget(key)!;
      if (kept === 'an action') other.setBudget(key, owner, now.usd, 'pause', '2026-10-12T12:00:01Z');
      else other.setBudget(key, owner, 100, now.atLimit, '2026-10-12T12:00:01Z');
    }, 'immediate');
    const outcomes: string[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (!outcomes.length && /SELECT \* FROM budgets WHERE scope = \?/.test(sql)) {
        try { theirs(); outcomes.push('committed'); }
        catch (err) {
          if (!(err instanceof Database.SqliteError)) throw err;
          outcomes.push(err.code);
        }
      }
      return prepare(sql);
    });
    const url = scope === 'agent' ? `/v1/agents/${id}/budget` : '/v1/budgets/machine';
    const response = await w.f.inject({ method: 'PUT', url, headers: { 'x-hatchabot-owner': owner }, payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(outcomes).toEqual(['SQLITE_BUSY']);
    theirs();
    expect(store.getBudget(key)).toMatchObject(both);
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1709 (2): a budget raised ends its pause, and the pass starts the agent
// through Start, which waits on its checks (its limits, its image). A budget
// lowered again, or a pause that took this one's place, on another
// connection while it waits is in force by then: nothing starts, and no
// rebuild is queued. Before, Start looked only for a pending budget stop.
it.each([
  ['lowered again', 'start'], ['replaced', 'start'], ['lowered again', 'rebuild'], ['replaced', 'rebuild'],
] as const)('a budget resume whose pause is %s while Start waits starts nothing (%s)', async (change, path) => {
  const { store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    if (path === 'rebuild') store.setRebuildOnStart(id, at);
    store.setBudget(id, owner, 100, 'pause', at);
    let competed = 0;
    const compete = () => {
      competed++;
      if (change === 'lowered again') other.setBudget(id, owner, 20, 'pause', '2026-10-12T12:00:01Z');
      else other.addBudgetPause(id, month, id, '2026-10-12T12:00:01Z');
    };
    const power = routes.services.lifecycle.power;
    if (path === 'start') {
      // During Start's own checks: its limits go on the container first.
      const limits = provider.updateMemory.bind(provider);
      vi.spyOn(provider, 'updateMemory').mockImplementation(async (...args) => { if (!competed) compete(); return limits(...args); });
    } else {
      // A rebuild is queued with no wait in between: the other connection writes as Start begins.
      const startStopped = power.startStopped.bind(power);
      vi.spyOn(power, 'startStopped').mockImplementation(async (...args) => { compete(); return startStopped(...args); });
    }
    const start = vi.spyOn(provider, 'start');
    await routes.services.usage.budgets.runPass({ record: false });
    await routes.services.lifecycle.queue.inFlight(id);
    expect(competed).toBe(1);
    expect(start).not.toHaveBeenCalled();
    expect((await provider.status(ref)).phase).toBe('stopped');
    expect(store.getAgent(id)?.state).toBe('STOPPED');
    expect(store.listOperations([id]).filter(op => op.kind === 'rebuild')).toEqual([]);
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', pausedAt: change === 'replaced' ? '2026-10-12T12:00:01Z' : at });
    expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1717 (1): the moment after the one above. Start's checks passed and its
// runtime was asked to start; the other connection writes while the container
// starts. The authorization is judged again once the runtime answers, in the
// transaction that would say RUNNING: no longer held, the container is stopped
// again under the Start's lock, the record never says RUNNING, and the pause
// (or the one that took its place) stays open. Before, the agent ran over its
// budget until the next pass stopped it.
it.each(['lowered again', 'replaced'] as const)('a budget resume whose pause is %s while its runtime starts is stopped again', async change => {
  const { store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    store.setBudget(id, owner, 100, 'pause', at);
    const start = provider.start.bind(provider);
    const starts = vi.spyOn(provider, 'start').mockImplementation(async r => {
      await start(r);
      if (change === 'lowered again') other.setBudget(id, owner, 20, 'pause', '2026-10-12T12:00:01Z');
      else other.addBudgetPause(id, month, id, '2026-10-12T12:00:01Z');
    });
    const stop = vi.spyOn(provider, 'stop');
    await routes.services.usage.budgets.runPass({ record: false });
    expect(starts).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls).toEqual([[ref]]);
    expect((await provider.status(ref)).phase).toBe('stopped');
    expect(store.getAgent(id)?.state).toBe('STOPPED');
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', pausedAt: change === 'replaced' ? '2026-10-12T12:00:01Z' : at });
    expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
    expect(store.listEvents([id], 50).map(e => e.event)).toContain('budget.resume_called_off');
    expect(store.listEvents([id], 50).map(e => e.event)).not.toContain('budget.resumed');
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1717 (2): a resume that owed a rebuild queued it, authorized; the queue
// had no free slot (another rebuild ran), and while it waited the other
// connection wrote. At its turn the queue judges the authorization again under
// the write lock: no longer held, nothing is rebuilt or started, the rebuild
// stays owed for the next start, and the pause stays open. Before, the slot
// looked only for a pending budget stop, and the rebuilt agent ran over its
// budget until the next pass stopped it.
it.each(['lowered again', 'replaced'] as const)('a rebuild a budget resume queued, its pause %s before its turn, is not run', async change => {
  const { store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  const queue = routes.services.lifecycle.queue;
  const atOnce = queue.atOnce();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    store.setRebuildOnStart(id, at);
    store.setAgentWebOnly(id, true); // rebuilt with no chat app
    await w.secrets.put('example', 'made-up-source-key');
    store.setBudget(id, owner, 100, 'pause', at);
    queue.setAtOnce(0);
    const start = vi.spyOn(provider, 'start');
    await routes.services.usage.budgets.runPass({ record: false });
    expect(queue.isQueued(id)).toBe(true);
    if (change === 'lowered again') other.setBudget(id, owner, 20, 'pause', '2026-10-12T12:00:01Z');
    const headers = { 'x-hatchabot-owner': owner };
    const saved = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers, payload: { browser: true } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().browserPending).toMatch(/if.*budget.*next start/i);
    const owed = store.getAgent(id)!.rebuildOnStart;
    expect(Date.parse(owed!)).toBeGreaterThan(Date.parse(at));
    if (change === 'replaced') other.addBudgetPause(id, month, id, '2026-10-12T12:00:01Z');
    const applying = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers, payload: { stoppedWaits: true } });
    expect(applying.json()).toMatchObject({ rebuilding: false, atNextStart: true, conditionalStart: true });
    queue.setAtOnce(atOnce);
    await queue.inFlight(id);
    expect(start).not.toHaveBeenCalled();
    expect((await provider.status(ref)).phase).toBe('stopped');
    expect(store.getAgent(id)?.state).toBe('STOPPED');
    // The rebuild it did not run is owed again, for its next start: a later mark than the one it was queued for (HB-1717 review 1 #3a).
    expect(Date.parse(store.getAgent(id)!.rebuildOnStart!)).toBeGreaterThan(Date.parse(at));
    expect(store.listEvents([id], 50).map(e => e.event)).toContain('rebuild.owed');
    expect(store.listOperations([id]).filter(op => op.kind === 'rebuild')).toMatchObject([{ status: 'rolled_back', outcome: expect.stringContaining('budget') }]);
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', pausedAt: change === 'replaced' ? '2026-10-12T12:00:01Z' : at });
    expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
    expect(store.listEvents([id], 50).map(e => e.event)).toContain('rebuild.skipped');
  } finally { queue.setAtOnce(atOnce); await routes.stop(); await w.f.close(); }
});

// HB-1717 (2): the same queue slot with nothing changed: the resume is still
// authorized at its turn, the rebuild runs and brings the agent up.
it('a rebuild a budget resume queued, still authorized at its turn, runs', async () => {
  const { store, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  const queue = routes.services.lifecycle.queue;
  const atOnce = queue.atOnce();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    store.setRebuildOnStart(id, at);
    store.setAgentWebOnly(id, true); // rebuilt with no chat app
    await w.secrets.put('example', 'made-up-source-key');
    store.setBudget(id, owner, 100, 'pause', at);
    queue.setAtOnce(0);
    await routes.services.usage.budgets.runPass({ record: false });
    expect(queue.isQueued(id)).toBe(true);
    queue.setAtOnce(atOnce);
    await queue.inFlight(id);
    expect(store.getAgent(id)?.state).toBe('RUNNING');
    expect(store.listOperations([id]).filter(op => op.kind === 'rebuild')).toMatchObject([{ status: 'succeeded' }]);
  } finally { queue.setAtOnce(atOnce); await routes.stop(); await w.f.close(); }
});

// HB-1763 (1): the moment after the one above. The resume's rebuild passed its
// turn and runs (about a minute in a real one); the other connection writes as
// its new container starts. The rebuild's end judges the resume again, in the
// transaction that would say RUNNING: no longer held, the new container is
// stopped again, the record never says RUNNING, and the pause (or the one in
// its place) stays open. A container that will not stop is recorded running,
// for the next pass. Before, the rebuilt agent ran over its budget until the
// next pass stopped it.
it.each([
  ['lowered again', 'stops'], ['replaced', 'stops'], ['replaced', 'restarts'], ['replaced', 'loses hook reply'], ['replaced', 'restarts after stopping'], ['replaced', 'restarts after hook-finished'], ['lowered again', 'will not stop'],
] as const)('a rebuild a budget resume queued, its pause %s during its own run, is stopped again at its end (it %s)', async (change, stops) => {
  const { db, store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  const queue = routes.services.lifecycle.queue;
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    store.setRebuildOnStart(id, at);
    store.setAgentWebOnly(id, true); // rebuilt with no chat app
    await w.secrets.put('example', 'made-up-source-key');
    store.setBudget(id, owner, 100, 'pause', at);
    // The rebuild's own start of its new container: the other connection writes as it answers.
    const start = provider.start.bind(provider);
    const crash = join(db.name, '..', 'at-start.sqlite');
    const started: string[] = [];
    vi.spyOn(provider, 'start').mockImplementation(async r => {
      await start(r);
      started.push(r.split('#')[0]!);
      if (change === 'lowered again') other.setBudget(id, owner, 20, 'pause', '2026-10-12T12:00:01Z');
      else other.addBudgetPause(id, month, id, '2026-10-12T12:00:01Z');
      if (stops === 'restarts') await db.backup(crash);
    });
    const stoppedCheckpoint = stops === 'restarts after stopping' || stops === 'restarts after hook-finished';
    if (stops === 'loses hook reply' || stoppedCheckpoint) {
      const shell = provider.execShell.bind(provider);
      vi.spyOn(provider, 'execShell').mockImplementation(async (...args) => {
        if (args[1].includes('on-rebuild.sh') && args[1].includes('set -o pipefail')) throw new Error('fixture lost reply');
        return shell(...args);
      });
    }
    const stop = provider.stop.bind(provider);
    const stopped: string[] = [];
    vi.spyOn(provider, 'stop').mockImplementation(async r => {
      stopped.push(r.split('#')[0]!);
      if (stops === 'will not stop' && started.includes(r.split('#')[0]!)) throw new Error('the daemon did not answer');
      await stop(r);
      if (stoppedCheckpoint && started.includes(r.split('#')[0]!)) await db.backup(crash);
    });
    await routes.services.usage.budgets.runPass({ record: false });
    await queue.inFlight(id);
    expect(started).toHaveLength(1);
    const rebuiltRef = started[0]!;
    if (stops === 'restarts' || stoppedCheckpoint) {
      const resume = async (recovered: Store) => {
        const op = recovered.listOperations([id])[0]!;
        recovered.updateOperation(op.id, { bootId: 'previous' });
        const logFor = () => (event: string, detail: Record<string, unknown>) => recovered.recordEvent(id, event, detail);
        await resumeOperations({ store: recovered, logFor, operations: quietOperations(recovered), opsDoor: NO_OPS_DOOR,
          secrets: w.secrets, channel: {} as never, providerForHost: () => provider, afterStart: () => {}, sleep: async () => {} });
      };
      let checkpoint = crash;
      if (stops === 'restarts after hook-finished') {
        // First restart sees the replacement running. Capture its recovery immediately after it stops Docker.
        const attempted = new Database(crash);
        try {
          checkpoint = join(db.name, '..', 'after-hook-finished.sqlite');
          await start(rebuiltRef);
          vi.mocked(provider.stop).mockImplementationOnce(async r => {
            await stop(r);
            await attempted.backup(checkpoint);
          });
          await resume(new Store(attempted));
        } finally { attempted.close(); }
      }
      const reopened = new Database(checkpoint);
      try {
        const recovered = new Store(reopened);
        const op = recovered.listOperations([id])[0]!;
        const previousDue = recovered.getAgent(id)?.rebuildOnStart;
        if (stoppedCheckpoint) expect(op.step).toBe(stops === 'restarts after hook-finished' ? 'hook-finished' : 'hook-attempted');
        if (stops === 'restarts after hook-finished') expect(op.params.hookOutcomeUnknown).toBe(true);
        if (stops === 'restarts') await start(rebuiltRef);
        await resume(recovered);
        expect(recovered.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: expect.stringContaining('budget pause') });
        if (stoppedCheckpoint) {
          const nextStart = recovered.getAgent(id)?.rebuildOnStart;
          expect(nextStart).toEqual(expect.any(String));
          expect(nextStart).not.toBe(previousDue);
          expect(recovered.getOperation(op.id)?.outcome).toMatch(/hook.*outcome.*unknown.*next start/i);
          const event = recovered.listEvents([id]).find(e => e.event === 'budget.resume_called_off');
          expect(event?.detail).toMatchObject({ stopped: true, hookOutcomeUnknown: true });
          expect(eventLabel('budget.resume_called_off', event?.detail)).toMatch(/hook.*may have taken effect/i);
        }
        expect(recovered.getAgent(id)?.state).toBe('STOPPED');
        expect((await provider.status(rebuiltRef)).phase).toBe('stopped');
        expect(recovered.getBudgetPause(id, month)?.pausedAt).toBe('2026-10-12T12:00:01Z');
      } finally { reopened.close(); }
      return;
    }
    if (stops === 'loses hook reply') {
      expect((await provider.status(rebuiltRef)).phase).toBe('stopped');
      expect(store.getAgent(id)).toMatchObject({ state: 'STOPPED', rebuildOnStart: expect.any(String) });
      expect(store.listOperations([id])[0]).toMatchObject({ status: 'succeeded', outcome: expect.stringMatching(/hook.*outcome.*unknown.*next start/i) });
      expect(store.listEvents([id]).find(e => e.event === 'budget.resume_called_off')?.detail).toMatchObject({ hookOutcomeUnknown: true });
      return;
    }
    expect(stopped).toContain(rebuiltRef);
    expect((await provider.status(rebuiltRef)).phase).toBe(stops === 'stops' ? 'stopped' : 'running');
    expect(store.getAgent(id)).toMatchObject({ state: stops === 'stops' ? 'STOPPED' : 'RUNNING', runtimeRef: rebuiltRef });
    // Its rebuild was made: nothing more is owed for its next start.
    expect(store.getAgent(id)?.rebuildOnStart).toBeUndefined();
    expect(store.listOperations([id]).filter(op => op.kind === 'rebuild')).toMatchObject([{ status: 'succeeded', outcome: expect.stringContaining('budget pause is in force again') }]);
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', pausedAt: change === 'replaced' ? '2026-10-12T12:00:01Z' : at });
    expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
    const called = store.listEvents([id], 50).find(e => e.event === 'budget.resume_called_off');
    expect(called?.detail).toMatchObject({ stopped: stops === 'stops', rebuilt: true });
    expect(eventLabel('budget.resume_called_off', called?.detail)).toMatch(stops === 'stops' ? /as its rebuild ended, and it was stopped again/ : /as its rebuild ended .*could not be stopped again/);
    expect(store.listEvents([id], 50).map(e => e.event)).not.toContain('budget.resumed');
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1717 (1): the container could not be stopped again. The record says what
// runs (RUNNING), and the pause stays open, so the next pass stops it as it
// stops any running agent over its budget; the resume is not counted.
it('a budget resume called off as its runtime starts, whose container will not stop, is left running for the next pass', async () => {
  const { store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    store.setBudget(id, owner, 100, 'pause', at);
    const start = provider.start.bind(provider);
    vi.spyOn(provider, 'start').mockImplementation(async r => { await start(r); other.setBudget(id, owner, 20, 'pause', '2026-10-12T12:00:01Z'); });
    vi.spyOn(provider, 'stop').mockRejectedValue(new Error('the daemon did not answer'));
    await routes.services.usage.budgets.runPass({ record: false });
    expect((await provider.status(ref)).phase).toBe('running');
    expect(store.getAgent(id)?.state).toBe('RUNNING');
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', pausedAt: at });
    expect(store.getBudgetPause(id, month)?.resumedAt).toBeUndefined();
    const called = store.listEvents([id], 50).find(e => e.event === 'budget.resume_called_off');
    expect(called?.detail).toMatchObject({ stopped: false });
  } finally { await routes.stop(); await w.f.close(); }
});

// HB-1709 (9): the reapply refusal closes the switch under the same write
// lock as its decision. Another connection's replacement switch, tried just
// before that close, waits (SQLITE_BUSY with no timeout); made after the
// commit, it is not closed by the old refusal, and stays open.
it('closes a refused reapply\'s switch under its lock, and a replacement made after it stays open', async () => {
  const { store, other, provider, service, apply } = await house();
  store.setAgentModel(id, cheap);
  store.addBudgetPause(id, month, id, at, { fromModel: null, toModel: cheap });
  store.setBudget(id, owner, 20, 'cheaper', at);
  store.setBudget(MACHINE, owner, 20, 'pause', at);
  vi.spyOn(provider, 'stop').mockRejectedValue(new Error('still running'));
  apply.mockResolvedValueOnce('live').mockResolvedValue('failed');
  const replace = () => other.addBudgetPause(id, month, MACHINE, '2026-10-12T12:00:01Z', { fromModel: null, toModel: cheap });
  const outcomes: string[] = [];
  const close = store.resumeBudgetPause.bind(store);
  vi.spyOn(store, 'resumeBudgetPause').mockImplementationOnce((...args) => {
    try { replace(); outcomes.push('committed'); }
    catch (err) {
      if (!(err instanceof Database.SqliteError)) throw err;
      outcomes.push(err.code);
    }
    return close(...args);
  });
  await service.runPass({ record: false });
  expect(outcomes).toEqual(['SQLITE_BUSY']);
  expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'cheaper', scope: id, resumedBy: 'budget-changed' });
  replace();
  expect(store.openCheaperPause(id)).toMatchObject({ scope: MACHINE, pausedAt: '2026-10-12T12:00:01Z' });
  expect(store.openCheaperPause(id)?.resumedAt).toBeUndefined();
});

// Review 1, finding 1: the Start's hold is committed before the runtime is
// asked to start: another connection reads it from inside the start.
it('an owner Start commits its hold before the runtime is asked to start', async () => {
  const { store, other, provider } = await house();
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  try {
    const ref = store.getAgent(id)!.runtimeRef!;
    await provider.stop(ref);
    store.setAgentState(id, 'STOPPED');
    store.setBudget(id, owner, 20, 'pause', at);
    store.addBudgetPause(id, month, id, at);
    const seen: Array<string | undefined> = [];
    const start = provider.start.bind(provider);
    vi.spyOn(provider, 'start').mockImplementation(async r => { seen.push(other.agentHold(id, 'owner-start')); return start(r); });
    const response = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: { 'x-hatchabot-owner': owner } });
    expect(response.statusCode, response.body).toBe(200);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0] ?? 'null')).toMatchObject({ ref, host: 'h1' });
    expect(store.agentHold(id, 'owner-start')).toBeUndefined();
    expect(store.getBudgetPause(id, month)).toMatchObject({ kind: 'pause', resumedBy: 'owner' });
  } finally { await routes.stop(); await w.f.close(); }
});

// Review 1, finding 4: an action the Hatchabot agent's budget may not take,
// named in the request, is refused at once, as on main: not after waiting for
// the write lock another connection holds (better-sqlite3 waits 5 s, then 500).
it('refuses a pause action for the Hatchabot agent at once while another connection holds the write lock', async () => {
  const { store, provider } = await house();
  store.insertAgent({ id: 'manager', name: 'Hatchabot', slug: 'manager', ownerId: owner, aiProfileId: 'source', hostId: 'h1',
    state: 'RUNNING', persona: '', sharedMemory: true, ops: true, createdAt: at, updatedAt: at });
  const w = testWorld({ store, localOwner: owner, provider });
  const routes = await w.register();
  const lock = new Database(store.rawDb().name, { timeout: 0 });
  try {
    lock.prepare('BEGIN IMMEDIATE').run();
    const response = await w.f.inject({ method: 'PUT', url: '/v1/agents/manager/budget', headers: { 'x-hatchabot-owner': owner },
      payload: { usd: 30, atLimit: 'pause' } });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error).toContain('can only warn');
  } finally {
    if (lock.inTransaction) lock.prepare('ROLLBACK').run();
    lock.close();
    await routes.stop(); await w.f.close();
  }
  expect(store.getBudget('manager')).toBeUndefined();
});

it('keeps the stop intent when the runtime stops but its status reply is lost', async () => {
  const { store, provider, service } = await house();
  store.setBudget(id, owner, 20, 'pause', at);
  vi.spyOn(provider, 'status').mockResolvedValueOnce({ phase: 'unknown' });
  await service.runPass({ record: false });
  expect(store.agentHold(id, 'budget-pause')).toBeDefined();
  expect(store.getBudgetPause(id, month)).toBeUndefined();
  expect((await provider.status(store.getAgent(id)!.runtimeRef!)).phase).toBe('stopped');
  store.setAgentState(id, 'STOPPED'); // the next reconcile
  service.recordCutOffPauses();
  expect(store.openBudgetPauses(id)).toMatchObject([{ kind: 'pause', scope: id }]);
});

it('a runtime observation for an earlier stop cannot clear a replacement hold', async () => {
  const { store, other } = await house();
  store.setAgentHold(id, 'budget-pause', JSON.stringify({ month, scope: id, at }));
  const replacement = JSON.stringify({ month, scope: MACHINE, at });
  await runBudgets({ store, isBusy: () => false, tell: async () => true, pause: async () => false, resume: async () => false,
    runtimePhase: async () => { other.setAgentHold(id, 'budget-pause', replacement); return 'running'; },
  }, Date.parse(at), { record: false });
  expect(store.agentHold(id, 'budget-pause')).toBe(replacement);
});

it('settles a confirmed provider stop against the intent still on disk after the status call', async () => {
  const { store, other, provider, service } = await house();
  store.setBudget(id, owner, 20, 'pause', at);
  const replacement = JSON.stringify({ month, scope: MACHINE, at: 'later' });
  const status = provider.status.bind(provider);
  vi.spyOn(provider, 'status').mockImplementationOnce(async ref => {
    const observed = await status(ref);
    other.setAgentHold(id, 'budget-pause', replacement);
    return observed;
  });
  await service.runPass({ record: false });
  expect(store.agentHold(id, 'budget-pause')).toBe(replacement);
  expect(store.getBudgetPause(id, month)).toBeUndefined();
  expect(store.getAgent(id)?.state).toBe('RUNNING'); // the replacement still awaits reconcile
  expect((await status(store.getAgent(id)!.runtimeRef!)).phase).toBe('stopped');
});

// HB-1717 review 1 #2: the boot's settle of an owner's Start a restart cut
// off waits on each runtime's status a few seconds at most: one on a runner
// that does not answer reads as not seen, and its hold is kept for a pass.
// Before, each waited out the Docker timeout (a minute), and the cut-off
// pauses and the operations the boot resumes after it waited with it.
it("the boot's settle waits a bounded time on a runtime that does not answer, and keeps the owner's Start for a pass", async () => {
  const { store, provider, warn } = await house();
  const ref = store.getAgent(id)!.runtimeRef!;
  store.setAgentState(id, 'STOPPED');
  const intent = JSON.stringify({ at, ref, host: 'h1' });
  store.setAgentHold(id, 'owner-start', intent);
  vi.spyOn(provider, 'status').mockImplementation(() => new Promise(() => {}));
  const boot = createMonthlyBudgets({ store, providerFor: () => provider, trace: () => () => {}, inFlight: () => false,
    tell: async () => true, chatReaches: () => false, secretOf: async () => '', startStopped: async () => ({ ok: true }),
    applyModelToRuntime: async () => 'live', subscriptionRuntimeProblem: async () => undefined, pausedReplyEveryMs: 0, warn, bootStatusMs: 20 });
  onTestFinished(() => boot.stop());
  expect(await boot.settleOwnerStarts()).toEqual([]);
  expect(store.agentHold(id, 'owner-start')).toBe(intent);
  expect(store.getAgent(id)?.state).toBe('STOPPED');
}, 2_000);

// The boot's settle answers the agents it marked running, which the boot owes what follows a start.
it("the boot's settle answers the agents whose owner's Start it found running and marked so", async () => {
  const { store, service } = await house();
  const ref = store.getAgent(id)!.runtimeRef!;
  store.setAgentState(id, 'STOPPED');
  store.setAgentHold(id, 'owner-start', JSON.stringify({ at, ref, host: 'h1' }));
  expect(await service.settleOwnerStarts()).toEqual([id]);
  expect(store.getAgent(id)?.state).toBe('RUNNING');
  expect(store.agentHold(id, 'owner-start')).toBeUndefined();
});
