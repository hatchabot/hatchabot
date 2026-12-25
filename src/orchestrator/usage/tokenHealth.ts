import { capsUserMd, omitsToolsFromPrompt } from '../../openclaw/compatibility.js';
import type { Agent, AIProfile } from '../../domain/types.js';
import type { Store, TokenActionRow, TokenIncidentRow } from '../../store/store.js';
import type { CacheTally, Mix4, TokenHealthRaw } from './usage.js';
import { countOf, priceMix, type TokenMix } from '../../domain/modelOptions.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import { channelHandlerTimeoutMs, OPENCLAW_HANDLER_TIMEOUT_MS } from '../channels/channelTimeout.js';
import { compactingNow } from '../coordination/compactionState.js';
export { LOOP_LINE, parseLoopLines, type LoopMark, type LoopMarkKind } from '../../domain/loopLines.js';

/**
 * The token steward's evidence (docs/features.md, "Token steward"): per agent,
 * how big its conversations are, how the prompt cache fares, where its tokens
 * go (a person's turns, follow-ups, scheduled tasks), what its scheduled tasks
 * cost and how they fail, how much of every turn is instruction files, its
 * thinking level, and LOOP SIGNALS — the same work repeated without progress.
 *
 * Built only from what Hatchabot already holds: the usage sampler's transcript
 * read (agent_token_health, the same read as the model profile), the loop lines
 * that pass saw in the gateway log (agent_loop_marks), and the consults
 * Hatchabot brokers itself (agent_events). Nothing here runs in a container or
 * wakes an agent; an asleep agent shows its last reading and its age.
 *
 * The evidence for every threshold is the 2026-10-04 measurement (the
 * hatchabot-cloud repo, docs/measurements-2026-10-01.md, "T1 completed"):
 * context is 93–98% of a heavy chat agent's bill; heavy agents ran 200–700K
 * per call and never compacted; the first call of a new turn hit the cache
 * 12% of the time against 96% inside a turn; a 100K cap was the largest lever.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const THRESHOLDS = {
  /** A conversation is LARGE when its median context per call reaches this (T1: the heavy agents ran 200–700K; 93–98% of their bill was context). */
  largeConversation: 150_000,
  /** Its main conversation is worth compacting NOW at this size (one agent's 446K could not be summarised within 5 minutes). */
  compactNow: 250_000,
  /** The cap to suggest for a large conversation: OpenClaw then compacts at about this − 20K (T1: a 100K cap was −42% to −60%; 150K keeps more of a long chat). */
  suggestedCap: 150_000,
  /** Smallest and largest cap Hatchabot will write (a cap below this would compact every few turns). */
  capMin: 50_000,
  capMax: 1_000_000,
  /** The new-turn cache break: a turn's first call within 5 minutes of the previous one hitting less than this … (T1: 12% against 96% inside a turn) */
  firstTurnHitLow: 0.5,
  /** … over at least this many such calls. */
  minCacheCalls: 10,
  /** Instruction files injected into every turn above this many characters (OpenClaw's own caps: 20K a file, 60K in all). */
  instructionChars: 40_000,
  /**
   * OpenClaw's own figures, from its 2026.9.8 package (bootstrap.ts, bootstrap-budget.ts):
   * what of one file goes in every turn, of USER.md (from 2026.9.7, capsUserMd), and of
   * them all; and its doctor's "near the limit", a file or the whole at this share of it (HB-0518).
   */
  bootstrapMaxChars: 20_000,
  bootstrapTotalMaxChars: 60_000,
  userMdMaxChars: 4_000,
  bootstrapNearShare: 0.85,
  /**
   * Once said near, a file or the whole stays said until under this share of
   * its limit: one an agent keeps trimmed around 85% is one finding, not one
   * raised and cleared at every pass (HB-1977).
   */
  bootstrapClearShare: 0.8,
  /** Thinking in more than this share of a conversation's calls: worth a look on a simple agent. */
  thinkingShare: 0.5,
  /** (a) The same channel message stalled and retried at least this many times. */
  channelRetryLoop: 3,
  /** A retry loop is still going while its last stall is this recent (the 5-minute handler limit + OpenClaw's 3-minute backoff cap + slack). */
  channelActiveMs: 15 * 60_000,
  /** (b) At least this many failed compactions … */
  compactionFailLoop: 3,
  /** … within this long. */
  compactionFailWindowMs: 6 * HOUR,
  /** (c) A scheduled task failing this many runs in a row … */
  taskFailStreak: 3,
  /** … or started again within this long after an error … */
  taskRerunWindowMs: 15 * 60_000,
  /** … this many times in a day. */
  taskRerunLoop: 3,
  /** (d) Two agents consulting each other at least this many times, both ways … */
  pingPongMin: 6,
  /** … each consult within this long of the one before. */
  pingPongGapMs: 10 * 60_000,
  /** (e) A turn with at least this many tool calls (or one OpenClaw's loop guard stopped). */
  toolLoopTurn: 80,
  /** (f) Model calls failing this many times in a row (rate limits apart) … */
  failStreak: 5,
  /** … and rate-limited this many times in a row (reported; the source's banner already says so). */
  limitStreak: 5,
  /** A loop signal is news (an incident) while its last occurrence is this recent. */
  activeMs: 6 * HOUR,
  /** How far back the report lists loop signals. */
  lookbackMs: 7 * DAY,
  /** A failing scheduled task counts as a live loop for this long after its last failed run. */
  taskActiveMs: 2 * DAY,
  /** Lines kept by the fast compaction (`--max-lines`) unless asked otherwise. */
  keepLines: 200,
} as const;

// ---------------------------------------------------------------------------
// Loop signals
// ---------------------------------------------------------------------------

export type LoopKind = 'channel-retry' | 'compaction-failing' | 'task-failing' | 'consult-ping-pong' | 'tool-loop' | 'model-failing' | 'rate-limited';
export interface LoopSignal {
  kind: LoopKind;
  /** What it is about: the channel event, the task id, the other agent. */
  key: string;
  count: number;
  first: string;
  last: string;
  /** Still going (its last occurrence is recent): an incident. */
  active: boolean;
  detail: Record<string, unknown>;
}

interface StoredMark { kind: string; key: string; at: string; ms?: number; channel?: string }
const iso = (t: number) => new Date(t).toISOString();

