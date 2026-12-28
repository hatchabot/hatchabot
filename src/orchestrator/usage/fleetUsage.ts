/**
 * Usage, by period: what the fleet used in the last hour, day or
 * week, per agent and per bucket — all from what the background sampler has
 * already recorded (token counter samples every ten minutes; calls in
 * five-minute slots and hours), so it answers at once and needs no container.
 *
 * The old view read every running container live (slow), ranked agents by
 * LIFETIME tokens, and showed a lifetime average per hour that read as
 * "using tokens right now" when the use was days ago (Chris, 2026-09-25).
 */
import type { Store } from '../../store/store.js';
import type { Agent } from '../../domain/types.js';
import { estimateCost, pricesNothing, type CostRange } from './pricing.js';
import { FIRST_READ_REACH_MS, hourMix } from './usage.js';
import { hourOf, slotOf } from './sourceUsage.js';
import { hourDays, machineTz } from './budgets.js';
import { addMix, priceMix, type TokenMix } from '../../domain/modelOptions.js';
import type { StoredProfile } from './modelScorecard.js';
import { sourceTimeline } from './agentCosts.js';

export type UsagePeriod = 'hour' | '3h' | '6h' | '9h' | '12h' | 'day' | 'week';
export const USAGE_PERIODS: UsagePeriod[] = ['hour', '3h', '6h', '9h', '12h', 'day', 'week'];

export interface UsageBucket { at: string; tokens: number; requests: number; limited: number }
export interface UsageAgentRow {
  id: string; name: string; state: string;
  tokens: number; requests: number; limited: number;
  /** Requests that failed for another reason than a rate limit. */
  failed?: number;
  billing: 'included' | 'api' | 'local'; profileName?: string; model?: string;
  cost: CostRange | null;
  /** API tokens with no known price for its model: the page says so rather than "$0.00+". */
  unpriced?: boolean;
}
export interface UsagePeriodView {
  period: UsagePeriod;
  from: string; to: string;
  /** Bucket size in minutes: 5 for the hour, 60 for the day, 120 for the week. */
  bucketMinutes: number;
  buckets: UsageBucket[];
  agents: UsageAgentRow[];
  totals: { tokens: number; requests: number; limited: number; failed: number };
  byBilling: Record<string, number>;
  cost: (CostRange & { agents: number }) | null;
  /** When token counting began for the newest-started agent — a window that starts earlier is partial. */
  countingSince?: string;
  /**
   * The window's skill practice runs, which its tokens, requests and costs already count (HB-1246): said apart, as an
   * agent's own Usage says its own (HB-1275). Absent when there were none.
   */
  practice?: { runs: number; calls: number; tokens: number; agents: number };
}

const MIN = 60_000;
/** A rise spreads over at most this much time before its reading (readings are ten minutes apart; a pass can run late). */
const SPREAD_MAX_MS = 20 * MIN;
const SPAN: Record<UsagePeriod, { ms: number; bucketMinutes: number }> = {
  // Requests count by 5-minute slot from the one holding `from`: the hour reads 60–65 minutes back (HB-0067).
  hour: { ms: 60 * MIN, bucketMinutes: 5 },
  // A few hours back (Chris, 2026-09-28): 15-minute bars to 6 hours, 30 after.
  '3h': { ms: 3 * 60 * MIN, bucketMinutes: 15 },
  '6h': { ms: 6 * 60 * MIN, bucketMinutes: 15 },
  '9h': { ms: 9 * 60 * MIN, bucketMinutes: 30 },
  '12h': { ms: 12 * 60 * MIN, bucketMinutes: 30 },
  day: { ms: 24 * 60 * MIN, bucketMinutes: 60 },
  week: { ms: 7 * 24 * 60 * MIN, bucketMinutes: 120 },
};

type Billing = UsageAgentRow['billing'];
/** A source as its readings name it: deleted since, it is as it was (HB-0931). */
const sourceOf = (store: Store, profileId: string | undefined) =>
  profileId ? store.getAIProfile(profileId) ?? store.formerAIProfile(profileId) : undefined;
