import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gate } from './support/patchWorld.js';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';
import { HOUR_FIELDS, type HourField, type WindowModelStats } from '../src/orchestrator/usage/usage.js';
import type { StoredProfile } from '../src/orchestrator/usage/modelScorecard.js';
import type { Agent } from '../src/domain/types.js';
import {
  budgetLine, budgetView, dailyCosts, dayKey, levelOf, MACHINE, machineMostly, monthElapsed, monthKey, monthName, monthSpend, nextMonth, PAUSE_WAIT_MS, pausedReplySweep, pausedReplyText, prevMonth, REPLY_EVERY_MS, runBudgets, suggestBudget, type BudgetDeps,
} from '../src/orchestrator/usage/budgets.js';
import { MAX_BUDGET, parseNewAgentBudget } from '../src/domain/budgetRules.js';
import { MACHINE_DEFAULTS } from '../src/orchestrator/settings/machineDefaults.js';
import { primeSpendAlert, QUEUE_FULL_TOLD, stepLine, stepView, STEP_TELL_EVERY_MS } from '../src/orchestrator/usage/budgets.js';
import { createAgentRecord } from '../src/orchestrator/provisioning/setup.js';
import { evaluateModelChanges, recordChange, rightSizeSavings } from '../src/orchestrator/usage/modelLedger.js';
import { REST_BY_NAME } from '../src/mgmt/restTools.js';
import { COVERAGE } from '../src/mgmt/coverage.js';
import { OPS_AGENTS_MD, OPS_MODEL_REVIEW_MESSAGE } from '../src/ops/opsAgent.js';
import { midMonthClock } from './helpers/clock.js';
import { recordPracticeUsage } from '../src/orchestrator/usage/practiceUsage.js';

/** Budgets (docs/features.md, "Budgets"). Every name, figure and id is made up. */

const HOUR = 3_600_000, DAY = 86_400_000, MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const OWNER = 'owner-budget', OTHER = 'other-budget';
const as = (who: string) => ({ 'x-hatchabot-owner': who });

type Split = Partial<Record<HourField, number>>;
function model(byHour: Record<number, Split>): WindowModelStats {
  const h: Record<string, number[]> = {};
  for (const [ms, c] of Object.entries(byHour)) h[iso(Number(ms)).slice(0, 13)] = HOUR_FIELDS.map((f) => c[f] ?? 0);
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, toolUseCalls: 0, turns: 0, toolTurns: 0, toolCalls: 0, failedTurns: 0, failed7d: 0, first: 0, last: 0, ctxP50: 0, ctxP90: 0, h } as unknown as WindowModelStats;
}
const profile = (now: number, models: Record<string, WindowModelStats>): StoredProfile =>
  ({ since: now - 30 * DAY, models, promptErrors: 0, crons: 0, firstCall: now - 60 * DAY, hourly: true });
/** Opus 4.8 is $5 per million input tokens: `usd` dollars of input in that hour. */
const opus = (at: number, usd: number) => ({ 'claude-opus-4-8': model({ [at]: { input: usd * 200_000 } }) });

