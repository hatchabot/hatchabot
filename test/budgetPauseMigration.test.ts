import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { HOUR_FIELDS, type WindowModelStats } from '../src/orchestrator/usage/usage.js';
import { runBudgets, type BudgetDeps } from '../src/orchestrator/usage/budgets.js';

const OWNER = 'user-owner';

/**
 * v2.165.0 recorded a pause on an agent already stopped by hand without
 * already_stopped (the column came in v2.166.0): lifting it started the agent.
 * Its own budget.paused event says which pauses those were (HB-0095).
 */
describe('budget pauses written before already_stopped existed (HB-0095)', () => {
  it('an open pause whose event says the agent was already stopped is marked; the others are left', () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    for (const id of ['a1', 'a2', 'a3']) {
      store.insertAgent({ id, ownerId: OWNER, name: `Helper ${id}`, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as any);
    }
    const at = '2026-10-23T09:00:00.000Z';
    for (const id of ['a1', 'a2', 'a3']) store.addBudgetPause(id, '2026-10', 'machine', at);
    const event = (id: string, detail: Record<string, unknown>, when: string) =>
      db.prepare(`INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, 'budget.paused', ?)`).run(id, when, JSON.stringify({ agentId: id, ...detail }));
    event('a1', { alreadyStopped: true, usd: 50 }, '2026-10-23T09:00:01.500Z'); // stopped by hand
    event('a2', { usd: 50 }, '2026-10-23T09:00:02.000Z');                       // the budget stopped it
    event('a3', { alreadyStopped: true }, '2026-10-20T09:00:00.000Z');            // another pause, long before
    // As on a machine that ran v2.165.0: the migration has not run yet.
    db.prepare(`DELETE FROM store_migrations WHERE name = '2026-10-26-budget-pause-already-stopped'`).run();
    new Store(db);
    expect(store.getBudgetPause('a1', '2026-10')!.alreadyStopped).toBe(true);
    expect(store.getBudgetPause('a2', '2026-10')!.alreadyStopped).toBeUndefined();
    expect(store.getBudgetPause('a3', '2026-10')!.alreadyStopped).toBeUndefined();
  });
});

const HOUR = 3_600_000, DAY = 86_400_000;

const iso = (ms: number) => new Date(ms).toISOString();

const NOW = Date.parse('2026-10-20T12:00:00Z');

describe('a pause budget on an agent the owner had already stopped (usage #1)', () => {
  function model(byHour: Record<number, Partial<Record<string, number>>>): WindowModelStats {
    const h: Record<string, number[]> = {};
    for (const [ms, c] of Object.entries(byHour)) h[iso(Number(ms)).slice(0, 13)] = HOUR_FIELDS.map((f) => (c as Record<string, number>)[f] ?? 0);
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, toolUseCalls: 0, turns: 0, toolTurns: 0, toolCalls: 0, failedTurns: 0, failed7d: 0, first: 0, last: 0, ctxP50: 0, ctxP90: 0, h } as unknown as WindowModelStats;
  }
  it('records the pause, so Start marks the owner\'s take-over and the next pass leaves it alone', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'API key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Recipe Box', slug: 'a1', state: 'STOPPED', aiProfileId: 'key', hostId: 'h1', runtimeRef: 'mock://a1', persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now' } as never);
    store.setModelProfile('a1', { since: NOW - 30 * DAY, models: { 'claude-opus-4-8': model({ [NOW - 2 * HOUR]: { input: 12 * 200_000 } }) }, promptErrors: 0, crons: 0, firstCall: NOW - 60 * DAY, hourly: true } as never, iso(NOW));
    store.setBudget('a1', OWNER, 10, 'pause', iso(NOW));
    const told: string[] = [];
    let pauses = 0;
    const deps: BudgetDeps = {
      store, tz: 'UTC',
      tell: async (_o, _a, text) => { told.push(text); return true; },
      pause: async (a) => { pauses++; store.setAgentState(a.id, 'STOPPED'); return true; },
      resume: async (a) => { store.setAgentState(a.id, 'RUNNING'); return true; },
      isBusy: () => false,
    };
    const r1 = await runBudgets(deps, NOW);
    expect(pauses).toBe(0); // nothing to stop
    expect(r1.paused).toEqual(['a1']);
    expect(store.getBudgetPause('a1', '2026-10')).toMatchObject({ kind: 'pause' });
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/it was already stopped, so it stays stopped/); // not "paused until the 1st": the budget stopped nothing (review R11)
    expect(store.getBudgetPause('a1', '2026-10')!.alreadyStopped).toBe(true);
    // The owner starts it in the app: the route marks the take-over (the row exists now).
    store.resumeBudgetPause('a1', '2026-10', iso(NOW + 60_000), 'owner');
    store.setAgentState('a1', 'RUNNING');
    const r2 = await runBudgets(deps, NOW + 20 * 60_000);
    expect(r2.paused).toEqual([]);
    expect(pauses).toBe(0);
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
    expect(told).toHaveLength(1);
  });

  it('an archived agent\'s budget is neither marked nor told (usage #8)', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'API key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Old', slug: 'a1', state: 'ARCHIVED', aiProfileId: 'key', hostId: 'h1', runtimeRef: 'mock://a1', persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now' } as never);
    store.setModelProfile('a1', { since: NOW - 30 * DAY, models: { 'claude-opus-4-8': model({ [NOW - 2 * HOUR]: { input: 12 * 200_000 } }) }, promptErrors: 0, crons: 0, firstCall: NOW - 60 * DAY, hourly: true } as never, iso(NOW));
    store.setBudget('a1', OWNER, 10, 'pause', iso(NOW));
    const told: string[] = [];
    const deps: BudgetDeps = { store, tz: 'UTC', tell: async (_o, _a, t) => { told.push(t); return true; }, pause: async () => true, resume: async () => true, isBusy: () => false };
    const r = await runBudgets(deps, NOW);
    expect(r.paused).toEqual([]);
    expect(told).toEqual([]);
    expect(store.budgetMark('a1', '2026-10', 100, 10)).toBeUndefined();
  });
});