/** How a source's tokens are paid for. A deleted plan's stay included: taken for an API key, they were priced as billed. */
function billingOfProfile(store: Store, profileId: string | undefined): Billing {
  const p = sourceOf(store, profileId);
  return p?.vendor === 'local' ? 'local' : p?.kind === 'subscription' ? 'included' : 'api';
}

function bucketStart(iso: string, bucketMinutes: number): string {
  const t = Date.parse(iso);
  return new Date(Math.floor(t / (bucketMinutes * MIN)) * bucketMinutes * MIN).toISOString();
}

/**
 * `windowCost`: what an agent's window spent on API sources, at the window's
 * own model mix, hour by hour (agentCosts.ts windowPricing's `api`, what the
 * page shows). An agent with API tokens in the window takes it; without it the
 * measured rate is a lifetime blend, and a week mostly on a cheap model was
 * priced at the dear one's share (HB-0067). A window partly on a plan takes
 * it too: the lifetime blend priced a long API call at the plan's short ones'
 * share (review of HB-1922).
 */
export function computeUsagePeriod(store: Store, ownerId: string, period: UsagePeriod, now = Date.now(), windowCost?: (agentId: string) => number | undefined): UsagePeriodView {
  const { ms, bucketMinutes } = SPAN[period];
  const from = new Date(now - ms).toISOString(), to = new Date(now).toISOString();
  // The owner's own agents: usage is what THEIR plan spends. A shared agent's
  // numbers are its owner's, not a member's (one rule on every usage surface, 30th audit).
  const agents = store.listAgents(ownerId).filter((a) => a.state !== 'DELETED');
  const ids = new Set(agents.map((a) => a.id));
  const per = new Map<string, { tokens: number; requests: number; limited: number; failed: number }>();
  const row = (id: string) => { let r = per.get(id); if (!r) { r = { tokens: 0, requests: 0, limited: 0, failed: 0 }; per.set(id, r); } return r; };
  // Tokens by the source each reading was taken on (token_samples.profile_id),
  // so an agent moved from an API key to a subscription keeps its API tokens
  // priced and its subscription tokens included (2026-09-30; both were
  // labelled by the agent's CURRENT source).
  const currentProfile = new Map(agents.map((a) => [a.id, a.aiProfileId]));
  const byProfile = new Map<string, Map<string, number>>();
  const billingCache = new Map<string, Billing>();
  const billingOf = (pid: string): Billing => { let b = billingCache.get(pid); if (!b) { b = billingOfProfile(store, pid); billingCache.set(pid, b); } return b; };
  const buckets = new Map<string, UsageBucket>();
  const startOf = new Date(Math.floor((now - ms) / (bucketMinutes * MIN)) * bucketMinutes * MIN).getTime();
  for (let t = startOf; t <= now; t += bucketMinutes * MIN) {
    const at = new Date(t).toISOString();
    buckets.set(at, { at, tokens: 0, requests: 0, limited: 0 });
  }
  const bucket = (iso: string) => buckets.get(bucketStart(iso, bucketMinutes));

  const firstBucket = [...buckets.values()][0];
  for (const d of store.tokenDeltas(ids, from)) {
    row(d.agentId).tokens += d.delta;
    const pid = d.profileId ?? currentProfile.get(d.agentId) ?? '';
    const m = byProfile.get(d.agentId) ?? new Map<string, number>();
    m.set(pid, (m.get(pid) ?? 0) + d.delta);
    byProfile.set(d.agentId, m);
    // A rise happened between two readings ten minutes apart: spread it over
    // the buckets that span covers. All of it at the reading's time made the
    // 5-minute bars alternate full and empty, one reading behind the request
    // bars beside them (review, 2026-09-29). A long gap (a stop, an
    // unreachable container) spreads over its last SPREAD_MAX_MS only.
    const end = Date.parse(d.at), start = Math.max(Date.parse(d.prevAt), end - SPREAD_MAX_MS);
    if (!(end > start)) { const b = bucket(d.at) ?? firstBucket; if (b) b.tokens += d.delta; continue; }
    // Whole tokens that sum to the rise exactly: each bucket takes the rounded
    // cumulative share less what the buckets before it took.
    let given = 0;
    for (let t = Math.floor(start / (bucketMinutes * MIN)) * bucketMinutes * MIN; t < end; t += bucketMinutes * MIN) {
      const share = Math.round(d.delta * (Math.min(end, t + bucketMinutes * MIN) - start) / (end - start)) - given;
      given += share;
      // A span that began before the window lands its early part on the first bar.
      const b = buckets.get(new Date(t).toISOString()) ?? firstBucket;
      if (b) b.tokens += share;
    }
  }
  // Requests: the hour and day views count five-minute slots (whole hours
  // reached up to an hour past the window, while tokens use the exact time;
  // night review — slots have kept a week since v2.70.0). The week view bins
  // by the hour from the hourly table.
  if (period === 'week') {
    for (const h of store.modelCallHoursForAgents(ids, hourOf(from))) {
      const r = row(h.agentId); r.requests += h.ok + h.failed + h.limited; r.limited += h.limited; r.failed += h.failed;
      const b = bucket(`${h.hour}:00:00Z`); if (b) { b.requests += h.ok + h.failed + h.limited; b.limited += h.limited; }
    }
  } else {
    for (const sl of store.modelCallSlotsForAgents(ids, slotOf(from))) {
      const r = row(sl.agentId); r.requests += sl.ok + sl.failed + sl.limited; r.limited += sl.limited; r.failed += sl.failed;
      const b = bucket(`${sl.slot}:00Z`); if (b) { b.requests += sl.ok + sl.failed + sl.limited; b.limited += sl.limited; }
    }
  }
  // Its practice runs' calls, which its log and transcripts do not hold (HB-1246); their tokens are in tokenDeltas.
  // How much of the window was practice is said apart (HB-1275).
  const practiceRuns = new Set<string>(), practiceAgents = new Set<string>();
  let practiceCalls = 0, practiceTokens = 0;
  for (const p of store.practiceUsageFor(ids, from)) {
    if (p.at > to) continue;
    const tokens = p.input + p.output + p.cacheRead + p.cacheWrite;
    // The calls its source refused are requests too, refused ones (HB-1497),
    // and a run whose every call was refused is a run, as its Usage page says.
    const refused = Math.max(0, p.refused ?? 0);
    if (p.calls > 0 || tokens > 0 || refused > 0) {
      practiceRuns.add(`${p.agentId}\u0000${p.run}`); practiceAgents.add(p.agentId);
      practiceCalls += Math.max(0, p.calls); practiceTokens += Math.max(0, tokens);
    }
    if (!(p.calls > 0) && !refused) continue;
    const r = row(p.agentId); r.requests += Math.max(0, p.calls) + refused; r.limited += refused;
    const b = bucket(p.at); if (b) { b.requests += Math.max(0, p.calls) + refused; b.limited += refused; }
  }
  const practice = practiceRuns.size ? { runs: practiceRuns.size, calls: practiceCalls, tokens: practiceTokens, agents: practiceAgents.size } : undefined;

  const byBilling: Record<string, number> = { included: 0, api: 0, local: 0 };
  const rows: UsageAgentRow[] = agents.map((a) => {
    const r = per.get(a.id) ?? { tokens: 0, requests: 0, limited: 0, failed: 0 };
    // The source that carried most of the window's tokens names the row;
    // with no tokens, the agent's current one.
    const spent = [...(byProfile.get(a.id) ?? new Map<string, number>())];
    const main = spent.sort((x, y) => y[1] - x[1])[0]?.[0] || a.aiProfileId;
    const p = sourceOf(store, main);
    const billing = billingOf(main);
    let apiTokens = 0;
    let apiProfile: string | undefined;
    for (const [pid, n] of spent) {
      byBilling[billingOf(pid)] = (byBilling[billingOf(pid)] ?? 0) + n;
      if (billingOf(pid) === 'api') { apiTokens += n; apiProfile ??= pid; }
    }
    const model = a.model ?? p?.model;
    // Priced on the API source's model (the spent list is largest first).
    const apiModel = a.model ?? (apiProfile ? sourceOf(store, apiProfile)?.model : undefined) ?? model;
    // At the agent's own measured price per token when known (cache reads, most
    // of the tokens, cost a tenth of input); else the all-input..all-output bracket.
    const rate = apiTokens > 0 ? store.agentTokenRate(a.id) : undefined;
    // Without one, each API source's tokens at its own model: all of them at the
    // largest one's model priced a cheap source's share at the dear one's price
    // (report B39, 2026-10-22). The agent's own model is its current source's.
    const modelOn = (pid: string) => (pid === a.aiProfileId ? a.model : undefined) ?? (sourceOf(store, pid)?.model || undefined) ?? model ?? '';
    const inWindow = apiTokens > 0 ? windowCost?.(a.id) : undefined;
    let cost: CostRange | null = apiTokens <= 0 ? null
      : inWindow !== undefined && inWindow > 0 ? { low: inWindow, high: inWindow, partial: false }
      : rate ? { low: apiTokens * rate.usdPerToken, high: apiTokens * rate.usdPerToken, partial: rate.partial }
      : estimateCost(spent.filter(([pid, n]) => n > 0 && billingOf(pid) === 'api').map(([pid, n]) => ({ model: modelOn(pid), tokens: n })));
    // No price for the model at all: "est. $0.00+" read as nearly free
    // (2026-09-30). Say it is unknown instead.
    const unpriced = pricesNothing(cost);
    if (unpriced) cost = null;
    return { id: a.id, name: a.name, state: a.state, ...r, billing, profileName: p?.name, model: unpriced ? apiModel : model, cost, ...(unpriced ? { unpriced: true } : {}) };
  }).filter((r) => r.tokens || r.requests).sort((x, y) => y.tokens - x.tokens || y.requests - x.requests);

  const billed = rows.filter((r) => r.cost);
  const cost = billed.length
    ? { low: billed.reduce((s, r) => s + r.cost!.low, 0), high: billed.reduce((s, r) => s + r.cost!.high, 0), partial: billed.some((r) => r.cost!.partial) || rows.some((r) => r.unpriced), agents: billed.length }
    : null;
  const totals = { tokens: rows.reduce((s, r) => s + r.tokens, 0), requests: rows.reduce((s, r) => s + r.requests, 0), limited: rows.reduce((s, r) => s + r.limited, 0), failed: rows.reduce((s, r) => s + (r.failed ?? 0), 0) };
  // What each agent's readings can know reaches FIRST_READ_REACH_MS before its
  // first sample: a first reading reads the transcripts' last 8 days, writing
  // them when there were calls and showing there were none when not. Taking
  // the first sample itself flagged every window as partial for a day (a
  // week, on the week view) after an idle agent was first read (review,
  // 2026-09-29). The latest reach bounds what this window can know.
  let countingSince: string | undefined;
  for (const a of agents) {
    const p = store.getAIProfile(a.aiProfileId); if (!p) continue;
    const first = store.firstTokenSampleAt(new Set([a.id])).get(p.id);
    if (!first) continue;
    const reach = new Date(Date.parse(first) - FIRST_READ_REACH_MS).toISOString();
    if (!countingSince || reach > countingSince) countingSince = reach;
  }
  if (countingSince && countingSince <= from) countingSince = undefined;
  return { period, from, to, bucketMinutes, buckets: [...buckets.values()], agents: rows, totals, byBilling, cost, ...(countingSince ? { countingSince } : {}), ...(practice ? { practice } : {}) };
}

