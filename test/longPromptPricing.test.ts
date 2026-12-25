import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runReader } from './helpers/usageReader.js';
import { HOUR_FIELDS, hourMix, usageFromReader, type AgentUsage } from '../src/orchestrator/usage/usage.js';
import { estimateCost } from '../src/orchestrator/usage/pricing.js';
import { coverageDays, scoreAgent, windowCost, type StoredProfile } from '../src/orchestrator/usage/modelScorecard.js';
import { dailyCosts, hourDays } from '../src/orchestrator/usage/budgets.js';
import { agentCost, mixesInWindow, priceParts, spendSeries, windowPricing } from '../src/orchestrator/usage/agentCosts.js';
import { afterFigures, sumHours } from '../src/orchestrator/usage/modelLedger.js';
import { dayRates } from '../src/orchestrator/usage/fleetUsage.js';
import { tokenHealthRow } from '../src/orchestrator/usage/tokenHealth.js';
import { practiceMixes, practiceSummary, recordPracticeUsage } from '../src/orchestrator/usage/practiceUsage.js';
import { LONG_PROMPT_TOKENS, priceMix } from '../src/domain/modelOptions.js';
import { Store } from '../src/store/store.js';
import type { Agent } from '../src/domain/types.js';

/**
 * Haiku 5.5's long-prompt price (HB-1922): a call whose prompt (input, cache
 * reads and cache writes) is over 100,000 tokens costs $0.50 in and $2.50 out
 * per million, cache reads and writes at the same shares of that input price,
 * for the whole call; at or under it, $0.10 and $0.50. Judged call by call,
 * so the reader counts the long calls apart, and every place a call is priced
 * prices them at that tier: the readings, the scorecard, the budgets' days,
 * the cost badges and the "At API prices" chart, the model ledger and its
 * what-ifs, the fleet's day rates, token health, and practice.
 *
 * Made-up calls of an invented agent: 20 long Haiku 5.5 calls, 20 short ones,
 * one at exactly 100,000 (not over), and one long Sonnet 5.5 call, which has
 * no long price of its own but is priced on Haiku 5.5 by a what-if.
 */

const HOUR = 3_600_000, DAY = 86_400_000;
const NOW = Date.now();
const HAIKU = 'claude-haiku-5-5', SONNET = 'claude-sonnet-5-5';
const LONG = { input: 20_000, output: 2_000, cacheRead: 150_000, cacheWrite: 10_000 };
const SHORT = { input: 40_000, output: 1_000, cacheRead: 0, cacheWrite: 0 };
const EDGE = { input: 60_000, output: 500, cacheRead: 40_000, cacheWrite: 0 };
const SONNET_LONG = { input: 150_000, output: 1_000, cacheRead: 0, cacheWrite: 0 };

// Worked by hand, USD. Long: (20,000 + 1.25 × 10,000 + 0.1 × 150,000) × $0.50 + 2,000 × $2.50 = $0.02875.
const LONG_USD = 0.02875, SHORT_USD = 0.0045, EDGE_USD = 0.00665;
const HAIKU_USD = 20 * LONG_USD + 20 * SHORT_USD + EDGE_USD; // 0.67165
// The same calls all at the base rate, as every path priced them before.
const HAIKU_BASE_USD = 20 * 0.00575 + 20 * SHORT_USD + EDGE_USD; // 0.21165
const SONNET_USD = 0.31; // 150,000 × $2 + 1,000 × $10
const SONNET_ON_HAIKU_USD = 0.0775; // 150,000 × $0.50 + 1,000 × $2.50: a long call there too

