import { envSettings } from '../../config/envCatalog.js';
import { lastOkFrom, type Store } from '../../store/store.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Agent } from '../../domain/types.js';
import { agentUsage, ReadingRefused, type TokenHealthRaw } from './usage.js';
import { estimateCost } from './pricing.js';
import { firstOwnHour } from './budgets.js';
import { parseLoopLines } from '../../domain/loopLines.js';
import { instructionAlertOf, instructionClearHolds, instructionClearOf } from './tokenHealth.js';
import { logKey, readCallLine, stampKey } from '../../domain/modelCallLines.js';
import { hourOfMs, OWN_BRAVE, ownSearchKey } from '../settings/searchUsage.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import { keyedLock, type KeyedLock } from '../../util/queues.js';

/**
 * AI-source usage visibility. Anthropic won't tell a setup-token how much of a
 * Claude plan's 5-hour / weekly allowance is left (its usage endpoint needs the
 * user:profile scope those tokens lack), so we measure what we CAN see:
 *
 *  - every model call an agent makes — OpenClaw logs one line per call, with
 *    its HTTP status, so we count requests and, crucially, 429 "rate limit
 *    reached" answers per source, per hour;
 *  - each agent's cumulative token counter, sampled, so tokens per window are
 *    the sum of its increases.
 *
 * The windows match how Claude plans are limited: the last 5 hours and 7 days.
 */

export interface ModelCall {
  /** Milliseconds, for the hour and slot buckets. */
  at: string;
  /** docker's full stamp, nine fraction digits: the read cursor (#108). */
  key: string;
  provider: string; model: string; status: number;
}

// The cursor's key and which lines are calls (readCallLine, HB-0005) are in
// src/domain/modelCallLines.ts: the provider's log read counts by them too.
export { logKey };

export function parseModelCalls(text: string): ModelCall[] {
  const out: ModelCall[] = [];
  for (const line of text.split('\n')) {
    const call = readCallLine(line);
    if (!call) continue;
    // Buckets take milliseconds; the cursor keeps docker's nanoseconds, or a
    // later line in the cursor's millisecond was skipped for good (#108).
    const { stamp, provider, model, status } = call;
    out.push({ at: new Date(stamp).toISOString(), key: stampKey(stamp), provider, model, status });
  }
  return out;
}