describe('the calendar', () => {
  it('days and months in the machine\'s zone; the month so far; next and previous', () => {
    const t = Date.parse('2026-11-01T02:30:00Z');
    expect(dayKey(t, 'UTC')).toBe('2026-11-01');
    expect(dayKey(t, 'America/New_York')).toBe('2026-10-31');
    expect(monthKey(t, 'America/New_York')).toBe('2026-10');
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(prevMonth('2026-01')).toBe('2025-12');
    expect(monthElapsed(Date.parse('2026-10-01T00:00:00Z'), 'UTC')).toBe(0);
    expect(monthElapsed(Date.parse('2026-10-16T12:00:00Z'), 'UTC')).toBeCloseTo(15.5 / 31, 5);
  });
  it('an hour bucket lands on the local day it started in', () => {
    const t = Date.parse('2026-10-20T03:00:00Z');
    const p = profile(t, { 'claude-opus-4-8': model({ [t]: { input: 1_000_000 } }), 'claude-sonnet-5': model({ [t + HOUR]: { output: 100_000 } }) });
    expect([...dailyCosts(p, 'UTC').days]).toEqual([['2026-10-20', 5 + 1]]);
    const ny = dailyCosts(p, 'America/New_York').days;
    expect(ny.get('2026-10-19')).toBeCloseTo(5, 5); // 23:00 local
    expect(ny.get('2026-10-20')).toBeCloseTo(1, 5);
  });
  it('a suggested budget: a little above the use now, rounded, $5 at least', () => {
    expect(suggestBudget(0)).toBe(5);
    expect(suggestBudget(8)).toBe(10);
    expect(suggestBudget(41)).toBe(75);
    expect(suggestBudget(900)).toBe(1500);
    expect(levelOf(39, 50)).toBe(0);
    expect(levelOf(40, 50)).toBe(80);
    expect(levelOf(50, 50)).toBe(100);
  });
  it('a pass over the fleet works out each hour\'s day once, not once per agent and model (HB-0893)', async () => {
    const { recordCostDays } = await import('../src/orchestrator/usage/budgets.js');
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
    // Thirty days of hourly use, on two models, for twelve agents.
    const now = Date.parse('2026-11-20T12:00:00Z');
    const hours: Record<number, Split> = {};
    for (let i = 0; i < 720; i++) hours[now - i * HOUR] = { input: 1000 };
    for (let n = 0; n < 12; n++) {
      store.insertAgent({ id: `c${n}`, ownerId: OWNER, name: `Helper ${n}`, slug: `c${n}`, state: 'RUNNING', aiProfileId: 'key', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.setModelProfile(`c${n}`, profile(now, { 'claude-opus-4-8': model(hours), 'claude-sonnet-5': model(hours) }), iso(now));
    }
    const formats = vi.spyOn(Date.prototype, 'toLocaleString');
    let calls: number;
    try { recordCostDays(store, 'America/Toronto', now); calls = formats.mock.calls.length; } finally { formats.mockRestore(); }
    // The 720 hours, each agent's first day and the prune's: never 12 × 2 × 720.
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(720 + 12 + 1);
    // The same days as an agent worked out on its own.
    const alone = dailyCosts(profile(now, { 'claude-opus-4-8': model(hours), 'claude-sonnet-5': model(hours) }), 'America/Toronto').days;
    const month = store.costBetween('2026-10-01', '2026-11-31', ['c0']).get('c0');
    expect(month).toBeCloseTo([...alone.values()].reduce((a, b) => a + b, 0), 6);
  });
});

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

function world(path = ':memory:') {
  const store = new Store(new Database(path));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'API key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
  const agent = (id: string, name: string, extra: Record<string, unknown> = {}, owner = OWNER) => store.insertAgent({
    id, ownerId: owner, name, slug: id, state: 'RUNNING', aiProfileId: 'key', hostId: 'h1', runtimeRef: `mock://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now', ...extra,
  } as never);
  const told: Array<{ owner: string; via: string; text: string }> = [];
  const busy = new Set<string>();
  const deps: BudgetDeps = {
    store, tz: 'UTC',
    tell: async (owner, a, text) => { told.push({ owner, via: a.name, text }); return true; },
    pause: async (a) => { store.setAgentState(a.id, 'STOPPED'); store.setHibernated(a.id, null); return true; },
    resume: async (a) => { store.setAgentState(a.id, 'RUNNING'); return true; },
    isBusy: (id) => busy.has(id),
  };
  return { store, agent, told, busy, deps };
}
const NOW = Date.parse('2026-10-20T12:00:00Z');

describe('runBudgets', () => {
  it('a figure corrected downwards ends the pause it made, and the limit is told again when it is really reached (HB-2170)', async () => {
    const { store, agent, told, deps } = world();
    agent('a1', 'Garden Notes');
    store.setBudget('a1', OWNER, 50, 'pause', iso(NOW));
    const spent = (usd: number, at: number) => store.setModelProfile('a1', profile(at, opus(NOW - 2 * DAY, usd)), iso(at));
    spent(80, NOW); // its conversation counted twice
    await runBudgets(deps, NOW);
    expect(store.getAgent('a1')!.state).toBe('STOPPED');
    expect(told.map((t) => t.text)).toEqual([expect.stringContaining('has used its $50 budget for October ($80.00)')]);
    spent(42, NOW + 10 * MIN);
    expect((await runBudgets(deps, NOW + 10 * MIN)).resumed).toEqual(['a1']);
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
    expect(told).toHaveLength(1);
    // The real limit, told once.
    spent(51, NOW + 20 * MIN);
    for (const at of [20, 30]) await runBudgets(deps, NOW + at * MIN);
    expect(store.getAgent('a1')!.state).toBe('STOPPED');
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toContain('has used its $50 budget for October ($51.00)');
  });
  /** `a1` with the budget of `scope`, read at so many dollars so many minutes on: what state and model it is in then. */
  const metered = (scope: string, atLimit: 'pause' | 'cheaper' | 'warn', usd = 50) => {
    const w = world(), { store, agent, told, deps } = w;
    agent('ops', 'Hatchabot', { ops: true });
    agent('a1', 'Garden Notes', { model: 'claude-opus-4-8' });
    deps.downgrade = async (a) => { store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from: a.model ?? null, to: 'claude-haiku-4-5' }; };
    store.setBudget(scope, OWNER, usd, atLimit, iso(NOW));
    const at = async (min: number, dollars: number) => {
      store.setModelProfile('a1', profile(NOW + min * MIN, opus(NOW - 2 * DAY, dollars)), iso(NOW + min * MIN));
      await runBudgets(deps, NOW + min * MIN);
      const a = store.getAgent('a1')!;
      return `${a.state} ${a.model}`;
    };
    /** Its owner takes over: Start, or a model of their own. */
    const byHand = (min: number) => {
      if (atLimit === 'cheaper') return store.setAgentModel('a1', 'claude-sonnet-5');
      store.setAgentState('a1', 'RUNNING');
      store.resumeBudgetPause('a1', '2026-10', iso(NOW + min * MIN), 'owner');
    };
    return { ...w, at, byHand, last: () => told.at(-1)!.text };
  };
  it.each(['a1', MACHINE])('taken over by hand for a figure that was wrong, an agent is the budget\'s again at the real limit: %s (HB-2170)', async (scope) => {
    const p = metered(scope, 'pause');
    expect(await p.at(0, 80)).toBe('STOPPED claude-opus-4-8');
    p.byHand(5);
    expect(await p.at(10, 80)).toBe('RUNNING claude-opus-4-8');
    expect(await p.at(20, 42)).toBe('RUNNING claude-opus-4-8');
    expect(p.told).toHaveLength(1);
    expect(await p.at(30, 51)).toBe('STOPPED claude-opus-4-8');
    expect(p.last()).toMatch(/has used its \$50 budget for October \(\$51\.00\): .* paused .*until November 1/);
    const c = metered(scope, 'cheaper');
    expect(await c.at(0, 80)).toBe('RUNNING claude-haiku-4-5');
    c.byHand(5);
    expect(await c.at(10, 80)).toBe('RUNNING claude-sonnet-5');
    expect(await c.at(20, 42)).toBe('RUNNING claude-sonnet-5');
    expect(await c.at(30, 51)).toBe('RUNNING claude-haiku-4-5');
    expect(c.last()).toMatch(/\(\$51\.00\): .* on (claude-haiku-4-5|the cheapest model its source offers)/);
  });
  it.each([['a1', 'pause'], ['a1', 'cheaper'], [MACHINE, 'pause'], [MACHINE, 'cheaper']] as const)('taken over by hand at the real limit, it is left alone until the 1st, and a higher limit says so: %s, %s (HB-2170)', async (scope, atLimit) => {
    const w = metered(scope, atLimit);
    await w.at(0, 52);
    w.byHand(5);
    const own = await w.at(10, 52);
    w.store.setBudget(scope, OWNER, 60, atLimit, iso(NOW + 15 * MIN));
    for (const [min, usd] of [[20, 53], [30, 61], [40, 62]] as const) expect(await w.at(min, usd)).toBe(own);
    expect(own).toBe(atLimit === 'pause' ? 'RUNNING claude-opus-4-8' : 'RUNNING claude-sonnet-5');
    const said = w.told.filter((t) => t.text.includes('$60 budget') && !t.text.includes('%'));
    expect(said).toHaveLength(1);
    expect(said[0]!.text).toContain(`${scope === MACHINE ? '"Garden Notes" is' : 'it is'} left as it is until November 1, taken over by hand after a budget acted this month.`);
    expect(said[0]!.text.split('\n')[0]).not.toMatch(/paused|nothing cheaper|cheaper model it can run/);
  });
  it('a figure that wavers around 80% or 100% is told once each (HB-2170)', async () => {
    const w = metered('a1', 'warn');
    for (const [i, usd] of [40.1, 39.9, 40.1, 39.9, 40.1, 50.1, 49.9, 50.1, 49.9, 50.1].entries()) await w.at(i * 10, usd);
    expect(w.told.map((t) => /\$50 budget for October \((.*?)\)/.exec(t.text)![1])).toEqual(['$40.10', '$50.10']);
  });
  it('"every $X" tells the steps really passed once a figure that was wrong is corrected, and no step twice for one that wavers (HB-2170)', async () => {
    const w = metered('a1', 'warn', 1000);
    w.store.setSpendAlert('a1', OWNER, 5, iso(NOW));
    const heard = () => w.told.map((t) => /has spent (\S+) in October/.exec(t.text)![1]);
    await w.at(0, 16); // counted twice
    for (const [min, usd] of [[70, 8], [140, 9], [210, 10.1], [280, 9.9], [350, 10.2], [420, 15]] as const) await w.at(min, usd);
    expect(heard()).toEqual(['$16.00', '$10.10', '$15.00']);
  });
  it('warns once at 80% and once at 100%; a warn budget never pauses', async () => {
    const { store, agent, told, deps } = world();
    agent('a1', 'Garden Notes');
    store.setBudget('a1', OWNER, 50, 'warn', iso(NOW));
    store.setModelProfile('a1', profile(NOW, opus(NOW - 2 * DAY, 42)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('"Garden Notes" has used 84% of its $50 budget for October ($42.00)');
    await runBudgets(deps, NOW + 10 * MIN);
    expect(told).toHaveLength(1);
    store.setModelProfile('a1', profile(NOW, { 'claude-opus-4-8': model({ [NOW - 2 * DAY]: { input: 42 * 200_000 }, [NOW - HOUR]: { input: 13 * 200_000 } }) }), iso(NOW));
    const r = await runBudgets(deps, NOW + 20 * MIN);
    expect(r.paused).toEqual([]);
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toContain('has used its $50 budget for October ($55.00)');
    expect(told[1]!.text).toContain('It keeps working');
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
    const v = budgetView(store, store.getBudget('a1')!, 55, NOW, 'UTC', 'a1');
    expect(budgetLine(v, 'it')).toMatch(/^Over its \$50 budget for October: \$55\.00 so far, on pace for \$8[0-9]\.\d\d$/);
  });

  it('a pause budget stops the agent at 100% — not mid-turn — and says so once', async () => {
    const { store, agent, told, deps } = world();
    agent('a2', 'Trip Planner');
    store.setBudget('a2', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a2', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    store.setUsageCursor('a2', iso(NOW - MIN), iso(NOW - MIN));
    let r = await runBudgets(deps, NOW);
    expect(r.paused).toEqual([]);
    // The 100% message waits for the pause; the owner hears now that it is coming.
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('"Trip Planner" has used 125% of its $20 budget for October ($25.00), on pace for');
    expect(told[0]!.text).toContain('Shortly it pauses until November 1.');
    r = await runBudgets(deps, NOW + 10 * MIN);
    expect(r.paused).toEqual(['a2']);
    expect(store.getAgent('a2')!.state).toBe('STOPPED');
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toMatch(/^⏸ Hatchabot: "Trip Planner" has used its \$20 budget for October \(\$25\.00\): it is paused until November 1\./);
    await runBudgets(deps, NOW + 20 * MIN);
    expect(told).toHaveLength(2);
    expect(store.listBudgetPauses({ open: true }).map((p) => p.agentId)).toEqual(['a2']);
    const line = budgetLine(budgetView(store, store.getBudget('a2')!, 25, NOW, 'UTC', 'a2'), 'it');
    expect(line).toBe('Paused: it used its $20 budget for October ($25.00). It starts again on November 1 — or raise the budget, or start it now');
  });

  it('an agent that is never quiet (a loop) is still paused, PAUSE_WAIT_MS after the limit (audit, 2026-10-20)', async () => {
    const { store, agent, told, deps } = world();
    agent('a8', 'Errands');
    store.setBudget('a8', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a8', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    const pass = async (at: number) => { store.setUsageCursor('a8', iso(at - MIN), iso(at - MIN)); return runBudgets(deps, at); };
    expect((await pass(NOW)).paused).toEqual([]);
    expect((await pass(NOW + 10 * MIN)).paused).toEqual([]);
    expect(told.map((t) => t.text)).toEqual([expect.stringContaining('Shortly it pauses until November 1.')]);
    expect((await pass(NOW + PAUSE_WAIT_MS)).paused).toEqual(['a8']);
    expect(store.getAgent('a8')!.state).toBe('STOPPED');
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toContain('it is paused until November 1.');
  });

  it("its own budget raised, it stays paused while the machine's still is (report A09, 2026-10-22)", async () => {
    const { store, agent, deps } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');      // paused by its own budget
    store.setBudget(MACHINE, OWNER, 10, 'pause', iso(NOW));   // the machine's reached too, since
    store.setBudget('a3', OWNER, 40, 'pause', iso(NOW));
    const r = await runBudgets(deps, NOW + MIN, { record: false });
    expect(r.resumed).toEqual([]);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // The machine's raised too: nothing holds it now.
    store.setBudget(MACHINE, OWNER, 40, 'pause', iso(NOW));
    expect((await runBudgets(deps, NOW + 2 * MIN, { record: false })).resumed).toEqual(['a3']);
  });

  it('a raised budget starts it again; the 1st of the month does too', async () => {
    const { store, agent, deps } = world();
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    store.setBudget('a3', OWNER, 40, 'pause', iso(NOW));
    const r = await runBudgets(deps, NOW + MIN, { record: false });
    expect(r.resumed).toEqual(['a3']);
    expect(store.getAgent('a3')!.state).toBe('RUNNING');
    expect(store.getBudgetPause('a3', '2026-10')!.resumedBy).toBe('budget-raised');
    // Lowered again: paused again (a resume that was not the owner's own is no exemption).
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    await runBudgets(deps, NOW + 2 * MIN, { record: false });
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // November: started again, and October's spend no longer counts.
    const nov = Date.parse('2026-11-01T00:05:00Z');
    const r2 = await runBudgets(deps, nov, { record: false });
    expect(r2.resumed).toEqual(['a3']);
    expect(store.getBudgetPause('a3', '2026-10')!.resumedBy).toBe('new-month');
    expect(store.getAgent('a3')!.state).toBe('RUNNING');
  });

  it('a start that breaks when the month turns leaves the pause open, and the next pass tries again', async () => {
    const { store, agent, deps } = world();
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    const nov = Date.parse('2026-11-02T08:00:00Z');
    const r = await runBudgets({ ...deps, resume: async () => { throw new Error('its machine does not answer'); } }, nov);
    expect(r.resumed).toEqual([]);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    expect(store.getBudgetPause('a3', '2026-10')!.resumedAt).toBeUndefined();
    expect((await runBudgets(deps, nov + 10 * MIN, { record: false })).resumed).toEqual(['a3']);
  });

  it('a pause whose start failed on the 1st still shows, with its own month and spend, until it is up (HB-1011)', async () => {
    const { store, agent, deps } = world();
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // November 2: its machine does not answer, so the start it is owed fails.
    const nov = Date.parse('2026-11-02T08:00:00Z');
    const r = await runBudgets({ ...deps, resume: async () => false }, nov);
    expect(r.resumed).toEqual([]);
    expect(store.getBudgetPause('a3', '2026-10')!.resumedAt).toBeUndefined();
    const v = budgetView(store, store.getBudget('a3')!, 0, nov, 'UTC', 'a3');
    expect(v).toMatchObject({ month: '2026-11', spent: 0, level: 0, paused: { at: expect.any(String), ended: { month: '2026-10', spent: 25, on: 'November 1' } } });
    expect(budgetLine(v, 'it')).toBe("Its budget's pause ended on November 1, but it could not be started yet: Hatchabot tries again each pass, or start it now. It used $25.00 in October");
    // Up some other way (a rebuild): not shown, though the pass has not closed it yet.
    store.setAgentState('a3', 'RUNNING');
    expect(budgetView(store, store.getBudget('a3')!, 0, nov, 'UTC', 'a3').paused).toBeUndefined();
    store.setAgentState('a3', 'STOPPED');
    // The next pass's start works: done.
    expect((await runBudgets(deps, nov + 10 * MIN, { record: false })).resumed).toEqual(['a3']);
    expect(budgetView(store, store.getBudget('a3')!, 0, nov, 'UTC', 'a3').paused).toBeUndefined();
  });

  it("a cheaper model whose month is over, its own model not back yet, says so until it is (HB-1496)", async () => {
    const { store, agent, deps } = world();
    deps.downgrade = async (a, hold) => { hold(null, 'claude-haiku-4-5'); store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from: null, to: 'claude-haiku-4-5' }; };
    agent('d3', 'Lab Notes');
    store.setBudget('d3', OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('d3', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    expect((await runBudgets(deps, NOW)).downgraded).toEqual(['d3']);
    // November 2: its runtime does not take its own model back.
    const nov = Date.parse('2026-11-02T08:00:00Z');
    deps.restoreModel = async () => false;
    await runBudgets(deps, nov);
    expect(store.getAgent('d3')!.model).toBe('claude-haiku-4-5');
    const v = budgetView(store, store.getBudget('d3')!, 0, nov, 'UTC', 'd3');
    // Was: nothing at all, the switch being October's.
    expect(v.downgraded).toEqual({ at: expect.any(String), to: 'claude-haiku-4-5', ended: { month: '2026-10', on: 'November 1' } });
    expect(budgetLine(v, 'it')).toBe("Its budget's cheaper model ended on November 1, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now");
    // Its model chosen by hand: not owed any more.
    store.setAgentModel('d3', 'claude-sonnet-5');
    expect(budgetView(store, store.getBudget('d3')!, 0, nov, 'UTC', 'd3').downgraded).toBeUndefined();
    store.setAgentModel('d3', 'claude-haiku-4-5');
    // Its budget reached again this month: that budget holds it there, and says so as this month's.
    store.setCostDays('d3', new Map([['2026-11-01', 11]]));
    expect(budgetView(store, store.getBudget('d3')!, 11, nov, 'UTC', 'd3').downgraded).toBeUndefined();
    store.setCostDays('d3', new Map([['2026-11-01', 1]]));
    // The next pass's restore works: done.
    deps.restoreModel = async (a, pin) => { store.setAgentModel(a.id, pin); return true; };
    expect((await runBudgets(deps, nov + 10 * MIN, { record: false })).resumed).toEqual(['d3']);
    expect(budgetView(store, store.getBudget('d3')!, 1, nov, 'UTC', 'd3').downgraded).toBeUndefined();
  });

  it.each(['d3', MACHINE])("a cheaper model of last month, the budget (%s) used to the dollar this month: it holds the agent there, and it is not said to be on its way back", async (scope) => {
    const { store, agent, deps } = world();
    deps.downgrade = async (a, hold) => { hold(null, 'claude-haiku-4-5'); store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from: null, to: 'claude-haiku-4-5' }; };
    agent('d3', 'Lab Notes');
    store.setBudget(scope, OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('d3', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    // November 2: exactly $10 of its $10 used, and nothing cheaper than the model it is on.
    const nov = Date.parse('2026-11-02T08:00:00Z');
    store.setCostDays('d3', new Map([['2026-11-01', 10]]));
    deps.downgrade = async () => undefined;
    let tries = 0;
    deps.restoreModel = async () => { tries++; return false; };
    await runBudgets(deps, nov, { record: false });
    expect(tries).toBe(0);
    // No pass tries to put its own model back, so its line may not say each one does.
    const v = budgetView(store, store.getBudget(scope)!, 10, nov, 'UTC', 'd3');
    expect(v).toMatchObject({ spent: 10, level: 100 });
    expect(v.downgraded?.ended).toBeUndefined();
    expect(budgetLine(v, 'it')).not.toContain('could not be put back');
  });

  it("a pause its budget no longer holds this month (raised, or set to warn), the start failed, says so as a removed budget's does (HB-1496)", async () => {
    const { store, agent, deps } = world();
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // Raised past the spend; its machine does not answer, so the start fails.
    store.setBudget('a3', OWNER, 40, 'pause', iso(NOW));
    expect((await runBudgets({ ...deps, resume: async () => false }, NOW + MIN, { record: false })).resumed).toEqual([]);
    const raised = budgetView(store, store.getBudget('a3')!, 25, NOW + MIN, 'UTC', 'a3');
    // Was: "Paused: it used its $40 budget…", the level under 100, and no line at all on its tile.
    expect(raised.paused).toEqual({ at: expect.any(String), ended: { month: '2026-10', spent: 25, raised: true } });
    expect(budgetLine(raised, 'it')).toBe('Its budget was raised, which ended its pause, but it could not be started yet: Hatchabot tries again each pass, or start it now. It used $25.00 in October');
    // Set to warn at the old amount: the same, said as such.
    store.setBudget('a3', OWNER, 20, 'warn', iso(NOW));
    const warn = budgetView(store, store.getBudget('a3')!, 25, NOW + MIN, 'UTC', 'a3');
    expect(warn.paused).toMatchObject({ ended: { month: '2026-10', changed: true } });
    expect(budgetLine(warn, 'it')).toMatch(/^Its budget no longer pauses it, which ended its pause, but it could not be started yet/);
    // Lowered back under the spend: paused by it again, as before.
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    expect(budgetView(store, store.getBudget('a3')!, 25, NOW + MIN, 'UTC', 'a3').paused).toEqual({ at: expect.any(String) });
    // Raised again, and the next pass's start works: nothing owed.
    store.setBudget('a3', OWNER, 40, 'pause', iso(NOW));
    expect((await runBudgets(deps, NOW + 2 * MIN, { record: false })).resumed).toEqual(['a3']);
    expect(budgetView(store, store.getBudget('a3')!, 25, NOW + 2 * MIN, 'UTC', 'a3').paused).toBeUndefined();
  });

  it('an ended pause held by a pause budget reached in the new month: that budget holds it, says so, and starts it (HB-1316)', async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('a3', 'Recipe Box');
    store.setBudget('a3', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('a3', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // November 2: this Hatchabot's budget is used up already, so October's pause is not ended.
    const nov = Date.parse('2026-11-02T08:00:00Z');
    store.setBudget(MACHINE, OWNER, 30, 'pause', iso(nov - DAY));
    store.setModelProfile('ops', profile(nov, opus(nov - HOUR, 40)), iso(nov));
    told.length = 0;
    await runBudgets(deps, nov);
    expect(store.getAgent('a3')!.state).toBe('STOPPED');
    // Was: recorded as stopped by hand ("it stays stopped"), and its own budget's line said Hatchabot tries to start it each pass.
    expect(store.getBudgetPause('a3', '2026-11')).toMatchObject({ scope: MACHINE, kind: 'pause' });
    expect(store.getBudgetPause('a3', '2026-11')!.alreadyStopped).toBeFalsy();
    expect(budgetView(store, store.getBudget('a3')!, 0, nov, 'UTC', 'a3').paused).toBeUndefined();
    expect(budgetView(store, store.getBudget(MACHINE)!, 40, nov, 'UTC', 'a3').paused).toEqual({ at: expect.any(String) });
    expect(told.map((t) => t.text).join('\n')).toContain('This Hatchabot has used its $30 budget for November ($40.00): 1 agent is paused (not me) until December 1.');
    // The machine's budget raised: started, and both pauses closed.
    store.setBudget(MACHINE, OWNER, 100, 'pause', iso(nov + HOUR));
    expect((await runBudgets(deps, nov + 2 * HOUR, { record: false })).resumed).toContain('a3');
    expect(store.getAgent('a3')!.state).toBe('RUNNING');
    expect(store.openBudgetPauses('a3')).toEqual([]);
  });

  it('started by hand after a pause: it runs on until the 1st; an asleep agent is paused without a wake; busy waits', async () => {
    const { store, agent, busy, deps, told } = world();
    agent('a4', 'Book Club');
    agent('a5', 'Tide Tables', { state: 'STOPPED' });
    store.setHibernated('a5', iso(NOW - HOUR));
    agent('a6', 'Moving Day');
    for (const id of ['a4', 'a5', 'a6']) { store.setBudget(id, OWNER, 10, 'pause', iso(NOW)); store.setModelProfile(id, profile(NOW, opus(NOW - DAY, 12)), iso(NOW)); }
    busy.add('a6');
    await runBudgets(deps, NOW);
    expect(store.getAgent('a4')!.state).toBe('STOPPED');
    expect(store.getAgent('a5')!.hibernatedAt).toBeFalsy(); // the wake poll no longer looks at it
    expect(store.getBudgetPause('a5', '2026-10')).toBeTruthy();
    expect(store.getAgent('a6')!.state).toBe('RUNNING');
    expect(told.map((t) => t.via).sort()).toEqual(['Book Club', 'Moving Day', 'Tide Tables']);
    expect(told.find((t) => t.via === 'Moving Day')!.text).toContain('Shortly it pauses'); // busy: told it is coming
    // The owner starts a4 by hand (the Start route marks it so).
    store.setAgentState('a4', 'RUNNING');
    store.resumeBudgetPause('a4', '2026-10', iso(NOW + MIN), 'owner');
    busy.delete('a6');
    await runBudgets(deps, NOW + 10 * MIN);
    expect(store.getAgent('a4')!.state).toBe('RUNNING');
    expect(store.getAgent('a6')!.state).toBe('STOPPED');
    expect(told.filter((t) => t.via === 'Moving Day').at(-1)!.text).toContain('it is paused until November 1.');
    expect(budgetView(store, store.getBudget('a4')!, 12, NOW, 'UTC', 'a4').resumedByHand).toBe(true);
  });

  // Review R11, 2026-10-23: v2.165.0 recorded a pause for an agent already stopped by hand
  // like any pause, and the pass that ends pauses started it on the 1st or a raise.
  it('stopped by hand when the limit came: the record closes on a raise and on the 1st, and the agent stays stopped', async () => {
    const { store, agent, deps, told } = world();
    agent('a9', 'Seed Catalogue', { state: 'STOPPED' });
    store.setBudget('a9', OWNER, 10, 'pause', iso(NOW));
    store.setModelProfile('a9', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    expect((await runBudgets(deps, NOW)).paused).toEqual(['a9']);
    expect(store.getBudgetPause('a9', '2026-10')).toMatchObject({ kind: 'pause', alreadyStopped: true });
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('it was already stopped, so it stays stopped.');
    expect(told[0]!.text).not.toContain('it is paused until');
    // The tile, Alerts and the bot promise no start that will not come (review of HB-0419).
    const view = budgetView(store, store.getBudget('a9')!, 12, NOW, 'UTC', 'a9');
    expect(view.paused!.staysStopped).toBe(true);
    expect(budgetLine(view, 'it')).toContain('it stays stopped until you start it');
    expect(budgetLine(view, 'it')).not.toContain('starts again');
    // Raised: the record closes; nothing is started.
    store.setBudget('a9', OWNER, 40, 'pause', iso(NOW));
    expect((await runBudgets(deps, NOW + MIN, { record: false })).resumed).toEqual([]);
    expect(store.getAgent('a9')!.state).toBe('STOPPED');
    expect(store.getBudgetPause('a9', '2026-10')!.resumedBy).toBe('budget-raised');
    // Lowered again: recorded again, still not started; November closes it again, with no start.
    store.setBudget('a9', OWNER, 10, 'pause', iso(NOW));
    await runBudgets(deps, NOW + 2 * MIN, { record: false });
    expect(store.getBudgetPause('a9', '2026-10')).toMatchObject({ alreadyStopped: true });
    expect(store.getBudgetPause('a9', '2026-10')!.resumedAt).toBeUndefined();
    expect(store.getAgent('a9')!.state).toBe('STOPPED');
    const nov = Date.parse('2026-11-01T00:05:00Z');
    expect((await runBudgets(deps, nov, { record: false })).resumed).toEqual([]);
    expect(store.getAgent('a9')!.state).toBe('STOPPED');
    expect(store.getBudgetPause('a9', '2026-10')!.resumedBy).toBe('new-month');
  });

  it("the machine's budget on the 1st starts the agents it paused, not one stopped by hand; the message says which", async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('m5', 'Errands');
    agent('m6', 'Attic Inventory', { state: 'STOPPED' });
    store.setModelProfile('m5', profile(NOW, opus(NOW - DAY, 90)), iso(NOW));
    store.setModelProfile('ops', profile(NOW, opus(NOW - DAY, 20)), iso(NOW));
    store.setBudget(MACHINE, OWNER, 100, 'pause', iso(NOW));
    expect((await runBudgets(deps, NOW)).paused.sort()).toEqual(['m5', 'm6']);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('1 agent is paused (not me) until November 1; 1 agent that was already stopped stays so.');
    expect(store.getBudgetPause('m5', '2026-10')!.alreadyStopped).toBeUndefined();
    expect(store.getBudgetPause('m6', '2026-10')!.alreadyStopped).toBe(true);
    const nov = Date.parse('2026-11-01T00:05:00Z');
    expect((await runBudgets(deps, nov, { record: false })).resumed).toEqual(['m5']);
    expect(store.getAgent('m5')!.state).toBe('RUNNING');
    expect(store.getAgent('m6')!.state).toBe('STOPPED');
    expect(store.getBudgetPause('m6', '2026-10')!.resumedBy).toBe('new-month');
    expect(store.listBudgetPauses({ open: true })).toEqual([]);
  });

  it('a rebuild that starts a paused agent: still over, so paused again on the next pass', async () => {
    const { store, agent, deps } = world();
    agent('a7', 'Lab Notes');
    store.setBudget('a7', OWNER, 10, 'pause', iso(NOW));
    store.setModelProfile('a7', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    store.setAgentState('a7', 'RUNNING'); // a rebuild brought it up
    await runBudgets(deps, NOW + 10 * MIN);
    expect(store.getAgent('a7')!.state).toBe('STOPPED');
  });

  it('the machine budget pauses every agent but the manager, and tells the machine owner on the manager\'s chat', async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('m1', 'Errands');
    agent('m2', 'Theirs', {}, OTHER);
    store.setModelProfile('m1', profile(NOW, opus(NOW - DAY, 60)), iso(NOW));
    store.setModelProfile('m2', profile(NOW, opus(NOW - DAY, 30)), iso(NOW));
    store.setModelProfile('ops', profile(NOW, opus(NOW - DAY, 20)), iso(NOW));
    store.setBudget(MACHINE, OWNER, 100, 'pause', iso(NOW));
    const r = await runBudgets(deps, NOW);
    expect(r.paused.sort()).toEqual(['m1', 'm2']);
    expect(store.getAgent('ops')!.state).toBe('RUNNING');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ owner: OWNER, via: 'Hatchabot' });
    expect(told[0]!.text).toContain('This Hatchabot has used its $100 budget for October ($110): 2 agents are paused (not me)');
  });

  it('a budget changed while the pass stops an earlier agent: the rest are left alone, and nothing is told for the old one (HB-0574)', async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('m1', 'Errands');
    agent('m2', 'Pantry');
    store.setModelProfile('m1', profile(NOW, opus(NOW - DAY, 15)), iso(NOW));
    store.setModelProfile('m2', profile(NOW, opus(NOW - DAY, 10)), iso(NOW));
    store.setBudget(MACHINE, OWNER, 20, 'pause', iso(NOW - DAY));
    const stopped: string[] = [];
    const warned: string[] = [];
    deps.warn = (event) => { warned.push(event); };
    deps.pause = async (a) => {
      stopped.push(a.id);
      store.setAgentState(a.id, 'STOPPED');
      // The owner raises it and sets it to warn while this stop is under way.
      if (stopped.length === 1) store.setBudget(MACHINE, OWNER, 1000, 'warn', iso(NOW));
      return true;
    };
    const r = await runBudgets(deps, NOW);
    expect(stopped).toHaveLength(1);
    expect(r.paused).toEqual(stopped);
    expect(store.getAgent(stopped[0] === 'm1' ? 'm2' : 'm1')!.state).toBe('RUNNING');
    expect(told).toEqual([]);
    expect(warned).toEqual(['budget.revised_during_pass']);
    // The pass the change queued puts the stopped one back: the budget no longer pauses.
    const next = await runBudgets(deps, NOW + MIN);
    expect(next.resumed).toEqual(stopped);
    expect(store.getAgent(stopped[0]!)!.state).toBe('RUNNING');
  });

  it('a budget removed while an earlier agent moves to a cheaper model: the rest keep their own (HB-0574)', async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('c1', 'Errands', { model: 'claude-opus-4-8' });
    agent('c2', 'Pantry', { model: 'claude-opus-4-8' });
    store.setModelProfile('c1', profile(NOW, opus(NOW - DAY, 15)), iso(NOW));
    store.setModelProfile('c2', profile(NOW, opus(NOW - DAY, 10)), iso(NOW));
    store.setBudget(MACHINE, OWNER, 20, 'cheaper', iso(NOW - DAY));
    const moved: string[] = [];
    deps.downgrade = async (a) => {
      moved.push(a.id);
      store.setAgentModel(a.id, 'claude-haiku-4-5');
      store.setBudget(MACHINE, OWNER, null, 'warn', iso(NOW));
      return { from: 'claude-opus-4-8', to: 'claude-haiku-4-5' };
    };
    await runBudgets(deps, NOW);
    expect(moved).toHaveLength(1);
    expect(store.getAgent(moved[0] === 'c1' ? 'c2' : 'c1')!.model).toBe('claude-opus-4-8');
    expect(told).toEqual([]);
  });

  const overtaken = (scope: 'machine' | 'own') => {
    const w = world();
    const { store, agent, deps } = w;
    agent('k1', 'Recipe Box', { model: 'claude-haiku-4-5' });
    store.setModelProfile('k1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    // A budget moved it to a cheaper model: the machine's (still reached), or its own, since set to pause.
    if (scope === 'machine') store.setBudget(MACHINE, OWNER, 20, 'cheaper', iso(NOW - DAY));
    store.addBudgetPause('k1', '2026-10', scope === 'machine' ? MACHINE : 'k1', iso(NOW - DAY), { fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
    store.setBudget('k1', OWNER, 20, 'pause', iso(NOW - HOUR));
    const stopped: string[] = [];
    const logged: string[] = [];
    deps.log = (event, d) => { logged.push(`${event}:${String(d.why ?? '')}`); };
    deps.pause = async (a) => { stopped.push(a.id); return true; };
    let calls = 0;
    deps.restoreModel = async (a, pin) => {
      store.setAgentModel(a.id, pin);
      // Its own budget raised while its own model was being put back, for the pause.
      if (++calls === 1) store.setBudget('k1', OWNER, 1000, 'warn', iso(NOW));
      return true;
    };
    deps.downgrade = async (a) => { const from = a.model ?? null; store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from, to: 'claude-haiku-4-5' }; };
    deps.reapplyCheaper = async (a, model) => { store.setAgentModel(a.id, model); return true; };
    return { ...w, stopped, logged };
  };

  it("its own model back for a pause that fails: the cheaper model goes back, and the next pass still counts the machine's switch as the budget's, not the owner's (seventh review)", async () => {
    const { store, deps, stopped } = overtaken('machine');
    deps.restoreModel = async (a, pin) => { store.setAgentModel(a.id, pin); return true; };
    deps.pause = async (a) => { stopped.push(a.id); return false; };
    await runBudgets(deps, NOW);
    expect(stopped).toEqual(['k1']);
    expect(store.getAgent('k1')!.model).toBe('claude-haiku-4-5');
    const open = () => store.getBudgetPause('k1', '2026-10');
    expect(open()).toMatchObject({ kind: 'cheaper', scope: MACHINE, toModel: 'claude-haiku-4-5' });
    expect(open()!.resumedAt).toBeFalsy();
    // The next pass: the switch is still the machine budget's, and the pause is tried again.
    await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(open()!.resumedBy).not.toBe('owner');
    expect(open()!.resumedAt).toBeFalsy();
    expect(stopped).toEqual(['k1', 'k1']);
    expect(store.getAgent('k1')!.model).toBe('claude-haiku-4-5');
    // A cheaper model that does not go back either: the switch closes as the budget's doing.
    const w = overtaken('machine');
    w.deps.restoreModel = async (a, pin) => { w.store.setAgentModel(a.id, pin); return true; };
    w.deps.reapplyCheaper = async () => false;
    w.deps.pause = async () => false;
    await runBudgets(w.deps, NOW);
    expect(w.store.getBudgetPause('k1', '2026-10')).toMatchObject({ resumedBy: 'budget-changed' });
    expect(w.logged).toContain('budget.model_restored:budget-changed');
  });

  it("a cheaper model the runtime refuses to take back: the switch closes as the budget's doing, and nothing says it went back to its own model for it (eighth review)", async () => {
    // As the app does: putting a model back says "Back to its own model" in the model ledger, whatever the runtime did with it.
    const ledger: string[] = [];
    const stub = (w: ReturnType<typeof overtaken>) => {
      w.deps.restoreModel = async (a, pin) => { w.store.setAgentModel(a.id, pin); ledger.push(`Back to its own model: ${pin}`); return true; };
      w.deps.reapplyCheaper = async () => false; // the runtime refused it: its own pin stays
    };
    // A pause that did not take.
    const w = overtaken('machine');
    stub(w);
    w.deps.pause = async () => false;
    await runBudgets(w.deps, NOW);
    expect(w.store.getBudgetPause('k1', '2026-10')).toMatchObject({ resumedBy: 'budget-changed' });
    expect(w.store.getAgent('k1')!.model).toBe('claude-opus-4-8');
    expect(ledger).toEqual(['Back to its own model: claude-opus-4-8']);
    // Its own budget changed while its own model went back, the switch the machine's.
    ledger.length = 0;
    const v = overtaken('machine');
    const restore = v.deps.restoreModel!;
    stub(v);
    const recorded = v.deps.restoreModel!;
    v.deps.restoreModel = async (a, pin) => { await restore(a, pin); return recorded(a, pin); };
    await runBudgets(v.deps, NOW);
    expect(v.store.getBudgetPause('k1', '2026-10')).toMatchObject({ resumedBy: 'budget-changed' });
    expect(ledger).toEqual(['Back to its own model: claude-opus-4-8']);
  });

  it('its own model back, then its budget changed: its switch is closed as the budget\'s doing, not the owner\'s (HB-0574 review)', async () => {
    const { store, deps, stopped, logged } = overtaken('own');
    // Its budget, set from cheaper to pause, ends the switch first; that
    // restore does not take (its machine missed a beat), so the pause puts it
    // back, and the budget is changed meanwhile.
    const restore = deps.restoreModel!;
    let first = true;
    deps.restoreModel = async (a, pin) => { if (first) { first = false; return false; } return restore(a, pin); };
    await runBudgets(deps, NOW);
    expect(store.getBudgetPause('k1', '2026-10')).toMatchObject({ resumedBy: 'budget-changed' });
    expect(logged).toContain('budget.model_restored:budget-changed');
    expect(eventLabel('budget.model_restored', { why: 'budget-changed' })).toBe('back on its own model: its budget was changed');
    await runBudgets(deps, NOW + MIN);
    expect(stopped).toEqual([]);
    expect(store.getAgent('k1')!.model).toBe('claude-opus-4-8');
  });

  it("its own model back, then its budget changed: another budget's switch is not closed, and its cheaper model goes back (HB-0574 review)", async () => {
    const { store, deps, stopped, logged } = overtaken('machine');
    await runBudgets(deps, NOW);
    // The machine's budget still says cheaper, and is reached: back on the cheaper model, its record as it was.
    expect(store.getAgent('k1')!.model).toBe('claude-haiku-4-5');
    expect(store.getBudgetPause('k1', '2026-10')).toMatchObject({ scope: MACHINE, kind: 'cheaper', toModel: 'claude-haiku-4-5' });
    expect(store.getBudgetPause('k1', '2026-10')!.resumedAt).toBeUndefined();
    expect(logged.filter((l) => l.startsWith('budget.model_restored'))).toEqual([]);
    await runBudgets(deps, NOW + MIN);
    expect(stopped).toEqual([]);
    expect(store.getAgent('k1')!.model).toBe('claude-haiku-4-5');
    expect(store.getBudgetPause('k1', '2026-10')!.resumedAt).toBeUndefined();
  });

  it('a budget is read by its key, not by reading every budget (HB-0574 review)', () => {
    const { store } = world();
    store.setBudget('a1', OWNER, 50, 'pause', iso(NOW));
    store.setBudget(MACHINE, OWNER, 500, 'warn', iso(NOW));
    const all = vi.spyOn(store, 'listBudgets');
    expect(store.getBudget('a1')).toMatchObject({ scope: 'a1', usd: 50, atLimit: 'pause' });
    expect(store.getBudget(MACHINE)).toMatchObject({ usd: 500, atLimit: 'warn' });
    expect(store.getBudget('nobody')).toBeUndefined();
    expect(all).not.toHaveBeenCalled();
  });

  it('a store wrapped with Object.create, as tests stub one, reads its pauses and switches (HB-1274)', () => {
    const { store } = world();
    store.addBudgetPause('k1', '2026-10', 'k1', iso(NOW - DAY));
    store.addBudgetPause('k2', '2026-10', MACHINE, iso(NOW - HOUR), { fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
    const fake = Object.create(store) as Store;
    expect(fake.listBudgetPauses({ open: true }).map((p) => [p.agentId, p.kind])).toEqual([['k1', 'pause'], ['k2', 'cheaper']]);
    expect(fake.openBudgetPauses('k1')).toMatchObject([{ agentId: 'k1', month: '2026-10', kind: 'pause' }]);
    expect(fake.openCheaperPause('k2')).toMatchObject({ scope: MACHINE, fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
    expect(fake.getBudgetPause('k1', '2026-10')).toEqual(store.getBudgetPause('k1', '2026-10'));
  });

  it('a manager with a budget is never paused, even if a row says pause', async () => {
    const { store, agent, deps } = world();
    agent('ops', 'Hatchabot', { ops: true });
    store.setBudget('ops', OWNER, 5, 'pause', iso(NOW));
    store.setModelProfile('ops', profile(NOW, opus(NOW - DAY, 9)), iso(NOW));
    const r = await runBudgets(deps, NOW);
    expect(r.paused).toEqual([]);
    expect(store.getAgent('ops')!.state).toBe('RUNNING');
  });

  it('cost days outlive the 30-day profile: the month\'s first days still count on the 31st', async () => {
    const { store, agent, deps } = world();
    agent('a8', 'Ledger');
    const early = Date.parse('2026-10-01T09:00:00Z');
    store.setModelProfile('a8', profile(early + DAY, opus(early, 7)), iso(early + DAY));
    await runBudgets(deps, early + DAY);
    const late = Date.parse('2026-10-31T20:00:00Z');
    // The later read no longer reaches October 1st.
    store.setModelProfile('a8', profile(late, opus(late - HOUR, 3)), iso(late));
    await runBudgets(deps, late);
    expect(store.costBetween('2026-10-01', '2026-10-31', ['a8']).get('a8')).toBeCloseTo(10, 5);
  });
});

/**
 * The machine's budget keeps judging the plain total (the owner's decision on
 * HB-2025, design S92 option D): an agent's usage is read from its own
 * container, so one agent's figures can reach it. The 100% message and the
 * Hatchabot agent's tile name an agent with more than half of the month's
 * spend, and the way out that already works: set the budget to warn, or raise it.
 */
describe("one agent with most of the machine's month (HB-2025)", () => {
  const SECOND = { id: OTHER, username: 'second', displayName: 'Second Account', pwHash: 'unused', pwSalt: 'unused', hostOwner: false, disabled: false, createdAt: 'now' };
  /** The invented household, `spends` dollars of its own calls each; Grocery Runner is the second account's (named, unless `unnamed`). */
  function household(spends: Record<string, number>, budget: { usd: number; atLimit: 'pause' | 'cheaper' | 'warn' }, opts: { unnamed?: boolean } = {}) {
    const w = world();
    if (!opts.unnamed) w.store.insertLocalAccount(SECOND);
    w.agent('ops', 'Hatchabot', { ops: true });
    const names: Record<string, [string, string?]> = { meals: ['Meal Planner'], homework: ['Homework Helper'], ledger: ['Budget Tracker'], grocery: ['Grocery Runner', OTHER] };
    for (const [id, [name, owner]] of Object.entries(names)) {
      w.agent(id, name, {}, owner ?? OWNER);
      if (spends[id]) w.store.setModelProfile(id, profile(NOW, opus(NOW - DAY, spends[id]!)), iso(NOW));
    }
    w.store.setBudget(MACHINE, OWNER, budget.usd, budget.atLimit, iso(NOW - 3 * DAY));
    return w;
  }
  /** A forged practice answer, as HB-2025's repro: 120 calls of 1M prompt tokens on Fable 5.2 ($8/M), $960. */
  const forge = (store: Store, id = 'grocery') => recordPracticeUsage(store, store.getAgent(id)!, 'hatchabot-writing', 'completed',
    [{ model: 'claude-fable-5-2', calls: 120, input: 120_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }], NOW - HOUR, { tz: 'UTC' });
  const theirs = 'Most of it ($970 of $1000) is one agent\'s: "Grocery Runner" (owned by Second Account), whose usage is read from its own container.';
  const askThem = 'ask Second Account to look at it on their Usage page and in its Activity, or to stop it.';
  const PAUSED = '(any agent only this budget paused starts again within ten minutes)';
  /** Warn stays until it is set back: nothing does on the 1st (release review B). */
  const BACK = 'Warn stays until you set it back: set it to pause again on November 1.';

  it("a $960 practice row on another account's agent: every agent pauses as on main, and the 100% message names it, its account, and the warn lever (test D1)", async () => {
    const { store, deps, told } = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(store);
    const r = await runBudgets(deps, NOW);
    // The plain total, as on main: the household pauses.
    expect(r.paused.sort()).toEqual(['grocery', 'homework', 'ledger', 'meals']);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ owner: OWNER, via: 'Hatchabot' });
    expect(told[0]!.text).toContain('This Hatchabot has used its $50 budget for October ($1000): 4 agents are paused (not me) until November 1.');
    // Its Usage and Activity are its owner's to open: the budget's owner is told to ask them.
    expect(told[0]!.text).toContain(`\n${theirs} If that looks wrong, set this budget to warn ${PAUSED}, and ${askThem} ${BACK}`);
    expect(told[0]!.text).not.toContain('for the rest of');
  });

  it("the reader's own agent is looked at by them; another account with no name here is asked as its owner (test D1)", async () => {
    const own = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(own.store, 'meals');
    await runBudgets(own.deps, NOW);
    expect(own.told[0]!.text).toContain('\nMost of it ($970 of $1000) is one agent\'s: "Meal Planner", whose usage is read from its own container.'
      + ` If that looks wrong, set this budget to warn ${PAUSED}, and look at it on the Usage page and in its Activity. ${BACK}`);
    const unnamed = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' }, { unnamed: true });
    forge(unnamed.store);
    await runBudgets(unnamed.deps, NOW);
    expect(unnamed.told[0]!.text).toContain('"Grocery Runner" (owned by another account), whose usage is read from its own container.');
    expect(unnamed.told[0]!.text).toContain(', and ask its owner to look at it on their Usage page and in its Activity, or to stop it.');
  });

  it('a 100% message that did not get through names the agent when it is tried again (the retry path, built from the open pauses)', async () => {
    const { store, deps, told } = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(store);
    let reach = false;
    const tell = deps.tell;
    deps.tell = async (owner, a, text) => (reach ? tell(owner, a, text) : false);
    expect((await runBudgets(deps, NOW)).paused.sort()).toEqual(['grocery', 'homework', 'ledger', 'meals']);
    expect(told).toHaveLength(0);
    reach = true;
    const r = await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(r.paused).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('4 agents are paused (not me) until November 1.');
    expect(told[0]!.text).toContain(`\n${theirs} If that looks wrong, set this budget to warn ${PAUSED}, and ${askThem} ${BACK}`);
  });

  it('an honest spread (20/15/10/5): every agent pauses, and none is named (test D2)', async () => {
    const { store, deps, told } = household({ meals: 20, homework: 15, ledger: 10, grocery: 5 }, { usd: 50, atLimit: 'pause' });
    expect((await runBudgets(deps, NOW)).paused.sort()).toEqual(['grocery', 'homework', 'ledger', 'meals']);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('This Hatchabot has used its $50 budget for October ($50.00): 4 agents are paused (not me)');
    expect(told[0]!.text).not.toContain('Most of it');
    // Exactly half is not more than half.
    const half = household({ meals: 30, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    await runBudgets(half.deps, NOW);
    expect(half.told[0]!.text).toContain('($60.00)');
    expect(half.told[0]!.text).not.toContain('Most of it');
    expect(store.getBudget(MACHINE)!.atLimit).toBe('pause');
  });

  it("the lever the message names works: set to warn, the next pass starts every agent only it paused, another account's too; one its own budget holds stays (test D3)", async () => {
    const { store, deps, told } = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(store);
    await runBudgets(deps, NOW);
    expect(store.getAgent('grocery')!.ownerId).toBe(OTHER);
    expect(store.getAgent('grocery')!.state).toBe('STOPPED');
    store.setBudget(MACHINE, OWNER, 50, 'warn', iso(NOW + MIN));
    const r = await runBudgets(deps, NOW + 2 * MIN, { record: false });
    expect(r.resumed.sort()).toEqual(['grocery', 'homework', 'ledger', 'meals']);
    for (const id of ['grocery', 'homework', 'ledger', 'meals']) expect(store.getAgent(id)!.state).toBe('RUNNING');
    expect(store.listBudgetPauses({ open: true })).toEqual([]);
    expect(told).toHaveLength(1);
    // Its own pause budget reached too: it stays paused when the machine's is set to warn, as "only this budget paused" says.
    const held = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(held.store);
    held.store.setBudget('grocery', OTHER, 20, 'pause', iso(NOW - 3 * DAY));
    await runBudgets(held.deps, NOW);
    expect(held.store.getAgent('grocery')!.state).toBe('STOPPED');
    held.store.setBudget(MACHINE, OWNER, 50, 'warn', iso(NOW + MIN));
    expect((await runBudgets(held.deps, NOW + 2 * MIN, { record: false })).resumed.sort()).toEqual(['homework', 'ledger', 'meals']);
    expect(held.store.getAgent('grocery')!.state).toBe('STOPPED');
  });

  it('a cheaper or a warn budget names it too, with the words that fit what the budget did', async () => {
    const cheap = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'cheaper' });
    forge(cheap.store);
    await runBudgets(cheap.deps, NOW);
    // Warn replaces "cheaper model", and the words say to set that back.
    expect(cheap.told.at(-1)!.text).toContain(`${theirs} If that looks wrong, set this budget to warn in place of "cheaper model"`
      + ` (any agent only this budget moved goes back to its own model within ten minutes), and ${askThem} Warn stays until you set it back: set it to "cheaper model" again on November 1.`);
    const warn = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'warn' });
    forge(warn.store);
    await runBudgets(warn.deps, NOW);
    expect(warn.told).toHaveLength(1);
    expect(warn.told[0]!.text).toContain('It keeps working: the budget is set to warn.');
    expect(warn.told[0]!.text).toContain(`${theirs} If that looks wrong, ${askThem}`);
    // An agent's own budget names no one: it is the agent's own month.
    const own = world();
    own.agent('solo', 'Errands');
    own.store.setBudget('solo', OWNER, 20, 'pause', iso(NOW));
    own.store.setModelProfile('solo', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(own.deps, NOW);
    expect(own.told.map((t) => t.text).join('\n')).not.toContain('Most of it');
  });

  it('the 80% message is as on main; an agent deleted or archived since is named as such, its spend still counted until the 1st', async () => {
    const early = household({ meals: 5, homework: 5, ledger: 2, grocery: 30 }, { usd: 50, atLimit: 'pause' });
    await runBudgets(early.deps, NOW);
    expect(early.told).toHaveLength(1);
    expect(early.told[0]!.text).toContain('has used 84% of its $50 budget');
    expect(early.told[0]!.text).not.toContain('Most of it');
    const gone = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'pause' });
    forge(gone.store);
    gone.store.setAgentState('grocery', 'DELETING');
    gone.store.setAgentState('grocery', 'DELETED');
    const r = await runBudgets(gone.deps, NOW);
    expect(r.paused.sort()).toEqual(['homework', 'ledger', 'meals']);
    // Its own calls' cost days are no longer written; the practice row stays, as billing history does.
    expect(gone.told[0]!.text).toContain('This Hatchabot has used its $50 budget for October ($990): 3 agents are paused (not me)');
    expect(gone.told[0]!.text).toContain('Most of it ($960 of $990) is one agent\'s: "Grocery Runner" (owned by Second Account), deleted since: its spend still counts until November 1.'
      + ` If that looks wrong, set this budget to warn ${PAUSED}. ${BACK}`);
    // The line on the Hatchabot agent's tile says the same, for the machine's owner.
    const mostly = machineMostly(gone.store, monthSpend(gone.store, '2026-10'), OWNER);
    expect(mostly).toEqual({ name: 'Grocery Runner', spent: 960, owner: { name: 'Second Account' }, gone: 'deleted' });
    const line = budgetLine({ ...budgetView(gone.store, gone.store.getBudget(MACHINE)!, 990, NOW, 'UTC'), mostly: mostly! }, 'this Hatchabot');
    expect(line).toMatch(/^Over its \$50 budget for October: \$990 so far, on pace for \$\d+\. /);
    expect(line.endsWith('. Most of it ($960) is one agent\'s: "Grocery Runner" (owned by Second Account), deleted since: its spend still counts until November 1.'
      + ' If that looks wrong, set this budget to warn (and back to pause on November 1) or raise it')).toBe(true);
    // Archived: its Usage and Activity are no help, and its spend still counts.
    const archived = household({ meals: 10, homework: 10, ledger: 10, grocery: 10 }, { usd: 50, atLimit: 'warn' });
    forge(archived.store);
    archived.store.setAgentState('grocery', 'ARCHIVED');
    await runBudgets(archived.deps, NOW);
    expect(archived.told[0]!.text).toContain('Most of it ($970 of $1000) is one agent\'s: "Grocery Runner" (owned by Second Account), archived since: its spend still counts until November 1.');
    expect(archived.told[0]!.text).not.toContain('If that looks wrong');
  });
});

// ---------------------------------------------------------------------------
// The routes and the chat
// ---------------------------------------------------------------------------

async function app() {
  const { store, provider, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'API key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-opus-4-8', 'claude-haiku-4-5'], secretRef: 'ai/key', createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'k2', ownerId: OTHER, name: 'Theirs', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/k2', createdAt: 'now' } as never);
  const add = async (id: string, name: string, owner = OWNER, extra: Record<string, unknown> = {}) => {
    const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} } as never);
    await provider.start(runtimeRef);
    store.insertAgent({ id, ownerId: owner, name, slug: id, state: 'RUNNING', runtimeRef, aiProfileId: owner === OWNER ? 'key' : 'k2', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now', ...extra } as never);
  };
  await add('r1', 'Garden Notes');
  await add('rops', 'Hatchabot', OWNER, { ops: true });
  await add('x1', 'Theirs', OTHER);
  await register({ channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never });
  return { f, store, provider };
}

describe('the budget routes', () => {
  it.each(['running', 'asleep', 'unknown', 'lost-reply'] as const)('records a pause only once the runtime confirms it stopped: %s (HB-0711)', async (mode) => {
    const { f, store, provider } = await app();
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const now = Date.now(), month = monthKey(now, machineTz());
    const ref = store.getAgent('r1')!.runtimeRef!;
    store.setModelProfile('r1', profile(now, opus(now - HOUR, 30)), iso(now));
    recordCostDays(store, machineTz(), now);
    const originalStop = provider.stop.bind(provider);
    const stop = vi.spyOn(provider, 'stop').mockImplementation(async (runtime) => {
      if (mode === 'lost-reply') { await originalStop(runtime); throw new Error('reply lost'); }
    });
    const status = mode === 'unknown' ? vi.spyOn(provider, 'status').mockResolvedValue({ phase: 'unknown' }) : undefined;
    if (mode === 'asleep') {
      store.setAgentState('r1', 'STOPPED');
      store.setHibernated('r1', iso(now - HOUR)); // the label lags a running container
    }
    const r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 25, atLimit: 'pause' } });
    expect(r.statusCode).toBe(200);
    if (mode === 'lost-reply') {
      expect(store.getAgent('r1')!.state).toBe('STOPPED');
      expect(store.getBudgetPause('r1', month)?.kind).toBe('pause');
      expect(r.json().budget.paused).toBeDefined();
    } else {
      expect(store.getBudgetPause('r1', month)).toBeUndefined();
      expect(r.json().budget.paused).toBeUndefined();
      expect(store.getAgent('r1')!.state).toBe(mode === 'asleep' ? 'STOPPED' : 'RUNNING');
      if (mode === 'asleep') expect(store.getAgent('r1')!.hibernatedAt).toBeDefined();
      status?.mockRestore();
      expect((await provider.status(ref)).phase).toBe('running');
    }
    stop.mockRestore();
    status?.mockRestore();
    await f.close();
  });

  it('set, read, pause at once when quiet, start by hand, remove', async () => {
    midMonthClock();
    const { f, store } = await app();
    const now = Date.now();
    store.setModelProfile('r1', { since: now - 30 * DAY, models: opus(now, 30), promptErrors: 0, crons: 0, firstCall: now - 60 * DAY, hourly: true } as StoredProfile, iso(now));
    // The usage pass writes the cost days; here the GET reads them after one pass.
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    recordCostDays(store, machineTz(), now);

    let r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 0.5 } });
    expect(r.statusCode).toBe(400);
    r = await f.inject({ method: 'PUT', url: '/v1/agents/x1/budget', headers: as(OWNER), payload: { usd: 50 } });
    expect(r.statusCode).toBe(404);
    r = await f.inject({ method: 'PUT', url: '/v1/agents/rops/budget', headers: as(OWNER), payload: { usd: 50, atLimit: 'pause' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('never paused');

    r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 25, atLimit: 'pause' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().budget).toMatchObject({ usd: 25, atLimit: 'pause', level: 100, spent: 30, paused: { at: expect.any(String) } });
    expect(store.getAgent('r1')!.state).toBe('STOPPED');
    expect(store.listTokenActions({ agentId: 'r1' })[0]).toMatchObject({ kind: 'budget', by: 'owner', detail: { from: null, to: { usd: 25, atLimit: 'pause' } } });

    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.machine).toBeDefined();
    expect(g.agents.find((a: { id: string }) => a.id === 'r1')).toMatchObject({ spent: 30, budget: { usd: 25 } });
    expect(g.agents.find((a: { id: string }) => a.id === 'rops')).toMatchObject({ manager: true });
    expect(g.agents.some((a: { id: string }) => a.id === 'x1')).toBe(false);
    const theirs = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OTHER) })).json();
    expect(theirs.machine).toBeUndefined();
    expect((await f.inject({ method: 'PUT', url: '/v1/budgets/machine', headers: as(OTHER), payload: { usd: 10 } })).statusCode).toBe(403);

    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; budget?: { line?: string; paused?: unknown } }>;
    expect(list.find((a) => a.id === 'r1')!.budget!.line).toMatch(/^Paused: it used its \$25 budget for /);

    r = await f.inject({ method: 'POST', url: '/v1/agents/r1/start', headers: as(OWNER) });
    expect(r.statusCode).toBe(200);
    expect(store.getAgent('r1')!.state).toBe('RUNNING');
    const month = monthKey(Date.now(), machineTz());
    expect(store.getBudgetPause('r1', month)!.resumedBy).toBe('owner');

    r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: null } });
    expect(r.json()).toMatchObject({ budget: null, message: '"Garden Notes" has no budget now.' });
    expect(store.getBudget('r1')).toBeUndefined();
  });

  // HB-2206: a page sends only what was changed in its row (web/app/spend.js `saveBudget`).
  it('what happens at the limit, changed alone, leaves an agent given a bigger budget meanwhile running; with no budget it is refused', async () => {
    midMonthClock();
    const { f, store } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    store.setCostDays('r1', new Map([[`${monthKey(Date.now(), machineTz())}-10`, 60]]));
    const put = async (url: string, payload: object) => { const r = await f.inject({ method: 'PUT', url, headers: as(OWNER), payload }); return { status: r.statusCode, ...r.json() }; };
    for (const [url, key, name] of [['/v1/agents/r1/budget', 'r1', '"Garden Notes"'], ['/v1/budgets/machine', MACHINE, 'This Hatchabot']] as const) {
      const none = { status: 409, error: `${name} has no monthly budget now. To set one, give an amount.`, code: 'no-budget' };
      expect(await put(url, { atLimit: 'pause' })).toEqual(none);
      expect(store.getBudget(key)).toBeUndefined();
      expect((await put(url, {})).status).toBe(400);
      await put(url, { usd: 50 });
      await put(url, { usd: 100 }); // raised on the phone, past the $60 spent
      const r = await put(url, { atLimit: 'pause' }); // the laptop, whose row still shows $50
      expect(r.message).toContain(`${name}'s budget: $100 a month, pausing at the limit. Spent so far this month: $60.00 (60%).`);
      expect(store.getBudget(key)).toMatchObject({ usd: 100, atLimit: 'pause' });
      expect(store.getAgent('r1')!.state).toBe('RUNNING');
      await put(url, { usd: null });
      expect(await put(url, { atLimit: 'warn' })).toEqual(none); // removed meanwhile: not brought back
    }
    await f.close();
  });

  it("a pause from a month that is over, still owed its start, is on its tile, and Start ends it (HB-1011)", async () => {
    midMonthClock();
    const { f, store, provider } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const month = monthKey(Date.now(), machineTz()), last = prevMonth(month);
    const at = new Date(Date.parse(`${last}-20T12:00:00Z`)).toISOString();
    await provider.stop(store.getAgent('r1')!.runtimeRef!);
    store.setAgentState('r1', 'STOPPED');
    store.setBudget('r1', OWNER, 25, 'pause', at);
    store.addBudgetPause('r1', last, 'r1', at);
    const tileOf = async () => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; budget?: { line?: string; paused?: { ended?: { month: string } } }; budgetPaused?: { line?: string; ended?: unknown } }>).find((a) => a.id === 'r1')!;
    let r1 = await tileOf();
    expect(r1.budget!.paused!.ended!.month).toBe(last);
    expect(r1.budget!.line).toMatch(/^Its budget's pause ended on [A-Z][a-z]+ 1, but it could not be started yet: Hatchabot tries again each pass, or start it now\. It used \$0\.00 in [A-Z][a-z]+$/);
    // The machine's budget, the same.
    store.setBudget('r1', OWNER, null, 'pause', at);
    store.resumeBudgetPause('r1', last, at, 'gone');
    store.addBudgetPause('r1', prevMonth(last), MACHINE, at);
    store.addBudgetPause('r1', last, MACHINE, at);
    r1 = await tileOf();
    expect(r1.budgetPaused).toMatchObject({ ended: { month: last } });
    expect(r1.budgetPaused!.line).toMatch(/^Its pause for this Hatchabot's budget ended on [A-Z][a-z]+ 1, but it could not be started yet/);
    // Start ends every pause it was owed a start for, not only this month's.
    const s = await f.inject({ method: 'POST', url: '/v1/agents/r1/start', headers: as(OWNER) });
    expect(s.statusCode).toBe(200);
    expect(store.openBudgetPauses('r1')).toEqual([]);
    expect(store.getBudgetPause('r1', last)!.resumedBy).toBe('owner');
    expect((await tileOf()).budgetPaused).toBeUndefined();
    await f.close();
  });

  it("an ended pause of its own budget, still owed its start, is on its tile after the budget is removed (HB-1316)", async () => {
    midMonthClock();
    const { f, store, provider } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const last = prevMonth(monthKey(Date.now(), machineTz()));
    const at = new Date(Date.parse(`${last}-20T12:00:00Z`)).toISOString();
    await provider.stop(store.getAgent('r1')!.runtimeRef!);
    store.setAgentState('r1', 'STOPPED');
    store.addBudgetPause('r1', last, 'r1', at);
    expect(store.getBudget('r1')).toBeUndefined();
    const tile = ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; budget?: unknown; budgetPaused?: { scope: string; line?: string; ended?: { month: string } } }>).find((a) => a.id === 'r1')!;
    // Was: nothing, though each pass still tries to start it.
    expect(tile.budget).toBeUndefined();
    expect(tile.budgetPaused).toMatchObject({ scope: 'agent', at, ended: { month: last } });
    expect(tile.budgetPaused!.line).toMatch(/^Its budget's pause ended on [A-Z][a-z]+ 1, but it could not be started yet: Hatchabot tries again each pass, or start it now\. It used \$0\.00 in [A-Z][a-z]+$/);
    // A member's own tile only.
    expect(((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OTHER) })).json() as Array<{ id: string }>).some((a) => a.id === 'r1')).toBe(false);
    await f.close();
  });

  it("this month's pause of its own budget, the budget removed and the start it was owed failed, is on its tile too (HB-1316)", async () => {
    midMonthClock();
    const { f, store, provider } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const month = monthKey(Date.now(), machineTz());
    const at = new Date(Date.now() - 2 * HOUR).toISOString();
    await provider.stop(store.getAgent('r1')!.runtimeRef!);
    store.setAgentState('r1', 'STOPPED');
    store.addBudgetPause('r1', month, 'r1', at);
    expect(store.getBudget('r1')).toBeUndefined();
    const tileOf = async () => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; budgetPaused?: { scope: string; line?: string; ended?: { month: string; removed?: boolean; on?: string } } }>).find((a) => a.id === 'r1')!;
    const tile = await tileOf();
    // Was: no reason given, though each pass still tries to start it.
    expect(tile.budgetPaused).toMatchObject({ scope: 'agent', at, ended: { month, removed: true } });
    expect(tile.budgetPaused!.ended!.on).toBeUndefined();
    expect(tile.budgetPaused!.line).toMatch(/^Its budget was removed, which ended its pause, but it could not be started yet: Hatchabot tries again each pass, or start it now\. It used \$0\.00 in [A-Z][a-z]+$/);
    // Stopped by hand when the budget came: the pass starts nothing, and nothing is said.
    store.resumeBudgetPause('r1', month, at, 'owner');
    store.addBudgetPause('r1', month, 'r1', at, undefined, { alreadyStopped: true });
    expect(store.openBudgetPauses('r1')).toMatchObject([{ month, alreadyStopped: true }]);
    expect((await tileOf()).budgetPaused).toBeUndefined();
    await f.close();
  });

  it("this Hatchabot's budget raised this month, or its cheaper model of a month that is over not undone yet: the agent's tile says so (HB-1496)", async () => {
    midMonthClock();
    const { f, store, provider } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const month = monthKey(Date.now(), machineTz()), last = prevMonth(month);
    const at = new Date(Date.now() - 2 * HOUR).toISOString();
    await provider.stop(store.getAgent('r1')!.runtimeRef!);
    store.setAgentState('r1', 'STOPPED');
    store.setBudget(MACHINE, OWNER, 50, 'pause', at);
    store.addBudgetPause('r1', month, MACHINE, at);
    const tileOf = async () => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string;
      budgetPaused?: { line?: string; ended?: { raised?: boolean } }; budgetCheaper?: { to: string; until?: string; line?: string; ended?: { month: string } } }>).find((a) => a.id === 'r1')!;
    // Nothing spent, so the machine's $50 no longer pauses it: was "paused by this Hatchabot's monthly budget".
    let r1 = await tileOf();
    expect(r1.budgetPaused!.ended).toMatchObject({ month, raised: true });
    expect(r1.budgetPaused!.line).toMatch(/^This Hatchabot's budget was raised, which ended its pause, but it could not be started yet/);
    // Its cheaper model from last month, its own model not back yet.
    store.resumeBudgetPause('r1', month, at, 'owner');
    store.setAgentState('r1', 'RUNNING');
    store.setAgentModel('r1', 'claude-haiku-4-5');
    store.addBudgetPause('r1', last, MACHINE, at, { fromModel: null, toModel: 'claude-haiku-4-5' });
    r1 = await tileOf();
    // Was: nothing, the switch being last month's.
    expect(r1.budgetCheaper).toMatchObject({ to: 'claude-haiku-4-5', ended: { month: last } });
    expect(r1.budgetCheaper!.until).toBeUndefined();
    expect(r1.budgetCheaper!.line).toMatch(/^This Hatchabot's budget's cheaper model ended on [A-Z][a-z]+ 1, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now$/);
    await f.close();
  });

  it("an ended machine-budget pause tells the machine's spend to its owner only; a member's tile has their agent's own (HB-1011)", async () => {
    midMonthClock();
    const { f, store, provider } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const last = prevMonth(monthKey(Date.now(), machineTz()));
    const at = new Date(Date.parse(`${last}-20T12:00:00Z`)).toISOString();
    store.setBudget(MACHINE, OWNER, 80, 'pause', at);
    for (const [id, usd] of [['r1', 12.5], ['x1', 75]] as const) {
      await provider.stop(store.getAgent(id)!.runtimeRef!);
      store.setAgentState(id, 'STOPPED');
      store.setCostDays(id, new Map([[`${last}-10`, usd]]));
      store.addBudgetPause(id, last, MACHINE, at);
    }
    const tile = async (who: string, id: string) => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(who) })).json() as Array<{ id: string; budgetPaused?: { line?: string; ended?: { spent: number } } }>).find((a) => a.id === id)!.budgetPaused!;
    // The member: GET /v1/budgets gives them no machine figure, and neither does their tile.
    expect((await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OTHER) })).json().machine).toBeUndefined();
    const member = await tile(OTHER, 'x1');
    expect(JSON.stringify(member)).not.toContain('87.5');
    expect(member.ended).toEqual({ month: last, spent: 75, on: expect.stringMatching(/^[A-Z][a-z]+ 1$/) });
    expect(member.line).toMatch(/^Its pause for this Hatchabot's budget ended on [A-Z][a-z]+ 1, but it could not be started yet: Hatchabot tries again each pass, or start it now\. It used \$75\.00 in [A-Z][a-z]+$/);
    // Its owner sees the whole machine's.
    const owner = await tile(OWNER, 'r1');
    expect(owner.ended).toMatchObject({ spent: 87.5, machine: true });
    expect(owner.line).toMatch(/This Hatchabot used \$87\.50 in [A-Z][a-z]+$/);
    await f.close();
  });

  it("the machine's line on the Hatchabot agent's tile names an agent with most of the month, another account's with that account, and the lever (HB-2025, test D4)", async () => {
    midMonthClock();
    const { f, store } = await app();
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const month = monthKey(Date.now(), machineTz()), name = monthName(month);
    store.insertLocalAccount({ id: OTHER, username: 'second', displayName: 'Second Account', pwHash: 'unused', pwSalt: 'unused', hostOwner: false, disabled: false, createdAt: 'now' });
    // Set straight in the store: no pass runs, so nothing is paused under the line read here.
    store.setBudget(MACHINE, OWNER, 50, 'pause', new Date().toISOString());
    store.setCostDays('r1', new Map([[`${month}-10`, 12.5]]));
    store.setCostDays('x1', new Map([[`${month}-10`, 960]]));
    const manager = async (who: string) => ((await f.inject({ method: 'GET', url: '/v1/agents', headers: as(who) })).json() as Array<{ id: string; machineBudget?: { line?: string; mostly?: unknown } }>).find((a) => a.id === 'rops');
    const tile = (await manager(OWNER))!.machineBudget!;
    // No id: it carries what the line says.
    expect(tile.mostly).toEqual({ name: 'Theirs', spent: 960, owner: { name: 'Second Account' } });
    expect(tile.line).toMatch(new RegExp(`^Over its \\$50 budget for ${name}: \\$973 so far(, on pace for \\$[0-9,]+)?\\. `
      + 'Most of it \\(\\$960\\) is one agent\'s: "Theirs" \\(owned by Second Account\\), whose usage is read from its own container\\. '
      + `If that looks wrong, set this budget to warn \\(and back to pause on ${monthName(nextMonth(month))} 1\\) or raise it, and ask Second Account to look at it on their Usage page and in its Activity, or to stop it$`));
    // GET /v1/budgets gives the machine's owner the same; a member gets no machine figure, as before.
    expect((await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json().machine.budget.mostly).toEqual({ name: 'Theirs', spent: 960, owner: { name: 'Second Account' } });
    expect((await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OTHER) })).json().machine).toBeUndefined();
    // Under the budget, or spread, nobody is named; the reader's own agent is theirs to look at.
    store.setCostDays('x1', new Map([[`${month}-10`, 30]]));
    expect((await manager(OWNER))!.machineBudget!.mostly).toBeUndefined();
    store.setCostDays('x1', new Map([[`${month}-10`, 12]]));
    store.setCostDays('r1', new Map([[`${month}-10`, 40]]));
    const spread = (await manager(OWNER))!.machineBudget!;
    expect(spread.mostly).toEqual({ name: 'Garden Notes', spent: 40 });
    expect(spread.line).toMatch(/"Garden Notes", whose usage is read from its own container\. If that looks wrong, set this budget to warn \(and back to pause on [A-Z][a-z]+ 1\) or raise it, and look at it on the Usage page and in its Activity$/);
    store.setCostDays('x1', new Map([[`${month}-10`, 40]]));
    expect((await manager(OWNER))!.machineBudget!.mostly).toBeUndefined();
    expect((await manager(OWNER))!.machineBudget!.line).toMatch(/^Over its \$50 budget for [A-Z][a-z]+: \$80\.00 so far(, on pace for \$[0-9.,]+)?$/);
    // A cheaper-model budget: the line says to set that back.
    store.setCostDays('x1', new Map([[`${month}-10`, 960]]));
    store.setBudget(MACHINE, OWNER, 50, 'cheaper', new Date().toISOString());
    expect((await manager(OWNER))!.machineBudget!.line).toContain(`If that looks wrong, set this budget to warn (and back to "cheaper model" on ${monthName(nextMonth(month))} 1) or raise it, and ask Second Account`);
    // A budget that only warns has no lever to name.
    store.setBudget(MACHINE, OWNER, 50, 'warn', new Date().toISOString());
    expect((await manager(OWNER))!.machineBudget!.line).toMatch(/Most of it \(\$960\) is one agent's: "Theirs" \(owned by Second Account\), whose usage is read from its own container\. If that looks wrong, ask Second Account to look at it on their Usage page and in its Activity, or to stop it$/);
    await f.close();
  });

  it('a cheaper model the runtime refused is not a switch: the record goes back, and the next pass tries again (review, 2026-10-22)', async () => {
    const { f, store, provider } = await app();
    const now = Date.now();
    store.setModelProfile('r1', { since: now - 30 * DAY, models: opus(now, 30), promptErrors: 0, crons: 0, firstCall: now - 60 * DAY, hourly: true } as StoredProfile, iso(now));
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    recordCostDays(store, machineTz(), now);
    const month = monthKey(now, machineTz());
    provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'gateway restarting' });
    let r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 25, atLimit: 'cheaper' } });
    expect(r.statusCode).toBe(200);
    expect(store.getAgent('r1')!.model ?? null).toBeNull();
    expect(store.getBudgetPause('r1', month)).toBeUndefined();
    expect(r.json().budget.downgraded).toBeUndefined();
    provider.execResponses.delete('models set');
    r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 25, atLimit: 'cheaper' } });
    expect(store.getAgent('r1')!.model).toBe('claude-haiku-4-5');
    expect(store.getBudgetPause('r1', month)).toMatchObject({ kind: 'cheaper', fromModel: null, toModel: 'claude-haiku-4-5' });
  });

  it('the chat: get_budgets reads, set_budget is a card the owner confirms', () => {
    const get = REST_BY_NAME.get('get_budgets')!;
    const set = REST_BY_NAME.get('set_budget')!;
    expect(get.tier).toBe('read');
    expect(set).toMatchObject({ tier: 'mutate', risk: 'disruptive' });
    expect(COVERAGE['PUT /v1/agents/:id/budget']).toBe('set_budget');
    expect(COVERAGE['PUT /v1/budgets/machine']).toMatch(/^app: fleet-wide/);
    const agent = { id: 'r1', name: 'Garden Notes' } as Agent;
    expect(set.call({ agent, input: { usd: 30, at_limit: 'pause' } } as never)).toEqual({ method: 'PUT', path: '/v1/agents/r1/budget', body: { usd: 30, atLimit: 'pause' } });
    expect(set.call({ agent, input: { usd: 0 } } as never)).toMatchObject({ body: { usd: null } });
    expect(() => set.call({ agent, input: { usd: 0.2 } } as never)).toThrow(/from 1/);
    expect(set.card!({ agent, input: { usd: 30, at_limit: 'pause' } } as never)).toContain('at 100% it pauses until the 1st');
    expect(OPS_AGENTS_MD).toContain('8. BUDGETS. get_budgets');
    expect(OPS_AGENTS_MD).not.toContain('does not enforce a budget');
    expect(OPS_MODEL_REVIEW_MESSAGE).toContain('get_budgets');
    expect(OPS_MODEL_REVIEW_MESSAGE).toContain('set_budget');
  });
});

