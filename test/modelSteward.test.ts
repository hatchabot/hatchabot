import { runReader } from './helpers/usageReader.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { agentUsage, type WindowModelStats } from '../src/orchestrator/usage/usage.js';
import { sampleAgentUsage } from '../src/orchestrator/usage/sourceUsage.js';
import { buildScorecard, coverageDays, type StoredProfile } from '../src/orchestrator/usage/modelScorecard.js';
import { MODEL_CATALOG, modelKey, modelOption, modelOptionsFor, priceMix } from '../src/domain/modelOptions.js';
import { MODEL_PRICES, CACHE_READ_SHARE } from '../src/orchestrator/usage/pricing.js';
import { MODEL_REVIEW_CRON, MODEL_REVIEW_NAME, modelReviewSetting, syncModelReviewCron } from '../src/orchestrator/usage/modelReview.js';
import { cronStoreReadShell } from '../src/orchestrator/schedules/crons.js';
import { agentTimeZone } from '../src/orchestrator/schedules/timezone.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import { OPS_AGENTS_MD, OPS_MANAGED_HEADINGS, OPS_MODEL_REVIEW_MESSAGE, OPS_SOUL, opsSection } from '../src/ops/opsAgent.js';
import { replaceSection } from '../src/openclaw/workspace.js';
import { MANIFEST, toolDef } from '../src/mgmt/tools.js';
import { opsDoorTools } from '../src/ops/opsTools.js';
import { ENV_SETTINGS } from '../src/config/envCatalog.js';

// The management agents' door its builds open (ProvisionDeps.opsDoor): opens nowhere, and says where.
const door = vi.fn(async (_machine?: unknown) => ({ host: '127.0.0.1', port: 12345 }));

const OWNER = 'user-owner';
const MEMBER = 'user-member';
const DAY = 86_400_000;

// ---------------------------------------------------------------------------
// The reader: what the transcripts say about turns, tools and errors.
// ---------------------------------------------------------------------------


