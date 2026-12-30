import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runReader } from './helpers/usageReader.js';
import { HOUR_FIELDS, hourMix, usageFromReader, type AgentUsage } from '../src/orchestrator/usage/usage.js';
import { CACHE_WRITE_1H_MULTIPLIER, CACHE_WRITE_MULTIPLIER, estimateCost, priceList } from '../src/orchestrator/usage/pricing.js';
import { coverageDays, scoreAgent, windowCost, type StoredProfile } from '../src/orchestrator/usage/modelScorecard.js';
import { dailyCosts } from '../src/orchestrator/usage/budgets.js';
import { agentCost, mixesInWindow, priceParts, spendSeries } from '../src/orchestrator/usage/agentCosts.js';
import { afterFigures, beforeFigures, sumHours } from '../src/orchestrator/usage/modelLedger.js';
import { dayRates } from '../src/orchestrator/usage/fleetUsage.js';
import { tokenHealthRow } from '../src/orchestrator/usage/tokenHealth.js';
import { addMix, priceMix, type TokenMix } from '../src/domain/modelOptions.js';
import { Store } from '../src/store/store.js';
import type { Agent } from '../src/domain/types.js';

/**
 * HB-1978: a cache write is priced by the cache it went to. Anthropic prices
 * a write to the five-minute cache at 1.25 times the input price and one to
 * the one-hour cache at 2 times; Haiku 5.5 over 100,000 prompt tokens at
 * those shares of its long-prompt input price ($0.625 and $1 per million).
 * OpenClaw 2026.9.8 (its npm package, packages/ai/src/providers/anthropic-usage.ts
 * readAnthropicCacheWriteUsage) records Anthropic's
 * `cache_creation.ephemeral_1h_input_tokens` as `cacheWrite1h` in an assistant
 * message's usage, the part of `cacheWrite` (all the writes) that went to the
 * one-hour cache, and prices it so itself (usage-cost: 5-minute at its rate,
 * one-hour at 2 × input). Where a transcript does not say, every write is at
 * the five-minute rate, as before. Made-up calls of an invented agent.
 */

const HOUR = 3_600_000, DAY = 86_400_000;
const NOW = Date.now();
const HAIKU = 'claude-haiku-5-5', SONNET = 'claude-sonnet-5-5';
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
// A short Haiku 5.5 call, 6,000 of its 10,000 writes to the one-hour cache:
// (2,000 + 1.25 × 4,000 + 2 × 6,000 + 0.1 × 30,000) × $0.10 + 1,000 × $0.50 = $0.0027 (all five-minute: $0.00225).
const SHORT1H: Usage = { input: 2_000, output: 1_000, cacheRead: 30_000, cacheWrite: 10_000, cacheWrite1h: 6_000 };
// A long one (180,000 prompt tokens), all its writes one-hour: (20,000 + 2 × 10,000 + 0.1 × 150,000) × $0.50 + 2,000 × $2.50 = $0.0325 (five-minute: $0.02875).
const LONG1H: Usage = { input: 20_000, output: 2_000, cacheRead: 150_000, cacheWrite: 10_000, cacheWrite1h: 10_000 };
// Anthropic said none were one-hour (0), and a transcript that does not say: both the five-minute rate. (1,000 + 1.25 × 4,000) × $0.10 + 100 × $0.50 = $0.00065.
const FIVE: Usage = { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 4_000, cacheWrite1h: 0 };
const PLAIN: Usage = { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 4_000 };
// Sonnet 5.5 (cache reads at a twentieth): (1,000 + 2 × 8,000 + 0.05 × 20,000) × $2 + 500 × $10 = $0.041 (five-minute: $0.029).
const SONNET1H: Usage = { input: 1_000, output: 500, cacheRead: 20_000, cacheWrite: 8_000, cacheWrite1h: 8_000 };
// The same Sonnet call on Haiku 5.5, a what-if: (1,000 + 2 × 8,000 + 0.1 × 20,000) × $0.10 + 500 × $0.50 = $0.00215.
const SONNET_ON_HAIKU_USD = 0.00215;

const SHORT1H_USD = 0.0027, LONG1H_USD = 0.0325, FIVE_USD = 0.00065, SONNET1H_USD = 0.041;
const HAIKU_USD = 10 * SHORT1H_USD + 10 * LONG1H_USD + 2 * FIVE_USD; // 0.3533
const HAIKU_5M_USD = 10 * 0.00225 + 10 * 0.02875 + 2 * FIVE_USD; // 0.3113: every write at the five-minute rate, as before
const ALL_USD = HAIKU_USD + SONNET1H_USD;