/** Marks within `gapMs` of each other are one occurrence (a stall and its "keeping for retry" line). */
function occurrences(times: number[], gapMs = 30_000): number[] {
  const out: number[] = [];
  for (const t of [...times].sort((a, b) => a - b)) if (!out.length || t - out[out.length - 1]! > gapMs) out.push(t);
  return out;
}

/**
 * Every loop signal for one agent. Counts and times only. `consults` are the
 * brokered consults it took part in (either side); `now` decides what is
 * still going.
 */
export function loopSignals(input: {
  agentId: string;
  health?: TokenHealthRaw;
  marks: StoredMark[];
  consults?: Array<{ to: string; from: string; at: string }>;
  now: number;
}): LoopSignal[] {
  const { health: h, now } = input;
  const T = THRESHOLDS;
  const out: LoopSignal[] = [];
  const since = now - T.lookbackMs;
  const ms = (s: string) => Date.parse(s);

  // (a) The same channel message retried again and again.
  const byEvent = new Map<string, { channel?: string; stalls: number[]; retries: number[]; dead: boolean; limitMs?: number; row?: NonNullable<TokenHealthRaw['ingress']>[number] }>();
  for (const m of input.marks) {
    if (!['stall', 'retry', 'deadletter'].includes(m.kind) || !m.key) continue;
    const e = byEvent.get(m.key) ?? { stalls: [], retries: [], dead: false };
    if (m.channel) e.channel = m.channel;
    if (m.kind === 'stall') { e.stalls.push(ms(m.at)); if (m.ms) e.limitMs = m.ms; }
    else if (m.kind === 'retry') e.retries.push(ms(m.at));
    else e.dead = true;
    byEvent.set(m.key, e);
  }
  for (const r of h?.ingress ?? []) {
    if (!r.id) continue;
    const e = byEvent.get(r.id) ?? { stalls: [], retries: [], dead: false };
    e.row = r; if (r.ch) e.channel = r.ch;
    if (r.st === 'failed') e.dead = true;
    byEvent.set(r.id, e);
  }
  const starts = input.marks.filter((m) => m.kind === 'compactStart').map((m) => ms(m.at));
  for (const [id, e] of byEvent) {
    const times = occurrences([...e.stalls, ...e.retries]);
    const row = e.row;
    const pending = row ? row.st === 'pending' || row.st === 'claimed' : false;
    // The queue counts claims; a message that finally went through was tried once more than it failed.
    const fromRow = row ? (pending || row.st === 'failed' ? row.att : Math.max(0, row.att - 1)) : 0;
    const count = Math.max(times.length, fromRow);
    if (count < T.channelRetryLoop) continue;
    const limitMs = e.limitMs ?? OPENCLAW_HANDLER_TIMEOUT_MS;
    const firstT = Math.min(...[row?.first || Infinity, times.length ? times[0]! - limitMs : Infinity]);
    const lastT = Math.max(row?.last ?? 0, times.length ? times[times.length - 1]! : 0);
    if (lastT < since) continue;
    const done = row ? row.st === 'completed' || row.st === 'failed' : false;
    const active = !e.dead && !done && (pending || now - lastT <= T.channelActiveMs);
    const compaction = starts.some((t) => t >= firstT - 60_000 && t <= lastT);
    out.push({ kind: 'channel-retry', key: `${e.channel ?? 'channel'}:${id}`, count, first: iso(firstT), last: iso(lastT), active,
      detail: { channel: e.channel ?? 'channel', event: id, limitMs, compaction, ...(e.dead ? { deadLettered: true } : {}), ...(row ? { status: row.st } : {}) } });
  }

  // (b) Compaction failing again and again.
  const fails = input.marks.filter((m) => m.kind === 'compactFail').map((m) => ms(m.at)).filter((t) => t >= since).sort((a, b) => a - b);
  if (fails.length) {
    const last = fails[fails.length - 1]!;
    const recent = fails.filter((t) => t > last - T.compactionFailWindowMs);
    if (recent.length >= T.compactionFailLoop) {
      out.push({ kind: 'compaction-failing', key: 'compaction', count: recent.length, first: iso(recent[0]!), last: iso(last),
        active: now - last <= T.activeMs, detail: { windowHours: T.compactionFailWindowMs / HOUR } });
    }
  }

  // (c) A scheduled task failing and running again.
  for (const j of h?.jobs ?? []) {
    if (j.last < since) continue;
    const reruns = (j.rr ?? []).filter(([at, gap]) => gap <= T.taskRerunWindowMs && at > j.last - DAY);
    const failing = j.streak >= T.taskFailStreak;
    const rerunning = reruns.length >= T.taskRerunLoop;
    if (!failing && !rerunning) continue;
    const lastBad = j.lastStatus === 'error' || j.lastStatus === 'interrupted';
    out.push({ kind: 'task-failing', key: j.id, count: Math.max(j.streak, reruns.length), first: iso(rerunning ? reruns[0]![0] : j.first), last: iso(j.last),
      // Still going only while it's switched on and failed lately: a task the owner
      // paused, or one that last failed days ago, is history, not a loop (2026-10-04).
      active: lastBad && !j.off && now - j.last <= T.taskActiveMs,
      detail: { task: j.name ?? j.id, streak: j.streak, reruns: reruns.length, failed: j.error + j.interrupted, runs: j.runs } });
  }

  // (d) Two agents consulting each other back and forth.
  const pairs = new Map<string, Array<{ at: number; dir: string }>>();
  for (const c of input.consults ?? []) {
    if (c.to !== input.agentId && c.from !== input.agentId) continue;
    const other = c.to === input.agentId ? c.from : c.to;
    const l = pairs.get(other) ?? [];
    l.push({ at: ms(c.at), dir: c.from === input.agentId ? 'out' : 'in' });
    pairs.set(other, l);
  }
  for (const [other, list] of pairs) {
    list.sort((a, b) => a.at - b.at);
    // The latest run that qualifies, not the longest: ten old consults must not
    // hide six happening now (its activity is judged on the run it reports, #156).
    let best: typeof list = [];
    let run: typeof list = [];
    for (const c of list) {
      if (run.length && c.at - run[run.length - 1]!.at > T.pingPongGapMs) run = [];
      run.push(c);
      const both = run.some((x) => x.dir === 'in') && run.some((x) => x.dir === 'out');
      if (both && run.length >= T.pingPongMin) best = [...run];
    }
    if (best.length && best[best.length - 1]!.at >= since) {
      const last = best[best.length - 1]!.at;
      out.push({ kind: 'consult-ping-pong', key: other, count: best.length, first: iso(best[0]!.at), last: iso(last), active: now - last <= T.activeMs,
        detail: { with: other, self: input.agentId, minutes: Math.max(1, Math.round((last - best[0]!.at) / 60_000)) } });
    }
  }

  // (e) Runaway tool loops.
  const big = (h?.big ?? []).filter(([at, n]) => at >= since && n >= T.toolLoopTurn);
  const guard = (h?.guard ?? []).filter((at) => at >= since);
  if (big.length || guard.length) {
    const times = [...big.map(([at]) => at), ...guard].sort((a, b) => a - b);
    const last = times[times.length - 1]!;
    out.push({ kind: 'tool-loop', key: 'tools', count: big.length + guard.length, first: iso(times[0]!), last: iso(last), active: now - last <= T.activeMs,
      detail: { bigTurns: big.length, maxTools: big.reduce((m, [, n]) => Math.max(m, n), 0), guardStops: guard.length } });
  }

  // (f) Model calls failing in a row; rate limits apart.
  const streaks = (h?.streaks ?? []).filter(([, last]) => last >= since);
  const failing = streaks.filter(([, , n, lim]) => n - lim >= T.failStreak);
  const limited = streaks.filter(([, , , lim]) => lim >= T.limitStreak);
  for (const [kind, list] of [['model-failing', failing], ['rate-limited', limited]] as const) {
    if (!list.length) continue;
    const worst = list.reduce((a, b) => (b[2] > a[2] ? b : a));
    const last = Math.max(...list.map(([, l]) => l));
    out.push({ kind, key: 'calls', count: kind === 'rate-limited' ? worst[3] : worst[2] - worst[3], first: iso(Math.min(...list.map(([f]) => f))), last: iso(last),
      active: now - last <= T.activeMs, detail: { streaks: list.length, longest: worst[2] } });
  }
  return out;
}