/** The calls as the usage reader counts them from the agent's transcripts, and agentUsage's reading of that. */
function reading(): AgentUsage {
  const calls: Array<[string, typeof LONG]> = [];
  for (let i = 0; i < 20; i++) calls.push([HAIKU, LONG], [HAIKU, SHORT]);
  calls.push([HAIKU, EDGE], [SONNET, SONNET_LONG]);
  return readingOf(calls);
}
/** These calls, 20 minutes apart from 20 hours ago, as the usage reader counts them, and agentUsage's reading of that. */
function readingOf(calls: Array<[string, typeof LONG]>): AgentUsage {
  const { code, out } = runReader((root) => {
    mkdirSync(join(root, 'garden-notes', 'sessions'), { recursive: true });
    const lines = calls.flatMap(([model, usage], i) => {
      const at = new Date(NOW - 20 * HOUR + i * 20 * 60_000).toISOString();
      return [
        JSON.stringify({ type: 'message', id: `u${i}`, timestamp: at, message: { role: 'user', content: [{ type: 'text', text: 'What is on the seed list?' }] } }),
        JSON.stringify({ type: 'message', id: `c${i}`, timestamp: at, message: { role: 'assistant', model, usage, stopReason: 'stop' } }),
      ];
    });
    writeFileSync(join(root, 'garden-notes', 'sessions', 's1.jsonl'), lines.join('\n'));
  });
  expect(code).toBe(0);
  // What agentUsage makes of what the reader printed.
  return usageFromReader(out);
}
const stored = (u: AgentUsage) => ({ profile: { ...u.profile!, purpose: '' } as StoredProfile, at: new Date(NOW).toISOString() });
/** An hour bucket as the reader writes one; `long`: its long-call fields, absent in an hour read before HB-1922 (13 numbers). */
const hour = (c: Partial<Record<(typeof HOUR_FIELDS)[number], number>>, withLong = true) => HOUR_FIELDS.slice(0, withLong ? HOUR_FIELDS.length : 13).map((f) => c[f] ?? 0);
const sumLong = (h: Record<string, number[]>) => Object.values(h).reduce((s, v) => [13, 14, 15, 16].map((i, k) => s[k]! + (v[i] ?? 0)), [0, 0, 0, 0]);