// ---------------------------------------------------------------------------
// v2.124.0: a cheaper model at the limit, a paused agent's reply, a default for new agents
// ---------------------------------------------------------------------------

describe('"cheaper model" at the limit', () => {
  const cheapWorld = () => {
    const w = world();
    const switches: Array<[string, string | null]> = [];
    w.deps.downgrade = async (a) => { const from = a.model ?? null; w.store.setAgentModel(a.id, 'claude-haiku-4-5'); switches.push([a.id, 'claude-haiku-4-5']); return { from, to: 'claude-haiku-4-5' }; };
    w.deps.restoreModel = async (a, pin) => { w.store.setAgentModel(a.id, pin); switches.push([a.id, pin]); return true; };
    return { ...w, switches };
  };

  it('moves it at 100%, says so once, and the line says until when', async () => {
    const { store, agent, deps, told, switches } = cheapWorld();
    agent('k1', 'Recipe Box', { model: 'claude-opus-4-8' });
    store.setBudget('k1', OWNER, 20, 'cheaper', iso(NOW));
    store.setModelProfile('k1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    const r = await runBudgets(deps, NOW);
    expect(r.downgraded).toEqual(['k1']);
    expect(store.getAgent('k1')!.model).toBe('claude-haiku-4-5');
    expect(store.getAgent('k1')!.state).toBe('RUNNING'); // it keeps answering
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('"Recipe Box" has used its $20 budget for October ($25.00): it now runs on claude-haiku-4-5 until November 1.');
    const v = budgetView(store, store.getBudget('k1')!, 25, NOW, 'UTC', 'k1');
    expect(v.downgraded).toMatchObject({ to: 'claude-haiku-4-5' });
    expect(budgetLine(v, 'it')).toBe('Over its $20 budget for October ($25.00): on claude-haiku-4-5 until November 1 — raise the budget to switch back now');
    await runBudgets(deps, NOW + 10 * MIN);
    expect(switches).toHaveLength(1);
    expect(told).toHaveLength(1);
  });

  it('a raised budget, or a new month, puts its own model back; a model changed by hand is left alone', async () => {
    const { store, agent, deps, switches } = cheapWorld();
    agent('k2', 'Garden Notes', { model: 'claude-opus-4-8' });
    agent('k3', 'Tide Tables');
    for (const id of ['k2', 'k3']) { store.setBudget(id, OWNER, 20, 'cheaper', iso(NOW)); store.setModelProfile(id, profile(NOW, opus(NOW - DAY, 25)), iso(NOW)); }
    await runBudgets(deps, NOW);
    store.setBudget('k2', OWNER, 40, 'cheaper', iso(NOW));
    store.setAgentModel('k3', 'claude-sonnet-5'); // the owner chose a model themselves
    const r = await runBudgets(deps, NOW + MIN, { record: false });
    expect(r.resumed).toEqual(['k2']);
    expect(store.getAgent('k2')!.model).toBe('claude-opus-4-8');
    expect(store.getBudgetPause('k3', '2026-10')!.resumedBy).toBe('owner');
    expect(store.getAgent('k3')!.model).toBe('claude-sonnet-5');
    await runBudgets(deps, NOW + 2 * MIN, { record: false });
    expect(store.getAgent('k3')!.model).toBe('claude-sonnet-5'); // left alone until the 1st
    // k2 over again: moved again; then November puts its model (no pin: null) back.
    store.setBudget('k2', OWNER, 20, 'cheaper', iso(NOW));
    await runBudgets(deps, NOW + 3 * MIN, { record: false });
    expect(store.getAgent('k2')!.model).toBe('claude-haiku-4-5');
    await runBudgets(deps, Date.parse('2026-11-01T00:05:00Z'), { record: false });
    expect(store.getAgent('k2')!.model).toBe('claude-opus-4-8');
    expect(switches.at(-1)).toEqual(['k2', 'claude-opus-4-8']);
  });

  it('stopped and started, or archived, while on the cheaper model: its own model still comes back (audit, 2026-10-20)', async () => {
    const { store, agent, deps } = cheapWorld();
    agent('k6', 'Book Club', { model: 'claude-opus-4-8' });
    agent('k7', 'Moving Day', { model: 'claude-opus-4-8' });
    for (const id of ['k6', 'k7']) { store.setBudget(id, OWNER, 20, 'cheaper', iso(NOW)); store.setModelProfile(id, profile(NOW, opus(NOW - DAY, 25)), iso(NOW)); }
    await runBudgets(deps, NOW);
    expect(store.getAgent('k7')!.model).toBe('claude-haiku-4-5');
    store.setAgentState('k7', 'ARCHIVED');
    const logged: Array<{ event: string; detail: Record<string, unknown> }> = [];
    deps.log = (event, detail) => { logged.push({ event, detail }); };
    await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(store.getAgent('k7')!.model).toBe('claude-opus-4-8');
    expect(store.getBudgetPause('k7', '2026-10')).toMatchObject({ resumedBy: 'gone' });
    // Its timeline says why: archived, not "its budget was raised" (regression audit, 2026-10-22).
    const restored = logged.find((l) => l.event === 'budget.model_restored' && l.detail.agentId === 'k7')!;
    expect(eventLabel(restored.event, restored.detail)).toBe('back on its own model: it was archived');
    // k6 stays on the cheaper model through the month, then gets its own back.
    await runBudgets(deps, Date.parse('2026-11-01T00:05:00Z'), { record: false });
    expect(store.getAgent('k6')!.model).toBe('claude-opus-4-8');
  });

  it('Start leaves a budget\'s cheaper model in place, to come back on the 1st (audit, 2026-10-20)', async () => {
    midMonthClock();
    const { f, store } = await app();
    const month = monthKey(Date.now(), (await import('../src/orchestrator/usage/budgets.js')).machineTz());
    store.setAgentModel('r1', 'claude-haiku-4-5');
    store.addBudgetPause('r1', month, 'r1', iso(Date.now()), { fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
    store.setAgentState('r1', 'STOPPED');
    const r = await f.inject({ method: 'POST', url: '/v1/agents/r1/start', headers: as(OWNER) });
    expect(r.statusCode).toBe(200);
    expect(store.getBudgetPause('r1', month)).toMatchObject({ kind: 'cheaper', fromModel: 'claude-opus-4-8' });
    expect(store.getBudgetPause('r1', month)!.resumedAt).toBeUndefined();
  });

  it('nothing cheaper on its source: it says so and changes nothing', async () => {
    const { store, agent, deps, told } = world();
    deps.downgrade = async () => undefined;
    agent('k4', 'Lab Notes');
    store.setBudget('k4', OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('k4', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(told[0]!.text).toContain('its source offers nothing cheaper it can run, so it keeps working as it is');
  });

  it('a budget\'s switch is not Right-size\'s: no verdict, no switch-back card, not in the savings', () => {
    const { store, agent } = world();
    agent('k5', 'Errands', { model: 'claude-haiku-4-5' });
    store.setModelProfile('k5', profile(NOW, { 'claude-haiku-4-5': model({ [NOW - 9 * DAY]: { input: 1e6, turns: 50 } }) }), iso(NOW));
    recordChange(store, { agentId: 'k5', from: 'claude-opus-4-8', to: 'claude-haiku-4-5', by: 'hatchabot', via: 'budget', source: 'budget', at: iso(NOW - 10 * DAY) }, NOW);
    expect(evaluateModelChanges(store, NOW)).toEqual([]);
    expect(store.listModelChanges({ agentId: 'k5' })[0]!.outcome).toBe('pending');
    expect(rightSizeSavings(store, OWNER, NOW).savingUSD).toBe(0);
  });
});

describe('a paused agent answers on Telegram, once a chat', () => {
  const fakeTelegram = (updates: unknown[]) => {
    const sent: Array<{ chat_id: number; text: string }> = [];
    const f = (async (url: string, init?: { body?: string }) => {
      if (url.includes('/getUpdates')) return new Response(JSON.stringify({ ok: true, result: updates }));
      if (url.includes('/sendMessage')) { sent.push(JSON.parse(init!.body!)); return new Response(JSON.stringify({ ok: true })); }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    return { f, sent };
  };
  const paused = async () => {
    const { store, agent, deps } = world();
    agent('t1', 'Trip Planner');
    store.insertChannel({ id: 'ch1', agentId: 't1', kind: 'telegram', accountId: 'trip_test_bot', secretRef: 'bot/t1', deepLink: 'https://t.me/trip_test_bot', createdAt: 'now' } as never);
    store.setBudget('t1', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('t1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('t1')!.state).toBe('STOPPED');
    return store;
  };
  const msg = (id: number, chat: number, at: number, type = 'private', bot = false) => ({ update_id: id, message: { date: Math.floor(at / 1000), chat: { id: chat, type }, from: { is_bot: bot } } });

  it('an agent its owner stopped by hand: the bot does not promise it back on the 1st', async () => {
    const store = await paused();
    store.disownBudgetPause('t1');
    const later = NOW + 5 * MIN;
    const { f, sent } = fakeTelegram([msg(11, 4242, later)]);
    expect(await pausedReplySweep({ store, secretOf: async () => 'token-x', fetchImpl: f }, later + 2 * MIN)).toBe(0);
    expect(sent).toEqual([]);
  });

  it('one reply per person, not to groups or bots or older messages; nothing confirmed', async () => {
    const store = await paused();
    const later = NOW + 5 * MIN;
    const { f, sent } = fakeTelegram([msg(10, 4242, NOW - DAY), msg(11, 4242, later), msg(12, 4242, later + MIN), msg(13, -100777, later, 'supergroup'), msg(14, 5151, later, 'private', true)]);
    const deps = { store, secretOf: async () => 'token-x', fetchImpl: f };
    expect(await pausedReplySweep(deps, later + 2 * MIN)).toBe(1);
    expect(sent).toEqual([{ chat_id: 4242, text: pausedReplyText('Trip Planner', 't1', '2026-10') }]);
    expect(sent[0]!.text).toBe('⏸ Trip Planner is paused: it has used its budget for October. It is back on November 1, or sooner if its owner raises the budget. Messages sent while it is paused may not reach it.');
    expect(await pausedReplySweep(deps, later + 3 * MIN)).toBe(0); // the same messages: answered already
  });

  it('100 messages waiting: Telegram shows no more without taking them from the agent, so it says so once (HB-0576)', async () => {
    const store = await paused();
    const later = NOW + 5 * MIN;
    const queue = [...Array.from({ length: 100 }, (_, i) => msg(100 + i, 4242, later)), msg(200, 5151, later)];
    const sent: Array<{ chat_id: number }> = [];
    const urls: string[] = [];
    const f = (async (url: string, init?: { body?: string }) => {
      urls.push(url);
      if (url.includes('/getUpdates')) return new Response(JSON.stringify({ ok: true, result: queue.slice(0, 100) }));
      sent.push(JSON.parse(init!.body!));
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const logged: Array<{ event: string; detail: Record<string, unknown> }> = [];
    const deps = { store, secretOf: async () => 'token-x', fetchImpl: f, log: (event: string, detail: Record<string, unknown>) => { logged.push({ event, detail }); } };
    expect(await pausedReplySweep(deps, later + MIN)).toBe(1);
    expect(await pausedReplySweep(deps, later + HOUR)).toBe(0);
    expect(sent.map((m) => m.chat_id)).toEqual([4242]);
    // Nothing confirmed: no offset, so the agent still gets all of them when it is back.
    expect(urls.filter((u) => u.includes('/getUpdates')).every((u) => !u.includes('offset'))).toBe(true);
    const full = logged.filter((l) => l.event === 'budget.paused_reply_queue_full');
    expect(full).toEqual([{ event: 'budget.paused_reply_queue_full', detail: { agentId: 't1', waiting: 100 } }]);
    expect(eventLabel(full[0]!.event, full[0]!.detail)).toContain('gets no paused reply until it is back');
    // Kept on the pause row, beside the chats answered: a restart does not say it again.
    expect(store.getBudgetPause('t1', '2026-10')!.replies).toMatchObject({ [QUEUE_FULL_TOLD]: { u: 100 }, '4242': { u: 199 } });
    vi.resetModules();
    const restarted = await import('../src/orchestrator/usage/budgets.js');
    await restarted.pausedReplySweep(deps, later + 2 * HOUR);
    expect(logged.filter((l) => l.event === 'budget.paused_reply_queue_full')).toHaveLength(1);
    // Paused again later in the month: that pause says it once more.
    const pause = store.getBudgetPause('t1', '2026-10')!;
    store.addBudgetPause('t1', '2026-10', pause.scope, iso(later + 3 * HOUR));
    await restarted.pausedReplySweep(deps, later + 4 * HOUR);
    await restarted.pausedReplySweep(deps, later + 5 * HOUR);
    expect(logged.filter((l) => l.event === 'budget.paused_reply_queue_full')).toHaveLength(2);
  });

  it('writes again: quiet for 12 hours, then one more reply', async () => {
    const store = await paused();
    const t = NOW + 5 * MIN;
    const tg1 = fakeTelegram([msg(20, 4242, t)]);
    await pausedReplySweep({ store, secretOf: async () => 'token-x', fetchImpl: tg1.f }, t + MIN);
    const tg2 = fakeTelegram([msg(20, 4242, t), msg(21, 4242, t + HOUR)]);
    expect(await pausedReplySweep({ store, secretOf: async () => 'token-x', fetchImpl: tg2.f }, t + HOUR + MIN)).toBe(0);
    const tg3 = fakeTelegram([msg(20, 4242, t), msg(21, 4242, t + HOUR), msg(22, 4242, t + REPLY_EVERY_MS + 2 * HOUR)]);
    expect(await pausedReplySweep({ store, secretOf: async () => 'token-x', fetchImpl: tg3.f }, t + REPLY_EVERY_MS + 2 * HOUR + MIN)).toBe(1);
  });
});

describe('a monthly budget for new agents', () => {
  it('"50", "50 pause", "50 cheaper", or off', () => {
    expect(parseNewAgentBudget('50')).toEqual({ usd: 50, atLimit: 'warn' });
    expect(parseNewAgentBudget('$75 pause')).toEqual({ usd: 75, atLimit: 'pause' });
    expect(parseNewAgentBudget('20 cheaper')).toEqual({ usd: 20, atLimit: 'cheaper' });
    expect(parseNewAgentBudget('0.5')).toBeUndefined();
    expect(parseNewAgentBudget('lots')).toBeUndefined();
    const spec = MACHINE_DEFAULTS.find((d) => d.key === 'newBudget')!;
    expect(spec.env).toBe('HATCHABOT_NEW_AGENT_BUDGET');
    expect(spec.check('50 Pause')).toEqual({ ok: true, value: '50 pause' });
    expect(spec.check('off')).toEqual({ ok: true, value: '' });
    expect(spec.check('free')).toMatchObject({ ok: false });
  });

  it('the largest amount Settings names is one it takes', () => {
    const spec = MACHINE_DEFAULTS.find((d) => d.key === 'newBudget')!;
    expect(spec.check('100001 pause')).toMatchObject({ ok: false, error: expect.stringContaining('from 1 to 100000,') });
    expect(spec.check('100000 pause')).toEqual({ ok: true, value: '100000 pause' });
    expect(parseNewAgentBudget('100000 pause')).toEqual({ usd: 100_000, atLimit: 'pause' });
    expect(MACHINE_DEFAULTS.find((d) => d.key === 'newAlertEvery')!.check('100000')).toMatchObject({ ok: true });
  });

  it('a new agent starts with it; none without it', () => {
    const { store } = world();
    const prev = process.env.HATCHABOT_NEW_AGENT_BUDGET;
    try {
      process.env.HATCHABOT_NEW_AGENT_BUDGET = '40 cheaper';
      const a = createAgentRecord(store, { ownerId: OWNER, name: 'Fresh One', aiProfileId: 'key', hostId: 'h1' });
      expect(store.getBudget(a.id)).toMatchObject({ usd: 40, atLimit: 'cheaper', setBy: 'default' });
      delete process.env.HATCHABOT_NEW_AGENT_BUDGET;
      const b = createAgentRecord(store, { ownerId: OWNER, name: 'Fresh Two', aiProfileId: 'key', hostId: 'h1' });
      expect(store.getBudget(b.id)).toBeUndefined();
    } finally { if (prev === undefined) delete process.env.HATCHABOT_NEW_AGENT_BUDGET; else process.env.HATCHABOT_NEW_AGENT_BUDGET = prev; }
  });

  it('the manager\'s can only warn (route)', async () => {
    const { f } = await app();
    const r = await f.inject({ method: 'PUT', url: '/v1/agents/rops/budget', headers: as(OWNER), payload: { usd: 50, atLimit: 'cheaper' } });
    expect(r.statusCode).toBe(400);
    const ok = await f.inject({ method: 'PUT', url: '/v1/agents/r1/budget', headers: as(OWNER), payload: { usd: 50, atLimit: 'cheaper' } });
    expect(ok.json().budget).toMatchObject({ atLimit: 'cheaper' });
    expect(ok.json().message).toContain('moving to a cheaper model at the limit');
  });
});

describe('"tell me every $X"', () => {
  it('counts from when it is set, tells each new multiple, at most once an hour, and starts again each month', async () => {
    const { store, agent, deps, told } = world();
    agent('s1', 'Stock Watcher');
    const spendAt = (usd: number, at: number) => { store.setModelProfile('s1', profile(at, opus(at - HOUR, usd)), iso(at)); };
    spendAt(250, NOW);
    await runBudgets(deps, NOW);
    store.setSpendAlert('s1', OWNER, 100, iso(NOW));
    primeSpendAlert(store, 's1', 100, 250, NOW, 'UTC'); // what the app does when it is set
    await runBudgets(deps, NOW + MIN);
    expect(told).toEqual([]); // $100 and $200 were passed before: not told
    spendAt(320, NOW + 2 * MIN);
    await runBudgets(deps, NOW + 2 * MIN);
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toMatch(/^💵 Hatchabot: "Stock Watcher" has spent \$320 in October — you hear every \$100\./);
    spendAt(430, NOW + 20 * MIN);
    await runBudgets(deps, NOW + 20 * MIN);
    expect(told).toHaveLength(1); // within the hour: held
    spendAt(520, NOW + 70 * MIN);
    await runBudgets(deps, NOW + 70 * MIN);
    expect(told).toHaveLength(2); // $400 and $500 in one message, the latest total
    expect(told[1]!.text).toContain('has spent $520 in October');
    const v = stepView(store.getSpendAlert('s1')!, 520, NOW + 70 * MIN, 'UTC');
    expect(v).toMatchObject({ every: 100, passed: 5, next: 600 });
    expect(stepLine(v)).toBe('Spent $520 in October — you hear every $100 (next at $600)');
    // November: from nothing; its first $100 is told.
    const nov = Date.parse('2026-11-02T12:00:00Z');
    store.setModelProfile('s1', profile(nov, opus(nov - HOUR, 130)), iso(nov));
    await runBudgets(deps, nov);
    expect(told).toHaveLength(3);
    expect(told[2]!.text).toContain('has spent $130 in November');
    expect(STEP_TELL_EVERY_MS).toBe(3_600_000);
  });

  it('for the whole machine: every agent\'s spend, told on the manager\'s chat', async () => {
    const { store, agent, deps, told } = world();
    agent('ops', 'Hatchabot', { ops: true });
    agent('m1', 'Errands');
    agent('m2', 'Theirs', {}, OTHER);
    store.setModelProfile('m1', profile(NOW, opus(NOW - DAY, 60)), iso(NOW));
    store.setModelProfile('m2', profile(NOW, opus(NOW - DAY, 45)), iso(NOW));
    store.setSpendAlert(MACHINE, OWNER, 50, iso(NOW));
    await runBudgets(deps, NOW);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ owner: OWNER, via: 'Hatchabot' });
    expect(told[0]!.text).toContain('This Hatchabot (every agent) has spent $105 in October — you hear every $50.');
  });

  it('the routes: set from now, read on the list and in get_budgets; removed with null; the machine\'s is the machine owner\'s', async () => {
    const { f, store } = await app();
    const now = Date.now();
    store.setModelProfile('r1', { since: now - 30 * DAY, models: opus(now, 30), promptErrors: 0, crons: 0, firstCall: now - 60 * DAY, hourly: true } as StoredProfile, iso(now));
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    recordCostDays(store, machineTz(), now);
    expect((await f.inject({ method: 'PUT', url: '/v1/agents/r1/spend-alert', headers: as(OWNER), payload: { every: 0.5 } })).statusCode).toBe(400);
    const r = await f.inject({ method: 'PUT', url: '/v1/agents/r1/spend-alert', headers: as(OWNER), payload: { every: 10 } });
    expect(r.json()).toMatchObject({ alertEvery: { every: 10, passed: 3, next: 40 } });
    expect(r.json().message).toContain('you hear each time this month\'s spend passes another $10');
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; spendStep?: { line?: string } }>;
    expect(list.find((a) => a.id === 'r1')!.spendStep!.line).toMatch(/you hear every \$10 \(next at \$40\)$/);
    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.agents.find((a: { id: string }) => a.id === 'r1').alertEvery).toMatchObject({ every: 10 });
    expect((await f.inject({ method: 'PUT', url: '/v1/spend-alert/machine', headers: as(OTHER), payload: { every: 10 } })).statusCode).toBe(403);
    const m = await f.inject({ method: 'PUT', url: '/v1/spend-alert/machine', headers: as(OWNER), payload: { every: 100 } });
    expect(m.json().alertEvery).toMatchObject({ every: 100 });
    await f.inject({ method: 'PUT', url: '/v1/agents/r1/spend-alert', headers: as(OWNER), payload: { every: null } });
    expect(store.getSpendAlert('r1')).toBeUndefined();
  });

  it('the chat card, and the default for new agents', () => {
    const set = REST_BY_NAME.get('set_spend_alert')!;
    expect(set.tier).toBe('mutate');
    expect(COVERAGE['PUT /v1/agents/:id/spend-alert']).toBe('set_spend_alert');
    const agent = { id: 'r1', name: 'Garden Notes' } as Agent;
    expect(set.call({ agent, input: { every: 25 } } as never)).toEqual({ method: 'PUT', path: '/v1/agents/r1/spend-alert', body: { every: 25 } });
    expect(set.card!({ agent, input: { every: 25 } } as never)).toContain('at $25, $50, $75');
    const spec = MACHINE_DEFAULTS.find((d) => d.key === 'newAlertEvery')!;
    expect(spec.check('25')).toEqual({ ok: true, value: '25' });
    expect(spec.check('off')).toEqual({ ok: true, value: '' });
    const { store } = world();
    const prev = process.env.HATCHABOT_NEW_AGENT_ALERT_EVERY;
    try {
      process.env.HATCHABOT_NEW_AGENT_ALERT_EVERY = '25';
      const a = createAgentRecord(store, { ownerId: OWNER, name: 'Fresh Three', aiProfileId: 'key', hostId: 'h1' });
      expect(store.getSpendAlert(a.id)).toMatchObject({ stepUsd: 25, setBy: 'default' });
    } finally { if (prev === undefined) delete process.env.HATCHABOT_NEW_AGENT_ALERT_EVERY; else process.env.HATCHABOT_NEW_AGENT_ALERT_EVERY = prev; }
  });
});

describe('spike warnings can be cleared from Usage', () => {
  it('one, or all of the owner\'s; kept in the store, gone from the page; never another owner\'s', async () => {
    const { f, store } = await app();
    const base = Date.now();
    const t = (h: number) => new Date(base - h * HOUR).toISOString();
    store.addUsageAlert({ agentId: 'r1', ownerId: OWNER, at: t(30), tokens: 44e6, usual: 15e6, told: true });
    store.addUsageAlert({ agentId: 'rops', ownerId: OWNER, at: t(50), tokens: 74e6, usual: 25e6, told: true });
    store.addUsageAlert({ agentId: 'x1', ownerId: OTHER, at: t(20), tokens: 9e6, usual: 2e6, told: true });
    const shown = async (who: string) => ((await f.inject({ method: 'GET', url: '/v1/usage/periods?period=day', headers: as(who) })).json().alerts as Array<{ agentId: string }>).map((a) => a.agentId);
    expect(await shown(OWNER)).toEqual(['r1', 'rops']);
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload: { agentId: 'r1' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload: { agentId: 'r1', at: t(30) } })).json()).toEqual({ cleared: 1 });
    expect(await shown(OWNER)).toEqual(['rops']);
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload: { agentId: 'x1', at: t(20) } })).json()).toEqual({ cleared: 0 });
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload: {} })).json()).toEqual({ cleared: 1 });
    expect(await shown(OWNER)).toEqual([]);
    expect(await shown(OTHER)).toEqual(['x1']);
    expect(store.usageAlertsSince(t(100), { ownerId: OWNER, dismissed: true })).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Workflow audit 2026-10-10: several budgets at once, and what was not delivered