/** The two agents of a consult loop in a stable order: one incident (and key) for the pair. */
export function consultPair(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}
/** Whether an incident shows on this agent: its own, or a consult loop it is half of (key "x+y"). */
export function incidentConcerns(i: Pick<TokenIncidentRow, 'agentId' | 'kind' | 'key'>, agentId: string): boolean {
  return i.agentId === agentId || (i.kind === 'consult-ping-pong' && i.key.split('+').includes(agentId));
}

// ---------------------------------------------------------------------------
// Incident wording
// ---------------------------------------------------------------------------

const K = (n: number) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}K`);
/** "08:19" today, "Oct 3 08:19" before: the machine's own time zone, as the owner reads it. */
export function clockOf(t: string | number, now = Date.now()): string {
  const d = new Date(t);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`;
}
const chan = (c: unknown) => (typeof c === 'string' && c && c !== 'channel' ? c[0]!.toUpperCase() + c.slice(1) : 'Chat-app');

/** What the owner reads under Alerts and on the manager's chat, and the fix. */
export function incidentWords(s: LoopSignal, ctx: { conversationK?: number; agentName?: (id: string) => string; now?: number; fleetLimitMs?: number } = {}): { text: string; fix: string } {
  const now = ctx.now ?? Date.now();
  const T = THRESHOLDS;
  const d = s.detail;
  const fleetMin = Math.round((ctx.fleetLimitMs ?? channelHandlerTimeoutMs() ?? OPENCLAW_HANDLER_TIMEOUT_MS) / 60_000);
  switch (s.kind) {
    case 'channel-retry': {
      const limitMin = Math.max(1, Math.round(Number(d.limitMs ?? OPENCLAW_HANDLER_TIMEOUT_MS) / 60_000));
      const size = ctx.conversationK ? `a ${ctx.conversationK}K conversation` : 'its conversation';
      const why = d.compaction ? `compacting ${size} takes longer than the ${limitMin}-minute limit` : `it did not get going within the ${limitMin}-minute limit`;
      return {
        text: `Stuck: ${chan(d.channel)} message retried ${s.count} times since ${clockOf(s.first, now)} — ${why}`,
        fix: d.compaction
          ? `Have Hatchabot compact it keeping the last ${T.keepLines} lines (it takes seconds, so it finishes between retries), or rebuild it so the ${fleetMin}-minute limit applies and the summary can finish. Left alone, OpenClaw keeps retrying until 8 tries and 24 hours.`
          : `Rebuild it so the ${fleetMin}-minute limit applies, and look at its log for what held the message. Left alone, OpenClaw keeps retrying until 8 tries and 24 hours.`,
      };
    }
    case 'compaction-failing':
      return {
        text: `Compaction failing: ${s.count} attempts failed since ${clockOf(s.first, now)}`,
        fix: `Have Hatchabot compact it keeping the last ${T.keepLines} lines, or give it a context cap so it compacts earlier, when there is less to summarise.`,
      };
    case 'task-failing':
      return {
        text: Number(d.reruns) >= T.taskRerunLoop
          ? `Scheduled task "${String(d.task)}" re-ran ${String(d.reruns)} times after errors in a day`
          : `Scheduled task "${String(d.task)}" failed ${String(d.streak)} runs in a row (last ${clockOf(s.last, now)})`,
        fix: 'Look at the task and its last error (its Schedules tab, or ask Hatchabot); turn it off until it is fixed. '
          + 'If it is an app\'s task (its page → App), the app says why: often an account it needs is not attached.',
      };
    case 'consult-ping-pong': {
      // One incident for the pair: both named, in a stable order.
      const [x, y] = consultPair(String(d.self ?? ''), String(d.with ?? ''));
      const name = (id: string) => (id && ctx.agentName?.(id)) || 'another agent';
      return {
        text: `Consult loop: "${name(x)}" and "${name(y)}" asked each other ${s.count} times in ${String(d.minutes)} minutes`,
        fix: `Take one off the other's peers, or tell them when to stop asking. Hatchabot refuses a consult while one is in flight between them; this is them starting new ones.`,
      };
    }
    case 'tool-loop':
      return {
        text: Number(d.guardStops)
          ? `Tool loop: OpenClaw's loop guard stopped ${String(d.guardStops)} of its runs (since ${clockOf(s.first, now)})`
          : `Tool loop: a turn made ${String(d.maxTools)} tool calls (${String(d.bigTurns)} such turn${Number(d.bigTurns) === 1 ? '' : 's'} since ${clockOf(s.first, now)})`,
        fix: 'Look at what it was doing (its log); a narrower task or a stronger model usually ends it.',
      };
    case 'model-failing':
      return {
        text: `Model calls failing: ${s.count} in a row (last ${clockOf(s.last, now)})`,
        fix: 'Check its AI source and its health; if the model is the problem, try another one.',
      };
    case 'rate-limited':
      return { text: `Rate-limited ${s.count} calls in a row (last ${clockOf(s.last, now)})`, fix: 'Its AI source is at its limit; spread the work or add a source.' };
  }
}