/** UTC hour bucket, e.g. 2026-09-15T17. */
export function hourOf(iso: string): string { return iso.slice(0, 13); }
/** The five-minute slot an instant falls in: "2026-09-25T01:25". */
export function slotOf(iso: string): string {
  const m = Math.floor((Number(iso.slice(14, 16)) || 0) / 5) * 5;
  return `${iso.slice(0, 14)}${String(m).padStart(2, '0')}`;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Both sampling limits are fixed when the module loads. */
export const PASS_CONCURRENCY = envSettings.usageConcurrency.read();
const PASS_BUDGET_MS = envSettings.usagePassMs.read();
const RETAIN_MS = 8 * DAY;
/** The changes of source an agent ran on: as long as the hour buckets a month's spend is charted from (HB-1180). */
const SOURCE_CHANGES_RETAIN_MS = 31 * DAY;
/** Web search counts are kept longer: a month's chart, and last year's for comparison (HB-0532). */
const SEARCH_RETAIN_MS = 400 * DAY;

/**
 * An agent's Brave searches on its own key, filed as OWN_BRAVE (HB-0578): its
 * own BRAVE_API_KEY wins over the fleet's in its container (provisioning/runtimeSpec.ts), so
 * they are its own bill, not the fleet credit. The reader cannot tell the two
 * apart, so a count already stored is never filed again: for each hour, only
 * what the reading has beyond the hour's stored total, fleet and own together,
 * is filed, under the key its container has now (sixth review). A rebuild that
 * put its own key in at 14:20 left the fleet's searches of 14:00 to 14:20 the
 * fleet's. The key it has now is the one it was built with, recorded at its
 * last build (a key saved or removed reaches it only at the next, HB-0578
 * review); a container built before that record falls back to the agent's
 * saved key. A reading with fewer than stored (a session gone) leaves the
 * stored counts as they are: storeSearchHours never lowers an hour (eighth
 * and ninth reviews).
 */
export function attributeBrave(
  store: Pick<Store, 'listAgentEnv' | 'searchHours' | 'appliedSearchKey'>,
  agentId: string,
  sinceHour: string,
  hours: Record<string, Record<string, number>>,
  /** Whether its saved key is its own, when no build has said (ownSearchKey); a saved key, when not given. */
  savedIsOwn?: boolean,
): Record<string, Record<string, number>> {
  if (!Object.values(hours).some((by) => (by.brave ?? 0) > 0)) return hours;
  const applied = store.appliedSearchKey(agentId);
  const ownNow = applied ? applied === 'own' : savedIsOwn ?? store.listAgentEnv(agentId).some((e) => e.name === 'BRAVE_API_KEY');
  const stored = new Map<string, { fleet: number; own: number }>();
  for (const r of store.searchHours(sinceHour, '9999', agentId)) {
    if (r.provider !== 'brave' && r.provider !== OWN_BRAVE) continue;
    const was = stored.get(r.hour) ?? { fleet: 0, own: 0 };
    if (r.provider === OWN_BRAVE) was.own += r.n; else was.fleet += r.n;
    stored.set(r.hour, was);
  }
  const out: Record<string, Record<string, number>> = {};
  for (const [hour, by] of Object.entries(hours)) {
    const { brave = 0, [OWN_BRAVE]: readOwn = 0, ...rest } = by;
    const read = brave + readOwn;
    if (!read) { out[hour] = by; continue; }
    let { fleet, own } = stored.get(hour) ?? { fleet: 0, own: 0 };
    const more = Math.max(0, read - fleet - own);
    if (ownNow) own += more; else fleet += more;
    out[hour] = { ...rest, ...(fleet ? { brave: fleet } : {}), ...(own ? { [OWN_BRAVE]: own } : {}) };
  }
  return out;
}

/**
 * A reading's web searches, stored. A re-read counts nothing twice (HB-0532),
 * and never lowers a stored hour: each count is the larger of the stored one
 * and the read one, so the searches of a session gone since (a reset, a
 * deleted or pruned session) stay where they were counted (HB-0580 review;
 * fifth and eighth reviews). It reads from the window's first whole hour (the
 * first is only partly read), or from the first whole hour after the earliest
 * event it found when that is later, and the hour that event falls in. A
 * reading that found nothing at all changes nothing.
 */
export function storeSearchHours(
  store: Pick<Store, 'listAgentEnv' | 'searchHours' | 'appliedSearchKey' | 'setSearchHours'>,
  agentId: string,
  s: { since: number; from: number; hours: Record<string, Record<string, number>> },
  savedIsOwn?: boolean,
): void {
  if (!s.from) return;
  const sinceHour = hourOfMs(Math.ceil(s.since / HOUR) * HOUR);
  const fromStart = Math.floor(s.from / HOUR) * HOUR;
  const whole = hourOfMs(s.from > fromStart ? fromStart + HOUR : fromStart);
  const start = whole > sinceHour ? whole : sinceHour;
  // The hour read in part, when it is inside the window.
  const part = s.from > fromStart && hourOfMs(fromStart) >= sinceHour ? hourOfMs(fromStart) : undefined;
  const first = part ?? start;
  const read = attributeBrave(store, agentId, first, s.hours, savedIsOwn);
  const out: Record<string, Record<string, number>> = {};
  for (const [h, by] of Object.entries(read)) if (h >= start || h === part) out[h] = { ...by };
  for (const r of store.searchHours(first, '9999', agentId)) {
    const by = (out[r.hour] ??= {});
    by[r.provider] = Math.max(by[r.provider] ?? 0, r.n);
  }
  store.setSearchHours(agentId, first, out);
}

export interface SampleDeps {
  store: Store;
  /** To tell an agent's saved Brave key from the fleet's (ownSearchKey). */
  secrets?: Pick<SecretStore, 'get'>;
  providerFor: (hostId: string) => RuntimeProvider;
  log?: (event: string, detail: Record<string, unknown>) => void;
}

/**
 * One agent's sample: its model calls since the last one, and a token
 * reading. Exported so a rebuild can take it BEFORE the container (and the
 * log it reads) is removed: calls and 429s logged since the last pass were
 * lost at every rebuild (night review, 2026-09-27).
 */
export async function sampleAgentUsage(deps: SampleDeps, a: Agent, now = Date.now()): Promise<{ calls: number; limited: number }> {
  // One sample of an agent at a time: the timer's and a rebuild's checkpoint
  // both read the same cursor and both counted the same failed calls (#109).
  let turns = sampling.get(deps.store);
  if (!turns) sampling.set(deps.store, (turns = keyedLock({ name: 'sampling' })));
  return turns.run(a.id, () => sampleOnce(deps, a, now));
}
const sampling = new WeakMap<Store, KeyedLock>();

/**
 * Its instruction files near or past what OpenClaw puts in every turn, on
 * its trail once each time the finding changes (HB-0518). What was last said
 * is kept apart (the 'instruction-alert' hold), not taken from the reading
 * before: an upgrade, or a pass that saved its reading and failed before
 * saying it, still says it. What was said is held down to 80% of its limit
 * (instructionAlertOf), so a file kept trimmed around 85% is one finding.
 * The owner's Clear from Alerts of it holds while the same files are said,
 * each no worse than when it was cleared (instructionClearHolds, the page's
 * rule too): a finding that ends, names other files, or has a file gone from
 * near to past the limit takes the Clear with it, so it shows again, and the
 * rest of the Clear stands (HB-1977). In the caller's transaction, with the
 * reading.
 */
function sayInstructionAlert(store: Pick<Store, 'agentHold' | 'setAgentHold' | 'clearAgentHold' | 'recordEvent' | 'dropAttentionAckKeys' | 'getAgent'>, a: Agent, reading: TokenHealthRaw): void {
  const said = store.agentHold(a.id, 'instruction-alert');
  const now = instructionAlertOf(reading, a.slug, said);
  // Read here, in the pass's transaction: a Clear made while the container was read counts.
  const cleared = instructionClearOf(store.getAgent(a.id)?.attentionAck);
  if (cleared !== undefined && !(now && instructionClearHolds(cleared, now.key))) store.dropAttentionAckKeys(a.id, ['instructions:']);
  if (said === now?.key) return;
  if (!now) { store.clearAgentHold(a.id, 'instruction-alert'); return; }
  store.setAgentHold(a.id, 'instruction-alert', now.key);
  store.recordEvent(a.id, 'instructions.near_limit', { key: now.key, line: now.line });
}

/**
 * A reading that could not measure one of the agent's instruction files (its
 * `ffail`: refused, an I/O error, anything but "not there"), or that has no
 * entry for the agent's directory at all, is no measurement of them: a file it
 * failed to read is not a file that shrank. The last complete measurement
 * stays in its place, so the Alert, the trail's hold and the owner's Clear
 * stay as they were until a read is complete; with none, the reading says
 * nothing of the agent's files (HB-1977 review). A reading from a reader that
 * does not count so (no `fv`) is left as it is: it says nothing of them
 * either (instructionAlertOf). In the caller's transaction.
 */
function lastCompleteInstructions(store: Pick<Store, 'usage'>, a: Agent, health: TokenHealthRaw): { reading: TokenHealthRaw; measured: boolean } {
  if (health.fv !== 2) return { reading: health, measured: true };
  const own = health.files?.[a.slug];
  const failed = health.ffail?.[a.slug];
  if (own && typeof own === 'object' && !(Array.isArray(failed) && failed.length)) return { reading: health, measured: true };
  const last = store.usage.instructionSizes([a.id]).get(a.id);
  const kept = last?.fv === 2 ? last.files[a.slug] : undefined;
  const keptOver = kept ? last?.fover?.[a.slug] : undefined;
  const { [a.slug]: _files, ...files } = health.files ?? {};
  const { [a.slug]: _over, ...fover } = health.fover ?? {};
  return {
    reading: { ...health, files: kept ? { ...files, [a.slug]: kept } : files, fover: keptOver ? { ...fover, [a.slug]: keptOver } : fover },
    measured: false,
  };
}

async function sampleOnce(deps: SampleDeps, a: Agent, now: number): Promise<{ calls: number; limited: number }> {
  const { store } = deps;
  // The source the container runs: a switch saved but not yet rebuilt still
  // calls the old one, and its calls are that one's (#107).
  const source = a.appliedProfileId ?? a.aiProfileId;
  // …and calls from before the rebuild that switched it are the old source's:
  // the transcript rewrite of the last hour counted them under both. Each
  // change is kept, oldest first: the source at an instant is the one the
  // next change after it left — two in the rewritten hour filed the oldest
  // source's calls under the middle one too (audit #056).
  const changes = store.appliedSourceChanges(a.id);
  const sourceAt = (iso: string): string => changes.find((c) => iso < c.at)?.from ?? source;
  const nowIso = new Date(now).toISOString();
  let calls = 0, limited = 0;
  const runtimeRef = a.runtimeRef;
  if (!runtimeRef) return { calls, limited };
  const provider = deps.providerFor(a.hostId);
  const cursor = store.usageCursor(a.id);
  const since = cursor?.lastTs ?? new Date(now - 7 * DAY).toISOString(); // first run: a week of history
  try {
    const text = await provider.modelCallLog(runtimeRef, since);
    const sinceKey = logKey(since);
    const fresh = parseModelCalls(text).filter((c) => c.key > sinceKey);
    type Counts = Map<string, { ok: number; limited: number; failed: number }>;
    const bySource = new Map<string, { buckets: Counts; slots: Counts }>();
    let lastOk: string | undefined, lastLimited: string | undefined, maxKey = sinceKey;
    const hits: Array<[src: string, at: string, model: string, key: string]> = [];
    for (const c of fresh) {
      const src = sourceAt(c.at);
      const per = bySource.get(src) ?? { buckets: new Map(), slots: new Map() };
      bySource.set(src, per);
      const b = per.buckets.get(hourOf(c.at)) ?? { ok: 0, limited: 0, failed: 0 };
      const sb = per.slots.get(slotOf(c.at)) ?? { ok: 0, limited: 0, failed: 0 };
      // Successes are counted from the transcripts below: OpenClaw logs only
      // those slower than a second, so the log missed 10–28% (review, 2026-09-29).
      if (c.status >= 200 && c.status < 300) { lastOk = c.at; }
      else if (c.status === 429) { b.limited++; sb.limited++; lastLimited = c.at; hits.push([src, c.at, c.model, c.key]); }
      else { b.failed++; sb.failed++; }
      per.buckets.set(hourOf(c.at), b);
      per.slots.set(slotOf(c.at), sb);
      if (c.key > maxKey) maxKey = c.key;
    }
    // The loop lines the same read kept (a chat-app message retried past its
    // handler limit, a failed compaction): token health's loop signals. A
    // re-read window adds nothing twice (keyed by kind, event and time).
    const loops = parseLoopLines(text);
    // No new calls: still move the cursor on (minus a little), so an idle agent
    // isn't rescanned from a week ago every pass.
    const next = fresh.length ? maxKey : Date.parse(since) >= now - 5 * 60_000 ? sinceKey : new Date(now - 5 * 60_000).toISOString().replace('Z', '000000Z');
    // The counts and the cursor past them are one write: counts kept without
    // their cursor were read and added again by the next pass, one refused
    // call counted as two (HB-1096).
    store.transact(() => {
      for (const [src, at, model, key] of hits) store.addLimitHit(a.id, src, at, model, key);
      if (loops.length) store.addLoopMarks(a.id, loops);
      for (const [src, per] of bySource) {
        store.addModelCallHours(a.id, src, per.buckets);
        store.addModelCallSlots(a.id, src, per.slots);
      }
      store.setUsageCursor(a.id, next, lastOk, lastLimited, lastOk ? sourceAt(lastOk) : source);
    });
    calls += fresh.length; limited += hits.length;
  } catch (err) {
    deps.log?.('usage.sample_log_failed', { agentId: a.id, error: String((err as Error).message ?? err).slice(0, 200) });
  }
  try {
    const u = await agentUsage(provider, runtimeRef, a.slug, { strict: true });
    // An agent's first reading of real usage writes its last 8 days as the
    // counter would have read them, so the windows are right at once instead
    // of starting empty (2026-09-28, when the source became the transcripts).
    // Rows the reader could not decode make the total smaller than the truth; stored,
    // the next whole read counted them as fresh use (audit, 2026-10-23). Keep
    // the last complete profile and call counts too: replacing them with a
    // partial read lowered budget spend and could release a pause (HB-0708).
    // Health and monotonic search counts can still use what was read below.
    if (u.partial) deps.log?.('usage.sample_partial', { agentId: a.id, undecodable: u.partial });
    if (!u.partial && store.latestTokenTotal(a.id) === undefined && u.recent?.length) {
      let running = u.totalTokens - u.recent.reduce((s, [, t]) => s + t, 0);
      let prevAt = new Date(Date.parse(u.recent[0]![0]) - 300_000).toISOString();
      store.addTokenSample(a.id, sourceAt(prevAt), prevAt, running);
      for (const [at, t] of u.recent) {
        // Each slot's own start too, so a chart that spreads a rise between
        // two readings keeps it in its five minutes, not the idle hours
        // before it (review, 2026-09-29).
        const start = new Date(Date.parse(at) - 300_000).toISOString();
        if (start > prevAt && start < nowIso) store.addTokenSample(a.id, sourceAt(start), start, running);
        running += t;
        if (at < nowIso) { store.addTokenSample(a.id, sourceAt(at), at, running); prevAt = at; }
      }
    }
    if (!u.partial) store.addTokenSample(a.id, source, nowIso, u.totalTokens);
    // The model scorecard's 30 days, from this same read: a review then needs
    // no container at all, and an asleep agent keeps its last profile.
    if (u.profile && !u.partial) {
      const { purposes, ...rest } = u.profile;
      store.setModelProfile(a.id, { ...rest, purpose: purposes[a.slug] }, nowIso);
    }
    // Token health from the same read (tokenHealth.ts): a review then wakes nothing.
    if (u.health) {
      const health = u.health;
      store.transact(() => {
        const { reading, measured } = lastCompleteInstructions(store, a, health);
        store.setTokenHealth(a.id, reading, nowIso);
        if (measured) sayInstructionAlert(store, a, reading);
      });
    }
    // Its web searches from the same read (storeSearchHours).
    if (u.searches) {
      const savedIsOwn = store.appliedSearchKey(a.id) ? undefined : await ownSearchKey(store, deps.secrets, a.id);
      // An agent that came from a copy: the ones it made here, the others are counted already (HB-2169).
      const importedAt = store.usage.importedAt([a.id]).get(a.id);
      const from = importedAt && u.searches.from ? Math.max(u.searches.from, Date.parse(`${firstOwnHour(importedAt)}:00:00Z`)) : u.searches.from;
      storeSearchHours(store, a.id, { ...u.searches, from }, savedIsOwn);
    }
    // Successful calls per slot, from the transcripts: the whole 8 days the
    // first time (replacing the log's partial counts), then from an hour
    // before the last slot written, so late-arriving calls land.
    if (u.recentCalls && !u.partial) {
      const ok = new Map<string, number>();
      for (const [end, n] of u.recentCalls) {
        const start = new Date(Date.parse(end) - 300_000).toISOString();
        if (start < nowIso) ok.set(slotOf(start), (ok.get(slotOf(start)) ?? 0) + n);
      }
      const through = store.callsThrough(a.id);
      const from = through ? slotOf(new Date(Date.parse(`${through}:00Z`) - 3_600_000).toISOString()) : '';
      // A slot is filed whole under the source that ran when it began. While
      // switches are inside the rewritten range, every source that ran there
      // is rewritten (set, not added: its slots with no calls now go to zero),
      // each with only its own slots.
      const inRange = changes.filter((c) => c.at >= from.slice(0, 13)); // the rewrite starts at from's hour
      if (inRange.length) {
        const bySource = new Map<string, Map<string, number>>([...inRange.map((c) => c.from), source].map((p) => [p, new Map<string, number>()]));
        for (const [sl, n] of ok) {
          const p = sourceAt(`${sl}:00.000Z`);
          if (!bySource.has(p)) bySource.set(p, new Map());
          bySource.get(p)!.set(sl, n);
        }
        // The last write sets how far the counts go: the one holding the newest slot.
        const newest = (m: Map<string, number>) => [...m.keys()].sort().at(-1) ?? '';
        [...bySource].sort(([, x], [, y]) => newest(x).localeCompare(newest(y)))
          .forEach(([p, m], i) => store.setModelCallOk(a.id, p, m, from, !through && i === 0));
      } else store.setModelCallOk(a.id, source, ok, from, !through);
      if (u.lastActive) store.noteUsageOk(a.id, u.lastActive, sourceAt(u.lastActive));
    }
    const priced = u.byModel.filter((m) => m.tokens > 0);
    if (!u.partial && u.totalTokens > 0 && priced.length) {
      const c = estimateCost(priced);
      if (c.low > 0) store.setAgentTokenRate(a.id, c.low / u.totalTokens, c.partial, nowIso);
    }
  } catch (err) {
    // Container busy or unreachable: no token sample this pass. A reading refused
    // whole (HB-2016 part 1) is said, by the field that failed, so an agent whose
    // usage stops is in the log too, not only on its Usage page.
    if (err instanceof ReadingRefused) deps.log?.('usage.sample_refused', { agentId: a.id, field: err.field });
  }
  return { calls, limited };
}

/** When each agent's last sample began (in memory: after a restart, list order once). */
const lastStarted = new Map<string, number>();

/** One pass over every running agent: new model calls since last time + a token sample. */
export async function sampleSourceUsage(deps: SampleDeps, now = Date.now()): Promise<{ agents: number; calls: number; limited: number }> {
  const { store } = deps;
  let agents = 0, calls = 0, limited = 0;
  const nowIso = new Date(now).toISOString();
  // One slow `docker logs` used to hold up every agent behind it: 41 agents
  // × a 60 s kill is 41 minutes, far past the sample interval, with the next
  // pass blocked behind it. Sample a few at a time, and stop starting new ones
  // once the pass has run long enough (audit 2026-09-16).
  const deadline = Date.now() + PASS_BUDGET_MS;
  const running = store.listAllActiveAgents().filter((a) => a.state === 'RUNNING' && a.runtimeRef);
  // Longest unsampled first: in the same order every pass, slow agents at the
  // front ran out the deadline and the same ones at the back were never
  // sampled (report A42, 2026-10-22).
  const ids = new Set(running.map((a) => a.id));
  for (const id of lastStarted.keys()) if (!ids.has(id)) lastStarted.delete(id);
  const queue = [...running].sort((x, y) => (lastStarted.get(x.id) ?? 0) - (lastStarted.get(y.id) ?? 0));
  const one = async (a: (typeof running)[number]): Promise<void> => {
    if (!a.runtimeRef) return;
    lastStarted.set(a.id, Date.now());
    agents++;
    const r = await sampleAgentUsage(deps, a, now);
    calls += r.calls; limited += r.limited;
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const a = queue.shift();
      if (!a || Date.now() > deadline) return;
      await one(a);
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: Math.min(PASS_CONCURRENCY, queue.length) }, worker));
  const failure = workers.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  if (queue.length) deps.log?.('usage.sample_incomplete', { remaining: queue.length });
  store.pruneSourceUsage(new Date(now - RETAIN_MS).toISOString(), new Date(now - SOURCE_CHANGES_RETAIN_MS).toISOString());
  store.pruneSearchHours(new Date(now - SEARCH_RETAIN_MS).toISOString());
  store.pruneLoopMarks(new Date(now - RETAIN_MS).toISOString());
  return { agents, calls, limited };
}