/** These calls, 20 minutes apart from 20 hours ago, as the usage reader counts them from the agent's transcripts, and agentUsage's reading of that. */
function readingOf(calls: Array<[string, Usage]>): AgentUsage {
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
  return usageFromReader(out);
}
function reading(): AgentUsage {
  const calls: Array<[string, Usage]> = [];
  for (let i = 0; i < 10; i++) calls.push([HAIKU, SHORT1H], [HAIKU, LONG1H]);
  calls.push([HAIKU, FIVE], [HAIKU, PLAIN], [SONNET, SONNET1H]);
  return readingOf(calls);
}
const stored = (u: AgentUsage) => ({ profile: { ...u.profile!, purpose: '' } as StoredProfile, at: new Date(NOW).toISOString() });
const field = (f: (typeof HOUR_FIELDS)[number]) => HOUR_FIELDS.indexOf(f);
const sumField = (h: Record<string, number[]>, f: (typeof HOUR_FIELDS)[number]) => Object.values(h).reduce((s, v) => s + (v[field(f)] ?? 0), 0);

describe('cache writes are priced by the cache they went to, where the transcripts say (HB-1978)', () => {
  it('five-minute writes at 1.25 times input, one-hour at 2 times; Haiku 5.5 over 100,000 prompt tokens at $0.625 and $1 a million', () => {
    expect([CACHE_WRITE_MULTIPLIER, CACHE_WRITE_1H_MULTIPLIER]).toEqual([1.25, 2]);
    expect(priceMix(HAIKU, { ...SHORT1H, calls: 1 })).toBeCloseTo(SHORT1H_USD, 12);
    expect(priceMix(HAIKU, { ...LONG1H, calls: 1 })).toBeCloseTo(LONG1H_USD, 12);
    expect(priceMix(HAIKU, { ...LONG1H, long: LONG1H })).toBeCloseTo(LONG1H_USD, 12);
    expect(priceMix(SONNET, SONNET1H)).toBeCloseTo(SONNET1H_USD, 12);
    // Not said, or said none: the five-minute rate.
    expect(priceMix(HAIKU, FIVE)).toBeCloseTo(FIVE_USD, 12);
    expect(priceMix(HAIKU, PLAIN)).toBeCloseTo(FIVE_USD, 12);
    // Part by part: the writes' part is each at its rate; a million long writes, all one-hour, $1; all five-minute, $0.625.
    const parts = priceParts(HAIKU, { ...SHORT1H, calls: 1 })!;
    expect(parts.cacheWrite).toBeCloseTo((1.25 * 4_000 + 2 * 6_000) * 0.1 / 1e6, 12);
    expect(parts.input + parts.cacheWrite + parts.cacheRead + parts.output).toBeCloseTo(SHORT1H_USD, 12);
    const longWrites = (h: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6, cacheWrite1h: h, calls: 1 });
    expect(priceParts(HAIKU, longWrites(1e6))!.cacheWrite).toBeCloseTo(1, 12);
    expect(priceParts(HAIKU, longWrites(0))!.cacheWrite).toBeCloseTo(0.625, 12);
    // More one-hour writes than writes, or a count that is no count: never more than the writes, never less than none.
    expect(priceMix(HAIKU, { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: 5_000 })).toBeCloseTo(2 * 1_000 * 0.1 / 1e6, 15);
    expect(priceMix(HAIKU, { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: -5 })).toBeCloseTo(1.25 * 1_000 * 0.1 / 1e6, 15);
    expect(priceMix(HAIKU, { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: Number.NaN })).toBeCloseTo(1.25 * 1_000 * 0.1 / 1e6, 15);
  });

  it('mixes added keep their one-hour writes, their long calls\' too', () => {
    const sum = addMix(addMix({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...LONG1H, calls: 1 }), { ...SHORT1H, calls: 1 }, 2);
    expect(sum).toMatchObject({ cacheWrite: 30_000, cacheWrite1h: 22_000, long: { cacheWrite: 10_000, cacheWrite1h: 10_000 } });
    expect(priceMix(HAIKU, sum)).toBeCloseTo(LONG1H_USD + 2 * SHORT1H_USD, 12);
    // A mix with none adds none, and says none.
    expect(addMix({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, PLAIN)).not.toHaveProperty('cacheWrite1h');
  });

  it('a mix of one long call that others are added to keeps that call\'s tier, and is one call no longer', () => {
    const sum = addMix({ ...LONG1H, calls: 1 }, { ...SHORT1H, calls: 1 });
    expect(sum).not.toHaveProperty('calls');
    expect(sum.long).toEqual(LONG1H);
    expect(priceMix(HAIKU, sum)).toBeCloseTo(LONG1H_USD + SHORT1H_USD, 12);
  });

  it('the price list says both rates, the long-prompt ones too', () => {
    const haiku = priceList().find((r) => r.id === HAIKU)!;
    expect(haiku).toMatchObject({ cacheWrite: 0.125, cacheWrite1h: 0.2, long: { cacheWrite: 0.625, cacheWrite1h: 1 } });
    expect(priceList().find((r) => r.id === 'claude-opus-4-8')).toMatchObject({ cacheWrite: 6.25, cacheWrite1h: 10 });
  });

  it('the reading (lifetime, by model) and the 30-day profile count the one-hour writes apart, and price them so', () => {
    const u = reading();
    const haiku = u.byModel.find((m) => m.model === HAIKU)!;
    expect(haiku).toMatchObject({ cacheWrite: 10 * 20_000 + 8_000, cacheWrite1h: 10 * 16_000 });
    expect(haiku.long).toEqual({ input: 10 * LONG1H.input, output: 10 * LONG1H.output, cacheRead: 10 * LONG1H.cacheRead, cacheWrite: 10 * LONG1H.cacheWrite, cacheWrite1h: 10 * LONG1H.cacheWrite1h! });
    const c = estimateCost(u.byModel);
    expect(c.low).toBeCloseTo(ALL_USD, 9);
    expect(c.high).toBeCloseTo(ALL_USD, 9);
    expect(HAIKU_USD).not.toBeCloseTo(HAIKU_5M_USD, 2);
    const p = stored(u);
    expect(p.profile.models[HAIKU]).toMatchObject({ cacheWrite1h: 10 * 16_000, long: { cacheWrite1h: 10 * 10_000 } });
    expect(sumField(p.profile.models[HAIKU]!.h!, 'cacheWrite1h')).toBe(10 * 16_000);
    expect(sumField(p.profile.models[HAIKU]!.h!, 'longCacheWrite1h')).toBe(10 * 10_000);
    expect(windowCost(p.profile)).toBeCloseTo(ALL_USD, 9);
    // A what-if of the Sonnet calls on Haiku 5.5: its one-hour writes at Haiku's one-hour rate.
    expect(priceMix(HAIKU, p.profile.models[SONNET]!)).toBeCloseTo(SONNET_ON_HAIKU_USD, 12);
  });

  it('the hour buckets: budgets’ days, the cost badges’ window, the fleet’s day rates and the model ledger', () => {
    const p = stored(reading());
    const days = dailyCosts(p.profile, 'UTC').days;
    expect([...days.values()].reduce((s, x) => s + x, 0)).toBeCloseTo(ALL_USD, 9);
    const window = mixesInWindow(p.profile, 48, NOW);
    expect(priceMix(HAIKU, window.get(HAIKU)!)).toBeCloseTo(HAIKU_USD, 9);
    const rates = dayRates(p.profile, (h) => h.slice(0, 10));
    const tokensOn = new Map<string, number>();
    for (const s of Object.values(p.profile.models)) {
      for (const [h, v] of Object.entries(s.h ?? {})) tokensOn.set(h.slice(0, 10), (tokensOn.get(h.slice(0, 10)) ?? 0) + v[1]! + v[2]! + v[3]! + v[4]!);
    }
    expect([...rates].reduce((s, [d, rate]) => s + rate * tokensOn.get(d)!, 0)).toBeCloseTo(ALL_USD, 9);
    expect(sumHours(p.profile, HAIKU).counts).toMatchObject({ cacheWrite1h: 10 * 16_000, longCacheWrite1h: 10 * 10_000 });
    const after = afterFigures(p, HAIKU, new Date(NOW - DAY).toISOString())!;
    expect(after.monthlyUSD).toBe(Math.round(HAIKU_USD * 30 * 100) / 100);
    const sonnet = afterFigures(p, SONNET, new Date(NOW - DAY).toISOString())!;
    expect(priceMix(HAIKU, sonnet.tokens)).toBeCloseTo(SONNET_ON_HAIKU_USD, 12);
  });

  it('token health’s 30-day cost split, and the home screen’s cost badge', () => {
    const u = reading();
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', model: HAIKU, createdAt: new Date(NOW - 30 * DAY).toISOString() } as unknown as Agent;
    const row = tokenHealthRow(agent, { profile: { name: 'Key', vendor: 'anthropic', kind: 'api_key' } as never, provider: 'anthropic', id: HAIKU },
      { health: u.health!, at: new Date(NOW).toISOString() }, { now: NOW, marks: [], consults: [], incidents: [] });
    expect(row.cost30d!.total).toBe(Math.round(ALL_USD * 100) / 100);
    expect(Math.round(ALL_USD * 100)).not.toBe(Math.round((HAIKU_5M_USD + 0.029) * 100));
    const badge = agentCost(agent, stored(u), { kind: 'api_key', vendor: 'anthropic' }, 7, NOW);
    expect(badge.cost).toBe(Math.round(ALL_USD * 100) / 100);
  });

  it('an hour bucket from before the one-hour fields (17 numbers) prices every write at the five-minute rate', () => {
    const old = HOUR_FIELDS.slice(0, 17).map((f) => (f === 'calls' ? 1 : f === 'cacheWrite' ? 1_000 : 0));
    const mix: TokenMix = hourMix(old);
    expect(mix).not.toHaveProperty('cacheWrite1h');
    expect(priceMix(HAIKU, mix)).toBeCloseTo(1.25 * 1_000 * 0.1 / 1e6, 15);
  });

  it('the reader takes no more one-hour writes than writes, and nothing that is not a count', () => {
    const u = readingOf([[HAIKU, { input: 10, output: 10, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: 5_000 }], [HAIKU, { input: 10, output: 10, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: 'many' as unknown as number }]]);
    expect(u.byModel[0]).toMatchObject({ cacheWrite: 2_000, cacheWrite1h: 1_000 });
    expect(u.profile!.models[HAIKU]).toMatchObject({ cacheWrite1h: 1_000 });
  });
});