// ---------------------------------------------------------------------------
// The report (get_token_health)
// ---------------------------------------------------------------------------

export interface TokenHealthRow {
  agent: string;
  id: string;
  state: string;
  model: string;
  billing: 'plan' | 'api' | 'local';
  /** How old the reading is (hours); none = never read. */
  readHoursAgo?: number;
  conversation?: {
    calls: number;
    /** Context per call, thousands of tokens: median, 90th percentile, largest. */
    ctxK: { p50: number; p90: number; max: number };
    /** Share of conversation calls that carried more than 100K. */
    over100kShare: number;
    /** The main conversation (Telegram DM and console) at its last call, thousands. */
    mainNowK?: number;
    mainAt?: string;
    largest?: { kind: string; nowK: number };
    compactions30d: number;
    lastCompaction?: { at: string; beforeK: number };
    /** A compaction of the main conversation running now (from the ledger and this process), since when. */
    compacting?: { since: string; beforeK?: number };
    /** mainNowK is the size a compaction left, newer than the last measured call (until the next call measures it again). */
    mainAfterCompaction?: { at: string; beforeK?: number; already?: boolean };
    /** The model's whole context window, thousands, as the agent's OpenClaw config states it (when it does). */
    windowK?: number;
  };
  /** The context cap: set by Hatchabot (and whether it is in the agent's config), and what OpenClaw then compacts at. */
  contextCap?: { tokens?: number; applied: boolean; compactsAtK?: number; model?: string };
  cache?: {
    /** Cache reads ÷ everything carried in: a turn's first call within 5 minutes of the previous one … */
    firstOfTurnHit?: number;
    firstOfTurnCalls: number;
    /** … turns starting after a longer pause (0% is normal: the 5-minute cache is gone) … */
    afterPauseCalls: number;
    /** … and calls inside a turn. */
    insideHit?: number;
    insideCalls: number;
  };
  /** The 30 days at API list prices (USD), by what started the work. */
  cost30d?: { chat: number; followups: number; scheduled: number; total: number; partial?: true };
  scheduled?: {
    tasks: number | null;
    runs30d: number;
    failed30d: number;
    reruns30d: number;
    perTask: Array<{ id: string; name?: string; runs: number; runsPerDay: number; costPerRunUSD?: number; failed: number; streak: number; reruns: number; lastStatus: string; lastRun: string }>;
  };
  instructions?: {
    files: Record<string, number>;
    /** What OpenClaw puts in every turn (each file to 20K characters, 60K in all) and about how many tokens. */
    injectedChars: number;
    tokensPerTurn: number;
    truncated: string[];
  };
  thinking?: { level: string; shareOfCalls?: number };
  loops: LoopSignal[];
  incidents: Array<Pick<TokenIncidentRow, 'id' | 'kind' | 'text' | 'fix' | 'openedAt' | 'count'>>;
  /** Plain flags for the steward: large-conversation, compact-now, cache-break, big-instructions, task-failing, thinking-heavy, loop. */
  flags: string[];
}

export interface TokenHealthReport {
  generatedAt: string;
  rows: TokenHealthRow[];
  omitted: number;
  thresholds: typeof THRESHOLDS;
  /** The newest compactions and caps (the token ledger). */
  actions: TokenActionRow[];
  notes: string[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const kOf = (n: number) => Math.round(n / 1000);
// Its long calls' part priced apart (HB-1922), and its one-hour cache writes
// (zero-based 8, and 9 of the long calls', HB-1978): a mix read before then
// has none. Each a count (countOf), the long part no more than the whole and
// the one-hour writes no more than the writes, as an hour bucket's are.
const mix = (m: Mix4): TokenMix => {
  const a: readonly unknown[] = Array.isArray(m) ? m : [];
  const x = (i: number) => countOf(a[i]);
  const total = { input: x(0), output: x(1), cacheRead: x(2), cacheWrite: x(3) };
  const hour = Math.min(x(8), total.cacheWrite);
  const long = { input: Math.min(x(4), total.input), output: Math.min(x(5), total.output), cacheRead: Math.min(x(6), total.cacheRead), cacheWrite: Math.min(x(7), total.cacheWrite) };
  const longHour = Math.min(x(9), long.cacheWrite, hour);
  return { ...total, ...(hour > 0 ? { cacheWrite1h: hour } : {}),
    ...(long.input + long.output + long.cacheRead + long.cacheWrite > 0 ? { long: { ...long, ...(longHour > 0 ? { cacheWrite1h: longHour } : {}) } } : {}) };
};
function priced(byModel: Record<string, Mix4> | undefined): { usd: number; partial: boolean } {
  let usd = 0, partial = false;
  for (const [model, m] of Object.entries(byModel ?? {})) {
    const p = priceMix(model, mix(m));
    if (p === undefined) { if (m.some((x) => x > 0)) partial = true; } else usd += p;
  }
  return { usd, partial };
}
const hit = (c: CacheTally | undefined) => (c && c[2] > 0 ? r2(c[1] / c[2]) : undefined);

export { TOOLS_MD_LEFT_OUT_FROM } from '../../openclaw/compatibility.js';

/**
 * The instruction files OpenClaw puts in every turn, of those the reader saw:
 * without TOOLS.md and HEARTBEAT.md on an OpenClaw that does not load them
 * (HB-0516: its WORKSPACE_BOOTSTRAP_FILENAMES has neither in 2026.9.7 and
 * 2026.9.8, and the 2026.6.11 loader reads both; HEARTBEAT.md is taken to go
 * with TOOLS.md, at 2026.9.6), and without BOOTSTRAP.md unless the reader saw
 * the workspace's setup still pending (`pending`), when OpenClaw loads it
 * (HB-0518). A version the reader did not find keeps TOOLS.md and HEARTBEAT.md:
 * counted, as before. The same object when nothing is left out.
 */
export function promptFiles(files: Record<string, number>, openclawVersion?: string, opts: { pending?: boolean } = {}): Record<string, number> {
  const out = (name: string) => (name === 'BOOTSTRAP.md' ? !opts.pending : (name === 'TOOLS.md' || name === 'HEARTBEAT.md') && omitsToolsFromPrompt(openclawVersion));
  if (!Object.keys(files).some(out)) return files;
  return Object.fromEntries(Object.entries(files).filter(([name]) => !out(name)));
}

/** The instruction files the usage reader reads (USAGE_READER_SCRIPT), in its order: the only names an alert says. */
export const INSTRUCTION_FILES = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'BOOTSTRAP.md', 'MEMORY.md', 'TOOLS.md', 'HEARTBEAT.md'] as const;
const isInstructionFile = (name: unknown): name is string => typeof name === 'string' && (INSTRUCTION_FILES as readonly string[]).includes(name);

/** The limits an agent's OpenClaw puts on its instruction files, in characters. */
export interface PromptLimits { max: number; userMd: number; total: number }
/** What the agent's openclaw.json sets (`bootstrapMaxChars`, `bootstrapTotalMaxChars`: its entry, else the defaults), as the reader found it. */
export interface ConfiguredLimits { max?: unknown; total?: unknown }

/**
 * OpenClaw's limits for one agent (2026.9.8, resolveBootstrapCharLimit): a
 * positive number configured, rounded down, else its defaults; USER.md the
 * smaller of that and its own 4,000 on an OpenClaw that has that cap.
 */
export function promptLimits(openclawVersion?: string, configured: ConfiguredLimits = {}): PromptLimits {
  const T = THRESHOLDS;
  const set = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback);
  const max = set(configured.max, T.bootstrapMaxChars);
  return { max, userMd: capsUserMd(openclawVersion) ? Math.min(max, T.userMdMaxChars) : max, total: set(configured.total, T.bootstrapTotalMaxChars) };
}