// ---------------------------------------------------------------------------

describe('budgets that act together, and messages that did not get through', () => {
  const cheapWorld = () => {
    const w = world();
    w.deps.downgrade = async (a) => { const from = a.model ?? null; w.store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from, to: 'claude-haiku-4-5' }; };
    w.deps.restoreModel = async (a, pin) => { w.store.setAgentModel(a.id, pin); return true; };
    return w;
  };

  it('a machine pause budget pauses an agent its own budget moved to a cheaper model (#101)', async () => {
    const { store, agent, deps } = cheapWorld();
    agent('ops', 'Hatchabot', { ops: true });
    agent('p1', 'Recipe Box', { model: 'claude-opus-4-8' });
    store.setBudget('p1', OWNER, 20, 'cheaper', iso(NOW));
    store.setModelProfile('p1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    expect((await runBudgets(deps, NOW)).downgraded).toEqual(['p1']);
    // The machine's hard limit is reached later the same month.
    store.setBudget(MACHINE, OWNER, 20, 'pause', iso(NOW));
    const r = await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(r.paused).toEqual(['p1']);
    expect(store.getAgent('p1')!.state).toBe('STOPPED');
    // Paused on its own model, so it starts on it; the pause is the machine's.
    expect(store.getAgent('p1')!.model).toBe('claude-opus-4-8');
    expect(store.getBudgetPause('p1', '2026-10')).toMatchObject({ kind: 'pause', scope: MACHINE });
    // The machine's budget raised: started again, and its own budget, still reached, moves it again.
    store.setBudget(MACHINE, OWNER, 500, 'pause', iso(NOW));
    const again = await runBudgets(deps, NOW + 20 * MIN, { record: false });
    expect(again).toMatchObject({ resumed: ['p1'], downgraded: ['p1'] });
    expect(store.getAgent('p1')!.state).toBe('RUNNING');
    expect(store.getAgent('p1')!.model).toBe('claude-haiku-4-5');
  });

  it('a pause whose model restore did not take waits for the next pass; the cheaper row keeps its own model (review R12)', async () => {
    const { store, agent, deps } = cheapWorld();
    agent('ops', 'Hatchabot', { ops: true });
    agent('p2', 'Recipe Box', { model: 'claude-opus-4-8' });
    store.setBudget('p2', OWNER, 20, 'cheaper', iso(NOW));
    store.setModelProfile('p2', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    expect((await runBudgets(deps, NOW)).downgraded).toEqual(['p2']);
    store.setBudget(MACHINE, OWNER, 20, 'pause', iso(NOW));
    let restores = 0;
    deps.restoreModel = async () => { restores++; return false; };
    const r = await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(restores).toBe(1);
    expect(r.paused).toEqual([]);
    expect(store.getAgent('p2')!.state).toBe('RUNNING');
    // The row that remembers its own model is still there, untouched.
    expect(store.getBudgetPause('p2', '2026-10')).toMatchObject({ kind: 'cheaper', fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
    // The restore takes on the next pass: paused on its own model, as #101 above.
    deps.restoreModel = async (a, pin) => { store.setAgentModel(a.id, pin); return true; };
    const again = await runBudgets(deps, NOW + 20 * MIN, { record: false });
    expect(again.paused).toEqual(['p2']);
    expect(store.getAgent('p2')!).toMatchObject({ state: 'STOPPED', model: 'claude-opus-4-8' });
    expect(store.getBudgetPause('p2', '2026-10')).toMatchObject({ kind: 'pause', scope: MACHINE });
  });

  it('a downgrade that failed is not "already on the cheapest model": the 100% message waits until it works (#185)', async () => {
    const { store, agent, deps, told } = world();
    let fail = true;
    deps.downgrade = async (a) => { if (fail) throw new Error('database is locked'); store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from: null, to: 'claude-haiku-4-5' }; };
    agent('d1', 'Lab Notes');
    store.setBudget('d1', OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('d1', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    const r = await runBudgets(deps, NOW);
    expect(r.downgraded).toEqual([]);
    // While it waits, the owner hears the 80% message: it moves shortly.
    expect(told.map((t) => t.text)).toEqual([expect.stringContaining('Shortly it moves to the cheapest model its source offers')]);
    fail = false;
    expect((await runBudgets(deps, NOW + 10 * MIN, { record: false })).downgraded).toEqual(['d1']);
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toContain('it now runs on claude-haiku-4-5 until November 1');
  });

  it('a switch the runtime keeps refusing is said after PAUSE_WAIT_MS, then tried hourly, its refusal on the timeline once a day (regression audit, 2026-10-22)', async () => {
    const { store, agent, deps, told } = world();
    const events: Array<{ event: string; where: string }> = [];
    deps.log = (event) => { events.push({ event, where: 'timeline' }); };
    deps.warn = (event) => { events.push({ event, where: 'service' }); };
    let calls = 0;
    deps.downgrade = async () => { calls++; throw new Error('the runtime did not take claude-haiku-4-5'); };
    agent('d2', 'Pantry Notes');
    store.setBudget('d2', OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('d2', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(told).toHaveLength(1); // the 80% "shortly" one; 100% still waits
    await runBudgets(deps, NOW + 20 * MIN, { record: false });
    expect(told).toHaveLength(2);
    expect(told[1]!.text).toContain('the switch to a cheaper model did not take (its runtime refused it), so it still runs on its own model');
    expect(told[1]!.text).not.toContain('already on the cheapest');
    expect(calls).toBe(3);
    // Told: tried again only hourly now, and never told twice.
    await runBudgets(deps, NOW + 30 * MIN, { record: false });
    await runBudgets(deps, NOW + 40 * MIN, { record: false });
    expect(calls).toBe(3);
    await runBudgets(deps, NOW + 81 * MIN, { record: false });
    expect(calls).toBe(4);
    expect(told).toHaveLength(2);
    const refusals = events.filter((e) => e.event === 'budget.downgrade_failed');
    expect(refusals.filter((e) => e.where === 'timeline')).toHaveLength(1);
    expect(refusals.filter((e) => e.where === 'service')).toHaveLength(3);
  });

  it('a refused switch that takes later is told once, and a restart does not tell it again (final audit, 2026-10-22)', async () => {
    const { store, agent, deps, told } = world();
    let fail = true;
    deps.downgrade = async (a) => { if (fail) throw new Error('the runtime did not take claude-haiku-4-5'); const from = a.model ?? null; store.setAgentModel(a.id, 'claude-haiku-4-5'); return { from, to: 'claude-haiku-4-5' }; };
    agent('d3', 'Pantry Notes', { model: 'claude-opus-4-8' });
    store.setBudget('d3', OWNER, 10, 'cheaper', iso(NOW));
    store.setModelProfile('d3', profile(NOW, opus(NOW - DAY, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    await runBudgets(deps, NOW + 20 * MIN, { record: false });
    expect(told.at(-1)!.text).toContain('did not take');
    fail = false;
    await runBudgets(deps, NOW + 81 * MIN, { record: false });
    expect(store.getAgent('d3')!.model).toBe('claude-haiku-4-5');
    expect(told).toHaveLength(3);
    expect(told[2]!.text).toContain('"Pantry Notes" now runs on claude-haiku-4-5 after all');
    expect(told[2]!.text).toContain('until November 1');
    // Told once: later passes, and a pass on a fresh start (the in-memory retries gone), say nothing more.
    await runBudgets(deps, NOW + 90 * MIN, { record: false });
    await runBudgets({ ...deps, store: new Store((store as unknown as { db: Database.Database }).db) }, NOW + 100 * MIN, { record: false });
    expect(told).toHaveLength(3);
  });

  it("its own cheaper budget raised, it stays on the cheaper model while the machine's is still reached (final audit, 2026-10-22)", async () => {
    const { store, agent, deps } = cheapWorld();
    agent('ops', 'Hatchabot', { ops: true });
    agent('c1', 'Recipe Box', { model: 'claude-opus-4-8' });
    store.setBudget('c1', OWNER, 20, 'cheaper', iso(NOW));
    store.setBudget(MACHINE, OWNER, 20, 'cheaper', iso(NOW));
    store.setModelProfile('c1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.getAgent('c1')!.model).toBe('claude-haiku-4-5');
    const switches: Array<string | null> = [];
    const restore = deps.restoreModel!;
    deps.restoreModel = async (a, pin) => { switches.push(pin); return restore(a, pin); };
    store.setBudget('c1', OWNER, 500, 'cheaper', iso(NOW));
    const r = await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(r.resumed).toEqual([]);
    expect(switches).toEqual([]);
    expect(store.getAgent('c1')!.model).toBe('claude-haiku-4-5');
    // The machine's raised too: its own model comes back.
    store.setBudget(MACHINE, OWNER, 500, 'cheaper', iso(NOW));
    expect((await runBudgets(deps, NOW + 20 * MIN, { record: false })).resumed).toEqual(['c1']);
    expect(store.getAgent('c1')!.model).toBe('claude-opus-4-8');
  });

  it('a cheaper model an older version closed as Start or archive while left on is put back on the 1st (final audit, 2026-10-22)', async () => {
    const { store, agent, deps } = cheapWorld();
    agent('o1', 'Book Club', { model: 'claude-haiku-4-5' });
    agent('o2', 'Moving Day', { model: 'claude-haiku-4-5', state: 'ARCHIVED' });
    agent('o3', 'Tide Tables', { model: 'claude-sonnet-5' });   // changed by hand since: left alone
    agent('o4', 'Seed Swap', { model: 'claude-haiku-4-5' });     // the owner chose the cheap one again by hand since
    store.setBudget('o1', OWNER, 20, 'cheaper', iso(NOW));   // still reached this month
    store.setModelProfile('o1', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    for (const [id, by] of [['o1', 'owner'], ['o2', 'gone'], ['o3', 'owner'], ['o4', 'owner']] as const) {
      store.addBudgetPause(id, '2026-10', id, iso(NOW - DAY), { fromModel: 'claude-opus-4-8', toModel: 'claude-haiku-4-5' });
      store.resumeBudgetPause(id, '2026-10', iso(NOW - HOUR), by);
    }
    store.addModelChange({ id: 'mc-o4', agentId: 'o4', ownerId: OWNER, from: 'claude-opus-4-8', to: 'claude-haiku-4-5', at: iso(NOW - 30 * MIN), by: 'owner', via: 'app', source: 'model', outcome: 'pending' });
    // The upgrade: the one-time repair runs as the store opens.
    const db = (store as unknown as { db: Database.Database }).db;
    db.prepare(`DELETE FROM store_migrations WHERE name = '2026-10-22-budget-cheaper-reopen'`).run();
    const up = new Store(db);
    const d = { ...deps, store: up };
    await runBudgets(d, NOW);
    expect(up.getAgent('o2')!.model).toBe('claude-opus-4-8');   // archived: its own back on the record now
    expect(up.getAgent('o1')!.model).toBe('claude-haiku-4-5');   // until the 1st, as the budget said
    await runBudgets(d, Date.parse('2026-11-01T00:05:00Z'), { record: false });
    expect(up.getAgent('o1')!.model).toBe('claude-opus-4-8');
    expect(up.getAgent('o3')!.model).toBe('claude-sonnet-5');
    expect(up.getBudgetPause('o3', '2026-10')).toMatchObject({ resumedBy: 'owner' });
    expect(up.getAgent('o4')!.model).toBe('claude-haiku-4-5');   // its owner's choice, not the budget's
    expect(up.getBudgetPause('o4', '2026-10')).toMatchObject({ resumedBy: 'owner' });
  });

  it('a mark is told once it reached the owner: a failed message is tried again, and a machine budget waits for its manager (#62)', async () => {
    const { store, agent, deps, told } = world();
    let reach = false;
    deps.tell = async (owner, a, text) => { if (!reach) return false; told.push({ owner, via: a.name, text }); return true; };
    agent('n1', 'Garden Notes');
    store.setBudget('n1', OWNER, 50, 'warn', iso(NOW));
    store.setModelProfile('n1', profile(NOW, opus(NOW - 2 * DAY, 42)), iso(NOW));
    await runBudgets(deps, NOW);
    expect(store.budgetMark('n1', '2026-10', 80, 50)?.toldAt).toBeUndefined();
    reach = true;
    await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(told.map((t) => t.text)).toEqual([expect.stringContaining('"Garden Notes" has used 84% of its $50 budget')]);
    await runBudgets(deps, NOW + 20 * MIN, { record: false });
    expect(told).toHaveLength(1);
    // The machine's budget passes 80% before there is a manager to tell it on.
    store.setBudget(MACHINE, OWNER, 50, 'warn', iso(NOW));
    await runBudgets(deps, NOW + 30 * MIN, { record: false });
    expect(told).toHaveLength(1);
    agent('ops', 'Hatchabot', { ops: true });
    await runBudgets(deps, NOW + 40 * MIN, { record: false });
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ via: 'Hatchabot', text: expect.stringContaining('This Hatchabot has used 84% of its $50 budget') });
  });

  it('a delayed step 1 success preserves step 2 already logged by another connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-spend-'));
    const path = join(dir, 'budget.db');
    const { agent, deps, store } = world(path);
    const other = new Store(new Database(path));
    const first = gate();
    try {
      agent('s2', 'Errands');
      store.setSpendAlert('s2', OWNER, 10, iso(NOW));
      store.setModelProfile('s2', profile(NOW, opus(NOW - HOUR, 12)), iso(NOW));
      const slow = runBudgets({ ...deps, tell: async () => { first.reach(); await first.held; return true; } }, NOW);
      await first.reached;
      other.setModelProfile('s2', profile(NOW, opus(NOW - HOUR, 22)), iso(NOW));
      const attempts: boolean[] = [];
      const retry = { ...deps, store: other, tell: async () => false, log: (event: string, d: Record<string, unknown>) => {
        if (event === 'budget.step_told') attempts.push(d.told === true);
      } };
      await runBudgets(retry, NOW + MIN);
      first.open(); await slow;
      expect(other.budgets.spendAlertState('s2', '2026-10')).toMatchObject({ kTold: 1, kFailed: 2 });
      await runBudgets(retry, NOW + 2 * HOUR);
      expect(attempts).toEqual([false]);
    } finally {
      first.open(); other.rawDb().close(); store.rawDb().close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a "tell me every $X" step that did not get through is tried again (#62)', async () => {
    const { store, agent, deps, told } = world();
    const deliveries: string[] = [];
    deps.log = (event, detail) => { if (event === 'budget.step_told') deliveries.push(eventLabel(event, detail)); };
    let reach = false;
    deps.tell = async (owner, a, text) => { if (!reach) return false; told.push({ owner, via: a.name, text }); return true; };
    agent('s2', 'Errands');
    store.setSpendAlert('s2', OWNER, 10, iso(NOW));
    store.setModelProfile('s2', profile(NOW, opus(NOW - HOUR, 12)), iso(NOW));
    await runBudgets(deps, NOW);
    const restarted = { ...deps, store: new Store(store.rawDb()) };
    await runBudgets(restarted, NOW + 5 * MIN, { record: false });
    expect(deliveries).toEqual([expect.stringContaining('could not reach the owner')]);
    reach = true;
    await runBudgets(deps, NOW + 10 * MIN, { record: false });
    expect(told.map((t) => t.text)).toEqual([expect.stringContaining('"Errands" has spent $12.00 in October')]);
    expect(deliveries).toEqual([expect.stringContaining('could not reach the owner'), expect.stringContaining('told the owner')]);
  });

  it('a paused agent\'s reply that failed to send is sent on the next sweep (#184)', async () => {
    const { store, agent, deps } = world();
    agent('t2', 'Trip Planner');
    store.insertChannel({ id: 'ch2', agentId: 't2', kind: 'telegram', accountId: 'trip_test_bot', secretRef: 'bot/t2', deepLink: 'https://t.me/trip_test_bot', createdAt: 'now' } as never);
    store.setBudget('t2', OWNER, 20, 'pause', iso(NOW));
    store.setModelProfile('t2', profile(NOW, opus(NOW - DAY, 25)), iso(NOW));
    await runBudgets(deps, NOW);
    const at = NOW + 5 * MIN;
    const update = { update_id: 31, message: { date: Math.floor(at / 1000), chat: { id: 4242, type: 'private' }, from: { is_bot: false } } };
    let up = false;
    const sent: unknown[] = [];
    const f = (async (url: string, init?: { body?: string }) => {
      if (url.includes('/getUpdates')) return new Response(JSON.stringify({ ok: true, result: [update] }));
      if (!up) return new Response('{"ok":false}', { status: 502 });
      sent.push(JSON.parse(init!.body!));
      return new Response('{"ok":true}');
    }) as unknown as typeof fetch;
    const sweep = { store, secretOf: async () => 'token-x', fetchImpl: f };
    expect(await pausedReplySweep(sweep, at + MIN)).toBe(0);
    up = true;
    expect(await pausedReplySweep(sweep, at + 2 * MIN)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await pausedReplySweep(sweep, at + 3 * MIN)).toBe(0);
  });

  it('a suggested budget is never more than the budget route accepts (#182)', () => {
    expect(suggestBudget(5000)).toBe(7000);
    expect(suggestBudget(200_000)).toBe(MAX_BUDGET);
    expect(suggestBudget(Number.MAX_SAFE_INTEGER)).toBe(MAX_BUDGET);
  });

  it('set_budget without at_limit: the card and the call keep the budget\'s own action (#183)', async () => {
    const set = REST_BY_NAME.get('set_budget')!;
    const agent = { id: 'r1', name: 'Garden Notes' } as Agent;
    const get = async () => ({ agents: [{ id: 'r1', budget: { atLimit: 'pause' } }] });
    const call = await set.call({ agent, input: { usd: 80 }, get } as never);
    expect(call.body).toEqual({ usd: 80, atLimit: 'pause' });
    const card = set.card!({ agent, input: { usd: 80 } } as never, call);
    expect(card).toContain('at 100% it pauses until the 1st');
    expect(card).not.toContain('keeps working past it');
    // No budget yet: it warns, and says so.
    const fresh = await set.call({ agent, input: { usd: 80 }, get: async () => ({ agents: [{ id: 'r1' }] }) } as never);
    expect(fresh.body).toEqual({ usd: 80, atLimit: 'warn' });
    expect(set.card!({ agent, input: { usd: 80 } } as never, fresh)).toContain('it keeps working past it');
  });

  it('a malformed one-warning dismissal is refused, not read as "all of them" (#180)', async () => {
    const { f, store } = await app();
    const at = new Date(Date.now() - HOUR).toISOString();
    store.addUsageAlert({ agentId: 'r1', ownerId: OWNER, at, tokens: 44e6, usual: 15e6, told: true });
    store.addUsageAlert({ agentId: 'rops', ownerId: OWNER, at, tokens: 74e6, usual: 25e6, told: true });
    for (const payload of [{ agentId: 1, at: 2 }, { agentId: 'r1', at: 5 }, { agentId: '', at: '' }, { agentId: null, at: null }]) {
      const r = await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload });
      expect(r.statusCode).toBe(400);
    }
    expect(store.usageAlertsSince(new Date(Date.now() - DAY).toISOString(), { ownerId: OWNER })).toHaveLength(2);
  });

  it('a body that is not an object is refused too, not read as "all of them" (HB-0814)', async () => {
    const { f, store } = await app();
    const at = new Date(Date.now() - HOUR).toISOString();
    store.addUsageAlert({ agentId: 'r1', ownerId: OWNER, at, tokens: 44e6, usual: 15e6, told: true });
    for (const payload of ['[]', '"all"', '7', 'true']) {
      const r = await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: { ...as(OWNER), 'content-type': 'application/json' }, payload });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('Give both agentId and at for one warning, or neither for all of them.');
    }
    expect(store.usageAlertsSince(new Date(Date.now() - DAY).toISOString(), { ownerId: OWNER })).toHaveLength(1);
    // Neither, or no body at all: every warning of theirs.
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER), payload: {} })).json()).toEqual({ cleared: 1 });
    expect((await f.inject({ method: 'POST', url: '/v1/usage/alerts/dismiss', headers: as(OWNER) })).statusCode).toBe(200);
  });
});