export interface SourceWindow { requests: number; limited: number; failed: number; tokens: number }
export interface SourceUsage {
  id: string;
  name: string;
  agents: number;
  /** Of those, the ones not archived: what the rate-limit banner says "can't answer". */
  liveAgents: number;
  /** The last hour: what the home screen's "tokens / hr" tile counts (samples are ten minutes apart). */
  window1h: SourceWindow;
  window5h: SourceWindow;
  window24h: SourceWindow;
  window7d: SourceWindow;
  /** limited = the latest call through this source — by ANY account's agent —
   *  was refused and none has succeeded since. A limit is the source's, not the
   *  viewer's: judged from the viewer's agents alone, a member on a shared
   *  source got no banner for 5 h while it refused (2026-09-30). */
  status: 'ok' | 'limited' | 'idle';
  /** The viewer owns this source (else it is shared with them). */
  mine?: boolean;
  limitedSince?: string;
  lastLimitAt?: string;
  lastOkAt?: string;
  limitHits7d: number;
  /** Token counts need two samples per agent, so they cover only the time since this. */
  tokensSince?: string;
  topAgents: Array<{ name: string; requests: number; tokens: number; limited: number }>;
  /** 168 hourly buckets, oldest first. */
  hourly: Array<{ hour: string; ok: number; limited: number }>;
  /** 288 five-minute buckets covering the last day, oldest first (the chart's hour and day views). */
  slots: Array<{ slot: string; ok: number; limited: number }>;
  /** Other accounts' agents on a source you own count toward the same limit (counts only). */
  others?: { agents: number; liveAgents: number; requests5h: number; requests7d: number };
}