/** What OpenClaw puts of one file in every turn. */
export function fileLimit(name: string, limits: PromptLimits = promptLimits()): number {
  return name === 'USER.md' ? limits.userMd : limits.max;
}

/** How the files are read: the version, whether setup is pending (BOOTSTRAP.md counts), and the limits set. */
export interface PromptOptions { pending?: boolean; limits?: ConfiguredLimits }

/** The files' injected size, as OpenClaw caps it: each file at its limit, then all of them at the total. */
export function injectedSize(files: Record<string, number>, openclawVersion?: string, opts: PromptOptions = {}): { chars: number; truncated: string[] } {
  const limits = promptLimits(openclawVersion, opts.limits);
  let chars = 0; const truncated: string[] = [];
  for (const [name, size] of Object.entries(files)) {
    if (name === 'BOOTSTRAP.md' && !opts.pending) continue; // only while a new workspace's setup is pending
    const limit = fileLimit(name, limits);
    if (size > limit) truncated.push(name);
    chars += Math.min(size, limit);
  }
  if (chars > limits.total) { chars = limits.total; truncated.push('(total)'); }
  return { chars, truncated };
}

/** An instruction file, or all of them (`total`), near or past what OpenClaw puts of it in every turn. */
export interface InstructionNearLimit { name: string; chars: number; limit: number; over: boolean; overMb?: boolean }
export interface InstructionPressure {
  /** Each file at OpenClaw's "near the limit" or past it, the fullest first. */
  files: InstructionNearLimit[];
  /** All of them together, each counted at most at its own limit (as OpenClaw counts them), when near or past the total. */
  total?: Omit<InstructionNearLimit, 'name'>;
  /** Which files, and near or past, by name: the Alerts key and the trail's, the same while neither changes. */
  key: string;
  /** In the owner's words, for the agent's Alerts and its trail. */
  line: string;
}

const count = (n: number) => n.toLocaleString('en-US');

/**
 * The names a finding's key says (`AGENTS.md`, and `total` for all of them
 * together), near or past alike: which files it is about (HB-1977).
 */
export function instructionKeyNames(key: string | undefined): Set<string> {
  return new Set((key ?? '').split(',').map((part) => part.slice(0, part.lastIndexOf(':'))).filter(Boolean));
}

/**
 * Whether the owner's Clear from Alerts of an instruction-size finding
 * (`cleared`: the finding's key when it was cleared, as the app stores it,
 * `instructions:` left off) still holds for the finding now (`now`, its key):
 * the same files (and the total), each no worse than when it was cleared.
 * Cleared while past the limit and trimmed to near, it holds; cleared while
 * near and now past it, where OpenClaw cuts the file and the agent loses
 * part of it, it does not, nor with another file in its place. A part of a
 * Clear that says neither near nor over (a Clear stored without how far)
 * holds as near. The page's `instructionClearHolds` in web/app/operations.js
 * is the same rule (HB-1977 review).
 */
export function instructionClearHolds(cleared: string, now: string): boolean {
  const how = (key: string) => new Map(key.split(',').filter(Boolean).map((part): [string, number] => {
    const i = part.lastIndexOf(':');
    return i < 0 ? [part, 1] : [part.slice(0, i), part.slice(i + 1) === 'over' ? 2 : 1];
  }));
  const was = how(cleared), is = how(now);
  return was.size === is.size && [...is].every(([name, worse]) => was.has(name) && worse <= was.get(name)!);
}
/** The instruction-size key a stored Clear from Alerts holds (its `instructions:` line), if it holds one. */
export function instructionClearOf(ack: string | undefined): string | undefined {
  return ack?.split('\n').find((k) => k.startsWith('instructions:'))?.slice('instructions:'.length);
}

/**
 * The instruction files near or past what OpenClaw puts in every turn
 * (HB-0518), from the usage pass's reading of their sizes (it never writes
 * them): a file at 85% of what OpenClaw takes of it, or all of them, each
 * counted at most at its own limit, at 85% of the total, as OpenClaw's own
 * doctor says "near configured limits"; past it, OpenClaw cuts the file to fit
 * and the agent sees only part of it. Undefined when every file fits with
 * room. Counted as OpenClaw counts them (UTF-16 units, trailing blanks left
 * out) by a reader from this release on; `overMb` names a file the reader did
 * not count, over 1 MB, whose number is its bytes. `said`: the key last said
 * (the 'instruction-alert' hold); a file or the whole it names stays near
 * down to 80% of its limit, so one trimmed back and forth around 85% is one
 * finding (HB-1977).
 */
