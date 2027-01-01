import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';
import { computeUsagePeriod, localDay, snapshotDailyUsage } from '../src/orchestrator/usage/fleetUsage.js';
import { HOUR_FIELDS } from '../src/orchestrator/usage/usage.js';
import { windowPricing } from '../src/orchestrator/usage/agentCosts.js';
import { recordPracticeUsage } from '../src/orchestrator/usage/practiceUsage.js';
import type { Agent } from '../src/domain/types.js';

/**
 * Status → Usage by period: from the sampler's records (token counter
 * samples, calls in slots and hours), per agent and per bucket, answering at
 * once with no container in the loop. The lifetime ranking and its "~/hr"
 * average had read as live use when the use was days ago (Chris, 2026-09-25).
 */
const OWNER = 'user-o';
const NOW = Date.parse('2026-09-25T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000, H = 3_600_000;

function world(store = new Store(new Database(':memory:'))) {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'api', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/api', createdAt: 'now' });
  store.insertAIProfile({ id: 'sub', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/sub', createdAt: 'now' });
  const agent = (id: string, name: string, prof: string, state = 'RUNNING') => store.insertAgent({
    id, ownerId: OWNER, name, slug: id, state, aiProfileId: prof, hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  agent('den', 'Den', 'api'); agent('kitchen', 'Kitchen', 'sub'); agent('attic', 'Attic', 'sub', 'STOPPED');
  // Den: counter samples every 10 minutes; +400 tokens in the last hour, +5000 more earlier today, +20000 six days ago.
  store.addTokenSample('den', 'api', iso(6 * 24 * H + 10 * MIN), 100_000);
  store.addTokenSample('den', 'api', iso(6 * 24 * H), 120_000);
  store.addTokenSample('den', 'api', iso(5 * H), 120_000);
  store.addTokenSample('den', 'api', iso(4 * H), 125_000);
  store.addTokenSample('den', 'api', iso(50 * MIN), 125_000);
  store.addTokenSample('den', 'api', iso(40 * MIN), 125_300);
  store.addTokenSample('den', 'api', iso(10 * MIN), 125_400);
  // Kitchen: a counter reset (session cleared) mid-day: 900 → 200 counts 200, not −700.
  store.addTokenSample('kitchen', 'sub', iso(3 * H), 900);
  store.addTokenSample('kitchen', 'sub', iso(2 * H), 200);
  store.addTokenSample('kitchen', 'sub', iso(30 * MIN), 250);
  // Attic (stopped) used nothing recently; nothing in the last week either.
  store.addTokenSample('attic', 'sub', iso(20 * 24 * H), 5_000);
  // Calls: Den 3 in the last hour (one refused), 4 more earlier today; Kitchen 2 yesterday-ish (in the week).
  const slot = (msAgo: number) => { const d = new Date(NOW - msAgo); d.setUTCMinutes(Math.floor(d.getUTCMinutes() / 5) * 5, 0, 0); return d.toISOString().slice(0, 16); };
  store.addModelCallSlots('den', 'api', new Map([[slot(45 * MIN), { ok: 2, limited: 1, failed: 0 }], [slot(5 * H), { ok: 4, limited: 0, failed: 0 }]]));
  store.addModelCallHours('den', 'api', new Map([[iso(45 * MIN).slice(0, 13), { ok: 2, limited: 1, failed: 0 }], [iso(5 * H).slice(0, 13), { ok: 4, limited: 0, failed: 0 }]]));
  store.addModelCallHours('kitchen', 'sub', new Map([[iso(30 * H).slice(0, 13), { ok: 2, limited: 0, failed: 0 }]]));
  return store;
}

describe('computeUsagePeriod', () => {
  it('the last hour: Den +400 tokens and 3 requests (1 refused), Kitchen +50; buckets are 5 minutes', () => {
    const v = computeUsagePeriod(world(), OWNER, 'hour', NOW);
    expect(v.bucketMinutes).toBe(5);
    expect(v.buckets.length).toBeGreaterThanOrEqual(12);
    expect(v.agents.map((a) => [a.name, a.tokens, a.requests, a.limited])).toEqual([['Den', 400, 3, 1], ['Kitchen', 50, 0, 0]]);
    expect(v.totals).toEqual({ tokens: 450, requests: 3, limited: 1, failed: 0 });
    expect(v.buckets.reduce((s, b) => s + b.tokens, 0)).toBe(450);
    expect(v.buckets.reduce((s, b) => s + b.requests, 0)).toBe(3);
    // Den is API-keyed: an estimate on its current model; Kitchen is included.
    expect(v.agents[0]!.billing).toBe('api');
    expect(v.agents[0]!.cost!.low).toBeCloseTo(400 / 1e6 * 5, 6);
    expect(v.agents[1]!).toMatchObject({ billing: 'included', cost: null });
    expect(v.byBilling).toEqual({ included: 50, api: 400, local: 0 });
  });

  it('the last day: earlier hours count, a counter drop counts nothing, hourly buckets', () => {
    const v = computeUsagePeriod(world(), OWNER, 'day', NOW);
    expect(v.bucketMinutes).toBe(60);
    const den = v.agents.find((a) => a.name === 'Den')!, kitchen = v.agents.find((a) => a.name === 'Kitchen')!;
    expect(den.tokens).toBe(5_400); // 5000 four hours ago + 400 in the last hour
    expect(den.requests).toBe(7);
    expect(kitchen.tokens).toBe(50); // the drop counts nothing (a sum over sessions; night review), then +50
    expect(v.agents.map((a) => a.name)).toEqual(['Den', 'Kitchen']); // by tokens, desc; Attic used nothing
  });

  it('the last week: the six-day-old use counts, two-hour buckets, requests from the hourly table', () => {
    const v = computeUsagePeriod(world(), OWNER, 'week', NOW);
    expect(v.bucketMinutes).toBe(120);
    const den = v.agents.find((a) => a.name === 'Den')!, kitchen = v.agents.find((a) => a.name === 'Kitchen')!;
    expect(den.tokens).toBe(25_400);
    expect(den.requests).toBe(7);
    expect(kitchen.requests).toBe(2);
    expect(v.buckets.reduce((s, b) => s + b.requests, 0)).toBe(9);
  });

  it('prices a window at the agent\'s measured rate, not the input..output bracket (2026-09-28)', () => {
    const store = world();
    // Mostly cache reads: $0.60 per million tokens, where the bracket said $5..$25.
    store.setAgentTokenRate('den', 0.6 / 1e6, false, iso(0));
    const den = computeUsagePeriod(store, OWNER, 'hour', NOW).agents[0]!;
    expect(den.cost!.low).toBeCloseTo(400 * 0.6 / 1e6, 9);
    expect(den.cost!.high).toBe(den.cost!.low);
  });

  it('a window on two API sources prices each one\'s tokens at its own model (report B39, 2026-10-22)', () => {
    const store = world();
    store.insertAIProfile({ id: 'cheap', ownerId: OWNER, name: 'Cheap key', vendor: 'anthropic', kind: 'api_key', model: 'claude-haiku-4-5', secretRef: 'ai/cheap', createdAt: 'now' });
    store.addTokenSample('den', 'api', iso(8 * MIN), 1_125_400);      // +1M on Opus
    store.addTokenSample('den', 'cheap', iso(6 * MIN), 2_125_400);    // +1M on Haiku
    const den = computeUsagePeriod(store, OWNER, 'hour', NOW).agents.find((a) => a.name === 'Den')!;
    // All input: $5 per million on Opus, $1 on Haiku; not $10 at Opus's price.
    expect(den.cost!.low).toBeCloseTo((1_000_400 * 5 + 1_000_000 * 1) / 1e6, 6);
  });

  it('an all-API agent takes the window\'s own price when there is one, not the lifetime rate (HB-0067)', () => {
    const store = world();
    store.setAgentTokenRate('den', 0.6 / 1e6, false, iso(0)); // the lifetime blend
    const den = computeUsagePeriod(store, OWNER, 'hour', NOW, (id) => (id === 'den' ? 0.42 : undefined)).agents[0]!;
    expect(den.cost).toEqual({ low: 0.42, high: 0.42, partial: false });
    // No window figure (nothing priced in it): the measured rate, as before.
    expect(computeUsagePeriod(store, OWNER, 'hour', NOW, () => undefined).agents[0]!.cost!.low).toBeCloseTo(400 * 0.6 / 1e6, 9);
    // Partly on the subscription: the window's API part (windowPricing's `api`), not the lifetime blend (review of HB-1922).
    store.setAgentAIProfile('den', 'sub');
    store.addTokenSample('den', 'sub', iso(5 * MIN), 125_900);
    const mixed = computeUsagePeriod(store, OWNER, 'hour', NOW, () => 0.42).agents.find((a) => a.name === 'Den')!;
    expect(mixed.cost).toEqual({ low: 0.42, high: 0.42, partial: false });
  });

  // 2026-09-30: an unpriced model showed "est. $0.00+"; and billing followed
  // the agent's current source, not the one the tokens were spent on.
  it('an API model with no known price is marked unpriced, not priced at $0', () => {
    const store = world();
    store.insertAIProfile({ id: 'odd', ownerId: OWNER, name: 'Odd key', vendor: 'anthropic', kind: 'api_key', model: 'claude-made-up-9', secretRef: 'ai/odd', createdAt: 'now' });
    store.insertAgent({ id: 'shed', ownerId: OWNER, name: 'Shed', slug: 'shed', state: 'RUNNING', aiProfileId: 'odd', hostId: 'h1', runtimeRef: 'mock://shed', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.addTokenSample('shed', 'odd', iso(50 * MIN), 1_000);
    store.addTokenSample('shed', 'odd', iso(20 * MIN), 3_000);
    const v = computeUsagePeriod(store, OWNER, 'hour', NOW);
    const shed = v.agents.find((a) => a.name === 'Shed')!;
    expect(shed).toMatchObject({ billing: 'api', cost: null, unpriced: true, model: 'claude-made-up-9' });
    // The total still prices Den, and says it is not the whole story.
    expect(v.cost).toMatchObject({ agents: 1, partial: true });
  });

  it('tokens are billed to the source each reading was taken on', () => {
    const store = world();
    // Den moved from its API key to the subscription 30 minutes ago.
    store.setAgentAIProfile('den', 'sub');
    store.addTokenSample('den', 'sub', iso(5 * MIN), 125_900); // +500 on the subscription
    const v = computeUsagePeriod(store, OWNER, 'hour', NOW);
    const den = v.agents.find((a) => a.name === 'Den')!;
    expect(den.tokens).toBe(900);
    // Most of the hour was on the subscription: the row says so, and the API part keeps its price.
    expect(den).toMatchObject({ billing: 'included', profileName: 'Max' });
    expect(den.cost!.low).toBeCloseTo(400 / 1e6 * 5, 6);
    expect(v.byBilling).toEqual({ included: 550, api: 400, local: 0 });
  });

  it('a plan deleted once no agent uses it keeps its past tokens included, not billed API (HB-0931)', () => {
    const store = world();
    // Kitchen moved off the plan onto the key; the plan is then deleted, its readings still in the window.
    store.setAgentAIProfile('kitchen', 'api');
    store.setAgentModel('kitchen', 'claude-opus-4-8');
    store.setAgentAIProfile('attic', 'api');
    const before = computeUsagePeriod(store, OWNER, 'hour', NOW);
    store.deleteAIProfile('sub');
    expect(store.getAIProfile('sub')).toBeUndefined();
    const after = computeUsagePeriod(store, OWNER, 'hour', NOW);
    const kitchen = after.agents.find((a) => a.name === 'Kitchen')!;
    expect(kitchen).toMatchObject({ tokens: 50, billing: 'included', profileName: 'Max', cost: null });
    expect(after.byBilling).toEqual(before.byBilling);
    expect(after.byBilling.included).toBe(50);
    expect(after.cost).toEqual(before.cost);
  });

  it('a deleted source\'s tombstone stays while a reading, a change, a practice run or an agent running it names it, then goes (HB-1179)', () => {
    const store = world();
    // The tombstone's time is the clock's, so these cutoffs are too.
    const later = (days: number) => new Date(Date.now() + days * 24 * H).toISOString();
    store.setAgentAIProfile('kitchen', 'api');
    // The attic was built on the plan and not rebuilt since its switch: its container still runs it.
    store.setAgentApplied('attic', 'sub', 'claude-sonnet-5', iso(24 * H));
    store.setAgentAIProfile('attic', 'api');
    store.deleteAIProfile('sub');
    const kept = () => store.formerAIProfile('sub')?.name;
    // Kept at least as long as the readings, whatever names it.
    store.pruneSourceUsage(iso(0));
    expect(kept()).toBe('Max');
    // Its readings all older than the cutoff: the agent running it holds it.
    store.pruneSourceUsage(later(1));
    expect(kept()).toBe('Max');
    // Rebuilt onto the key: the change of source from the plan holds it, and so do a reading and a practice run on it.
    store.setAgentApplied('attic', 'api', 'claude-opus-4-8', later(2));
    store.addTokenSample('kitchen', 'sub', later(2), 300);
    store.addPracticeUsage([{ agentId: 'kitchen', run: 'run-1', model: 'claude-sonnet-5', profileId: 'sub', at: later(2), day: later(2).slice(0, 10), skill: 'recipes', status: 'ok', calls: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, usd: 0, unpricedTokens: 0 }]);
    store.pruneSourceUsage(later(1));
    expect(kept()).toBe('Max');
    store.pruneSourceUsage(later(3), later(1)); // the reading goes; the change is kept longer
    expect(kept()).toBe('Max');
    store.pruneSourceUsage(later(3)); // the change goes; the practice run is kept with the cost days
    expect(kept()).toBe('Max');
    store.pruneCostDays(later(4).slice(0, 10));
    store.pruneSourceUsage(later(3));
    expect(kept()).toBeUndefined();
    // Another deleted source of the account's, nothing naming it, younger than the cutoff: kept until the next prune past it.
    store.insertAIProfile({ id: 'spare', ownerId: OWNER, name: 'Spare key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/spare', createdAt: 'now' });
    store.deleteAIProfile('spare');
    store.pruneSourceUsage(iso(0));
    expect(store.formerAIProfile('spare')?.name).toBe('Spare key');
    store.pruneSourceUsage(later(1));
    expect(store.formerAIProfile('spare')).toBeUndefined();
  });

  it('removing an account takes the tombstones of the sources it deleted, not another account\'s (HB-1179)', () => {
    const store = world();
    store.insertAIProfile({ id: 'theirs', ownerId: 'user-other', name: 'Their key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/theirs', createdAt: 'now' });
    store.setAgentAIProfile('kitchen', 'api');
    store.setAgentAIProfile('attic', 'api');
    store.deleteAIProfile('sub');
    store.deleteAIProfile('theirs');
    // Its readings gone (the tombstones younger than the cutoff stay).
    store.pruneSourceUsage(iso(-H));
    expect(store.formerAIProfile('sub')?.name).toBe('Max');
    store.deleteLocalAccount(OWNER);
    expect(store.formerAIProfile('sub')).toBeUndefined();
    expect(store.formerAIProfile('theirs')?.name).toBe('Their key');
  });

  it('a removed account\'s own deleted agents\' readings and practice runs keep none of its tombstones (review of HB-1179)', () => {
    const store = world();
    const tombstone = (id: string) => (store as unknown as { db: Database.Database }).db
      .prepare('SELECT owner_id FROM ai_profile_tombstones WHERE id = ?').get(id) as { owner_id: string | null } | undefined;
    // The usual departure: its agents deleted first (their readings and practice runs stay, for the daily cost), then its sources, then the account.
    store.addPracticeUsage([{ agentId: 'kitchen', run: 'run-1', model: 'claude-sonnet-5', profileId: 'sub', at: iso(H), day: iso(H).slice(0, 10), skill: 'recipes', status: 'ok', calls: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, usd: 0, unpricedTokens: 0 }]);
    for (const a of ['den', 'kitchen', 'attic']) { store.setAgentState(a, 'DELETING'); store.setAgentState(a, 'DELETED'); store.scrubAgentResidue(a); }
    store.deleteAIProfile('sub');
    store.deleteAIProfile('api');
    expect(tombstone('sub')).toEqual({ owner_id: OWNER });
    store.deleteLocalAccount(OWNER);
    expect(tombstone('sub')).toBeUndefined();
    expect(tombstone('api')).toBeUndefined();
    // Their readings stay, for the daily cost.
    expect(store.latestTokenTotal('kitchen')).toBe(250);
  });

  it('a removed account\'s shared plan that another account\'s usage still names is kept, billed as a plan there, and goes with that usage (HB-1179 review)', () => {
    const store = world();
    const tombstoneOwner = (id: string) => ((store as unknown as { db: Database.Database }).db
      .prepare('SELECT owner_id FROM ai_profile_tombstones WHERE id = ?').get(id) as { owner_id: string | null } | undefined)?.owner_id;
    // Another account's agent ran on this account's shared plan, then moved to its own key.
    const B = 'user-b';
    store.insertAIProfile({ id: 'bkey', ownerId: B, name: 'B key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/bkey', createdAt: 'now' });
    store.insertAgent({ id: 'bee', ownerId: B, name: 'Bee', slug: 'bee', state: 'RUNNING', aiProfileId: 'bkey', hostId: 'h1', runtimeRef: 'mock://bee', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.addTokenSample('bee', 'sub', iso(-90 * MIN), 1_000);
    store.addTokenSample('bee', 'sub', iso(-110 * MIN), 201_000);
    store.setAgentAIProfile('kitchen', 'api');
    store.setAgentAIProfile('attic', 'api');
    store.deleteAIProfile('sub');
    store.pruneSourceUsage(iso(-H)); // this account's own readings go; the other's, later, stay
    store.deleteLocalAccount(OWNER);
    expect(store.formerAIProfile('sub')?.name).toBe('Max');
    expect(tombstoneOwner('sub')).toBeNull();
    const v = computeUsagePeriod(store, B, 'hour', NOW + 2 * H);
    expect(v.byBilling).toEqual({ included: 200_000, api: 0, local: 0 });
    // Once that usage is gone, so is the tombstone.
    store.pruneSourceUsage(new Date(Date.now() + 24 * H).toISOString());
    expect(store.formerAIProfile('sub')).toBeUndefined();
  });

  it('a few hours back: 6 hours in 15-minute bars counts the last hours, not the morning (2026-09-28)', () => {
    const v = computeUsagePeriod(world(), OWNER, '6h', NOW);
    expect(v.bucketMinutes).toBe(15);
    expect(v.buckets.length).toBeGreaterThanOrEqual(24);
    const den = v.agents.find((a) => a.name === 'Den')!;
    expect(den.tokens).toBe(5_400); // 5000 four hours ago + 400 in the last hour
    expect(computeUsagePeriod(world(), OWNER, '3h', NOW).agents.find((a) => a.name === 'Den')!.tokens).toBe(400);
    expect(computeUsagePeriod(world(), OWNER, '12h', NOW).bucketMinutes).toBe(30);
  });

  it('a busy agent read every 10 minutes fills every 5-minute bar, not every other one (review, 2026-09-29)', () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'sub', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/sub', createdAt: 'now' });
    store.insertAgent({ id: 'busy', ownerId: OWNER, name: 'Busy', slug: 'busy', state: 'RUNNING', aiProfileId: 'sub', hostId: 'h1', runtimeRef: 'mock://busy', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    // Readings on the 10-minute marks, +1000 tokens each: 500 per 5 minutes.
    for (let m = 70, total = 1000; m >= 0; m -= 10, total += 1000) store.addTokenSample('busy', 'sub', iso(m * MIN), total);
    const v = computeUsagePeriod(store, OWNER, 'hour', NOW);
    // The reading at the window's start counts (its span began before it: the first bar takes that part).
    expect(v.agents[0]!.tokens).toBe(7000);
    expect(v.buckets.reduce((s, b) => s + b.tokens, 0)).toBe(7000);
    const inner = v.buckets.filter((b) => b.at >= iso(55 * MIN) && b.at < iso(0));
    expect(inner.map((b) => b.tokens)).toEqual(Array(11).fill(500));
    // A long gap (stopped for hours) lands in the 20 minutes before its reading, not across the day.
    store.addTokenSample('busy', 'sub', iso(-5 * H), 11_000); // a reading five hours on: a later view
    const later = computeUsagePeriod(store, OWNER, 'day', NOW + 5 * H);
    expect(later.buckets.find((b) => b.at === iso(-4 * H))!.tokens).toBe(3000);
    expect(later.buckets.filter((b) => b.at > iso(0) && b.at < iso(-4 * H)).every((b) => b.tokens === 0)).toBe(true);
  });

  it('an idle agent first read 3 hours ago does not make the day or week partial (review, 2026-09-29)', () => {
    const store = world();
    store.insertAgent({ id: 'idle', ownerId: OWNER, name: 'Idle', slug: 'idle', state: 'RUNNING', aiProfileId: 'sub', hostId: 'h1', runtimeRef: 'mock://idle', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    // Its first reading found no calls in the transcripts' last 8 days, so there was nothing to backfill.
    store.addTokenSample('idle', 'sub', iso(3 * H), 42_000);
    expect(computeUsagePeriod(store, OWNER, 'day', NOW).countingSince).toBeUndefined();
    expect(computeUsagePeriod(store, OWNER, 'week', NOW).countingSince).toBeUndefined();
  });

  it('scopes to the caller', () => {
    expect(computeUsagePeriod(world(), 'someone-else', 'day', NOW).agents).toEqual([]);
  });
});

describe('GET /v1/usage/periods', () => {
  it('answers from the store for a valid period and refuses a bad one', async () => {
    const { store, f, register } = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    world(store);
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER; process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    // The route reads the real clock; the fixture's samples are a week before NOW (this failed on its own on 2026-10-02).
    const realNow = Date.now; Date.now = () => NOW;
    try {
      const r = await f.inject({ method: 'GET', url: '/v1/usage/periods?period=week', headers: { 'x-hatchabot-owner': OWNER } });
      expect(r.statusCode).toBe(200);
      expect(r.json().period).toBe('week');
      expect(r.json().agents.map((a: any) => a.name)).toEqual(['Den', 'Kitchen']);
      expect((await f.inject({ method: 'GET', url: '/v1/usage/periods?period=month', headers: { 'x-hatchabot-owner': OWNER } })).statusCode).toBe(400);
    } finally { Date.now = realNow; if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; }
  });
});

describe('the daily trend point (review, 2026-09-29)', () => {
  function withTz<T>(tz: string, f: () => T): T {
    const prev = process.env.TZ; process.env.TZ = tz;
    try { return f(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  }
  function trendWorld() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'api', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/api', createdAt: 'now' });
    store.insertAIProfile({ id: 'sub', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/sub', createdAt: 'now' });
    for (const [id, prof] of [['den', 'api'], ['kitchen', 'sub']] as const) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: prof, hostId: 'h1', runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    }
    return store;
  }

  it('days are the host\'s own: 21:00 on a UTC−4 host is that day, not the next', () => withTz('America/New_York', () => {
    const store = trendWorld();
    const now = Date.parse('2026-09-29T01:00:00.000Z'); // 21:00 on Sep 28 in New York
    expect(localDay(now)).toEqual({ day: '2026-09-28', startIso: '2026-09-28T04:00:00.000Z' });
    store.addTokenSample('kitchen', 'sub', '2026-09-28T03:50:00.000Z', 100);   // 23:50 on the 27th
    store.addTokenSample('kitchen', 'sub', '2026-09-28T04:10:00.000Z', 300);   // +200 on the 28th
    store.addTokenSample('kitchen', 'sub', '2026-09-29T00:50:00.000Z', 1000);  // +700 at 20:50
    store.addTokenSample('kitchen', 'sub', '2026-09-29T01:00:00.000Z', 1500);  // +500 at 21:00
    snapshotDailyUsage(store, now);
    expect(store.listUsageSnapshots(OWNER, 30).map((s) => [s.day, s.usedTokens])).toEqual([['2026-09-28', 1400]]);
  }));

  it('the day\'s API cost is the day\'s own use at the agent\'s rate, and a snapshot without a cost keeps it', () => withTz('UTC', () => {
    const store = trendWorld();
    const now = Date.parse('2026-09-28T12:00:00.000Z');
    store.setAgentTokenRate('den', 2 / 1e6, false, '2026-09-28T00:00:00.000Z'); // $2 per million
    store.addTokenSample('den', 'api', '2026-09-27T23:00:00.000Z', 5_000_000); // lifetime: not today's cost
    store.addTokenSample('den', 'api', '2026-09-28T11:00:00.000Z', 6_000_000); // +1M today
    store.addTokenSample('kitchen', 'sub', '2026-09-28T11:00:00.000Z', 9_000_000); // included: no cost
    snapshotDailyUsage(store, now);
    const day = () => store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!;
    expect(day().costLow).toBeCloseTo(2, 9);
    expect(day().costHigh).toBeCloseTo(2, 9);
    // The CLI's rollup (any snapshot without a cost) leaves it alone.
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-28', totalTokens: 16_000_000, byBilling: {} });
    expect(day().costHigh).toBeCloseTo(2, 9);
    // The next pass still has it, with the new use added.
    store.addTokenSample('den', 'api', '2026-09-28T11:10:00.000Z', 6_500_000);
    snapshotDailyUsage(store, now + 600_000);
    expect(day().costHigh).toBeCloseTo(3, 9);
  }));

  it("yesterday's cost is its own tokens at its own models: a dearer model today does not reprice it (HB-1094)", () => withTz('UTC', () => {
    const store = trendWorld();
    const bucket = (input: number) => HOUR_FIELDS.map((f) => (f === 'input' ? input : f === 'calls' ? 10 : 0));
    const profileWith = (models: Record<string, Record<string, number[]>>) => ({
      since: Date.parse('2026-09-01T00:00:00Z'), hourly: true, promptErrors: 0, crons: 0, firstCall: 0,
      models: Object.fromEntries(Object.entries(models).map(([m, h]) => [m, { calls: 10, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, h }])),
    });
    // Yesterday: 1M in on haiku ($1/M), and the lifetime rate says the same.
    store.addTokenSample('den', 'api', '2026-09-27T10:00:00.000Z', 1000);
    store.addTokenSample('den', 'api', '2026-09-27T11:00:00.000Z', 1_001_000);
    store.setModelProfile('den', profileWith({ 'claude-haiku-4-5': { '2026-09-27T10': bucket(1e6) } }), '2026-09-27T11:00:00.000Z');
    store.setAgentTokenRate('den', 1 / 1e6, false, '2026-09-27T11:00:00.000Z');
    snapshotDailyUsage(store, Date.parse('2026-09-28T00:05:00.000Z'));
    const day = () => store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-27')!;
    expect(day().costLow).toBeCloseTo(1, 9);
    // Today: 1M in on opus ($5/M); the lifetime rate moves to $3/M.
    store.addTokenSample('den', 'api', '2026-09-28T09:00:00.000Z', 2_001_000);
    store.setModelProfile('den', profileWith({ 'claude-haiku-4-5': { '2026-09-27T10': bucket(1e6) }, 'claude-opus-4-8': { '2026-09-28T08': bucket(1e6) } }), '2026-09-28T09:00:00.000Z');
    store.setAgentTokenRate('den', 3 / 1e6, false, '2026-09-28T09:00:00.000Z');
    snapshotDailyUsage(store, Date.parse('2026-09-28T09:05:00.000Z'));
    expect(day().usedTokens).toBe(1_000_000);
    expect(day().costLow).toBeCloseTo(1, 9);
    expect(store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!.costLow).toBeCloseTo(5, 9);
  }));

  it('yesterday is finished on the first pass after midnight', () => withTz('UTC', () => {
    const store = trendWorld();
    store.addTokenSample('kitchen', 'sub', '2026-09-27T23:40:00.000Z', 1000);
    snapshotDailyUsage(store, Date.parse('2026-09-27T23:45:00.000Z'));
    store.addTokenSample('kitchen', 'sub', '2026-09-27T23:55:00.000Z', 1600); // after that pass, before midnight
    store.addTokenSample('kitchen', 'sub', '2026-09-28T00:05:00.000Z', 1700);
    snapshotDailyUsage(store, Date.parse('2026-09-28T00:05:00.000Z'));
    expect(store.listUsageSnapshots(OWNER, 30).map((s) => [s.day, s.usedTokens])).toEqual([['2026-09-27', 600], ['2026-09-28', 100]]);
  }));

  it('deleting an agent leaves what it already spent that day (report B38, 2026-10-22)', () => withTz('UTC', () => {
    const store = trendWorld();
    const now = Date.parse('2026-09-28T12:00:00.000Z');
    store.setAgentTokenRate('den', 2 / 1e6, false, '2026-09-28T00:00:00.000Z');
    store.addTokenSample('den', 'api', '2026-09-28T01:00:00.000Z', 5_000_000);
    store.addTokenSample('den', 'api', '2026-09-28T11:00:00.000Z', 6_000_000);   // +1M today: $2
    store.addTokenSample('kitchen', 'sub', '2026-09-28T11:00:00.000Z', 100);
    snapshotDailyUsage(store, now);
    const day = () => store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!;
    expect(day().costLow).toBeCloseTo(2, 9);
    store.setAgentState('den', 'DELETING'); store.setAgentState('den', 'DELETED');
    store.scrubAgentResidue('den');   // as the delete route does
    snapshotDailyUsage(store, now + 600_000);
    expect(day().costLow).toBeCloseTo(2, 9);
    expect(day().usedTokens).toBe(1_000_000);
  }));

  it("an owner's last agent deleted after its final reading: yesterday's point still takes that reading (review R19)", () => withTz('UTC', () => {
    const store = trendWorld();
    store.addTokenSample('den', 'api', '2026-09-28T10:00:00.000Z', 1000);
    store.addTokenSample('den', 'api', '2026-09-28T11:00:00.000Z', 1500);   // +500 by noon
    snapshotDailyUsage(store, Date.parse('2026-09-28T12:00:00.000Z'));
    const day = () => store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!;
    expect(day().usedTokens).toBe(500);
    store.addTokenSample('den', 'api', '2026-09-28T23:55:00.000Z', 2500);   // +1000 more, late, then both agents deleted
    for (const id of ['den', 'kitchen']) { store.setAgentState(id, 'DELETING'); store.setAgentState(id, 'DELETED'); }
    snapshotDailyUsage(store, Date.parse('2026-09-29T12:00:00.000Z'));
    expect(day().usedTokens).toBe(1500);
  }));

  it("an owner's last agent deleted before the day's first pass: today still has its use and cost (HB-1097)", () => withTz('UTC', () => {
    const store = trendWorld();
    store.setAgentTokenRate('den', 2 / 1e6, false, '2026-09-28T00:00:00.000Z'); // $2 per million
    store.addTokenSample('den', 'api', '2026-09-28T01:00:00.000Z', 1000);
    store.addTokenSample('den', 'api', '2026-09-28T11:00:00.000Z', 1_001_000);   // +1M today
    for (const id of ['den', 'kitchen']) { store.setAgentState(id, 'DELETING'); store.setAgentState(id, 'DELETED'); }
    snapshotDailyUsage(store, Date.parse('2026-09-28T12:00:00.000Z'));
    const day = store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28');
    expect(day?.usedTokens).toBe(1_000_000);
    expect(day?.costLow).toBeCloseTo(2, 9);
  }));

  it("a source switch still waiting for its rebuild: today's point bills the agent to the source its container runs (HB-1009)", () => withTz('UTC', () => {
    const store = trendWorld();
    store.setAgentApplied('den', 'api', 'claude-opus-4-8');
    expect(store.setAgentAIProfile('den', 'sub')).toBe('ok');   // saved; the rebuild has not run
    store.addTokenSample('den', 'api', '2026-09-28T10:00:00.000Z', 4000);
    store.addTokenSample('kitchen', 'sub', '2026-09-28T10:00:00.000Z', 300);
    snapshotDailyUsage(store, Date.parse('2026-09-28T12:00:00.000Z'));
    expect(store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!.byBilling).toEqual({ included: 300, api: 4000, local: 0 });
  }));

  it("yesterday with no snapshot (down at midnight) gets one on the next pass (report B48, 2026-10-22)", () => withTz('UTC', () => {
    const store = trendWorld();
    store.addTokenSample('kitchen', 'sub', '2026-09-27T10:00:00.000Z', 1000);
    store.addTokenSample('kitchen', 'sub', '2026-09-27T11:00:00.000Z', 1100);   // +100 on the 27th
    store.addTokenSample('kitchen', 'sub', '2026-09-28T09:00:00.000Z', 1150);   // +50 on the 28th
    snapshotDailyUsage(store, Date.parse('2026-09-28T09:05:00.000Z'));
    expect(store.listUsageSnapshots(OWNER, 30).map((s) => [s.day, s.totalTokens, s.usedTokens])).toEqual([['2026-09-27', 1100, 100], ['2026-09-28', 1150, 50]]);
    // Its tokens by how they are paid for, as a point made on the day has them.
    expect(store.listUsageSnapshots(OWNER, 30)[0]!.byBilling).toEqual({ included: 1100, api: 0, local: 0 });
  }));
});

describe('Haiku 5.5\'s long calls in the fleet\'s history and its usage window (review of HB-1922)', () => {
  function withTz<T>(tz: string, f: () => T): T {
    const prev = process.env.TZ; process.env.TZ = tz;
    try { return f(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
  }
  const HAIKU = 'claude-haiku-5-5';
  const DAY_NOW = Date.parse('2026-09-28T12:00:00.000Z');
  const at = (hh: number, mm = 0) => `2026-09-28T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;
  const bucket = (c: Partial<Record<(typeof HOUR_FIELDS)[number], number>>) => HOUR_FIELDS.map((f) => c[f] ?? 0);
  /** An invented household's notes agent on Haiku 5.5, on an API key; a plan too. */
  function notesWorld() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'hk', ownerId: OWNER, name: 'Small key', vendor: 'anthropic', kind: 'api_key', model: HAIKU, secretRef: 'ai/hk', createdAt: 'now' });
    store.insertAIProfile({ id: 'plan', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: HAIKU, secretRef: 'ai/plan', createdAt: 'now' });
    store.insertAgent({ id: 'notes', ownerId: OWNER, name: 'Garden Notes', slug: 'notes', state: 'RUNNING', aiProfileId: 'hk', hostId: 'h1', runtimeRef: 'mock://notes', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    const profile = (h: Record<string, number[]>) => ({
      since: Date.parse('2026-09-01T00:00:00Z'), hourly: true, promptErrors: 0, crons: 0, firstCall: 0,
      models: { [HAIKU]: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, h } },
    });
    return { store, profile };
  }

  it('the daily point: a practice run is added at what it cost when it ran, not its tokens at the chat\'s rate', () => withTz('UTC', () => {
    const { store, profile } = notesWorld();
    // A 40,000-token chat at 09:00 ($0.004), and a 200,000-token practice run at 10:00, one long call ($0.10).
    store.addTokenSample('notes', 'hk', at(8), 1_000);
    store.addTokenSample('notes', 'hk', at(9), 41_000);
    store.setModelProfile('notes', profile({ '2026-09-28T09': bucket({ calls: 1, input: 40_000 }) }), at(9));
    recordPracticeUsage(store, store.getAgent('notes') as Agent, 'hatchabot-writing', 'completed',
      [{ model: HAIKU, calls: 1, input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0, long: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 } }], Date.parse(at(10)));
    snapshotDailyUsage(store, DAY_NOW);
    const day = store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!;
    expect(day.usedTokens).toBe(240_000);
    expect(day.costLow).toBeCloseTo(0.104, 9);
    expect(day.costHigh).toBeCloseTo(0.104, 9);
  }));

  /** Short calls on the plan at 07:00, a source change at 09:00, one long call on the key at 10:00. */
  function planThenKey() {
    const w = notesWorld();
    const { store } = w;
    store.setAgentApplied('notes', 'plan', HAIKU, '2026-09-01T00:00:00.000Z');
    store.setAgentApplied('notes', 'hk', HAIKU, at(9));
    store.addTokenSample('notes', 'plan', at(6), 1_000);
    store.addTokenSample('notes', 'plan', at(7), 201_000);
    store.addTokenSample('notes', 'hk', at(10), 401_000);
    store.setModelProfile('notes', w.profile({
      '2026-09-28T07': bucket({ calls: 10, input: 200_000 }),
      '2026-09-28T10': bucket({ calls: 1, input: 200_000, longInput: 200_000 }),
    }), at(10));
    // Its lifetime rate: $0.12 over 400,000 tokens, the plan's short calls and the key's long one blended.
    store.setAgentTokenRate('notes', 0.12 / 400_000, false, at(10));
    return store;
  }

  it('a window partly on a plan: the API part is its own hours\' price, not the lifetime blend', () => withTz('UTC', () => {
    const store = planThenKey();
    const pricing = windowPricing(store, OWNER, 24, DAY_NOW);
    expect(pricing.agents.notes).toMatchObject({ cost: 0.12, api: 0.1 });
    expect(pricing.billing).toEqual({ api: 0.1, plan: 0.02 });
    const view = computeUsagePeriod(store, OWNER, 'day', DAY_NOW, (id) => pricing.agents[id]?.api);
    const notes = view.agents.find((a) => a.id === 'notes')!;
    expect(notes.cost).toEqual({ low: 0.1, high: 0.1, partial: false });
  }));

  it('the daily point: the day\'s API tokens at the day\'s API hours\' rate, not one blended with the plan\'s', () => withTz('UTC', () => {
    const store = planThenKey();
    snapshotDailyUsage(store, DAY_NOW);
    const day = store.listUsageSnapshots(OWNER, 30).find((s) => s.day === '2026-09-28')!;
    expect(day.costLow).toBeCloseTo(0.1, 9);
  }));
});
