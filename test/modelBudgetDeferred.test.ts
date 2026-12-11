import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { createModelRuntime } from '../src/orchestrator/lifecycle/modelRuntime.js';
import { createMonthlyBudgets } from '../src/orchestrator/usage/monthlyBudgets.js';
import { MACHINE } from '../src/orchestrator/usage/budgets.js';
import { HOUR_FIELDS } from '../src/orchestrator/usage/usage.js';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const OWNER = 'owner-house', AGENT = 'agent-kitchen';
const DEFAULT = 'claude-opus-4-8', CHEAPER = 'claude-haiku-4-5';
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); vi.restoreAllMocks(); vi.useRealTimers(); });

/** Real budget cancellation after a busy model attempt, with no timers or runtime I/O. */
async function house() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const db = new Database(':memory:'), store = new Store(db), provider = new MockProvider();
  store.insertHost({ id: 'host-home', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'Home', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'source-cloud', ownerId: OWNER, name: 'Cloud', vendor: 'anthropic', kind: 'api_key', model: DEFAULT, models: [CHEAPER], secretRef: 'ai/example', createdAt: 'now' });
  store.insertAgent({ id: AGENT, ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'source-cloud', hostId: 'host-home', persona: 'Helps cook.', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: AGENT, slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
  await provider.start(runtimeRef);
  store.setAgentRuntimeRef(AGENT, runtimeRef);
  store.setAgentState(AGENT, 'RUNNING');
  store.setAgentApplied(AGENT, 'source-cloud', DEFAULT);
  store.setBudget(AGENT, OWNER, 20, 'cheaper', new Date(NOW).toISOString());
  // $25 of the default model's input in yesterday's hour: over the $20 budget.
  const hours = { [new Date(NOW - 86_400_000).toISOString().slice(0, 13)]: HOUR_FIELDS.map((field) => field === 'input' ? 25 * 200_000 : 0) };
  store.setModelProfile(AGENT, { since: NOW - 30 * 86_400_000, models: { [DEFAULT]: { h: hours } }, promptErrors: 0, crons: 0,
    firstCall: NOW - 60 * 86_400_000, hourly: true } as never, new Date(NOW).toISOString());

  const order: string[] = [];
  let release: (() => void) | undefined;
  const info = provider.info.bind(provider);
  provider.info = async (ref) => {
    // The budget has already checked isBusy and stored its cheaper choice.
    // A backup takes the agent before modelRuntime's own busy check.
    if (!release && store.agentHold(AGENT, 'model-apply')?.startsWith('budget-cheaper:')) {
      release = markBusy(AGENT);
      order.push('reserved');
    }
    return info(ref);
  };
  const trace = () => (event: string) => {
    order.push(event);
    if (event === 'model.apply_deferred') {
      // The earliest possible release: before applyAsked starts its waiter,
      // before the public promise settles, and before the budget sees 'none'.
      release!();
      order.push('released');
    }
  };
  const models = createModelRuntime({ store, providerFor: () => provider, trace, inFlight: () => undefined,
    upWait: { tries: 1, everyMs: 0, sleep: async () => {}, stopped: () => false } });
  const budgets = createMonthlyBudgets({ store, providerFor: () => provider, trace,
    tell: async () => true, chatReaches: () => false, secretOf: async () => '', inFlight: () => false,
    startStopped: async () => ({ ok: true }), applyModelToRuntime: (id) => models.applyModelToRuntime(id),
    subscriptionRuntimeProblem: (a, p, m) => models.subscriptionRuntimeProblem(a, p, m), warn: () => {}, pausedReplyEveryMs: 0 });
  const setModel = store.setAgentModel.bind(store);
  vi.spyOn(store, 'setAgentModel').mockImplementation((id, model, options) => {
    if (order.includes('released') && id === AGENT && model === null) order.push('budget-cancelled');
    return setModel(id, model, options);
  });
  closers.push(() => { budgets.stop(); models.stop(); clearBusy(AGENT); db.close(); });
  return { store, provider, order, budgets, writes: () => provider.execLog.filter((args) => args[0] === 'models' && args[1] === 'set').map((args) => args[2]) };
}

describe('HB-1410: a live retry cannot overtake a budget cancelling its deferred model', () => {
  it.each(['downgrade', 'reapply'] as const)('the real budget %s cancels after the reservation is already free, without applying the abandoned cheaper model', async (kind) => {
    const h = await house();
    if (kind === 'reapply') {
      // Its own budget already switched it; the machine's pause restores its
      // own model, but the stop fails and tries to put the cheaper model back.
      h.store.setAgentModel(AGENT, CHEAPER, { hatchabot: true });
      h.store.setAgentApplied(AGENT, 'source-cloud', CHEAPER);
      h.store.addBudgetPause(AGENT, '2026-10', AGENT, new Date(NOW - 3_600_000).toISOString(), { fromModel: null, toModel: CHEAPER });
      h.store.setBudget(MACHINE, OWNER, 20, 'pause', new Date(NOW).toISOString());
      h.provider.stop = async () => { throw new Error('The fake runtime refused to stop.'); };
    }
    await h.budgets.runPass();
    // All fake provider calls resolve in microtasks. Drain those without a
    // sleep so the background retry must also finish before these assertions.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.order.filter((event) => ['reserved', 'model.apply_deferred', 'released', 'budget-cancelled'].includes(event)))
      .toEqual(['reserved', 'model.apply_deferred', 'released', 'budget-cancelled']);
    expect(h.store.getAgent(AGENT)?.model ?? null).toBeNull();
    expect(h.store.getAgent(AGENT)?.appliedModel).toBe(DEFAULT);
    expect(h.store.agentHold(AGENT, 'model-apply')).toBeUndefined();
    expect(h.store.openCheaperPause(AGENT)).toBeUndefined();
    expect(h.writes()).toEqual(kind === 'reapply' ? [`anthropic/${DEFAULT}`] : []);
    if (kind === 'reapply') expect(h.store.getBudgetPause(AGENT, '2026-10')).toMatchObject({ resumedBy: 'budget-changed' });
    else expect(h.store.getBudgetPause(AGENT, '2026-10')).toBeUndefined();
  });
});

it('waits for a provisioning agent to have a runtime before opening its machine-budget switch', async () => {
  const h = await house();
  const id = 'garden';
  h.store.insertAgent({ id, ownerId: OWNER, name: 'Garden', slug: id, state: 'PROVISIONING', aiProfileId: 'source-cloud',
    hostId: 'host-home', persona: 'Helps garden.', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  h.store.setBudget(MACHINE, OWNER, 20, 'cheaper', new Date(NOW).toISOString());
  await h.budgets.runPass();
  expect(h.store.getBudgetPause(id, '2026-10')).toBeUndefined();
  expect(h.store.getAgent(id)?.model).toBeUndefined();
  expect(h.store.agentHold(id, 'model-apply')).toBeUndefined();

  const { runtimeRef } = await h.provider.provision({ agentId: id, slug: id,
    workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
  await h.provider.start(runtimeRef);
  h.store.setAgentRuntimeRef(id, runtimeRef);
  h.store.setAgentState(id, 'RUNNING');
  await h.budgets.runPass();
  expect(h.store.openCheaperPause(id)).toMatchObject({ scope: MACHINE, toModel: CHEAPER });
  expect(h.store.getAgent(id)).toMatchObject({ model: CHEAPER, appliedModel: CHEAPER });
});