export function instructionPressure(files: Record<string, number>, openclawVersion?: string, opts: PromptOptions & { overMb?: readonly string[]; said?: string } = {}): InstructionPressure | undefined {
  const T = THRESHOLDS;
  const limits = promptLimits(openclawVersion, opts.limits);
  const held = instructionKeyNames(opts.said);
  const near = (name: string, chars: number, limit: number) => chars >= Math.ceil(limit * (held.has(name) ? T.bootstrapClearShare : T.bootstrapNearShare));
  const shown: InstructionNearLimit[] = [];
  let sum = 0;
  for (const [name, measured] of Object.entries(promptFiles(files, openclawVersion, opts))) {
    if (typeof measured !== 'number' || !Number.isFinite(measured) || measured < 0) continue;
    const limit = fileLimit(name, limits);
    const overMb = opts.overMb?.includes(name) ?? false;
    // Over 1 MB, its number is bytes: at least a third of that in characters (three bytes at most to one).
    const chars = overMb ? Math.ceil(measured / 3) : measured;
    sum += Math.min(chars, limit);
    if (near(name, chars, limit)) shown.push({ name, chars, limit, over: chars > limit, ...(overMb ? { overMb } : {}) });
  }
  shown.sort((x, y) => y.chars / y.limit - x.chars / x.limit || x.name.localeCompare(y.name));
  const total = near('total', Math.min(sum, limits.total), limits.total) ? { chars: sum, limit: limits.total, over: sum > limits.total } : undefined;
  if (!shown.length && !total) return undefined;
  const how = (over: boolean) => (over ? 'over' : 'near');
  // By name, not by how full: two files near their limits that swap places are the same finding.
  const key = [...[...shown].sort((x, y) => x.name.localeCompare(y.name)).map((f) => `${f.name}:${how(f.over)}`), ...(total ? [`total:${how(total.over)}`] : [])].join(',');
  const said = [
    ...shown.map((f) => (f.overMb
      ? `its ${f.name} is over 1 MB, ${f.over ? 'past' : 'near'} the ${count(f.limit)} characters of it OpenClaw puts in every turn${f.over ? ', so the agent sees only part of it' : ''}`
      : `its ${f.name} has ${count(f.chars)} characters, ${f.over ? 'past' : 'near'} the ${count(f.limit)} of it OpenClaw puts in every turn${f.over ? ', so the agent sees only part of it' : ''}`)),
    ...(total ? [`its instruction files come to ${count(total.chars)} characters with each cut to its own limit, ${total.over ? 'past' : 'near'} the ${count(total.limit)} OpenClaw puts in every turn in all${total.over ? ', so the agent sees only part of them' : ''}`] : []),
  ];
  const many = shown.length > 1 || !!total;
  const line = `${said.join('; ')} — shorten ${many ? 'them' : 'it'} under Files, or ask the agent to move what it rarely needs into another file`;
  return { files: shown, ...(total ? { total } : {}), key, line };
}

/** A stored reading of an agent's instruction files (UsageStore.instructionSizes): TokenHealthRaw's parts that say them. */
export type InstructionReading = Pick<TokenHealthRaw, 'files' | 'ocv' | 'fv' | 'fover' | 'pending' | 'lim'>;

/**
 * An agent's instruction alert from a stored reading: its own directory's
 * files only, and only from a reader that counts them as OpenClaw does
 * (`fv` 2, this release on). An older reading's numbers can be bytes, or
 * count trailing blanks: it says nothing until the next pass reads again.
 * `said`: what the agent's trail last said (its 'instruction-alert' hold),
 * held down to 80% (instructionPressure, HB-1977): the usage pass and the
 * agent list read the same hold, so its Alerts and its trail agree.
 */
export function instructionAlertOf(reading: Partial<InstructionReading> | undefined, slug: string, said?: string): { key: string; line: string } | undefined {
  const raw = reading?.files?.[slug];
  if (reading?.fv !== 2 || !raw || typeof raw !== 'object') return undefined;
  // The reader runs in the agent's container: only the names it reads, with
  // numbers, are said in the owner's Alerts (release review of wave 4).
  const files = Object.fromEntries(Object.entries(raw).filter(([name, n]) => isInstructionFile(name) && typeof n === 'number' && Number.isFinite(n)));
  const overMb = Array.isArray(reading.fover?.[slug]) ? reading.fover[slug].filter(isInstructionFile) : [];
  const p = instructionPressure(files, reading.ocv, {
    pending: Array.isArray(reading.pending) && reading.pending.includes(slug),
    limits: reading.lim?.[slug] ?? {},
    overMb,
    ...(said ? { said } : {}),
  });
  return p ? { key: p.key, line: p.line } : undefined;
}

/** The provider and id OpenClaw files a model under (`anthropic/claude-sonnet-5`). */
export function modelRefOf(agent: Pick<Agent, 'model'>, profile: Pick<AIProfile, 'vendor' | 'model' | 'models'>): { provider: string; id: string } {
  const provider = profile.vendor === 'local' ? 'ollama' : profile.vendor === 'google' ? 'google' : profile.vendor === 'openai' ? 'openai' : 'anthropic';
  return { provider, id: effectiveModel(agent, profile) };
}

/** A source as the container runs it: the record, or a deleted one's tombstone (Store.formerAIProfile). */
export type RunningSource = Pick<AIProfile, 'id' | 'name' | 'vendor' | 'kind' | 'model'> & Partial<Pick<AIProfile, 'models'>>;

/** What runningModelOf reads of the store: a source's record, live or as a deleted one's tombstone keeps it. */
export type RunningModelStore = Pick<Store, 'getAIProfile' | 'formerAIProfile'>;
/**
 * The source and model the agent's container runs. While a switch of source
 * waits for its rebuild, that is the source it was built with, not the one
 * chosen: deleted since, as its tombstone keeps it (its vendor and how it was
 * paid for), with the model the container was built with (HB-1344). What its
 * context cap is judged and written by (compaction.ts, `cappedModelOf`), and
 * what its token health row says it runs and how it is billed: the cap menu
 * and the cap's Recommended item read that, so they agree with what the cap
 * route takes (HB-1170).
 */