// ---- The review of HB-1978: each figure a count, each tier judged on whole calls, each place that prices a call. ----

type Health = NonNullable<AgentUsage['health']>;
const tokensOf = (u: Usage) => u.input + u.output + u.cacheRead + u.cacheWrite;
// A long Haiku 5.5 call, 40,000 of its 60,000 writes to the one-hour cache, 20,000 to the five-minute one:
// (20,000 + 1.25 × 20,000 + 2 × 40,000 + 0.1 × 100,000) × $0.50 + 4,000 × $2.50 = $0.0775 (all five-minute: $0.0625).
const MIXED_LONG: Usage = { input: 20_000, output: 4_000, cacheRead: 100_000, cacheWrite: 60_000, cacheWrite1h: 40_000 };
const MIXED_LONG_USD = 0.0775;
/** A store with one owner's agent on an API key, Haiku 5.5, created 30 days ago, and this profile stored for it. */
function storeWith(p: { profile: StoredProfile; at: string }) {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: 'owner-1', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: 'owner-1', name: 'Family key', vendor: 'anthropic', kind: 'api_key', model: HAIKU, secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: 'owner-1', name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'mock://a1',
    persona: '', sharedMemory: false, createdAt: new Date(NOW - 30 * DAY).toISOString(), updatedAt: 'now' } as unknown as Agent);
  store.setModelProfile('a1', p.profile, p.at);
  return store;
}

