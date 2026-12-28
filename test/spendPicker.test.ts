/**
 * Usage → Spend over time: the agents ticked in its picker are remembered in the browser
 * (hb-spend-agents). With the one ticked deleted since, or on a local model that costs nothing, the page
 * wrote "All agents" over that one agent's $0.00 (HB-2112).
 * The page's own code (web/app/spend.js) against the app's own routes. Made-up agents.
 */
import { afterEach, describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { pageLatest, pageMarkup } from './helpers/pageMarkup.js';
import { closers, world } from './helpers/agentRoutesWorld.js';
import { readPageScripts } from '../scripts/page-source.mjs';
import { HOUR_FIELDS } from '../src/orchestrator/usage/usage.js';

const js = readPageScripts(new URL('../web/index.html', import.meta.url).pathname).map((s) => s.code).join('\n');
const fn = (name: string) => {
  const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) (?:\\{[^\\n]*\\}$|\\{\\n[\\s\\S]*?^\\})`, 'm').exec(js);
  if (!m) throw new Error(`no function ${name} in the page`);
  return m[0];
};
const decl = (name: string) => {
  const m = new RegExp(`^(?:const|let) ${name} = [\\s\\S]*?;$`, 'm').exec(js);
  if (!m) throw new Error(`no ${name} in the page`);
  return m[0].replace(/^(?:const|let) /, 'var ');
};

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };
/** An hour of a priced model's use: 1M input tokens on claude-sonnet-5. */
const used = (at: number) => ({
  since: at - 86_400_000, promptErrors: 0, crons: 0, firstCall: at - 86_400_000, hourly: true,
  models: { 'claude-sonnet-5': { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1, toolUseCalls: 0, turns: 1, toolTurns: 0, toolCalls: 0, failedTurns: 0, failed7d: 0, first: 0, last: 0, ctxP50: 0, ctxP90: 0,
    err: { malformedToolCall: 0, providerError: 0, rateLimited: 0, aborted: 0, truncated: 0, toolFailed: 0, retried: 0 },
    h: { [new Date(at).toISOString().slice(0, 13)]: HOUR_FIELDS.map((f) => (f === 'input' ? 1e6 : f === 'calls' ? 1 : 0)) } } },
});

afterEach(async () => { for (const c of closers.splice(0)) await c(); });

/** Usage opened in a browser whose localStorage is `kept`: its Spend over time chart, read and drawn. */
function usagePage(f: { inject: (o: object) => Promise<{ json: () => any; statusCode: number }> }, kept: Map<string, string>) {
  const asked: string[] = [];
  const c: any = vm.createContext({
    ...pageMarkup(), console, Intl, encodeURIComponent, URLSearchParams, Math, Date, Promise, String, Number, JSON, Object, Set, Map, Array,
    localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } },
    latest: pageLatest(), sheetSession: null,
    api: async (url: string) => { asked.push(url); const r = await f.inject({ method: 'GET', url, headers: as }); if (r.statusCode !== 200) throw new Error(r.json().error); return r.json(); },
    drawSpendChart: (el: any) => { el.innerHTML = String(c.html`${c.spendChartHTML(el._spend.d, { fleet: !el._spend.agent && !el._spend.source })}`); },
  });
  for (const n of ['SPEND_PARTS', 'SPEND_RANGE_LABELS', 'SPEND_RANGE_WORDS', 'MODEL_COLORS', 'MODEL_SLOT', 'spendAgents', 'spendPickOpen']) vm.runInContext(decl(n), c);
  vm.runInContext("var spendRange = 'week', spendChartFit = null, spendChartsSeen = new Set();", c);
  vm.runInContext(/^const fmtN = .*$/m.exec(js)![0].replace('const', 'var'), c);
  for (const n of ['onAction', 'loadSpendChart', 'spendChartHTML', 'spendChartSVG', 'spendChartWords', 'donutHTML', 'pieLegend', 'modelPieSlices', 'agentPieSlices', 'niceTop', 'fmtTokens', 'v2Money', 'spendSaveAgents', 'spendPickOne', 'spendPickAll']) vm.runInContext(fn(n), c);
  const el: any = { dataset: {}, isConnected: true, innerHTML: '', closest: () => null, querySelector: () => null };
  return { c, el, asked, label: () => /<summary>(.*?) ▾<\/summary>/.exec(el.innerHTML)?.[1], total: () => /text-anchor="middle" font-size="17"[^>]*>([^<]*)</.exec(el.innerHTML)?.[1] };
}

/**
 * Usage opened, one agent ticked in the picker, and Usage opened again in the same browser after `since`
 * happened to that agent. Each agent spent $2 this week.
 */
async function pickedThen(others: string[], since: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>, alsoPicked: string[] = []) {
  const w = await world();
  const now = Date.now();
  for (const id of ['homework-helper', ...others]) {
    await w.agent(id);
    w.store.setModelProfile(id, used(now - 2 * 3_600_000) as never, new Date(now).toISOString());
  }
  const kept = new Map<string, string>();
  const first = usagePage(w.f as never, kept);
  await first.c.loadSpendChart(first.el);
  expect([first.label(), first.total()]).toEqual(['All agents', `$${2 * (others.length + 1)}.00`]);
  const ticked = ['homework-helper', ...alsoPicked];
  first.c.spendPickOne({ closest: (s: string) => (s === '.spendpick-list' ? { querySelectorAll: () => ticked.map((value) => ({ value })) } : null) });
  await first.c.loadSpendChart(first.el);
  expect([first.label(), first.total()]).toEqual([ticked.length > 1 ? `${ticked.length} agents` : 'homework-helper', `$${2 * ticked.length}.00`]);
  await since(w);
  const later = usagePage(w.f as never, kept);
  await later.c.loadSpendChart(later.el);
  return later;
}
const deleted = async (w: Awaited<ReturnType<typeof world>>) =>
  expect((await w.f.inject({ method: 'DELETE', url: '/v1/agents/homework-helper', headers: as })).statusCode).toBe(200);

describe('Usage → Spend over time, opened again after an agent was picked in it', () => {
  it('that agent deleted: the chart that says "All agents" is every agent\'s', async () => {
    const later = await pickedThen(['soccer-schedule', 'garden-planner'], deleted);
    expect([later.label(), later.total()]).toEqual(['All agents', '$4.00']); // the two agents that are left
  });

  it('one agent left: its spend is shown (there is no picker to undo the pick with)', async () => {
    const later = await pickedThen(['soccer-schedule'], deleted);
    expect([later.label(), later.total()]).toEqual([undefined, '$2.00']);
  });

  it('one of two picked deleted: the other is still the pick', async () => {
    const later = await pickedThen(['soccer-schedule', 'garden-planner'], deleted, ['garden-planner']);
    expect([later.label(), later.total()]).toEqual(['garden-planner', '$2.00']);
  });

  it('that agent on a local model since, with nothing spent: the chart is its own, and says so', async () => {
    const later = await pickedThen(['soccer-schedule', 'garden-planner'], async (w) => {
      w.store.insertAIProfile({ id: 'local', ownerId: OWNER, name: 'On this machine', vendor: 'local', kind: 'local', model: 'qwen3:8b', createdAt: 'now' } as never);
      w.store.setAgentAIProfile('homework-helper', 'local');
      w.store.setModelProfile('homework-helper', used(Date.now() - 10 * 86_400_000) as never, new Date().toISOString()); // its last paid use, ten days ago
    });
    expect([later.label(), later.total()]).toEqual(['homework-helper', '$0.00']);
  });
});