export function runningModelOf(store: RunningModelStore, agent: Agent): { profile: RunningSource; provider: string; id: string } | undefined {
  const pending = !!agent.appliedProfileId && agent.appliedProfileId !== agent.aiProfileId;
  const profile: RunningSource | undefined = pending
    ? store.getAIProfile(agent.appliedProfileId!) ?? store.formerAIProfile(agent.appliedProfileId!)
    : store.getAIProfile(agent.aiProfileId);
  if (!profile) return undefined;
  const ref = modelRefOf(agent, profile);
  return { profile, provider: ref.provider, id: pending ? agent.appliedModel ?? profile.model : ref.id };
}

function stateOf(a: Agent): string {
  if (a.state === 'STOPPED' && a.hibernatedAt) return 'asleep';
  if (a.state === 'RUNNING') return 'awake';
  return a.state.toLowerCase();
}

export function tokenHealthRow(a: Agent, running: { profile: RunningSource; provider: string; id: string } | undefined, stored: { health: TokenHealthRaw; at: string } | undefined, ctx: {
  now: number; marks: StoredMark[]; consults: Array<{ to: string; from: string; at: string }>; incidents: TokenIncidentRow[];
  cap?: { tokens?: number; appliedModel?: string };
  /** The owner's enabled scheduled tasks, from the model profile (null = unreadable). */
  crons?: number | null;
  /** Its latest compaction of the main conversation, from the token ledger. */
  compaction?: TokenActionRow;
  /** Whether that compaction is running in this process now. */
  compacting?: boolean;
}): TokenHealthRow {
  const T = THRESHOLDS;
  const h = stored?.health;
  // What its container runs (runningModelOf): during a switch of source, the source it was built with.
  const profile = running?.profile;
  const model = running ? running.id : a.model ?? '(unknown)';
  const billing: TokenHealthRow['billing'] = profile?.vendor === 'local' ? 'local' : profile?.kind === 'subscription' ? 'plan' : 'api';
  const flags: string[] = [];
  const row: TokenHealthRow = { agent: a.name, id: a.id, state: stateOf(a), model, billing, loops: [], incidents: [], flags };
  if (stored) row.readHoursAgo = Math.round((Math.max(0, ctx.now - Date.parse(stored.at)) / HOUR) * 10) / 10;
  if (ctx.cap?.tokens || ctx.cap?.appliedModel) {
    row.contextCap = { ...(ctx.cap.tokens ? { tokens: ctx.cap.tokens, compactsAtK: kOf(ctx.cap.tokens - Math.min(20_000, ctx.cap.tokens / 4)) } : {}),
      applied: !!ctx.cap.tokens && !!ctx.cap.appliedModel, ...(ctx.cap.appliedModel ? { model: ctx.cap.appliedModel } : {}) };
  }
  row.incidents = ctx.incidents.filter((i) => incidentConcerns(i, a.id) && !i.clearedAt).map((i) => ({ id: i.id, kind: i.kind, text: i.text, ...(i.fix ? { fix: i.fix } : {}), openedAt: i.openedAt, count: i.count }));
  if (h) {
    const mainNow = h.main?.[a.slug];
    const windowTokens = running ? h.cfg?.caps?.[`${running.provider}/${model}`] : undefined;
    const windowK = typeof windowTokens === 'number' && windowTokens > 0 ? kOf(windowTokens) : undefined;
    row.conversation = {
      calls: h.conv.calls,
      ctxK: { p50: kOf(h.conv.p50), p90: kOf(h.conv.p90), max: kOf(h.conv.max) },
      over100kShare: h.conv.calls ? r2(h.conv.over100k / h.conv.calls) : 0,
      ...(mainNow ? { mainNowK: kOf(mainNow.ctx), mainAt: iso(mainNow.at) } : {}),
      ...(windowK ? { windowK } : {}),
      ...(h.top?.[0] ? { largest: { kind: h.top[0].kind, nowK: kOf(h.top[0].ctx) } } : {}),
      compactions30d: h.compactions?.n ?? 0,
      ...(h.compactions?.last ? { lastCompaction: { at: iso(h.compactions.last), beforeK: kOf(h.compactions.before) } } : {}),
    };
    if (h.conv.calls >= 10 && h.conv.p50 >= T.largeConversation) flags.push('large-conversation');
    // The size Hatchabot measured is the last call's, so a compaction since
    // then (or one running) is newer news: without this the advice to compact
    // stayed after it was done, and a second click got "Already compacted"
    // (2026-10-10).
    const cp = ctx.compaction;
    const cd = (cp?.detail ?? {}) as { beforeK?: number; afterK?: number; reason?: string };
    const cpAt = cp ? Date.parse(cp.at) : NaN;
    let mainCtx = mainNow?.ctx ?? 0;
    if (cp && cp.outcome === 'running' && ctx.compacting) {
      row.conversation.compacting = { since: cp.at, ...(cd.beforeK !== undefined ? { beforeK: cd.beforeK } : {}) };
    } else if (cp && (cp.outcome === 'ok' || /already compacted/i.test(cd.reason ?? '')) && mainNow && cpAt > mainNow.at) {
      const already = cd.afterK === undefined;
      if (cd.afterK !== undefined) { mainCtx = cd.afterK * 1000; row.conversation.mainNowK = cd.afterK; } else mainCtx = 0;
      row.conversation.mainAfterCompaction = { at: cp.at, ...(cd.beforeK !== undefined ? { beforeK: cd.beforeK } : {}), ...(already ? { already: true } : {}) };
    }
    if (mainCtx >= T.compactNow && !row.conversation.compacting) flags.push('compact-now');
    row.cache = {
      ...(hit(h.cache.first5) !== undefined ? { firstOfTurnHit: hit(h.cache.first5) } : {}),
      firstOfTurnCalls: h.cache.first5[0], afterPauseCalls: h.cache.firstCold[0],
      ...(hit(h.cache.inside) !== undefined ? { insideHit: hit(h.cache.inside) } : {}),
      insideCalls: h.cache.inside[0],
    };
    if (h.cache.first5[0] >= T.minCacheCalls && (hit(h.cache.first5) ?? 1) < T.firstTurnHitLow) flags.push('cache-break');
    if (billing !== 'local') {
      const c = priced(h.split.chat), f = priced(h.split.followup), s = priced(h.split.scheduled);
      row.cost30d = { chat: r2(c.usd), followups: r2(f.usd), scheduled: r2(s.usd), total: r2(c.usd + f.usd + s.usd), ...(c.partial || f.partial || s.partial ? { partial: true as const } : {}) };
    }
    const days = Math.max(1, Math.min(30, (ctx.now - h.since) / DAY));
    const jobs = h.jobs ?? [];
    const perTask = jobs.map((j) => {
      const jd = Math.max(1, Math.min(days, (ctx.now - j.first) / DAY));
      const cost = billing === 'local' ? undefined : priced(h.jobTokens?.[j.id]);
      const reruns = (j.rr ?? []).filter(([, gap]) => gap <= T.taskRerunWindowMs).length;
      return { id: j.id, ...(j.name ? { name: j.name } : {}), runs: j.runs, runsPerDay: r2(j.runs / jd),
        ...(cost && j.runs && !cost.partial && cost.usd > 0 ? { costPerRunUSD: r2(cost.usd / j.runs) } : {}),
        failed: j.error + j.interrupted, streak: j.streak, reruns, lastStatus: j.lastStatus, lastRun: iso(j.last) };
    }).sort((x, y) => y.runs - x.runs);
    row.scheduled = {
      tasks: typeof ctx.crons === 'number' ? ctx.crons : null,
      runs30d: jobs.reduce((s, j) => s + j.runs, 0),
      failed30d: jobs.reduce((s, j) => s + j.error + j.interrupted, 0),
      reruns30d: perTask.reduce((s, j) => s + j.reruns, 0),
      perTask: perTask.slice(0, 6),
    };
    const setup = { pending: Array.isArray(h.pending) && h.pending.includes(a.slug), limits: h.lim?.[a.slug] ?? {} };
    const files = promptFiles(h.files?.[a.slug] ?? {}, h.ocv, setup);
    if (Object.keys(files).length) {
      const inj = injectedSize(files, h.ocv, setup);
      row.instructions = { files, injectedChars: inj.chars, tokensPerTurn: Math.round(inj.chars / 4), truncated: inj.truncated };
      if (inj.chars >= T.instructionChars || inj.truncated.length) flags.push('big-instructions');
    }
    const level = h.cfg?.agentThinking?.[a.slug] ?? h.cfg?.modelThinking?.[`${running ? running.provider : 'anthropic'}/${model}`] ?? h.cfg?.thinkingDefault;
    row.thinking = { level: level ?? 'model default', ...(h.thinking?.of ? { shareOfCalls: r2(h.thinking.calls / h.thinking.of) } : {}) };
    if ((h.thinking?.of ?? 0) >= 10 && h.thinking.calls / h.thinking.of > T.thinkingShare) flags.push('thinking-heavy');
  }
  row.loops = loopSignals({ agentId: a.id, health: h, marks: ctx.marks, consults: ctx.consults, now: ctx.now });
  if (row.loops.some((l) => l.kind === 'task-failing')) flags.push('task-failing');
  if (row.loops.some((l) => l.active && l.kind !== 'rate-limited')) flags.push('loop');
  return row;
}