describe('what the reader takes from a transcript (HB-1978 review)', () => {
  it('a one-hour count is a whole number of tokens: a fraction, a numeric string or a negative beside a valid one is none, and its writes are at the five-minute rate', () => {
    const write = (cacheWrite1h: unknown): Usage => ({ input: 10, output: 10, cacheRead: 0, cacheWrite: 1_000, cacheWrite1h: cacheWrite1h as number });
    const u = readingOf([[HAIKU, write(600)], [HAIKU, write(999.5)], [HAIKU, write('600')], [HAIKU, write(-5)]]);
    expect(u.byModel[0]).toMatchObject({ cacheWrite: 4_000, cacheWrite1h: 600 });
    expect(u.profile!.models[HAIKU]).toMatchObject({ cacheWrite: 4_000, cacheWrite1h: 600 });
    expect(sumField(u.profile!.models[HAIKU]!.h!, 'cacheWrite1h')).toBe(600);
    expect((u.health as Health).split.chat[HAIKU]![8]).toBe(600);
    // (40 + 1.25 × 3,400 + 2 × 600) × $0.10 + 40 × $0.50.
    expect(estimateCost(u.byModel).low).toBeCloseTo(((40 + 1.25 * 3_400 + 2 * 600) * 0.1 + 40 * 0.5) / 1e6, 15);
  });

  it('a model named "constructor" or "toString" is a model like any other, beside a priced one', () => {
    const odd: Usage = { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 };
    const u = readingOf([[HAIKU, SHORT1H], ['constructor', odd], ['toString', odd], ['constructor', odd]]);
    expect(u.byModel.map((m) => [m.model, m.calls, m.tokens]).sort()).toEqual([['constructor', 2, 400], [HAIKU, 1, tokensOf(SHORT1H)], ['toString', 1, 200]].sort());
    expect(Object.keys(u.profile!.models).sort()).toEqual(['constructor', HAIKU, 'toString'].sort());
    expect(u.profile!.models.constructor).toMatchObject({ calls: 2, input: 200, output: 200 });
    expect((u.health as Health).split.chat.constructor).toEqual([200, 200, 0, 0]);
    expect(u.totalTokens).toBe(tokensOf(SHORT1H) + 600);
    // Priced: the Haiku call; no price known: the other two, never NaN.
    const c = estimateCost(u.byModel);
    expect(c.low).toBeCloseTo(SHORT1H_USD, 12);
    expect(c.partial).toBe(true);
    expect(Number.isFinite(c.high)).toBe(true);
  });

  it('the reading says all its one-hour writes, a part of its writes and never added to its tokens again', () => {
    const u = reading();
    expect(u.cacheWrite1h).toBe(10 * 16_000 + 8_000);
    expect(u.cacheWrite).toBe(10 * 20_000 + 4_000 + 4_000 + 8_000);
    expect(u.totalTokens).toBe(10 * tokensOf(SHORT1H) + 10 * tokensOf(LONG1H) + tokensOf(FIVE) + tokensOf(PLAIN) + tokensOf(SONNET1H));
    expect(u.totalTokens).toBe(u.input + u.output + u.cacheRead + u.cacheWrite);
    // A reading with none says none.
    expect(readingOf([[HAIKU, PLAIN]])).not.toHaveProperty('cacheWrite1h');
  });
});