/**
 * What the per-source summary reads of the store: the viewer's agents and
 * sources and every active agent, their cursors, hour and slot buckets,
 * limit hits, token samples and practice runs; nothing else.
 */
export type SourceUsageSummaryStore = Pick<Store, 'listAgents' | 'listAllActiveAgents' | 'listAIProfiles' | 'usageCursor'
  | 'practiceUsageFor' | 'modelCallHoursFor' | 'modelCallSlotsFor' | 'tokenIncreases' | 'limitHitsFor' | 'firstTokenSampleAt'>;
/** Per-source usage for one viewer: their own agents, plus other accounts' totals on sources they own. */
export function summarizeSourceUsage(store: SourceUsageSummaryStore, ownerId: string, now = Date.now()): SourceUsage[] {
  const mine = store.listAgents(ownerId).filter((a) => a.state !== 'DELETED');
  const all = store.listAllActiveAgents();
  const h1 = hourOf(new Date(now - 3_600_000).toISOString());
  const h5 = hourOf(new Date(now - 5 * 3_600_000).toISOString());
  const h24 = hourOf(new Date(now - 24 * 3_600_000).toISOString());
  const d7 = hourOf(new Date(now - 7 * DAY).toISOString());
  const hours = Array.from({ length: 168 }, (_, i) => hourOf(new Date(now - (167 - i) * 3_600_000).toISOString()));
  const t1 = new Date(now - 3_600_000).toISOString();
  const t5 = new Date(now - 5 * 3_600_000).toISOString(), t7 = new Date(now - 7 * DAY).toISOString();
  const t24 = new Date(now - 24 * 3_600_000).toISOString();
  const out: SourceUsage[] = [];
  // Each agent's cursor (where its newest success is) read once, for every
  // source: read per agent per source, twice, fifty agents on twenty sources
  // were 2,000 reads of the same fifty rows (HB-0908).
  const cursors = new Map<string, ReturnType<Store['usageCursor']>>();
  const cursorOf = (id: string) => { if (!cursors.has(id)) cursors.set(id, store.usageCursor(id)); return cursors.get(id); };
  // Practice runs' calls, which the logs these counts come from do not hold,
  // on the source each recorded: counted in the requests as their tokens are
  // (Store.tokenIncreases), and the calls it refused in them as
  // refused (HB-1497), never as the source's last success or as a refusal
  // that makes it rate-limited (HB-1270), which come from its own hits.
  const practice = store.practiceUsageFor(new Set([...mine, ...all].map((a) => a.id)), t7).filter((r) => r.profileId && (r.calls > 0 || (r.refused ?? 0) > 0));
  const myIds = new Set(mine.map((a) => a.id));
  // The viewer's tokens by source in each window, and when their counting
  // began: one read of the samples each, not one more for every source (HB-2213).
  const [in1h, in5h, in24h, in7d] = store.tokenIncreases([t1, t5, t24, t7], myIds);
  const tokensSince = store.firstTokenSampleAt(myIds);
  for (const p of store.listAIProfiles(ownerId)) {
    // Agents CURRENTLY on this source — what "8 agents" means.
    const my = mine.filter((a) => a.aiProfileId === p.id);
    // …but history belongs to whoever spent it. Rows and limit hits are already
    // scoped to this source in SQL, so gate them on ownership, not on where the
    // agent happens to sit now: an agent that moved off after being rate-limited
    // used to erase that hit from BOTH sources' views — the one moment someone
    // would go looking for it (audit 2026-09-16).
    const nameOf = new Map(mine.map((a) => [a.id, a.name]));
    const practiceHere = practice.filter((r) => r.profileId === p.id && r.at <= new Date(now).toISOString());
    const rows = [...store.modelCallHoursFor(p.id, d7), ...practiceHere.map((r) => ({ agentId: r.agentId, hour: hourOf(r.at), ok: r.calls, limited: r.refused ?? 0, failed: 0 }))];
    const mineRows = rows.filter((r) => myIds.has(r.agentId));
    const w = (from: string, list = mineRows): Omit<SourceWindow, 'tokens'> => list.filter((r) => r.hour >= from)
      .reduce((s, r) => ({ requests: s.requests + r.ok + r.limited + r.failed, limited: s.limited + r.limited, failed: s.failed + r.failed }), { requests: 0, limited: 0, failed: 0 });
    const tokensOf = (window: typeof in7d) => [...(window?.get(p.id)?.values() ?? [])].reduce((s, n) => s + n, 0);
    // Windows of a day or less count five-minute slots: whole hours made
    // "last 5 h" reach back up to six, and disagree with the tokens beside
    // them, which use the exact time (night review, 2026-09-27).
    const slotRows = store.modelCallSlotsFor(p.id, slotOf(t24));
    const mineSlots = slotRows.filter((r) => myIds.has(r.agentId));
    const practiceSlots = practiceHere.filter((r) => r.at >= t24).map((r) => ({ agentId: r.agentId, slot: slotOf(r.at), ok: r.calls, limited: r.refused ?? 0, failed: 0 }));
    const countSlots = [...slotRows, ...practiceSlots];
    const mineCountSlots = countSlots.filter((r) => myIds.has(r.agentId));
    const ws = (fromIso: string, list = mineCountSlots): Omit<SourceWindow, 'tokens'> => list.filter((r) => r.slot >= slotOf(fromIso))
      .reduce((s, r) => ({ requests: s.requests + r.ok + r.limited + r.failed, limited: s.limited + r.limited, failed: s.failed + r.failed }), { requests: 0, limited: 0, failed: 0 });
    // Successes ON this source, whoever is on it now: an agent switched to it
    // brings no success from its old one (#114), and one switched away keeps
    // the success it had here — saving it onto another source brought back a
    // refusal that success had answered (audit #053). A success recorded
    // before its source was (legacy) counts only for the agent's own source.
    const okHere = (a: Agent) => lastOkFrom(cursorOf(a.id), p.id, a.aiProfileId !== p.id && a.appliedProfileId !== p.id);
    // An agent keeps only its newest success, which may since be on another
    // source: this source's newest slot with a success, from its start, too.
    const okSlot = (list: typeof slotRows) => { const s = list.filter((r) => r.ok > 0).map((r) => r.slot).sort().at(-1); return s ? `${s}:00.000Z` : undefined; };
    const lastOkOf = (agents: Agent[], list: typeof slotRows) => [...agents.map(okHere), okSlot(list)].filter(Boolean).sort().at(-1) as string | undefined;
    const lastOkAt = lastOkOf(mine, mineSlots);
    const allHits = store.limitHitsFor(p.id, t7);
    const hits = allHits.filter((h) => myIds.has(h.agentId));
    // The last refusal BY THIS SOURCE, from its own hits: an agent's cursor
    // follows the agent, so one switched away after a 429 showed its new
    // source as rate-limited and its old one as fine (night review).
    const lastLimitAt = hits.map((h) => h.at).sort().at(-1);
    // Status is the SOURCE's: every account's agents on it, successes and
    // refusals alike (2026-09-30). The history above stays the viewer's own.
    const lastOkAny = lastOkOf(all, slotRows);
    const lastLimitAny = allHits.map((h) => h.at).sort().at(-1);
    let status: SourceUsage['status'] = lastOkAt || lastLimitAt || lastOkAny || lastLimitAny ? 'ok' : 'idle';
    let limitedSince: string | undefined;
    // A refusal counts as current only within the limit's own window: a Claude
    // plan's 5-hour window, minutes for an API key. Before this, "rate-limited"
    // stuck from the last refusal until some agent happened to call again — a
    // MacBook showed it 19 hours after its plan had reset (2026-09-25).
    const stillCounts = lastLimitAny ? now - Date.parse(lastLimitAny) <= (p.kind === 'subscription' ? 5 * 3_600_000 : 15 * 60_000) : false;
    if (lastLimitAny && stillCounts && (!lastOkAny || lastLimitAny > lastOkAny)) {
      status = 'limited';
      limitedSince = allHits.filter((h) => !lastOkAny || h.at > lastOkAny).map((h) => h.at).sort()[0] ?? lastLimitAny;
    }
    const byAgent = new Map<string, { requests: number; limited: number }>();
    for (const r of mineRows) {
      const b = byAgent.get(r.agentId) ?? { requests: 0, limited: 0 };
      b.requests += r.ok + r.limited + r.failed; b.limited += r.limited;
      byAgent.set(r.agentId, b);
    }
    const topAgents = mine.map((a: Agent) => ({ name: nameOf.get(a.id) ?? a.name, requests: byAgent.get(a.id)?.requests ?? 0, limited: byAgent.get(a.id)?.limited ?? 0, tokens: in7d?.get(p.id)?.get(a.id) ?? 0 }))
      .filter((x) => x.requests || x.tokens)
      .sort((x, y) => y.requests - x.requests || y.tokens - x.tokens)
      .slice(0, 5);
    const hourMap = new Map<string, { ok: number; limited: number }>();
    for (const r of mineRows) {
      const b = hourMap.get(r.hour) ?? { ok: 0, limited: 0 };
      b.ok += r.ok + r.failed; b.limited += r.limited;
      hourMap.set(r.hour, b);
    }
    const slotStart = slotOf(new Date(now - DAY).toISOString());
    const slotMap = new Map<string, { ok: number; limited: number }>();
    for (const r of [...store.modelCallSlotsFor(p.id, slotStart), ...practiceSlots.filter((x) => x.slot >= slotStart)]) {
      if (!myIds.has(r.agentId)) continue;
      const b = slotMap.get(r.slot) ?? { ok: 0, limited: 0 };
      b.ok += r.ok + r.failed; b.limited += r.limited;
      slotMap.set(r.slot, b);
    }
    const slotsList = Array.from({ length: 288 }, (_, i) => slotOf(new Date(now - (287 - i) * 300_000).toISOString()));
    const entry: SourceUsage = {
      id: p.id, name: p.name, agents: my.length, liveAgents: my.filter((a) => a.state !== 'ARCHIVED').length,
      window1h: { ...ws(t1), tokens: tokensOf(in1h) },
      window5h: { ...ws(t5), tokens: tokensOf(in5h) },
      window24h: { ...ws(t24), tokens: tokensOf(in24h) },
      window7d: { ...w(d7), tokens: tokensOf(in7d) },
      status, mine: p.ownerId === ownerId, limitedSince, lastLimitAt, lastOkAt, limitHits7d: hits.length, topAgents,
      tokensSince: tokensSince.get(p.id),
      hourly: hours.map((hour) => ({ hour, ...(hourMap.get(hour) ?? { ok: 0, limited: 0 }) })),
      slots: slotsList.map((slot) => ({ slot, ...(slotMap.get(slot) ?? { ok: 0, limited: 0 }) })),
    };
    if (p.ownerId === ownerId) {
      const theirs = all.filter((a) => a.aiProfileId === p.id && a.ownerId !== ownerId);
      const theirIds = new Set(theirs.map((a) => a.id));
      if (theirIds.size) {
        const theirRows = rows.filter((r) => theirIds.has(r.agentId));
        entry.others = { agents: theirIds.size, liveAgents: theirs.filter((a) => a.state !== 'ARCHIVED').length, requests5h: ws(t5, countSlots.filter((r) => theirIds.has(r.agentId))).requests, requests7d: w(d7, theirRows).requests };
      }
    }
    out.push(entry);
  }
  return out;
}