describe('spend on a model with no known price is unknown, not $0 (HB-0402)', () => {
  const NOPRICE = 'gpt-made-up-1';
  async function routes() {
    const { store, provider, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'oa', ownerId: OWNER, name: 'Other vendor', vendor: 'openai', kind: 'api_key', model: NOPRICE, secretRef: 'ai/oa', createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'lo', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'plain-local-model', secretRef: 'ai/lo', createdAt: 'now' } as never);
    const agent = (id: string, profileId: string) => store.insertAgent({
      id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'RUNNING', aiProfileId: profileId, hostId: 'h1', runtimeRef: `mock://${id}`,
      persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now',
    } as never);
    agent('n1', 'oa'); agent('c1', 'key'); agent('l1', 'lo'); agent('m1', 'key');
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const now = Date.now();
    const at = now;
    store.setModelProfile('n1', profile(now, { [NOPRICE]: model({ [at]: { input: 5_000_000, output: 1_000_000 } }) }), iso(now));
    store.setModelProfile('c1', profile(now, opus(at, 2)), iso(now));
    store.setModelProfile('l1', profile(now, { 'plain-local-model': model({ [at]: { input: 9_000 } }), 'ollama/some-model': model({ [at]: { input: 9_000 } }) }), iso(now));
    // On a priced model now, part of the month on one with no price.
    store.setModelProfile('m1', profile(now, { ...opus(at, 1), [NOPRICE]: model({ [at]: { input: 7_000 } }) }), iso(now));
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    recordCostDays(store, machineTz(), now);
    const row = async (id: string) => (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json().agents.find((a: { id: string }) => a.id === id);
    return { store, f, row };
  }

  it('dailyCosts keeps the unpriced tokens beside the dollars; local models are not unpriced', () => {
    const t = Date.parse('2026-10-20T03:00:00Z');
    const p = profile(t, { [NOPRICE]: model({ [t]: { input: 5_000, output: 1_000, cacheRead: 100, cacheWrite: 10 } }), 'ollama/some-model': model({ [t]: { input: 4_000 } }) });
    const d = dailyCosts(p, 'UTC');
    expect(d.days.get('2026-10-20')).toBe(0);
    expect(d.unpriced.get('2026-10-20')).toBe(6_110);
    expect(dailyCosts(p, 'UTC', { local: true }).unpriced.size).toBe(0);
    expect(dailyCosts(profile(t, opus(t, 1)), 'UTC').unpriced.size).toBe(0);
  });

  it('a day is judged by the source the agent runs, not by one it is still to be switched to (HB-1579)', async () => {
    const { store } = await routes();
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    const now = Date.now(), today = dayKey(now, machineTz());
    const switching = (id: string, runs: string, chosen: string) => {
      store.insertAgent({
        id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'RUNNING', aiProfileId: chosen, hostId: 'h1', runtimeRef: `mock://${id}`,
        persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now',
      } as never);
      store.setAgentApplied(id, runs, 'a-model');
      store.setModelProfile(id, profile(now, { [NOPRICE]: model({ [now]: { input: 4_000 } }) }), iso(now));
    };
    switching('to-local', 'oa', 'lo');
    switching('from-local', 'lo', 'oa');
    recordCostDays(store, machineTz(), now);
    const unpriced = store.unpricedBetween(today, today);
    expect({ toLocal: unpriced.get('to-local'), fromLocal: unpriced.get('from-local') }).toEqual({ toLocal: 4_000, fromLocal: undefined });
  });

  it('the store keeps them per day, the partial day at the larger, and adds them up by month', () => {
    const store = new Store(new Database(':memory:'));
    store.setCostDays('a', new Map([['2026-10-01', 0], ['2026-10-02', 0]]), '2026-10-01', new Map([['2026-10-01', 500], ['2026-10-02', 70]]));
    store.setCostDays('a', new Map([['2026-10-01', 0], ['2026-10-02', 0]]), '2026-10-01', new Map([['2026-10-01', 100], ['2026-10-02', 50]]));
    expect(store.unpricedBetween('2026-10-01', '2026-10-31').get('a')).toBe(550);
    expect(store.unpricedBetween('2026-11-01', '2026-11-30').size).toBe(0);
  });

  it('GET /v1/budgets says no price is known, instead of letting $0 stand', async () => {
    const { row } = await routes();
    const n = await row('n1');
    expect(n).toMatchObject({ spent: 0, unpriced: { model: NOPRICE, month: 6_000_000, rate: true } });
    expect(n.priceNote).toMatch(/No price known for gpt-made-up-1.*cannot be enforced/);
    const m = await row('m1');
    expect(m.spent).toBe(1);
    expect(m.unpriced).toMatchObject({ month: 7_000 });
    expect(m.unpriced.model).toBeUndefined();
    expect(m.priceNote).toMatch(/not counted/);
    for (const id of ['c1', 'l1']) {
      const a = await row(id);
      expect(a.unpriced).toBeUndefined();
      expect(a.priceNote).toBeUndefined();
    }
  });

  it('a limit or an alarm set on such an agent says it cannot be enforced', async () => {
    const { f, row } = await routes();
    let r = await f.inject({ method: 'PUT', url: '/v1/agents/n1/budget', headers: as(OWNER), payload: { usd: 50, atLimit: 'pause' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().message).toContain('cannot be enforced');
    r = await f.inject({ method: 'PUT', url: '/v1/agents/n1/spend-alert', headers: as(OWNER), payload: { every: 5 } });
    expect(r.json().message).toContain('cannot be enforced');
    // Taken off: nothing to warn about.
    r = await f.inject({ method: 'PUT', url: '/v1/agents/n1/budget', headers: as(OWNER), payload: { usd: null } });
    expect(r.json().message).not.toContain('cannot be enforced');
    // A priced agent is not told anything of the kind.
    r = await f.inject({ method: 'PUT', url: '/v1/agents/c1/budget', headers: as(OWNER), payload: { usd: 50 } });
    expect(r.json().message).not.toContain('price');
    expect((await row('n1')).priceNote).toBeDefined();
  });

  it('the machine total says how many agents it leaves out', async () => {
    const { f } = await routes();
    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.machine.priceNote).toMatch(/2 agents/);
    const r = await f.inject({ method: 'PUT', url: '/v1/budgets/machine', headers: as(OWNER), payload: { usd: 100 } });
    expect(r.json().message).toMatch(/2 agents/);
    const s = await f.inject({ method: 'PUT', url: '/v1/spend-alert/machine', headers: as(OWNER), payload: { every: 10 } });
    expect(s.json().message).toMatch(/2 agents/);
  });

  it('the machine total does not count an archived agent, or one being deleted, among those it leaves out', async () => {
    const { store, f } = await routes();
    // Both on the source with no price; neither used anything this month.
    for (const [id, state] of [['old', 'ARCHIVED'], ['going', 'DELETING']] as const) {
      store.insertAgent({ ...store.getAgent('n1')!, id, name: `Agent ${id}`, slug: id, state, runtimeRef: `mock://${id}` });
    }
    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.machine.priceNote).toMatch(/^2 agents on this machine use models with no price known/);
  });
});