describe('a call is long by its whole prompt, judged before a window takes its share (HB-1978 review)', () => {
  // A Haiku 5.5 call of exactly 100,000 prompt tokens, 30,000 of its writes one-hour: the base tier.
  // (1,000 + 1.25 × 20,000 + 2 × 30,000 + 0.1 × 49,000) × $0.10 + 500 × $0.50 = $0.00934.
  const AT: Usage = { input: 1_000, output: 500, cacheRead: 49_000, cacheWrite: 50_000, cacheWrite1h: 30_000 };
  // One more input token: over it, the long tier. (1,001 + 25,000 + 60,000 + 4,900) × $0.50 + 500 × $2.50 = $0.0467005.
  const OVER: Usage = { ...AT, input: 1_001 };
  it('100,000 is the base tier and 100,001 the long one, in every share of its hour a window takes', () => {
    for (const [call, usd] of [[AT, 0.00934], [OVER, 0.0467005]] as const) {
      const p = stored(readingOf([[HAIKU, call]])).profile;
      const [key] = Object.keys(p.models[HAIKU]!.h!);
      const start = Date.parse(`${key}:00:00Z`), now = start + 2 * HOUR;
      expect(priceMix(HAIKU, mixesInWindow(p, 2, now).get(HAIKU)!)).toBeCloseTo(usd, 12);
      for (let minutes = 1; minutes < 60; minutes++) {
        // The window starts `minutes` before the hour ends: that share of the call, at its own tier.
        const hours = (now - (start + HOUR - minutes * 60_000)) / HOUR;
        expect(priceMix(HAIKU, mixesInWindow(p, hours, now).get(HAIKU)!), `${tokensOf(call)} at ${minutes} min`).toBeCloseTo(usd * minutes / 60, 12);
      }
      expect([...dailyCosts(p, 'UTC').days.values()].reduce((s, x) => s + x, 0)).toBeCloseTo(usd, 12);
      expect(priceMix(HAIKU, afterFigures({ profile: p, at: new Date(NOW).toISOString() }, HAIKU, new Date(NOW - DAY).toISOString())!.tokens)).toBeCloseTo(usd, 12);
    }
  });

  it('an hour of one call from before the long fields, so judged too: 100,000 base, 100,001 long, whatever the share', () => {
    const old = (input: number) => [1, input, 500, 49_000, 50_000, 1, 0, 0, 0, 0, 0, 0, 0];
    for (const w of [0.55, 1 / 3, 0.9, 0.1]) {
      expect(hourMix(old(1_000), w).long, `${w}`).toBeUndefined();
      expect(priceMix(HAIKU, hourMix(old(1_000), w))).toBeCloseTo(w * ((1_000 + 1.25 * 50_000 + 4_900) * 0.1 + 250) / 1e6, 12);
      expect(priceMix(HAIKU, hourMix(old(1_001), w))).toBeCloseTo(w * ((1_001 + 1.25 * 50_000 + 4_900) * 0.5 + 1_250) / 1e6, 12);
    }
  });
});