/**
 * A day on the host's own clock: its date and when it began. The trend chart
 * labels each bar with the viewer's local date, and the days were UTC, so on
 * a UTC−4 host the bar labelled Sep 28 ran from 20:00 on the 27th and
 * evening use showed on the next day's bar (review, 2026-09-29).
 */
export function localDay(now: number): { day: string; startIso: string } {
  const d = new Date(now);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { day, startIso: new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString() };
}

/**
 * An agent's price per token on each local day, from that day's own model mix
 * in its stored hour buckets. Its lifetime rate moves with every new call:
 * priced at that, yesterday's cost changed when today ran a dearer model, its
 * tokens the same (HB-1094). Only days with priced tokens are in it. `keep`:
 * the hours to price (an API source's, when the day was also on a plan: the
 * plan's short calls made the API's long ones look cheap, review of HB-1922).
 */
export function dayRates(profile: StoredProfile | undefined, dayOf: (hour: string) => string | undefined, keep: (hour: string) => boolean = () => true): Map<string, number> {
  const perDay = new Map<string, { usd: number; tokens: number }>();
  for (const [model, s] of Object.entries(profile?.models ?? {})) {
    const byDay = new Map<string, TokenMix>();
    for (const [h, v] of Object.entries(s.h ?? {})) {
      const d = dayOf(h);
      if (d === undefined || !keep(h)) continue;
      byDay.set(d, addMix(byDay.get(d) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, hourMix(v)));
    }
    for (const [d, mix] of byDay) {
      const usd = priceMix(model, mix);
      if (usd === undefined) continue;
      const t = perDay.get(d) ?? { usd: 0, tokens: 0 };
      t.usd += usd; t.tokens += mix.input + mix.output + mix.cacheRead + mix.cacheWrite;
      perDay.set(d, t);
    }
  }
  return new Map([...perDay].filter(([, t]) => t.tokens > 0 && t.usd > 0).map(([d, t]) => [d, t.usd / t.tokens]));
}