const usage = (input: number, output = 10, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const assistant = (model: string, stopReason: string, u = usage(100), tools = 0, errorMessage?: string) => ({
  role: 'assistant', model, stopReason, usage: u,
  content: [{ type: 'text', text: 'x' }, ...Array.from({ length: tools }, (_, i) => ({ type: 'toolCall', id: `t${i}`, name: 'read', arguments: {} }))],
  ...(errorMessage !== undefined ? { errorMessage } : {}),
});
const user = () => ({ role: 'user', content: 'hello' });
const toolResult = (isError = false) => ({ role: 'toolResult', toolCallId: 't0', toolName: 'read', isError, content: [{ type: 'text', text: 'r' }] });

describe('the usage reader profiles the last 30 days', () => {
  it('counts turns, tool use, context size and how turns ended, per model', () => {
    const now = Date.now();
    const { out, code, stderr } = runReader((root) => {
      mkdirSync(join(root, 'kitchen', 'agent'), { recursive: true });
      const db = new Database(join(root, 'kitchen', 'agent', 'openclaw-agent.sqlite'));
      db.exec('CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
      const ins = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, NULL)');
      let seq = 0;
      const put = (sid: string, at: number, message: object, extra: object = {}) => ins.run(sid, seq++, at, JSON.stringify({ type: 'message', id: `e${seq}`, message, ...extra }));
      const t0 = now - 2 * 3_600_000;
      // Turn 1 (opus): two tool rounds, one failed tool, then an answer.
      put('s1', t0, user());
      put('s1', t0 + 1, assistant('claude-opus-4-8', 'toolUse', usage(100, 10, 1000, 0), 2));
      put('s1', t0 + 2, toolResult(true));
      put('s1', t0 + 3, assistant('claude-opus-4-8', 'toolUse', usage(100, 10, 2000, 0), 1));
      put('s1', t0 + 4, assistant('claude-opus-4-8', 'stop', usage(100, 50, 3000, 0)));
      // Turn 2 (haiku): a malformed tool call ends it.
      put('s1', t0 + 10, user());
      put('s1', t0 + 11, assistant('claude-haiku-4-5', 'error', usage(0, 0), 0, 'Provider completed tool call with malformed JSON arguments'));
      // Turn 3 (haiku): rate-limited, then retried and answered — not a failed turn.
      put('s1', t0 + 20, user());
      put('s1', t0 + 21, assistant('claude-haiku-4-5', 'error', usage(0, 0), 0, '{"type":"error","error":{"type":"rate_limit_error"}}'));
      put('s1', t0 + 22, assistant('claude-haiku-4-5', 'stop', usage(400)));
      // Turn 4 (haiku): ran out of output room.
      put('s1', t0 + 30, user());
      put('s1', t0 + 31, assistant('claude-haiku-4-5', 'length', usage(300)));
      // Older than 30 days: in the totals, not in the window.
      put('s0', now - 40 * DAY, user());
      put('s0', now - 40 * DAY + 1, assistant('claude-opus-4-8', 'stop', usage(5000)));
      // A delivery copy of a reply: not a call, not a turn.
      put('s1', t0 + 40, { role: 'assistant', model: 'delivery-mirror', stopReason: 'stop', usage: usage(0, 0), openclawDeliveryMirror: true, content: [] });
      // A prompt error event.
      ins.run('s1', seq++, t0 + 50, JSON.stringify({ type: 'custom', id: 'c1', customType: 'openclaw:prompt-error', data: {} }));
      db.close();
      writeFileSync(join(root, 'kitchen', 'agent', 'SOUL.md'), '# Soul\n\n## Purpose\nPlan the week\'s meals   and the\nshopping list.\n\n## Vibe\nWarm.\n');
      // The gateway's cron store: one task of the owner's, one disabled, one of OpenClaw's own.
      mkdirSync(join(root, '..', 'state'), { recursive: true });
      const st = new Database(join(root, '..', 'state', 'openclaw.sqlite'));
      st.exec('CREATE TABLE cron_jobs (job_id TEXT, enabled INTEGER, declaration_key TEXT)');
      st.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?)').run('j1', 1, null);
      st.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?)').run('j2', 0, null);
      st.prepare('INSERT INTO cron_jobs VALUES (?, ?, ?)').run('j3', 1, 'skill-collection-review:kitchen');
      st.close();
    });
    expect(code, stderr).toBe(0);
    const opus = out.window.models['claude-opus-4-8'];
    const haiku = out.window.models['claude-haiku-4-5'];
    expect(opus).toMatchObject({ calls: 3, turns: 1, toolTurns: 1, toolCalls: 3, toolUseCalls: 2, failedTurns: 0 });
    expect(opus.err.toolFailed).toBe(1);
    // Context per call: input + cache = 1100, 2100, 3100 → median 2100, p90 3100.
    expect([opus.ctxP50, opus.ctxP90]).toEqual([2100, 3100]);
    expect(haiku).toMatchObject({ calls: 2, turns: 3, failedTurns: 1, failed7d: 2 });
    expect(haiku.err).toMatchObject({ malformedToolCall: 1, rateLimited: 1, retried: 1, truncated: 1, providerError: 0 });
    expect(out.window.models['delivery-mirror']).toBeUndefined();
    expect(out.window.promptErrors).toBe(1);
    // The lifetime totals still count the old call.
    expect(out.models['claude-opus-4-8'].calls).toBe(4);
    expect(out.purposes.kitchen).toBe('Plan the week\'s meals and the shopping list.');
    expect(out.crons).toBe(1);
  });

  it('agentUsage hands the profile on; the sampler stores it with only the agent\'s own purpose', async () => {
    const store = new Store(new Database(':memory:'));
    const p = new MockProvider();
    const { runtimeRef } = await provisionRunning(p, { agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const win = { since: 1, models: { 'claude-opus-4-8': stats({ calls: 4, h: {} }) }, promptErrors: 0 };
    p.usage.set(runtimeRef, { models: { 'claude-opus-4-8': { calls: 4, input: 400, output: 40, cacheRead: 0, cacheWrite: 0, sessions: 1 } }, sessions: 1, first: 5, last: 9, window: win, purposes: { kitchen: 'Meals.', main: 'Not this one.' }, crons: 2 });
    const u = await agentUsage(p, runtimeRef, 'kitchen');
    expect(u.profile).toMatchObject({ crons: 2, firstCall: 5, purposes: { kitchen: 'Meals.' } });
    await sampleAgentUsage({ store, providerFor: () => p }, store.getAgent('a1')!);
    const saved = store.modelProfiles(['a1']).get('a1')!.profile as StoredProfile;
    expect(saved.purpose).toBe('Meals.');
    expect(JSON.stringify(saved)).not.toContain('Not this one');
    expect(saved.crons).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// The scorecard: math, scoping, and no container touched.
// ---------------------------------------------------------------------------

function stats(o: Partial<Omit<WindowModelStats, 'err'>> & { err?: Partial<WindowModelStats['err']> } = {}): WindowModelStats {
  return {
    calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, toolUseCalls: 0, turns: 0, toolTurns: 0, toolCalls: 0,
    failedTurns: 0, failed7d: 0, first: 0, last: 0, ctxP50: 0, ctxP90: 0,
    ...o,
    err: { malformedToolCall: 0, providerError: 0, rateLimited: 0, aborted: 0, truncated: 0, toolFailed: 0, retried: 0, ...(o.err ?? {}) },
  };
}

async function world() {
  const { store, provider, f, register } = testWorld();
  const now = Date.parse('2026-10-03T12:00:00Z');
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'key', ownerId: OWNER, name: 'API key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-6', 'claude-mythos-5'], secretRef: 'ai/key', createdAt: 'now' });
  store.insertAIProfile({ id: 'plan', ownerId: OWNER, name: 'Max plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', models: ['claude-haiku-4-5'], shared: true, createdAt: 'now' });
  const add = (id: string, owner: string, profile: string, state = 'RUNNING') =>
    store.insertAgent({ id, ownerId: owner, name: `Agent ${id}`, slug: id, state: state as any, aiProfileId: profile, hostId: 'h1', runtimeRef: `ref-${id}`, persona: `Persona of ${id}`, sharedMemory: true, createdAt: '2026-09-01T00:00:00Z', updatedAt: 'now' });
  add('busy', OWNER, 'key');
  add('quiet', OWNER, 'key');
  add('sleepy', OWNER, 'plan', 'STOPPED');
  store.setHibernated('sleepy', '2026-10-02T00:00:00Z');
  add('theirs', MEMBER, 'plan');
  add('old', OWNER, 'key', 'ARCHIVED');
  store.setAgentModel('quiet', 'claude-sonnet-5');
  const at = new Date(now - 3_600_000).toISOString();
  // The reader's window starts 30 days before the reading.
  const since = Date.parse(at) - 30 * DAY;
  const P = (models: Record<string, WindowModelStats>, extra: Partial<StoredProfile> = {}): StoredProfile => ({ since, models, promptErrors: 0, crons: 1, firstCall: since - DAY, ...extra });
  // 30 days on opus: 1M input, 0.1M output, 9M cache read, 0.5M cache write.
  store.setModelProfile('busy', P({ 'claude-opus-4-8': stats({ calls: 300, input: 1e6, output: 1e5, cacheRead: 9e6, cacheWrite: 5e5, turns: 100, toolTurns: 80, toolCalls: 400, ctxP50: 40_000, ctxP90: 90_000,
    failedTurns: 2, failed7d: 1, err: { malformedToolCall: 1, toolFailed: 7 } }) }, { purpose: 'Runs the house accounts.' }), at);
  // Switched last night: a week on sonnet before, three turns on haiku since.
  store.setModelProfile('quiet', P({
    'claude-sonnet-5': stats({ calls: 40, input: 2e5, output: 2e4, turns: 20, toolTurns: 2, toolCalls: 2, last: now - 2 * DAY }),
    'claude-haiku-4-5': stats({ calls: 3, input: 3e4, output: 3e3, turns: 3, failedTurns: 1, failed7d: 1, last: now - 3_600_000, err: { malformedToolCall: 1 } }),
  }), at);
  store.setModelProfile('sleepy', P({ 'claude-opus-4-8': stats({ calls: 10, input: 1e5, output: 1e4, turns: 10 }) }), '2026-10-01T00:00:00Z');
  store.setModelProfile('theirs', P({ 'claude-opus-4-8': stats({ calls: 30, input: 3e5, output: 3e4, turns: 30 }) }), at);
  return { store, provider, now, f, register };
}

describe('the model scorecard', () => {
  it('prices the window on the current model, scaled to a month, with cheaper models on the same source', async () => {
    const { store, now } = await world();
    const card = buildScorecard(store, OWNER, { now });
    const busy = card.rows.find((r) => r.id === 'busy')!;
    // 30 days of history (first call before the window): the month is the window.
    expect(busy.days).toBe(30);
    // Opus 4.8: (1M + 1.25×0.5M + 0.1×9M) × $5 + 0.1M × $25 = $12.625 + $2.5.
    expect(busy.monthlyUSD).toBeCloseTo(15.13, 2);
    expect(busy.cacheShare).toBeCloseTo(9e6 / 10.5e6, 2);
    expect(busy.tokensM).toEqual({ in: 1, out: 0.1, cacheRead: 9, cacheWrite: 0.5 });
    expect(busy.ctxK).toEqual({ p50: 40, p90: 90 });
    expect(busy.toolTurnShare).toBe(0.8);
    expect(busy.toolsPerTurn).toBe(4);
    expect(busy.errors).toEqual({ malformedToolCall: 1, toolFailed: 7, failedTurns: 2, failed7d: 1 });
    expect(busy.purpose).toBe('Runs the house accounts.');
    expect(busy.scheduledTasks).toBe(1);
    expect(busy.pinned).toBe(false);
    expect(busy.evidence).toBe('ok');
    // Sonnet 5 at $2/$10: (1M + 0.625M + 0.9M) × 2 + 0.1M × 10 = $6.05 → saves $9.07 (9.075, rounded in binary).
    // Haiku (listed under its dated id) at $1/$5: $3.025 → saves $12.10.
    // Opus 4.6 is legacy and Mythos invitation-only: neither offered.
    expect(busy.cheaperOptions).toEqual([
      { model: 'claude-haiku-4-5-20251001', monthlyUSD: 3.03, savingUSD: 12.1, tier: 1 },
      { model: 'claude-sonnet-5', monthlyUSD: 6.05, savingUSD: 9.07, tier: 2 },
    ]);
  });

  it('never says to move to an older model: with every older one on the source, only the current ones are named as cheaper', async () => {
    const { store, now } = await world();
    const older = ['claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5'];
    store.insertAIProfile({ id: 'long', ownerId: OWNER, name: 'Long list', vendor: 'anthropic', kind: 'api_key', model: 'claude-fable-5-1', models: [...older, 'claude-opus-5-5', 'claude-sonnet-5-5'], secretRef: 'ai/long', createdAt: 'now' });
    store.setAgentAIProfile('busy', 'long');
    const busy = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'busy')!;
    expect(busy.model).toBe('claude-fable-5-1');
    // Each older one costs less than Fable 5.1 too, and three are named at most: one offered would show here.
    expect(busy.cheaperOptions.map((o) => o.model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
  });

  it('counts its practice runs in its calls, tokens, month and savings, not its turns or evidence (HB-1270)', async () => {
    const { store, now } = await world();
    const before = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'busy')!;
    // Two runs on Opus in the window (1M input), one older than it, one on another agent.
    const row = (agentId: string, run: string, at: number, input: number) => ({ agentId, run, model: 'claude-opus-4-8', profileId: 'key', at: new Date(at).toISOString(), day: new Date(at).toISOString().slice(0, 10),
      skill: 'hatchabot-writing', status: 'completed', calls: 5, input, output: 0, cacheRead: 0, cacheWrite: 0, usd: input * 5 / 1e6, unpricedTokens: 0 });
    store.addPracticeUsage([row('busy', 'r1', now - 2 * DAY, 6e5), row('busy', 'r2', now - 10 * DAY, 4e5), row('busy', 'r0', now - 40 * DAY, 9e6), row('quiet', 'r3', now - DAY, 1e6)]);
    const busy = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'busy')!;
    // Was: its own conversations only.
    expect(busy.calls).toBe(before.calls + 10);
    expect(busy.tokensM.in).toBe(2);
    expect(busy.monthlyUSD).toBeCloseTo(before.monthlyUSD! + 5, 2);
    expect(busy.cheaperOptions[0]).toMatchObject({ model: 'claude-haiku-4-5-20251001', savingUSD: 16.1 });
    expect([busy.turns, busy.turnsOnModel, busy.evidence]).toEqual([before.turns, before.turnsOnModel, 'ok']);
    // An agent with practice and no conversation of its own: its calls, and still no evidence.
    store.insertAgent({ id: 'fresh', ownerId: OWNER, name: 'Agent fresh', slug: 'fresh', state: 'RUNNING', aiProfileId: 'key', hostId: 'h1', runtimeRef: 'ref-fresh', persona: '', sharedMemory: true, createdAt: '2026-09-01T00:00:00Z', updatedAt: 'now' });
    store.addPracticeUsage([row('fresh', 'r4', now - DAY, 1e5)]);
    expect(buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'fresh')).toMatchObject({ calls: 5, evidence: 'none' });
  });

  it('shows before and after a switch, and calls three turns on the new model thin evidence', async () => {
    const { store, now } = await world();
    const quiet = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'quiet')!;
    expect(quiet.model).toBe('claude-sonnet-5');
    expect(quiet.pinned).toBe(true);
    expect(quiet.evidence).toBe('ok');
    expect(quiet.byModel?.map((m) => [m.model, m.turns, m.malformed])).toEqual([['claude-haiku-4-5', 3, 1], ['claude-sonnet-5', 20, 0]]);
    store.setAgentModel('quiet', 'claude-haiku-4-5');
    const after = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'quiet')!;
    expect(after.evidence).toBe('thin');
    expect(after.turnsOnModel).toBe(3);
    expect(after.cheaperOptions).toEqual([]);
  });

  it('two models outside the catalog are not evidence for each other (#123)', async () => {
    const { store, now } = await world();
    store.setModelProfile('quiet', {
      since: now - 31 * DAY, promptErrors: 0, crons: 0, firstCall: now - 40 * DAY,
      models: { 'acme-large-1': stats({ calls: 400, input: 2e6, output: 2e5, turns: 200, last: now - 2 * DAY }) },
    } as StoredProfile, new Date(now - 3_600_000).toISOString());
    store.setAgentModel('quiet', 'acme-small-1');
    const row = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'quiet')!;
    expect(row.turnsOnModel).toBe(0);
    expect(row.evidence).toBe('thin');
    // The same unknown model under a vendor prefix is still itself.
    store.setAgentModel('quiet', 'acme/acme-large-1');
    expect(buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'quiet')!.turnsOnModel).toBe(200);
  });

  it('a plan source: an API-price equivalent and the agent\'s share of everything on the plan, any account\'s', async () => {
    const { store, now } = await world();
    const sleepy = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'sleepy')!;
    expect(sleepy.billing).toBe('plan');
    // sleepy: 0.1M in + 0.01M out on opus = $0.75; the member's agent on the same plan: $2.25.
    expect(sleepy.planShare).toBe(0.25);
    expect(sleepy.cheaperOptions.map((o) => o.model)).toEqual(['claude-haiku-4-5']);
  });

  it('is the caller\'s own: a member sees only theirs, archived agents are counted, not listed', async () => {
    const { store, now } = await world();
    const mine = buildScorecard(store, OWNER, { now });
    expect(mine.rows.map((r) => r.id).sort()).toEqual(['busy', 'quiet', 'sleepy']);
    expect(mine.archived).toBe(1);
    const theirs = buildScorecard(store, MEMBER, { now });
    expect(theirs.rows.map((r) => r.id)).toEqual(['theirs']);
    expect(JSON.stringify(theirs)).not.toContain('house accounts');
  });

  it('an asleep agent shows its last reading and is not woken: no container is touched', async () => {
    const { store, provider, f, register } = await world();
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const res = await f.inject({ method: 'GET', url: '/v1/model-scorecard', headers: { 'x-hatchabot-owner': OWNER } });
    expect(res.statusCode).toBe(200);
    const sleepy = res.json().rows.find((r: { id: string }) => r.id === 'sleepy');
    expect(sleepy.state).toBe('asleep');
    expect(sleepy.readHoursAgo).toBeGreaterThan(24);
    expect(provider.execLog).toEqual([]);
    expect(store.getAgent('sleepy')!.state).toBe('STOPPED');
  });

  it('caps the rows, costliest first, and says how many were left out', async () => {
    const { store, now } = await world();
    const card = buildScorecard(store, OWNER, { now, limit: 1 });
    expect(card.rows.map((r) => r.id)).toEqual(['busy']);
    expect(card.omitted).toBe(2);
    expect(card.totals.bestSavingUSD).toBeGreaterThan(12);
  });

  it('an agent with no reading yet has no evidence and no estimate', async () => {
    const { store, now } = await world();
    store.insertAgent({ id: 'new', ownerId: OWNER, name: 'New', slug: 'new', state: 'RUNNING', aiProfileId: 'key', hostId: 'h1', runtimeRef: 'ref-new', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const row = buildScorecard(store, OWNER, { now }).rows.find((r) => r.id === 'new')!;
    expect(row).toMatchObject({ evidence: 'none', calls: 0, cheaperOptions: [] });
    expect(row.monthlyUSD).toBeUndefined();
  });

  it('a young agent\'s days scale its month up, never from less than a day', () => {
    const now = Date.parse('2026-10-03T12:00:00Z');
    const p = { since: now - 30 * DAY, models: {}, promptErrors: 0, crons: null, firstCall: now - 6 * DAY } as StoredProfile;
    expect(coverageDays(p, now)).toBeCloseTo(6, 5);
    expect(coverageDays({ ...p, firstCall: now - 60_000 }, now)).toBe(1);
    expect(coverageDays({ ...p, firstCall: 0 }, now, '2026-09-30T12:00:00Z')).toBeCloseTo(3, 5);
  });
});