describe('an hour, a profile or a health mix with a figure that is no count (HB-1978 review)', () => {
  const at = (h: number) => new Date(NOW - h * HOUR).toISOString().slice(0, 13);
  /** An hour bucket of these fields, the rest none. */
  const bucket = (f: Partial<Record<(typeof HOUR_FIELDS)[number], unknown>>) => HOUR_FIELDS.map((k) => f[k] ?? 0);
  const profileOf = (h: Record<string, unknown>, totals: Record<string, unknown> = { calls: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 200 }) => ({
    profile: { since: NOW - 30 * DAY, hourly: true, promptErrors: 0, crons: 0, firstCall: NOW - 30 * DAY, models: { [HAIKU]: { ...totals, turns: 0, toolTurns: 0, toolCalls: 0, failedTurns: 0, h } } } as unknown as StoredProfile,
    at: new Date(NOW).toISOString(),
  });

  it('each hour is checked before it is added: one hour\'s negative takes nothing from another\'s one-hour writes, and the ledger and the budgets agree', () => {
    const p = profileOf({
      [at(5)]: bucket({ calls: 1, cacheWrite: 100, cacheWrite1h: 100 }),
      [at(4)]: bucket({ calls: 1, cacheWrite: 100, cacheWrite1h: -100 }),
      // A numeric string, an hour that is no list, one whose long part is more than the hour, and one-hour writes more than its writes.
      [at(3)]: bucket({ calls: 1, input: '1000', output: 10 }),
      [at(2)]: 'garbage',
      [at(1)]: bucket({ calls: 1, input: 50, longInput: 500, cacheWrite: 10, cacheWrite1h: 40, longCacheWrite: 10, longCacheWrite1h: 40 }),
    });
    expect(sumHours(p.profile, HAIKU).counts).toMatchObject({ calls: 4, input: 50, output: 10, cacheWrite: 210, cacheWrite1h: 110, longInput: 50, longCacheWrite: 10, longCacheWrite1h: 10 });
    // Base: 100 at 1.25 and 100 at 2, 10 output; long: 50 input and 10 one-hour writes at the long rate.
    const usd = ((1.25 * 100 + 2 * 100) * 0.1 + 10 * 0.5 + (50 + 2 * 10) * 0.5) / 1e6;
    expect([...dailyCosts(p.profile, 'UTC').days.values()].reduce((s, x) => s + x, 0)).toBeCloseTo(usd, 15);
    expect(priceMix(HAIKU, afterFigures(p, HAIKU, new Date(NOW - DAY).toISOString())!.tokens)).toBeCloseTo(usd, 15);
    expect(priceMix(HAIKU, mixesInWindow(p.profile, 24, NOW).get(HAIKU)!)).toBeCloseTo(usd, 15);
  });

  it('a profile\'s totals (no hours) and a health mix: a numeric string or a negative is none', () => {
    const totals = { calls: 1, input: '5000', output: 100, cacheRead: -50, cacheWrite: 1_000, cacheWrite1h: '1000' };
    const p = profileOf({}, totals);
    p.profile.hourly = false;
    // (1.25 × 1,000) × $0.10 + 100 × $0.50: the string input, the negative cache reads and the string one-hour writes are none.
    const usd = (1.25 * 1_000 * 0.1 + 100 * 0.5) / 1e6;
    expect(windowCost(p.profile)).toBeCloseTo(usd, 15);
    expect(priceMix(HAIKU, beforeFigures(p, HAIKU, new Date(NOW).toISOString())!.tokens)).toBeCloseTo(usd, 15);
    const u = readingOf([[HAIKU, PLAIN]]);
    const health = { ...u.health!, split: { chat: { [HAIKU]: [100_000, '100000', -5, 100_000, 0, 0, 0, 0, '100000', 0] }, followup: {}, scheduled: {} } } as unknown as Health;
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', model: HAIKU } as unknown as Agent;
    const row = tokenHealthRow(agent, { profile: { name: 'Key', vendor: 'anthropic', kind: 'api_key' } as never, provider: 'anthropic', id: HAIKU },
      { health, at: new Date(NOW).toISOString() }, { now: NOW, marks: [], consults: [], incidents: [] });
    // (100,000 + 1.25 × 100,000) × $0.10 = $0.0225.
    expect(row.cost30d!.chat).toBe(0.02);
    expect(row.cost30d!.total).toBe(0.02);
  });
});