describe('Haiku 5.5 calls over 100,000 prompt tokens are priced at the long-prompt rate wherever a call is priced (HB-1922)', () => {
  it('the threshold is 100,000 prompt tokens, a call at exactly that is not over it', () => {
    expect(LONG_PROMPT_TOKENS).toBe(100_000);
    expect(EDGE.input + EDGE.cacheRead + EDGE.cacheWrite).toBe(LONG_PROMPT_TOKENS);
  });

  it('a mix that says which of its tokens were long calls is priced so; one that does not is at the base rate, a stated estimate', () => {
    const long = { ...LONG, long: LONG };
    expect(priceMix(HAIKU, long)).toBeCloseTo(LONG_USD, 9);
    expect(priceMix(HAIKU, LONG)).toBeCloseTo(0.00575, 9);
    const parts = priceParts(HAIKU, long)!;
    expect(parts.input + parts.cacheWrite + parts.cacheRead + parts.output).toBeCloseTo(LONG_USD, 9);
    // A model with no long price prices its long calls at its one rate.
    expect(priceMix(SONNET, { ...SONNET_LONG, long: SONNET_LONG })).toBeCloseTo(SONNET_USD, 9);
    // Where only a token total is kept, the range's top is every token as a long call's output (a bound);
    // its foot, every token as fresh input, is an estimate, not a bound: cache reads cost a tenth of that.
    const range = estimateCost([{ model: HAIKU, tokens: 1_000_000 }]);
    expect(range.low).toBeCloseTo(0.1, 9);
    expect(range.high).toBeCloseTo(2.5, 9);
  });

  it('the reading (lifetime, by model) and the 30-day profile count the long calls apart, and price them so', () => {
    const u = reading();
    const haiku = u.byModel.find((m) => m.model === HAIKU)!;
    expect(haiku.long).toEqual({ input: 20 * LONG.input, output: 20 * LONG.output, cacheRead: 20 * LONG.cacheRead, cacheWrite: 20 * LONG.cacheWrite });
    const c = estimateCost(u.byModel);
    expect(c.low).toBeCloseTo(HAIKU_USD + SONNET_USD, 9);
    expect(c.high).toBeCloseTo(HAIKU_USD + SONNET_USD, 9);
    expect(HAIKU_USD).not.toBeCloseTo(HAIKU_BASE_USD, 2);
    const p = stored(u);
    expect(p.profile.models[HAIKU]!.long).toEqual(haiku.long);
    // The scorecard's month, and a what-if of the Sonnet calls on Haiku 5.5.
    expect(windowCost(p.profile)).toBeCloseTo(HAIKU_USD + SONNET_USD, 9);
    expect(priceMix(HAIKU, p.profile.models[SONNET]!)).toBeCloseTo(SONNET_ON_HAIKU_USD, 9);
  });

  it('the hour buckets: budgets’ days, the cost badges’ window, the fleet’s day rates and the model ledger (its what-if too)', () => {
    const p = stored(reading());
    const days = dailyCosts(p.profile, 'UTC').days;
    expect([...days.values()].reduce((s, x) => s + x, 0)).toBeCloseTo(HAIKU_USD + SONNET_USD, 9);
    const window = mixesInWindow(p.profile, 48, NOW);
    expect(priceMix(HAIKU, window.get(HAIKU)!)).toBeCloseTo(HAIKU_USD, 9);
    // The fleet's day rate (USD a token) times each day's tokens.
    const rates = dayRates(p.profile, (h) => h.slice(0, 10));
    const tokensOn = new Map<string, number>();
    for (const s of Object.values(p.profile.models)) {
      for (const [h, v] of Object.entries(s.h ?? {})) tokensOn.set(h.slice(0, 10), (tokensOn.get(h.slice(0, 10)) ?? 0) + v[1]! + v[2]! + v[3]! + v[4]!);
    }
    expect([...rates].reduce((s, [d, rate]) => s + rate * tokensOn.get(d)!, 0)).toBeCloseTo(HAIKU_USD + SONNET_USD, 9);
    const after = afterFigures(p, HAIKU, new Date(NOW - DAY).toISOString())!;
    expect(after.monthlyUSD).toBe(Math.round(HAIKU_USD * 30 * 100) / 100);
    const sonnet = afterFigures(p, SONNET, new Date(NOW - DAY).toISOString())!;
    expect(priceMix(HAIKU, sonnet.tokens)).toBeCloseTo(SONNET_ON_HAIKU_USD, 9);
  });

  it('token health’s 30-day cost split', () => {
    const u = reading();
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', model: HAIKU } as unknown as Agent;
    const row = tokenHealthRow(agent, { profile: { name: 'Key', vendor: 'anthropic', kind: 'api_key' } as never, provider: 'anthropic', id: HAIKU },
      { health: u.health!, at: new Date(NOW).toISOString() }, { now: NOW, marks: [], consults: [], incidents: [] });
    expect(row.cost30d!.total).toBe(Math.round((HAIKU_USD + SONNET_USD) * 100) / 100);
  });

  it('practice: what a run spent on long calls is priced so when written, and when read again for the badges and the chart', () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: HAIKU, secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'mock://a1',
      persona: '', sharedMemory: false, createdAt: new Date(NOW - 30 * DAY).toISOString(), updatedAt: 'now' } as unknown as Agent);
    const agent = store.getAgent('a1')!;
    const sum = (a: typeof LONG, b: typeof LONG) => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
    recordPracticeUsage(store, agent, 'hatchabot-writing', 'completed', [{ model: HAIKU, calls: 2, ...sum(LONG, SHORT), long: LONG }], NOW - HOUR);
    expect(practiceSummary(store, 'a1', NOW)!.usd).toBeCloseTo(LONG_USD + SHORT_USD, 6);
    const [mix] = practiceMixes(store, ['a1'], NOW - DAY, NOW).get('a1')!;
    expect(priceMix(HAIKU, mix!.mix)).toBeCloseTo(LONG_USD + SHORT_USD, 9);
    expect(windowPricing(store, 'owner-1', 24, NOW).total).toBe(Math.round((LONG_USD + SHORT_USD) * 100) / 100);
    const series = spendSeries(store, 'owner-1', 'day', { now: NOW, tz: 'UTC' });
    expect(series.totals.cost).toBe(Math.round((LONG_USD + SHORT_USD) * 100) / 100);
  });

  it('the threshold is strictly over 100,000, cache writes counted: 100,000 is not long, 100,001 by one cache-written token is (review of HB-1922)', () => {
    const AT = { input: 60_000, output: 500, cacheRead: 39_999, cacheWrite: 1 }, OVER = { ...AT, cacheWrite: 2 };
    const u = readingOf([[HAIKU, AT], [HAIKU, OVER]]);
    const haiku = u.byModel.find((m) => m.model === HAIKU)!;
    expect(haiku.long).toEqual(OVER);
    expect(u.profile!.models[HAIKU]!.long).toEqual(OVER);
    expect(sumLong(u.profile!.models[HAIKU]!.h!)).toEqual([OVER.input, OVER.output, OVER.cacheRead, OVER.cacheWrite]);
    const short = ((60_000 + 1.25 * 1 + 0.1 * 39_999) * 0.1 + 500 * 0.5) / 1e6, long = ((60_000 + 1.25 * 2 + 0.1 * 39_999) * 0.5 + 500 * 2.5) / 1e6;
    expect(estimateCost(u.byModel).low).toBeCloseTo(short + long, 12);
  });

  it('each part of a long call is priced at its own long rate: input, cache write, cache read, output', () => {
    const parts = priceParts(HAIKU, { ...LONG, long: LONG })!;
    // 20,000 × $0.50; 10,000 × 1.25 × $0.50; 150,000 × 0.1 × $0.50; 2,000 × $2.50.
    expect(parts.input).toBeCloseTo(0.01, 12);
    expect(parts.cacheWrite).toBeCloseTo(0.00625, 12);
    expect(parts.cacheRead).toBeCloseTo(0.0075, 12);
    expect(parts.output).toBeCloseTo(0.005, 12);
  });

  it('the home screen\'s cost badge and the scorecard\'s Right-size option price the long calls at their rate', () => {
    const u = reading();
    const badge = agentCost({ createdAt: new Date(NOW - 30 * DAY).toISOString() }, stored(u), { kind: 'api_key', vendor: 'anthropic' }, 7, NOW);
    expect(badge.cost).toBe(Math.round((HAIKU_USD + SONNET_USD) * 100) / 100);
    // An agent on Sonnet 5.5 with ten long calls, its source offering Haiku 5.5: the option at Haiku 5.5's long rate.
    const sonnet = stored(readingOf(Array.from({ length: 10 }, () => [SONNET, SONNET_LONG] as [string, typeof LONG])));
    const agent = { id: 'a2', name: 'Seed Ledger', state: 'RUNNING', createdAt: new Date(NOW - 30 * DAY).toISOString(), persona: '' } as unknown as Agent;
    const row = scoreAgent(agent, { id: 'p1', name: 'Family key', vendor: 'anthropic', kind: 'api_key', model: SONNET, models: [SONNET, HAIKU] }, sonnet, { now: NOW });
    const days = coverageDays(sonnet.profile, NOW, agent.createdAt);
    expect(row.cheaperOptions.find((o) => o.model === HAIKU)).toMatchObject({ monthlyUSD: Math.round((10 * SONNET_ON_HAIKU_USD * 30 / days) * 100) / 100 });
  });

  it('the fleet\'s day rates are each day\'s own: a long call at 23:00 and a short one at 00:00 the next day', () => {
    const profile = { since: NOW - 30 * DAY, hourly: true, promptErrors: 0, crons: 0, firstCall: 0, models: { [HAIKU]: {
      calls: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      h: {
        '2026-09-27T23': hour({ calls: 1, ...LONG, longInput: LONG.input, longOutput: LONG.output, longCacheRead: LONG.cacheRead, longCacheWrite: LONG.cacheWrite }),
        '2026-09-28T00': hour({ calls: 1, ...SHORT }),
      } } } } as unknown as StoredProfile;
    const rates = dayRates(profile, hourDays('UTC'));
    expect(rates.get('2026-09-27')).toBeCloseTo(LONG_USD / (20_000 + 2_000 + 150_000 + 10_000), 15);
    expect(rates.get('2026-09-28')).toBeCloseTo(SHORT_USD / (40_000 + 1_000), 15);
  });

  it('a reading or an hour of one call, from before the long counts, is priced at that call\'s own tier; of more calls, the base rate, the stated estimate (review of HB-1922)', () => {
    const one = hour({ calls: 1, input: 200_000 }, false), two = hour({ calls: 2, input: 200_000 }, false);
    expect(priceMix(HAIKU, hourMix(one))).toBeCloseTo(0.1, 12);
    expect(priceMix(HAIKU, hourMix(one, 0.5))).toBeCloseTo(0.05, 12);
    expect(priceMix(HAIKU, hourMix(two))).toBeCloseTo(0.02, 12);
    const legacy = { since: NOW - 30 * DAY, hourly: true, promptErrors: 0, crons: 0, firstCall: 0, models: { [HAIKU]: {
      calls: 3, input: 400_000, output: 0, cacheRead: 0, cacheWrite: 0, h: { '2026-09-27T10': one, '2026-09-27T11': two } } } } as unknown as StoredProfile;
    // The budgets' day, and the model ledger's sum of hours.
    expect(dailyCosts(legacy, 'UTC').days.get('2026-09-27')).toBeCloseTo(0.12, 12);
    expect(sumHours(legacy, HAIKU).counts).toMatchObject({ input: 400_000, longInput: 200_000 });
    // Its 30 days' totals, one call in them: the scorecard's month.
    const single = { ...legacy, models: { [HAIKU]: { ...legacy.models[HAIKU]!, calls: 1, input: 200_000, h: {} } } } as unknown as StoredProfile;
    expect(windowCost(single)).toBeCloseTo(0.1, 12);
  });
});