/**
 * The daily trend point for every owner, from the sampler's readings: each
 * agent's newest counter total, the day's own use from per-reading rises,
 * and the day's API cost at each API-keyed agent's measured rate. The cost
 * used to come only from the CLI's rollup — lifetime totals priced onto one
 * day — and every sampler pass wrote it back to empty (review, 2026-09-29).
 * Yesterday is finished too, so its last minutes before midnight count.
 */
export function snapshotDailyUsage(store: Store, now = Date.now()): void {
  const byOwner = new Map<string, Agent[]>();
  for (const a of store.listAllActiveAgents()) { const l = byOwner.get(a.ownerId) ?? []; l.push(a); byOwner.set(a.ownerId, l); }
  // An owner whose agents are all gone still has days to finish: their last
  // agent deleted after its final reading, yesterday's point kept the earlier
  // one (review R19, 2026-10-23).
  for (const ownerId of store.deletedAgentOwners()) if (!byOwner.has(ownerId)) byOwner.set(ownerId, []);
  const today = localDay(now);
  const yesterday = localDay(Date.parse(today.startIso) - 1);
  // localDay's days are the process's zone, as machineTz is.
  const dayOf = hourDays(machineTz());
  for (const [ownerId, list] of byOwner) {
    const byBilling: Record<string, number> = { included: 0, api: 0, local: 0 };
    const billingOf = new Map<string, 'included' | 'api' | 'local'>();
    const billingOfAgent = (a: Agent) => {
      // The source its container runs: a switch saved but not rebuilt yet still spends on the old one (HB-1009).
      const p = store.getAIProfile(a.appliedProfileId ?? a.aiProfileId) ?? store.getAIProfile(a.aiProfileId);
      const billing = p?.vendor === 'local' ? 'local' : p?.kind === 'subscription' ? 'included' : 'api';
      billingOf.set(a.id, billing);
      return billing;
    };
    let total = 0, any = false;
    for (const a of list) {
      const billing = billingOfAgent(a);
      const t = store.latestTokenTotal(a.id); if (t === undefined) continue;
      any = true; total += t;
      byBilling[billing] = (byBilling[billing] ?? 0) + t;
    }
    // No reading from an active agent: today's counter total stands; the days'
    // own use below is still finished (a deleted agent's last readings).
    if (any) store.upsertUsageSnapshot(ownerId, { day: today.day, totalTokens: total, byBilling });
    // A deleted agent's use still counts on the days it spent: left out, deleting one
    // lowered yesterday's and today's cost already recorded (report B38, 2026-10-22).
    const gone = store.listDeletedAgents(ownerId);
    for (const a of gone) billingOfAgent(a);
    const all = [...list, ...gone];
    if (!all.length) continue;
    const ids = new Set(all.map((a) => a.id));
    const imported = store.usage.importedAt([...ids]);
    const rates = new Map<string, Map<string, number>>();
    const rateOn = (id: string, day: string): number | undefined => {
      if (!rates.has(id)) {
        // The hours it ran on an API source: what the day's API tokens are priced by (sourceTimeline).
        const a = all.find((x) => x.id === id);
        const src = a ? sourceTimeline(store, a) : undefined;
        const onApi = (h: string) => { const k = src?.at(Date.parse(`${h}:00:00.000Z`)); return !src || (k?.kind !== 'subscription' && k?.vendor !== 'local'); };
        rates.set(id, dayRates(store.modelProfiles([id]).get(id)?.profile as StoredProfile | undefined, dayOf, onApi));
      }
      return rates.get(id)!.get(day);
    };
    for (const { day, startIso, endIso } of [{ ...yesterday, endIso: today.startIso }, { ...today, endIso: undefined }]) {
      // The day's own use, from per-sample deltas: differencing lifetime
      // sums counted an agent's whole history on the day it came back from
      // a long stop, or arrived by import (night review, 2026-09-28).
      // So is a first reading's last 8 days, for an agent that came from a copy (HB-2169).
      const deltas = store.tokenDeltas(ids, startIso).filter((d) => (!endIso || d.at < endIso) && !(d.prevAt < (imported.get(d.agentId) ?? '')));
      // Yesterday with no row (the service was down at midnight, or this is its first
      // day): made from the counters as they stood at midnight, or the backfill wrote
      // nothing (report B48, 2026-10-22).
      if (endIso && deltas.length) {
        const by: Record<string, number> = { included: 0, api: 0, local: 0 };
        let sum = 0;
        for (const a of list) {
          const t = store.latestTokenTotalBefore(a.id, endIso); if (t === undefined) continue;
          sum += t; by[billingOf.get(a.id)!] = (by[billingOf.get(a.id)!] ?? 0) + t;
        }
        store.addUsageSnapshotIfMissing(ownerId, { day, totalTokens: sum, byBilling: by });
      } else if (!endIso && deltas.length && !any) {
        // Today with use but no active agent's reading to make its row: the
        // last agent deleted before the day's first pass. Without the row the
        // day's use and cost below had nowhere to go (HB-1097).
        store.addUsageSnapshotIfMissing(ownerId, { day, totalTokens: total, byBilling });
      }
      store.setUsageUsed(ownerId, day, deltas.reduce((s, d) => s + d.delta, 0));
      const perAgent = new Map<string, number>();
      // Practice runs were priced when they ran, call by call (practice_usage.usd): added
      // once as that, not as tokens at the transcripts' rate (review of HB-1922).
      let practiceUsd = 0, practiced = false;
      // Priced by the source each reading was taken on, as the Usage view does.
      for (const d of deltas) {
        const b = d.profileId ? billingOfProfile(store, d.profileId) : billingOf.get(d.agentId);
        if (b !== 'api') continue;
        if (d.practiceUsd !== undefined) { practiceUsd += d.practiceUsd; practiced = true; continue; }
        perAgent.set(d.agentId, (perAgent.get(d.agentId) ?? 0) + d.delta);
      }
      let low = practiceUsd, high = practiceUsd;
      for (const [id, tokens] of perAgent) {
        // The day's own mix when its hours are stored; else the measured lifetime rate.
        const onDay = rateOn(id, day);
        const rate = onDay !== undefined ? { usdPerToken: onDay } : store.agentTokenRate(id);
        const a = all.find((x) => x.id === id);
        const c = rate ? { low: tokens * rate.usdPerToken, high: tokens * rate.usdPerToken }
          : estimateCost([{ model: a?.model ?? store.getAIProfile(a?.aiProfileId ?? '')?.model ?? '', tokens }]);
        low += c.low; high += c.high;
      }
      const priced = perAgent.size > 0 || practiced;
      store.setUsageCost(ownerId, day, priced ? low : null, priced ? high : null);
    }
  }
}