/**
 * What the report reads of the store: the owner's agents and their sources
 * (runningModelOf), each one's stored health, profile, loop marks, consults,
 * open incidents, token actions, context cap and last compactions; nothing
 * else.
 */
export type TokenHealthStore = RunningModelStore & Pick<Store, 'listAgents' | 'tokenHealths' | 'loopMarks' | 'consultEvents'
  | 'listTokenIncidents' | 'modelProfiles' | 'listTokenActions' | 'getContextCap' | 'lastMainCompactions'>;
/**
 * The report for one owner: their own agents (archived ones are not reviewed),
 * costliest first. Stored data only.
 */
export function buildTokenHealth(store: TokenHealthStore, ownerId: string, opts: { now?: number; limit?: number; agentId?: string } = {}): TokenHealthReport {
  const now = opts.now ?? Date.now();
  const limit = Math.min(Math.max(1, opts.limit ?? 40), 100);
  let agents = store.listAgents(ownerId).filter((a) => a.state !== 'DELETED' && a.state !== 'ARCHIVED');
  if (opts.agentId) agents = agents.filter((a) => a.id === opts.agentId);
  const ids = agents.map((a) => a.id);
  const healths = store.tokenHealths(ids) as Map<string, { health: TokenHealthRaw; at: string }>;
  const since = new Date(now - THRESHOLDS.lookbackMs).toISOString();
  const marks = store.loopMarks(ids, since);
  const consults = store.consultEvents(store.listAgents(ownerId).map((a) => a.id), since);
  const incidents = store.listTokenIncidents({ ownerId, open: true });
  const crons = store.modelProfiles(ids) as Map<string, { profile: { crons?: number | null } }>;
  const compactions = store.lastMainCompactions(ids);
  const profiles = new Map<string, AIProfile | undefined>();
  const profileOf = (id: string) => { if (!profiles.has(id)) profiles.set(id, store.getAIProfile(id)); return profiles.get(id); };
  const rows = agents.map((a) => tokenHealthRow(a, runningModelOf({ getAIProfile: profileOf, formerAIProfile: (id) => store.formerAIProfile(id) }, a), healths.get(a.id), {
    now, marks: marks.filter((m) => m.agentId === a.id), consults, incidents, cap: store.getContextCap(a.id), crons: crons.get(a.id)?.profile.crons,
    compaction: compactions.get(a.id), compacting: compactingNow.has(a.id),
  })).sort((x, y) => (y.cost30d?.total ?? -1) - (x.cost30d?.total ?? -1) || (y.conversation?.calls ?? 0) - (x.conversation?.calls ?? 0));
  const shown = rows.slice(0, limit);
  return {
    generatedAt: new Date(now).toISOString(),
    rows: shown,
    omitted: rows.length - shown.length,
    thresholds: THRESHOLDS,
    actions: store.listTokenActions({ ownerId, limit: 10 }),
    notes: [
      'Last 30 days from each agent\'s own transcripts, as the usage pass last read them (readHoursAgo); asleep agents are not woken. Costs are API list prices; on a Claude plan that is an equivalent, not a bill.',
      'Context per call = what each model call carried in (prompt + cache). The cache: a turn\'s first call within 5 minutes of the previous one should read most of it back; 0% after a longer pause is normal on the 5-minute cache, Anthropic\'s default; an agent set to the one-hour cache reads it back for about an hour, and pays 2× input, not 1.25×, each time it is written.',
      'loops are counts and times (no message text): channel-retry = a chat-app message retried after OpenClaw\'s handler limit; compaction-failing; task-failing; consult-ping-pong; tool-loop; model-failing (rate-limited is the source\'s limit). active = still going.',
    ],
  };
}