describe('an owner no chat reaches, and one on Discord (HB-0403)', () => {
  const DISCORD_ID = '2'.repeat(18);
  async function routes(discord: boolean) {
    // The source's key and the Discord bot's secret stored; any other ref is refused, as the real store does.
    const secrets = new MemSecrets({ map: new Map([['channel/m1/discord', 'made-up-secret'], ['ai/key', 'made-up-key']]) });
    const { store, provider, f, register } = testWorld({ secrets });
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/key', createdAt: 'now' } as never);
    const agent = async (id: string, extra: Record<string, unknown> = {}) => {
      const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} } as never);
      store.insertAgent({ id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'RUNNING', aiProfileId: 'key', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, webOnly: true, createdAt: '2026-08-01T00:00:00Z', updatedAt: 'now', ...extra } as never);
    };
    await agent('m1', { ops: true });
    await agent('w1');
    if (discord) {
      store.insertChannel({ id: 'cd', agentId: 'm1', kind: 'discord', accountId: 'managerbot', secretRef: 'channel/m1/discord', deepLink: 'https://example.test/x', createdAt: 'now' } as never);
      store.insertMembership({ id: 'mem-m1', agentId: 'm1', userId: OWNER, role: 'owner', status: 'active', joinedAt: 'now' } as never);
      store.bindMemberIdentity('m1', OWNER, 'discord', DISCORD_ID);
    }
    const dms: Array<{ to: string; text: string }> = [];
    await register({
      channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never,
      connectors: { discord: { dm: async (_s: string, to: string, text: string) => { dms.push({ to, text }); return true; } } as never },
    });
    const now = Date.now();
    store.setModelProfile('w1', profile(now, opus(now, 45)), iso(now));
    const { recordCostDays, machineTz } = await import('../src/orchestrator/usage/budgets.js');
    recordCostDays(store, machineTz(), now);
    return { store, f, dms };
  }

  it('a budget passing 80% with the manager on Discord is told there, and marked told', async () => {
    const { f, dms, store } = await routes(true);
    const r = await f.inject({ method: 'PUT', url: '/v1/agents/w1/budget', headers: as(OWNER), payload: { usd: 50 } });
    expect(r.json().message).not.toContain('can reach you');
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({ to: DISCORD_ID });
    expect(dms[0]!.text).toContain('of its $50 budget');
    expect(store.budgetMark('w1', r.json().budget.month, 80, 50)?.toldAt).toBeTruthy();
    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.agents.find((a: { id: string }) => a.id === 'w1').chatNote).toBeUndefined();
    expect(g.machine.chatNote).toBeUndefined();
  });

  it('a step alarm on the Discord path is told too', async () => {
    const { f, dms, store } = await routes(true);
    await f.inject({ method: 'PUT', url: '/v1/agents/w1/spend-alert', headers: as(OWNER), payload: { every: 10 } });
    // Set when the month had spent nothing: the spend has since passed several steps.
    const { machineTz } = await import('../src/orchestrator/usage/budgets.js');
    primeSpendAlert(store, 'w1', 10, 0, Date.now(), machineTz());
    await f.inject({ method: 'PUT', url: '/v1/agents/w1/budget', headers: as(OWNER), payload: { usd: 10_000 } });
    expect(dms.some((d) => d.text.includes('you hear every $10'))).toBe(true);
  });

  it('with no chat at all, setting a limit or a step says no message will come, and the page row says so', async () => {
    const { f, dms } = await routes(false);
    let r = await f.inject({ method: 'PUT', url: '/v1/agents/w1/budget', headers: as(OWNER), payload: { usd: 50 } });
    expect(r.json().message).toContain('No chat app can reach you');
    r = await f.inject({ method: 'PUT', url: '/v1/agents/w1/spend-alert', headers: as(OWNER), payload: { every: 5 } });
    expect(r.json().message).toContain('No chat app can reach you');
    r = await f.inject({ method: 'PUT', url: '/v1/agents/w1/spend-alert', headers: as(OWNER), payload: { every: null } });
    expect(r.json().message).not.toContain('No chat app');
    r = await f.inject({ method: 'PUT', url: '/v1/budgets/machine', headers: as(OWNER), payload: { usd: 500 } });
    expect(r.json().message).toContain('No chat app can reach you');
    r = await f.inject({ method: 'PUT', url: '/v1/spend-alert/machine', headers: as(OWNER), payload: { every: 500 } });
    expect(r.json().message).toContain('No chat app can reach you');
    const g = (await f.inject({ method: 'GET', url: '/v1/budgets', headers: as(OWNER) })).json();
    expect(g.agents.find((a: { id: string }) => a.id === 'w1').chatNote).toContain('No chat app can reach you');
    expect(g.machine.chatNote).toContain('No chat app can reach you');
    expect(dms).toEqual([]);
  });
});