describe('figures stored before the one-hour fields read as they were written (HB-1978 review)', () => {
  // Every position its own value: calls, input, output, cache reads, cache writes, turns, tool turns, tool calls,
  // failed, malformed, tool failed, limited turns, truncated, then the long calls' input, output, cache reads, cache writes.
  const OLD_HOUR = [1, 100_100, 100_200, 100_300, 100_400, 5, 6, 7, 8, 9, 10, 11, 12, 50_100, 50_200, 50_300, 50_400];
  // Base part (50,000 each): (50,000 + 1.25 × 50,000 + 0.1 × 50,000) × $0.10 + 50,000 × $0.50 = $0.03675;
  // long part: (50,100 + 1.25 × 50,400 + 0.1 × 50,300) × $0.50 + 50,200 × $2.50 = $0.184565. Every write five-minute.
  const OLD_USD = 0.221315;
  const OLD_MIX = { input: 100_100, output: 100_200, cacheRead: 100_300, cacheWrite: 100_400, long: { input: 50_100, output: 50_200, cacheRead: 50_300, cacheWrite: 50_400 } };

  it('a 17-number hour: each counter where it was, no one-hour writes, the five-minute price', () => {
    expect(hourMix(OLD_HOUR)).toEqual(OLD_MIX);
    expect(priceMix(HAIKU, hourMix(OLD_HOUR))).toBeCloseTo(OLD_USD, 12);
    const p = { since: NOW - 30 * DAY, hourly: true, promptErrors: 0, crons: 0, firstCall: 0, models: { [HAIKU]: { calls: 1, input: 100_100, output: 100_200, cacheRead: 100_300, cacheWrite: 100_400, turns: 5, toolTurns: 6, toolCalls: 7, failedTurns: 8,
      h: { [new Date(NOW - 2 * HOUR).toISOString().slice(0, 13)]: OLD_HOUR } } } } as unknown as StoredProfile;
    expect(sumHours(p, HAIKU).counts).toEqual({ calls: 1, input: 100_100, output: 100_200, cacheRead: 100_300, cacheWrite: 100_400, turns: 5, toolTurns: 6, toolCalls: 7, failed: 8, malformed: 9, toolFailed: 10, limitedTurns: 11, truncated: 12,
      longInput: 50_100, longOutput: 50_200, longCacheRead: 50_300, longCacheWrite: 50_400, cacheWrite1h: 0, longCacheWrite1h: 0 });
    expect([...dailyCosts(p, 'UTC').days.values()].reduce((s, x) => s + x, 0)).toBeCloseTo(OLD_USD, 12);
  });

  it('a stored model reading and a profile\'s model with no one-hour field, and an 8-number health mix: the five-minute price', () => {
    const byModel = JSON.parse(JSON.stringify([{ model: HAIKU, tokens: 401_000, sessions: 1, calls: 1, ...OLD_MIX }])) as AgentUsage['byModel'];
    expect(estimateCost(byModel).low).toBeCloseTo(OLD_USD, 12);
    expect(priceMix(HAIKU, { ...OLD_MIX, calls: 1 })).toBeCloseTo(OLD_USD, 12);
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', model: HAIKU } as unknown as Agent;
    const u = readingOf([[HAIKU, PLAIN]]);
    const health = { ...u.health!, split: { chat: { [HAIKU]: [100_100, 100_200, 100_300, 100_400, 50_100, 50_200, 50_300, 50_400] }, followup: {}, scheduled: {} } } as unknown as Health;
    const row = tokenHealthRow(agent, { profile: { name: 'Key', vendor: 'anthropic', kind: 'api_key' } as never, provider: 'anthropic', id: HAIKU },
      { health, at: new Date(NOW).toISOString() }, { now: NOW, marks: [], consults: [], incidents: [] });
    expect(row.cost30d!.chat).toBe(Math.round(OLD_USD * 100) / 100);
  });
});