// ---------------------------------------------------------------------------
// The options table.
// ---------------------------------------------------------------------------

describe('model options', () => {
  it('agrees with pricing.ts wherever both price a model (prices read 2026-10-03)', () => {
    for (const m of MODEL_CATALOG) {
      const p = MODEL_PRICES[m.id];
      if (!p) continue;
      expect([m.input, m.output], m.id).toEqual(p);
      expect(m.cacheRead, m.id).toBe(CACHE_READ_SHARE[m.id] ?? 0.1);
    }
    expect(modelOption('claude-opus-5-5')).toMatchObject({ input: 4, output: 20 });
    expect(modelOption('claude-opus-5')).toMatchObject({ input: 5, output: 25 });
    expect(modelOption('claude-sonnet-5-5')).toMatchObject({ input: 2, output: 10 });
    expect(modelOption('claude-sonnet-5')).toMatchObject({ input: 2, output: 10 });
    expect(modelOption('claude-haiku-4-5')).toMatchObject({ input: 1, output: 5 });
    expect(modelOption('claude-fable-5-1')).toMatchObject({ input: 10, output: 50, cacheRead: 0.025 });
    expect(modelOption('claude-haiku-4-5')!.note).toMatch(/tool/);
  });

  it('reads dated and vendor-prefixed ids as their model', () => {
    expect(modelKey('anthropic/claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(priceMix('claude-haiku-4-5-20251001', { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(1);
    expect(priceMix('mystery', { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
  });

  it('lists each source\'s models once, strongest first, with prices and a note; GET /v1/model-options is the caller\'s', async () => {
    const { store, provider, f, register } = await world();
    const o = modelOptionsFor(store.listAIProfiles(OWNER));
    const key = o.sources.find((s) => s.source === 'API key')!;
    expect(key.billing).toBe('api');
    expect(key.models[0]!.id).toBe('claude-mythos-5');
    expect(key.models.find((m) => m.id === 'claude-sonnet-5')).toMatchObject({ inUSDPerM: 2, outUSDPerM: 10, cacheReadUSDPerM: 0.2, tier: 2 });
    expect(key.models.find((m) => m.id === 'claude-opus-4-6')?.legacy).toBe(true);
    expect(o.sources.find((s) => s.source === 'Max plan')!.billing).toBe('plan');
    expect(o.notes.join(' ')).toMatch(/tool use/);
    // By size first, then by price: a dearer small model never stands above a larger one, and equals are not left in the source's order.
    const listed = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-opus-4-8'];
    const [mixed] = modelOptionsFor([{ ...store.listAIProfiles(OWNER)[0]!, vendor: 'anthropic', model: listed[0]!, models: listed }]).sources;
    expect(mixed!.models.map((m) => m.id)).toEqual(['claude-opus-4-8', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-4-5', 'claude-haiku-5-5']);
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    // A member sees the shared plan, never the owner's key.
    const res = await f.inject({ method: 'GET', url: '/v1/model-options', headers: { 'x-hatchabot-owner': MEMBER } });
    expect(res.json().sources.map((s: { source: string }) => s.source)).toEqual(['Max plan']);
    expect(provider.execLog).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The management agent: its purpose, its notes, its tools, its weekly task.
// ---------------------------------------------------------------------------

describe('the management agent as model steward', () => {
  it('names token steward (the model included) as a purpose, and keeps a managed "Token stewardship" section with the model procedure', () => {
    expect(OPS_SOUL).toMatch(/## Token steward\n[\s\S]*least\s+capable\s+model\s+that\s+does\s+its\s+job\s+WELL/);
    expect(OPS_MANAGED_HEADINGS).toContain('## Token stewardship');
    expect(OPS_MANAGED_HEADINGS).not.toContain('## Model stewardship');
    const section = opsSection('## Token stewardship')!;
    for (const must of ['get_model_scorecard', 'get_model_options', 'Prefer no change', 'thin', 'heavy tool use', 'recent errors', 'set_model', 'why', 'Never wake a sleeping agent', 'only for the owner', 'STRONGER']) {
      expect(section, must).toContain(must);
    }
    // One section, not two headings' worth.
    expect(section.match(/^## /gm)).toHaveLength(1);
    expect(OPS_AGENTS_MD.match(/^## Token stewardship$/gm)).toHaveLength(1);
    expect(OPS_AGENTS_MD.match(/^## Model stewardship$/gm)).toBeNull();
  });

  it('the section lands once on an older AGENTS.md and is replaced, not duplicated, on the next build', () => {
    const old = '# Operating notes\n\n## Who you act for\nOld text.\n\n## Memory\nOld memory note.\n';
    const section = opsSection('## Token stewardship')!;
    const once = replaceSection(old, '## Token stewardship', section);
    expect(once.match(/## Token stewardship/g)).toHaveLength(1);
    const stale = once.replace('Prefer no change:', 'Change everything:');
    const twice = replaceSection(stale, '## Token stewardship', section);
    expect(twice.match(/## Token stewardship/g)).toHaveLength(1);
    expect(twice).toContain('Prefer no change:');
    expect(twice).not.toContain('Change everything:');
    expect(twice).toContain('Old memory note.');
  });

  it('its reads are on its menu as read tools, served by the ops door without a why', () => {
    expect(toolDef('get_model_scorecard')?.tier).toBe('read');
    expect(toolDef('get_model_options')?.tier).toBe('read');
    expect(toolDef('get_model_changes')?.tier).toBe('read');
    const door = opsDoorTools().filter((t) => t.name.startsWith('get_model_'));
    expect(door).toHaveLength(3);
    for (const t of door) expect(JSON.stringify(t.inputSchema)).not.toContain('"why"');
    expect(MANIFEST.filter((t) => t.name === 'get_model_scorecard')).toHaveLength(1);
  });

  it('the weekly review message asks for a short digest and no waking', () => {
    expect(OPS_MODEL_REVIEW_MESSAGE).toMatch(/Token stewardship/);
    expect(OPS_MODEL_REVIEW_MESSAGE).toMatch(/one line each at most/);
    expect(OPS_MODEL_REVIEW_MESSAGE).toMatch(/Do not wake/);
  });

  it('HATCHABOT_MODEL_REVIEW is in the env catalog: weekly by default, off turns it off', () => {
    expect(ENV_SETTINGS.find((s) => s.name === 'HATCHABOT_MODEL_REVIEW')).toMatchObject({ group: 'manager', default: 'weekly' });
    expect(modelReviewSetting(undefined)).toBe('weekly');
    expect(modelReviewSetting('')).toBe('weekly');
    expect(modelReviewSetting('weekly')).toBe('weekly');
    expect(modelReviewSetting(' OFF ')).toBe('off');
  });
});

describe('the weekly model review task', () => {
  async function opsWorld() {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'ops1', slug: 'hatchabot', workspace: { files: {}, configPatch: { agentId: 'hatchabot', authMode: 'api-key' } }, env: {} } as any);
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'ops1', ownerId: OWNER, name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    store.setAgentOps('ops1', true);
    store.setAgentWebOnly('ops1', true);
    // The mock's cron store: what `cron list` answers, and what `cron add` adds.
    // `cut.off`: an add lands but its answer is cut off (a timeout), as a stalled `docker exec` is.
    const jobs: Array<{ id: string; name: string; enabled: boolean; payload: object; schedule: object; sessionTarget?: string; sessionKey?: string; delivery?: object }> = [];
    const cut = { off: false };
    const listed = () => ({ code: 0, stdout: JSON.stringify({ jobs }), stderr: '' });
    const origExec = provider.exec.bind(provider);
    provider.exec = async (ref, argv, opts) => {
      const r = await origExec(ref, argv, opts);
      if (argv[0] === 'cron' && argv[1] === 'list') return listed();
      if (argv[0] === 'cron' && argv[1] === 'add') {
        const id = `job-${jobs.length + 1}`;
        const name = argv[argv.indexOf('--name') + 1]!;
        jobs.push({ id, name, enabled: true, payload: { kind: 'agentTurn', message: argv[argv.indexOf('--message') + 1] }, schedule: { kind: 'cron', expr: argv[argv.indexOf('--cron') + 1] }, ...(argv.includes('--no-deliver') ? { delivery: { mode: 'none' } } : {}) });
        if (cut.off) return { code: 124, stdout: '', stderr: 'docker exec timed out', timedOut: true };
        return { code: 0, stdout: JSON.stringify({ id }), stderr: '' };
      }
      if (argv[0] === 'cron' && argv[1] === 'rm') { const i = jobs.findIndex((j) => j.id === argv[2]); if (i >= 0) jobs.splice(i, 1); return { code: 0, stdout: '', stderr: '' }; }
      return r;
    };
    provider.info = async () => ({ openclawVersion: '2026.9.6' } as any);
    return { store, provider, runtimeRef, jobs, cut, agent: store.getAgent('ops1')! };
  }

  it('a rebuild of an existing management agent sets it up too (it is never provisioned again, 2026-10-03)', async () => {
    const { store, provider, jobs } = await opsWorld();
    door.mockClear();
    const secrets = { async get() { return 'not-a-real-key'; }, async put() {}, async delete() {} };
    const events: string[] = [];
    const after = await rebuildAgent({ store, secrets, provider, channel: { kind: 'telegram', pool: { owns: () => false } }, log: () => (e: string) => events.push(e), sleep: async () => {}, opsDoor: { open: door } } as never, 'ops1');
    expect(after.state, after.stateReason).toBe('RUNNING');
    // Its build opens the door for its machine, which the door reads where to listen from (HB-1716).
    expect(door).toHaveBeenCalledWith(provider);
    expect(jobs.map((j) => j.name)).toContain(MODEL_REVIEW_NAME);
    expect(store.managedCron('ops1', MODEL_REVIEW_NAME)).toBeTruthy();
  });

  it('is made once, delivered to its console conversation when it has no chat app, and listed like any task', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('created');
    expect(jobs.map((j) => j.name)).toEqual([MODEL_REVIEW_NAME]);
    const add = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')!;
    expect(add).toEqual(expect.arrayContaining(['--cron', '0 9 * * 1', '--session', 'current', '--session-key', 'agent:hatchabot:main', '--announce']));
    expect(add[add.indexOf('--message') + 1]).toBe(OPS_MODEL_REVIEW_MESSAGE);
    // The next build: remembered, no CLI call at all.
    const before = provider.execLog.length;
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('kept');
    expect(provider.execLog.length).toBe(before);
    expect(jobs).toHaveLength(1);
  });

  it('adopts one already there by name instead of adding a second', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    jobs.push({ id: 'job-x', name: MODEL_REVIEW_NAME, enabled: true, payload: {}, schedule: {} });
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('present');
    expect(jobs).toHaveLength(1);
    expect(store.managedCron('ops1', MODEL_REVIEW_NAME)?.jobId).toBe('job-x');
    // It announces: nothing to mark.
    expect(store.quietedCrons('ops1')).toEqual([]);
  });

  it('one sent quiet, with no one to post to yet, whose add was cut off is looked for at once and marked, for the repair pass to point at the owner (HB-1660)', async () => {
    const { store, provider, runtimeRef, jobs, cut, agent } = await opsWorld();
    // In Telegram, and its owner has not written to the bot yet: made quiet.
    store.insertChannel({ id: 'c1', agentId: 'ops1', kind: 'telegram', accountId: 'opsbot', secretRef: 'channel/ops1/bot-token', deepLink: 'https://t.me/opsbot', createdAt: 'now' });
    cut.off = true;
    const landed = { id: 'job-1', name: MODEL_REVIEW_NAME, enabled: true, schedule: { kind: 'cron', expr: MODEL_REVIEW_CRON, tz: agentTimeZone() }, payload: { kind: 'agentTurn', message: OPS_MODEL_REVIEW_MESSAGE }, delivery: { mode: 'none' } };
    provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs: [landed] }) });
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('failed');
    expect(jobs).toEqual([expect.objectContaining({ id: 'job-1', name: MODEL_REVIEW_NAME, delivery: { mode: 'none' } })]);
    expect(store.quietedCrons('ops1')).toEqual(['job-1']);
  });

  it('one found quiet later is never marked: sent announcing, cut off and made quiet by its owner, or made quiet by hand in a copy restored (HB-1660)', async () => {
    const { store, provider, runtimeRef, jobs, cut, agent } = await opsWorld();
    const looked = () => provider.execLog.some((a) => a[0] === 'sh' && a[1] === cronStoreReadShell('hatchabot'));
    // Its owner can be reached (its console conversation): sent announcing, and cut off. Not looked for.
    cut.off = true;
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('failed');
    expect(jobs).toEqual([expect.not.objectContaining({ delivery: expect.anything() })]);
    expect(looked()).toBe(false);
    // The owner asks the manager to stop posting it. The next build finds it, with no record of it.
    jobs[0]!.delivery = { mode: 'none' };
    cut.off = false;
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('present');
    expect(store.quietedCrons('ops1')).toEqual([]);
    // A restore to a copy made before its record, where it is quiet: found again, after the copy.
    store.matchManagedCronsToCopy('ops1', Date.parse(store.managedCron('ops1', MODEL_REVIEW_NAME)!.at) - 60_000);
    expect(store.managedCron('ops1', MODEL_REVIEW_NAME)?.afterCopy).toBe(true);
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('present');
    expect(store.quietedCrons('ops1')).toEqual([]);
    expect(looked()).toBe(false);
  });

  it('off removes the task it made, and leaves alone what it did not make', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly');
    jobs.push({ id: 'mine', name: 'Weekly model-fit audit', enabled: true, payload: {}, schedule: {} });
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'off')).toBe('removed');
    expect(jobs.map((j) => j.name)).toEqual(['Weekly model-fit audit']);
    expect(store.managedCron('ops1', MODEL_REVIEW_NAME)).toBeUndefined();
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'off')).toBe('off');
    expect(jobs).toHaveLength(1);
    // Turned back on: made again.
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly')).toBe('created');
  });

  it('off removes a review task a restored volume brought, with no record of it here (#126)', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    jobs.push({ id: 'old-1', name: MODEL_REVIEW_NAME, enabled: true, payload: {}, schedule: {} });
    jobs.push({ id: 'mine', name: 'Weekly model-fit audit', enabled: true, payload: {}, schedule: {} });
    expect(store.managedCron('ops1', MODEL_REVIEW_NAME)).toBeUndefined();
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'off')).toBe('removed');
    expect(jobs.map((j) => j.name)).toEqual(['Weekly model-fit audit']);
  });

  it('off removes the task under both names when a restored volume holds both (B28)', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    jobs.push({ id: 'old-1', name: MODEL_REVIEW_NAME, enabled: true, payload: {}, schedule: {} });
    jobs.push({ id: 'old-2', name: 'Weekly model review', enabled: true, payload: {}, schedule: {} });
    expect(await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'off')).toBe('removed');
    expect(jobs).toHaveLength(0);
  });

  it("is scheduled in the agents' zone (HATCHABOT_TIMEZONE), not the machine's (B03)", async () => {
    const { store, provider, runtimeRef, agent } = await opsWorld();
    const was = process.env.HATCHABOT_TIMEZONE;
    process.env.HATCHABOT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone === 'Pacific/Honolulu' ? 'Asia/Tokyo' : 'Pacific/Honolulu';
    try {
      await syncModelReviewCron({ store, provider }, agent, runtimeRef, 'weekly');
      const add = provider.execLog.find((a) => a[0] === 'cron' && a[1] === 'add')!;
      expect(add[add.indexOf('--tz') + 1]).toBe(process.env.HATCHABOT_TIMEZONE);
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_TIMEZONE; else process.env.HATCHABOT_TIMEZONE = was;
    }
  });

  it('is only for the management agent', async () => {
    const { store, provider, runtimeRef, jobs, agent } = await opsWorld();
    expect(await syncModelReviewCron({ store, provider }, { ...agent, ops: false }, runtimeRef, 'weekly')).toBe('skipped');
    expect(jobs).toHaveLength(0);
  });
});