describe('every place a call is priced, with a long call that wrote to both caches (HB-1978 review)', () => {
  it('mixes added at a share keep that share of their long calls\' one-hour writes', () => {
    const half = addMix({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...MIXED_LONG, long: MIXED_LONG }, 0.5);
    expect(half).toMatchObject({ cacheWrite: 30_000, cacheWrite1h: 20_000, long: { cacheWrite: 30_000, cacheWrite1h: 20_000 } });
    expect(priceMix(HAIKU, half)).toBeCloseTo(MIXED_LONG_USD / 2, 12);
  });

  it('the price list, older models too: every write rate 1.25 and 2 times its input, the long-prompt ones too; and each model prices them so', () => {
    const rows = priceList();
    expect(rows.some((r) => r.legacy)).toBe(true);
    for (const r of rows) {
      expect(r.cacheWrite, r.id).toBeCloseTo(r.input * 1.25, 12);
      expect(r.cacheWrite1h, r.id).toBeCloseTo(r.input * 2, 12);
      if (r.long) expect(r.long.cacheWrite1h, r.id).toBeCloseTo(r.long.input * 2, 12);
      const writes = (h: number) => priceMix(r.id, { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6, cacheWrite1h: h });
      expect(writes(0), r.id).toBeCloseTo(r.cacheWrite, 9);
      expect(writes(1e6), r.id).toBeCloseTo(r.cacheWrite1h!, 9);
      expect(writes(4e5), r.id).toBeCloseTo(0.6 * r.cacheWrite + 0.4 * r.cacheWrite1h!, 9);
    }
  });

  it('the scorecard, the Usage chart and the model ledger from 30 days\' totals', () => {
    const calls: Array<[string, Usage]> = [];
    for (let i = 0; i < 10; i++) calls.push([HAIKU, MIXED_LONG], [HAIKU, SHORT1H]);
    const p = stored(readingOf(calls));
    const usd = 10 * MIXED_LONG_USD + 10 * SHORT1H_USD;
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', createdAt: new Date(NOW - 30 * DAY).toISOString(), persona: '' } as unknown as Agent;
    const row = scoreAgent(agent, { id: 'p1', name: 'Family key', vendor: 'anthropic', kind: 'api_key', model: HAIKU, models: [HAIKU] }, p, { now: NOW });
    expect(row.monthlyUSD).toBe(Math.round(usd * 30 / coverageDays(p.profile, NOW, agent.createdAt) * 100) / 100);
    expect(spendSeries(storeWith(p), 'owner-1', 'day', { now: NOW, tz: 'UTC' }).totals.cost).toBe(Math.round(usd * 100) / 100);
    // A profile from before the hours: the ledger's figures from its totals.
    const totalsOnly = { ...p, profile: { ...p.profile, hourly: false, models: Object.fromEntries(Object.entries(p.profile.models).map(([m, s]) => [m, { ...s, h: undefined }])) } as StoredProfile };
    expect(priceMix(HAIKU, beforeFigures(totalsOnly, HAIKU, new Date(NOW).toISOString())!.tokens)).toBeCloseTo(usd, 12);
  });

  it('token health: chat, follow-ups and scheduled tasks each, and a task\'s cost a run', () => {
    const { code, out } = runReader((root) => {
      const sessions = join(root, 'garden-notes', 'sessions');
      mkdirSync(sessions, { recursive: true });
      const line = (sid: string, i: number, usage: Usage, provenance?: object) => {
        const at = new Date(NOW - 20 * HOUR + i * 20 * 60_000).toISOString();
        return [JSON.stringify({ type: 'message', id: `${sid}u${i}`, timestamp: at, message: { role: 'user', content: [{ type: 'text', text: 'Water the seedlings?' }], ...(provenance ? { provenance } : {}) } }),
          JSON.stringify({ type: 'message', id: `${sid}c${i}`, timestamp: at, message: { role: 'assistant', model: HAIKU, usage, stopReason: 'stop' } })].join('\n');
      };
      writeFileSync(join(sessions, 'chat.jsonl'), line('chat', 0, MIXED_LONG));
      writeFileSync(join(sessions, 'follow.jsonl'), line('follow', 1, SHORT1H, { kind: 'inter_session' }));
      writeFileSync(join(sessions, 'cron.jsonl'), [line('cron', 2, MIXED_LONG), line('cron', 3, SHORT1H)].join('\n'));
      writeFileSync(join(sessions, 'sessions.json'), JSON.stringify({ 'agent:garden-notes:cron:seed-check': { sessionId: 'cron' } }));
    });
    expect(code).toBe(0);
    const u = usageFromReader(out);
    expect(u.health!.jobTokens!['seed-check']![HAIKU]).toEqual([22_000, 5_000, 130_000, 70_000, 20_000, 4_000, 100_000, 60_000, 46_000, 40_000]);
    const health = { ...u.health!, jobs: [{ id: 'seed-check', name: 'Seed check', runs: 2, ok: 2, error: 0, interrupted: 0, skipped: 0, streak: 0, first: NOW - 20 * DAY, last: NOW - HOUR, lastStatus: 'ok', rr: [] }] } as unknown as Health;
    const agent = { id: 'a1', name: 'Garden Notes', state: 'RUNNING', model: HAIKU } as unknown as Agent;
    const row = tokenHealthRow(agent, { profile: { name: 'Key', vendor: 'anthropic', kind: 'api_key' } as never, provider: 'anthropic', id: HAIKU },
      { health, at: new Date(NOW).toISOString() }, { now: NOW, marks: [], consults: [], incidents: [] });
    const r2 = (x: number) => Math.round(x * 100) / 100;
    expect(row.cost30d).toEqual({ chat: r2(MIXED_LONG_USD), followups: r2(SHORT1H_USD), scheduled: r2(MIXED_LONG_USD + SHORT1H_USD), total: r2(2 * MIXED_LONG_USD + 2 * SHORT1H_USD) });
    // All at the five-minute rate it would be 0.06, 0, 0.06: these are not.
    expect(row.cost30d!.chat).toBe(0.08);
    expect(row.scheduled!.perTask[0]).toMatchObject({ id: 'seed-check', costPerRunUSD: r2((MIXED_LONG_USD + SHORT1H_USD) / 2) });
    expect(row.scheduled!.perTask[0]!.costPerRunUSD).toBe(0.04);
  });
});
