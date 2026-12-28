import type { RuntimeProvider } from '../../providers/provider.js';
import { MESSAGE_KEY_SCRIPT } from '../../openclaw/messageKey.js';
import { countOf, LONG_PROMPT_TOKENS, type TokenMix } from '../../domain/modelOptions.js';

/**
 * Per-agent token usage: what each model call actually used, summed over the
 * agent's transcripts. Every assistant message OpenClaw records carries the
 * call's `usage` — input, output, cache reads and cache writes — in the
 * agent's own store (2026.9: `transcript_events` in each agent's SQLite
 * database, zstd-compressed or not; 2026.7: the session `.jsonl` files).
 *
 * Until 2026-09-28 this read `sessions list` and summed each session's
 * `totalTokens` — which OpenClaw sets to the size of the conversation's
 * context at its LAST call, not a running total. The usage views then
 * counted context growth: a 400K-token conversation making a thousand calls
 * a day barely registered (one QA agent: 540M tokens on 09-27, shown
 * as almost nothing), while a new or woken conversation counted its whole
 * context as fresh use (one agent's 72K on a day it did nothing).
 *
 * Every agent in the container counts (the Hatchabot agent and OpenClaw's
 * default "main", whose heartbeats and Control UI turns spend the same plan).
 * A full read costs ~1 s on a 65,000-event agent; totals only ever rise,
 * except when a transcript is deleted (the views count a drop as nothing).
 */
export interface UsageSplit {
  input: number;
  output: number;
  cacheRead: number;
  /** Every cache write, to either of Anthropic's caches. */
  cacheWrite: number;
  /**
   * Of `cacheWrite`, the writes to the one-hour cache, where the transcripts
   * said (OpenClaw's `cacheWrite1h`); absent when none did: those are priced
   * at the 5-minute cache's rate (modelOptions.ts, HB-1978).
   */
  cacheWrite1h?: number;
}
export interface AgentUsage extends UsageSplit {
  /** input + output + cache reads + cache writes: everything the calls moved. */
  totalTokens: number;
  /** Model calls recorded. */
  calls: number;
  /** Conversations with at least one call. */
  sessions: number;
  /** When the newest call was made. */
  lastActive?: string;
  /** `long`: the part of a model's tokens its long calls carried (modelOptions.ts TokenMix, HB-1922). */
  byModel: Array<{ model: string; tokens: number; sessions: number; calls: number; maxContext?: number; long?: UsageSplit } & UsageSplit>;
  /** The last 24 hours, from the transcripts. */
  lastDay?: { calls: number; tokens: number };
  /** Tokens the newest call carried in (prompt + cache): the size of the conversation now. */
  lastContext?: number;
  /** Transcript rows (or files) the read could not decode: the totals are smaller than the truth by that much. */
  partial?: number;
  /** The largest any call carried in. */
  maxContext?: number;
  /** Active span in ms: first call → latest call. */
  spanMs?: number;
  /** Lifetime average tokens/hour (totalTokens ÷ span); undefined under 10 min. */
  tokensPerHour?: number;
  /** The last 8 days of calls as [end of 5-minute slot, tokens], oldest first: a first sample backfills from it. */
  recent?: Array<[string, number]>;
  /** The same 8 days as [end of 5-minute slot, calls]: the full count of successful calls. */
  recentCalls?: Array<[string, number]>;
  /** The last 30 days by model, for the model scorecard (modelScorecard.ts). */
  profile?: ModelProfile;
  /** Token health (tokenHealth.ts): conversation size, cache, cost split, scheduled runs, instruction files, loop signals. */
  health?: TokenHealthRaw;
  /**
   * Web searches per UTC hour ("2026-11-07T01") by provider, from `since` (ms)
   * on: 32 days back (HB-0532, HB-0580). `from`: the earliest event the reader
   * found at all (ms; 0 for none). Before it the agent has no transcripts any
   * more, so this reading says nothing of those hours (HB-0580 review).
   */
  searches?: { since: number; from: number; hours: Record<string, Record<string, number>> };
}

/**
 * [input, output, cacheRead, cacheWrite], then the same of the long calls
 * among them when there were any (HB-1922), then the one-hour cache writes
 * among the writes and among the long calls' when there were any (HB-1978).
 */
export type Mix4 = [number, number, number, number] | [number, number, number, number, number, number, number, number]
  | [number, number, number, number, number, number, number, number, number, number];
/** [calls, cacheRead, carried in (input + cacheRead + cacheWrite)] */
export type CacheTally = [number, number, number];
/**
 * What the reader says about an agent's token health (USAGE_READER_SCRIPT,
 * the `health` part): counts, sizes and times, never text. Interpreted by
 * tokenHealth.ts, whose thresholds decide what is a problem.
 */
export interface TokenHealthRaw {
  v: 1;
  since: number;
  /** Context per call (input + cache) on conversations (not scheduled runs or sub-agents), last 30 days. */
  conv: { calls: number; p50: number; p90: number; max: number; over100k: number };
  /** Each agent directory's main conversation (`agent:<slug>:main`, Telegram DM and console share it): its last call's context. */
  main: Record<string, { ctx: number; at: number }>;
  /** The largest conversations by their last call's context. */
  top: Array<{ kind: string; ctx: number; at: number; calls: number }>;
  /** Conversations: a turn's first call within 5 min of the previous call, after more, and calls inside a turn. */
  cache: { first5: CacheTally; firstCold: CacheTally; inside: CacheTally };
  /** Token mixes per model: a person's turns, follow-ups (a command finished, a sub-agent settled), scheduled work. */
  split: { chat: Record<string, Mix4>; followup: Record<string, Mix4>; scheduled: Record<string, Mix4> };
  /** Scheduled runs' tokens per task id ("(recovered)" when the key was lost). */
  jobTokens: Record<string, Record<string, Mix4>>;
  thinking: { calls: number; of: number };
  cfg: { thinkingDefault?: string; agentThinking: Record<string, string>; modelThinking: Record<string, string>; caps: Record<string, number> } | null;
  /** Characters of each instruction file, per agent directory (bytes before v2.178.0, and for a file over 1 MB). */
  files: Record<string, Record<string, number>>;
  /**
   * 2: `files` counts characters as OpenClaw does (UTF-16 units, trailing
   * blanks left out), but for those in `fover`. Absent from an older reader,
   * whose numbers can be bytes or count trailing blanks (HB-0518).
   */
  fv?: 2;
  /** Per agent directory, the files over 1 MB: their number in `files` is their bytes, not read. */
  fover?: Record<string, string[]>;
  /**
   * Per agent directory, the instruction files that could not be measured
   * (anything but "not there"): its `files` is then incomplete, and the usage
   * pass keeps the last complete measurement instead (HB-1977 review).
   */
  ffail?: Record<string, string[]>;
  /** The agent directories whose workspace setup is not done, where OpenClaw puts BOOTSTRAP.md in every turn. */
  pending?: string[];
  /** Per agent directory, the instruction limits its openclaw.json sets (the agent's entry, else the defaults); none: OpenClaw's own. */
  lim?: Record<string, { max?: number; total?: number }>;
  /** The OpenClaw version the container runs, when the reader found it (HB-0516). */
  ocv?: string;
  compactions: { n: number; last: number; before: number };
  /** Scheduled tasks' runs in the 30 days (OpenClaw's own upkeep jobs left out); rr = [start, ms since the error before it]. */
  jobs: Array<{ id: string; name?: string; off?: boolean; runs: number; ok: number; error: number; interrupted: number; skipped: number; streak: number; first: number; last: number; lastStatus: string; rr: Array<[number, number]> }> | null;
  /** Channel messages the gateway tried more than once (its ingress queue). */
  ingress: Array<{ ch: string; acct: string; id: string; st: string; att: number; first: number; last: number; why: string; fr: string }> | null;
  /** Turns with many tool calls: [end, tool calls]. */
  big: Array<[number, number]>;
  /** Runs OpenClaw's tool-loop guard stopped. */
  guard: number[];
  /** Model calls failing in a row: [first, last, calls, of which rate-limited]. */
  streaks: Array<[number, number, number, number]>;
}
/** The reader's floors (USAGE_READER_SCRIPT): the thresholds in tokenHealth.ts must be at or above them. */
export const READER_FLOORS = { bigTurn: 20, streak: 2 } as const;

/** How one model's turns ended, counted from the transcripts (never their text). */
export interface TurnErrors {
  /** OpenClaw rejected a tool call the model wrote ("Provider completed tool call with malformed JSON arguments" and kin). */
  malformedToolCall: number;
  /** The call failed for another reason (overloaded, HTTP error, connection, terminated). */
  providerError: number;
  /** Refused for a rate limit: the source's, not the model's. */
  rateLimited: number;
  /** Stopped before it answered (aborted, idle timeout). */
  aborted: number;
  /** The answer ran out of output room (stopReason "length"). */
  truncated: number;
  /** Tool results that came back as errors (bad arguments, or the tool itself failing). */
  toolFailed: number;
  /** Failed calls OpenClaw retried within the same turn (those turns do not count as failed). */
  retried: number;
}
export interface WindowModelStats extends UsageSplit {
  calls: number;
  /** Calls whose answer asked for at least one tool. */
  toolUseCalls: number;
  /** Turns: from a message (a person, a task, a peer) to the model's final answer. */
  turns: number;
  toolTurns: number;
  /** Tool calls across those turns. */
  toolCalls: number;
  /** Turns that ended in an error (rate limits included; retried ones not). */
  failedTurns: number;
  /** Failed or truncated turns in the last 7 days. */
  failed7d: number;
  first: number;
  last: number;
  /** What a call carried in (input + cache), median and 90th percentile. */
  ctxP50: number;
  ctxP90: number;
  err: TurnErrors;
  /** The same counts per UTC hour ("2026-10-03T01"), only hours with something in them; see HOUR_FIELDS. Absent in profiles read before v2.118. */
  h?: Record<string, number[]>;
  /** The part of its tokens its long calls carried (modelOptions.ts TokenMix, HB-1922); absent when none, or read before then. */
  long?: UsageSplit;
}

/**
 * What each number of an hour's bucket (WindowModelStats.h) is. `failed` are
 * turns that ended in an error after any retry, `limitedTurns` the part of
 * them that were rate limits (the source's, not the model's); `malformed` are
 * malformed tool calls whether or not OpenClaw retried them.
 */
export const HOUR_FIELDS = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'toolTurns', 'toolCalls', 'failed', 'malformed', 'toolFailed', 'limitedTurns', 'truncated',
  'longInput', 'longOutput', 'longCacheRead', 'longCacheWrite', 'cacheWrite1h', 'longCacheWrite1h'] as const;
export type HourField = (typeof HOUR_FIELDS)[number];

/** A long part of a mix as four counts (and its one-hour writes, when it has some), or undefined when it holds none (or is no such thing). */
export function longParts(v: unknown): UsageSplit | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>, x = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) && (o[k] as number) > 0 ? (o[k] as number) : 0);
  const l: UsageSplit = { input: x('input'), output: x('output'), cacheRead: x('cacheRead'), cacheWrite: x('cacheWrite') };
  const hour = Math.min(x('cacheWrite1h'), l.cacheWrite);
  if (hour > 0) l.cacheWrite1h = hour;
  return l.input + l.output + l.cacheRead + l.cacheWrite > 0 ? l : undefined;
}

/**
 * One hour bucket (WindowModelStats.h) as checked counts: each field a count
 * (countOf: a numeric string, a negative or NaN is none), the long calls'
 * part no more than the hour's own, the one-hour writes no more than the
 * writes they are part of, and the long calls' no more than either. What
 * every reading of a bucket starts from, so the ledger and the budgets count
 * one malformed hour alike (HB-1978 review).
 */
export function hourCounts(v: unknown): Record<HourField, number> {
  const a: readonly unknown[] = Array.isArray(v) ? v : [];
  const c = Object.fromEntries(HOUR_FIELDS.map((f, i) => [f, countOf(a[i])])) as Record<HourField, number>;
  c.longInput = Math.min(c.longInput, c.input); c.longOutput = Math.min(c.longOutput, c.output);
  c.longCacheRead = Math.min(c.longCacheRead, c.cacheRead); c.longCacheWrite = Math.min(c.longCacheWrite, c.cacheWrite);
  c.cacheWrite1h = Math.min(c.cacheWrite1h, c.cacheWrite);
  c.longCacheWrite1h = Math.min(c.longCacheWrite1h, c.longCacheWrite, c.cacheWrite1h);
  return c;
}

/**
 * One hour bucket's tokens (WindowModelStats.h) as a token mix, `w` of it (a
 * bucket a window only partly covers), with its long calls' part when it has
 * one (13..16, HB-1922; an hour read before then has none, and is of one
 * call when `calls` says 1, so all long or none, judged on the whole bucket
 * before `w` is taken: a share of a 100,000-token call is no long call), and
 * the one-hour cache writes among its writes and its long calls' (17, 18,
 * HB-1978; an hour read before then has none: every write at the 5-minute
 * rate): what every pricing of hour buckets reads, so the budgets, the cost
 * badges, the chart, the fleet's day rates and the model ledger agree.
 */
export function hourMix(v: unknown, w = 1): TokenMix {
  const c = hourCounts(v);
  const hour = (h: number) => (h > 0 ? { cacheWrite1h: h * w } : {});
  const mix: TokenMix = { input: c.input * w, output: c.output * w, cacheRead: c.cacheRead * w, cacheWrite: c.cacheWrite * w, ...hour(c.cacheWrite1h) };
  if (c.longInput + c.longOutput + c.longCacheRead + c.longCacheWrite > 0) {
    mix.long = { input: c.longInput * w, output: c.longOutput * w, cacheRead: c.longCacheRead * w, cacheWrite: c.longCacheWrite * w, ...hour(c.longCacheWrite1h) };
  } else if (c.calls === 1 && c.input + c.cacheRead + c.cacheWrite > LONG_PROMPT_TOKENS) {
    // An hour of one call, from before the long fields: that call's tier is its own whole prompt's (modelOptions longPart).
    mix.long = { input: mix.input, output: mix.output, cacheRead: mix.cacheRead, cacheWrite: mix.cacheWrite, ...hour(c.cacheWrite1h) };
  }
  return mix;
}
export interface ModelProfile {
  /** Start of the window (ms). */
  since: number;
  models: Record<string, WindowModelStats>;
  /** OpenClaw's prompt-error events in the window. */
  promptErrors: number;
  /** Purpose excerpts by OpenClaw agent directory (the agent's slug, and "main"). */
  purposes: Record<string, string>;
  /** Enabled scheduled tasks of the owner's (OpenClaw's own upkeep jobs not counted); null = unreadable. */
  crons: number | null;
  /** The agent's first recorded call ever (ms), to know how much of the window it existed for. */
  firstCall: number;
  /** Each model's `h` hour buckets were read (v2.118+): an empty model list then means idle, not unknown. */
  hourly?: boolean;
}

const EMPTY: AgentUsage = { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, sessions: 0, byModel: [] };
const MIN_SPAN_MS = 10 * 60_000; // below this, a rate is noise
/** How far back a reading's `recent` slots reach (the script's `since`): a first reading knows this much history. */
export const FIRST_READ_REACH_MS = 8 * 86_400_000;

/** Runs inside the agent's container (node 22+). Static text: nothing of the agent's is spliced in. */
export const USAGE_READER_SCRIPT = String.raw`
const fs = require("fs"); const path = require("path"); const zlib = require("zlib");
const root = "/home/node/.openclaw/agents";
// Every dictionary keyed by what a transcript, a config or a database says (a
// model, a session, a job, a provider) has no prototype: a model named
// "constructor" or "__proto__" is a key like any other (HB-1978 review).
const D = () => Object.create(null);
// The agent's volume is the agent's to write (HB-2012): a FIFO left at a path
// the reader opened held its pass until the exec's limit. A file of it is opened
// without waiting (O_NONBLOCK) and read only when what was opened is a regular
// file (fstat); a FIFO, a device or a folder in its place is not read, and
// what it was part of is read as partial. A whole-file read that ends before
// the size fstat gave (the file cut short while it was read) is partial too.
const refuse = (code) => { throw Object.assign(new Error("not read: " + code), { code }); };
// A regular file opened without waiting, and its size; else it throws (ENOENT when it is not there).
const openOwn = (p) => {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let st; try { st = fs.fstatSync(fd); } catch (e) { fs.closeSync(fd); throw e; }
  if (!st.isFile()) { fs.closeSync(fd); refuse("EFTYPE"); }
  return { fd, size: st.size };
};
// Its bytes, every one of them; readFileSync's own limit (2 GiB) kept.
const readOwn = (p) => {
  const { fd, size } = openOwn(p);
  try {
    if (size > 2 ** 31 - 1) refuse("EFBIG");
    const buf = Buffer.alloc(size); let got = 0;
    while (got < size) { const k = fs.readSync(fd, buf, got, size - got, got); if (!k) break; got += k; }
    if (got < size) refuse("ESHORT");
    return buf;
  } finally { fs.closeSync(fd); }
};
// A database: "" when it is not there, "yes" when it is a regular file, else "no". SQLite then opens
// it by name, and would wait on a FIFO's open; what is swapped in between is HB-1987's.
const ownDb = (p) => { try { fs.closeSync(openOwn(p).fd); return "yes"; } catch (e) { return e && e.code === "ENOENT" ? "" : "no"; } };
const models = D(); const sessions = new Set(); let first = Infinity, last = 0, bad = 0;
// Run with -- --ids (the candidate gate's practice turn, scripts/practice-check.ts,
// HB-1418), the event ids of the calls counted too: which calls, not only how many.
const ids = process.argv.indexOf("--ids") > 0 ? [] : null; let idsOver = false;
const since = Date.now() - 8 * 86400000; const slots = D();
const dayAgo = Date.now() - 86400000; const day = { calls: 0, tokens: 0 }; let lastCtx = 0, lastCtxAt = 0;
// Calls per 5-minute slot: OpenClaw logs only calls slower than 1 s, so the
// transcripts are the one full count (review, 2026-09-29).
const callSlots = D();
// A call whose prompt (input, cache reads and writes) is over this is a long
// one: some models price it higher (modelOptions.ts LONG_PROMPT_TOKENS,
// HB-1922), so every count of tokens below keeps the long calls' part apart.
const LONG = ${LONG_PROMPT_TOKENS};
const longOf = (u) => n(u.input) + n(u.cacheRead) + n(u.cacheWrite) > LONG;
// One call can be in two places: a deleted session's archive row and its
// published .deleted file, under one event id; and a conversation OpenClaw
// wrote again, under another (messageKey, HB-2170). Each counts once, at the
// time it was first recorded.
const seen = new Set();
${MESSAGE_KEY_SCRIPT}
const readBefore = (sid, e) => {
  const key = messageKey(e, sid), had = seen.has(e.id) || seen.has(key);
  if (e.id) seen.add(e.id); if (key) seen.add(key);
  return had;
};
const n = (x) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 0);
// Of a call's cache writes, those to the one-hour cache: OpenClaw (2026.9.8)
// records Anthropic's cache_creation.ephemeral_1h_input_tokens as cacheWrite1h,
// a part of cacheWrite; a call that does not say wrote to the 5-minute cache
// (modelOptions.ts CACHE_WRITE_1H, HB-1978). Kept apart in every count below.
// Only a count is taken: a whole number, not a fraction, a string or less than none.
const w1 = (u) => Math.min(n(u.cacheWrite), Number.isSafeInteger(u.cacheWrite1h) && u.cacheWrite1h > 0 ? u.cacheWrite1h : 0);
// The model scorecard (modelScorecard.ts): the last 30 days per model — the
// calls' split, what each carried in, how the turns used tools, and how they
// ended. Counts only; no text leaves the container but the Purpose excerpt.
const W30 = Date.now() - 30 * 86400000, W7 = Date.now() - 7 * 86400000;
const win = D(); const turnOf = D(); let promptErrors = 0;
// Web searches per UTC hour by the provider that answered (searchUsage.ts,
// HB-0532): a web_search tool result names it ("brave", "duckduckgo", …), and
// one OpenClaw answered from its cache is "cached" (no request was made).
// A failed search is counted apart, as "failed": a refused request spends
// nothing, so it is no provider's, but an agent whose searches keep failing
// is told on its tile (searchUsage.ts, searchTroubleOf; HB-1599).
// 32 days back, not 30: the month the report covers can be 31 days long, and
// a first reading late on its last day must still see its first (HB-0580).
const SW = Date.now() - 32 * 86400000;
const SR = D();
// The earliest event read at all: before it there are no transcripts left to count from.
let seenFrom = Infinity;
const srchFailed = (at) => { const b = SR[new Date(at).toISOString().slice(0, 13)] ||= D(); b.failed = (b.failed || 0) + 1; };
const srch = (at, msg) => {
  if (msg.role !== "toolResult" || msg.toolName !== "web_search" || !(at >= SW)) return;
  if (msg.isError === true) return srchFailed(at);
  const d = msg.details && typeof msg.details === "object" ? msg.details : null;
  if (d && d.error) return srchFailed(at);
  let p = d && typeof d.provider === "string" ? d.provider : "", cached = !!(d && d.cached === true);
  if (!d && Array.isArray(msg.content)) {
    const t = msg.content.map((x) => (x && x.type === "text" ? String(x.text || "") : "")).join(" ").slice(0, 4000);
    if (/^\s*\{\s*"error"/.test(t)) return srchFailed(at);
    const m = /"provider"\s*:\s*"([A-Za-z0-9_-]{1,32})"/.exec(t); if (m) p = m[1];
    if (/"cached"\s*:\s*true/.test(t)) cached = true;
  }
  const k = cached ? "cached" : (String(p).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32) || "unknown");
  const b = SR[new Date(at).toISOString().slice(0, 13)] ||= D();
  b[k] = (b[k] || 0) + 1;
};
// Token health (tokenHealth.ts): per conversation, how big it is, how the cache
// fares on a turn's first call and inside a turn, where the cost goes (chat,
// follow-ups, scheduled), and the loop signals the transcripts carry. Counts,
// sizes and times only. The floors below only keep the output small: the
// thresholds that decide are tokenHealth.ts's (a test keeps them above these).
const BIG_TURN_FLOOR = 20, STREAK_FLOOR = 2, WARM = 300000;
const keyOf = D(); const hs = D();
const HW = { conv: [], over100k: 0, latest: D(), cache: { first5: [0, 0, 0], firstCold: [0, 0, 0], inside: [0, 0, 0] },
  split: { chat: D(), followup: D(), scheduled: D() }, jobTok: D(), think: [0, 0], comp: { n: 0, last: 0, before: 0 }, big: [], guard: [], streaks: [] };
const kindOf = (key) => !key ? "conv" : key.indexOf(":subagent:") >= 0 ? "sub" : /^agent:[^:]+:(cron|recovered)(:|$)/.test(key) ? "sched" : "conv";
const LOOP_GUARD = /tool-loop|tool loop|compaction_loop_persisted/i;
// A long call's tokens again in [4..7] (HB-1922), only once a mix has one;
// the one-hour writes in [8], a long call's in [9] (HB-1978), only once it has some.
const addMix = (bucket, model, u) => {
  const m = bucket[model] ||= [0, 0, 0, 0]; m[0] += n(u.input); m[1] += n(u.output); m[2] += n(u.cacheRead); m[3] += n(u.cacheWrite);
  if (longOf(u)) { while (m.length < 8) m.push(0); m[4] += n(u.input); m[5] += n(u.output); m[6] += n(u.cacheRead); m[7] += n(u.cacheWrite); }
  const h = w1(u); if (h) { while (m.length < 10) m.push(0); m[8] += h; if (longOf(u)) m[9] += h; }
};
const flushStreak = (s) => { if (s.fail && s.fail.n >= STREAK_FLOOR && HW.streaks.length < 200) HW.streaks.push([s.fail.first, s.fail.last, s.fail.n, s.fail.limited]); s.fail = null; };
const health = (sid, at, msg) => {
  if (!(at >= W30)) return;
  const key = keyOf[sid] || ""; const kind = kindOf(key);
  const s = hs[sid] ||= { opener: "person", fresh: true, lastCall: 0, fail: null };
  if (msg.role === "user") {
    const p = msg.provenance || {};
    s.opener = !p.kind ? "person" : p.kind === "internal_system" && p.sourceTool === "cron" ? "cron" : p.kind === "heartbeat" || p.sourceTool === "heartbeat" ? "heartbeat" : "followup";
    s.fresh = true; return;
  }
  if (msg.role !== "assistant" || msg.openclawDeliveryMirror || msg.model === "delivery-mirror") return;
  const model = msg.model || "(unknown)"; const u = msg.usage || {};
  const sr = msg.stopReason;
  // Model calls failing in a row (a streak per conversation; rate limits marked).
  if (sr === "error") {
    const lim = LIMITED.test(String(msg.errorMessage || ""));
    if (!s.fail) s.fail = { first: at, last: at, n: 0, limited: 0 };
    s.fail.n++; s.fail.last = at; if (lim) s.fail.limited++;
  } else flushStreak(s);
  if ((sr === "error" || sr === "aborted") && LOOP_GUARD.test(String(msg.errorMessage || "")) && HW.guard.length < 200) HW.guard.push(at);
  const tok = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
  if (!tok) return;
  const carried = n(u.input) + n(u.cacheRead) + n(u.cacheWrite);
  const cls = kind === "sched" || s.opener === "cron" || s.opener === "heartbeat" ? "scheduled" : s.opener === "followup" ? "followup" : "chat";
  addMix(HW.split[cls], model, u);
  if (kind === "sched") { const p = key.split(":"); const job = p[2] === "cron" && p[3] ? p[3] : "(recovered)"; addMix(HW.jobTok[job] ||= D(), model, u); }
  if (kind === "conv") {
    HW.conv.push(carried); if (carried > 100000) HW.over100k++;
    const l = HW.latest[sid] ||= { key, at: 0, ctx: 0, calls: 0 }; l.calls++;
    if (at >= l.at) { l.at = at; l.ctx = carried; }
    const gap = s.lastCall ? at - s.lastCall : -1;
    const c = s.fresh ? (gap >= 0 ? (gap <= WARM ? HW.cache.first5 : HW.cache.firstCold) : null) : (gap >= 0 && gap <= WARM ? HW.cache.inside : null);
    if (c) { c[0]++; c[1] += n(u.cacheRead); c[2] += carried; }
    HW.think[1]++;
    if (Array.isArray(msg.content) && msg.content.some((p) => p && (p.type === "thinking" || p.type === "redacted_thinking"))) HW.think[0]++;
  }
  s.fresh = false; s.lastCall = at;
};
const P = (model) => win[model] ||= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, toolUseCalls: 0, turns: 0, toolTurns: 0, toolCalls: 0, failedTurns: 0, failed7d: 0, first: 0, last: 0, ctx: [],
  err: { malformedToolCall: 0, providerError: 0, rateLimited: 0, aborted: 0, truncated: 0, toolFailed: 0, retried: 0 }, h: D() };
// The same counts per UTC hour (HOUR_FIELDS in usage.ts), so the model-change
// ledger can read a model's use from a switch on (modelLedger.ts).
const H = (model, at) => { const k = new Date(at).toISOString().slice(0, 13); return P(model).h[k] ||= [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; };
// OpenClaw's pre-dispatch rejections of a tool call the model wrote badly (2026.9.6).
const MALFORMED = /malformed JSON arguments|incomplete or malformed tool call|incomplete tool call|invalid JSON arguments|unresolved tool calls/i;
const LIMITED = /rate_limit|rate limit|\b429\b/i;
const prof = (sid, at, msg) => {
  if (!(at >= W30)) return;
  const t = turnOf[sid] ||= { open: false, tools: 0, failed: "", model: "" };
  if (msg.role === "user") { t.open = true; t.tools = 0; t.failed = ""; return; }
  if (msg.role === "toolResult") { if (msg.isError === true && t.model) { P(t.model).err.toolFailed++; H(t.model, at)[10]++; } return; }
  if (msg.role !== "assistant" || msg.openclawDeliveryMirror || msg.model === "delivery-mirror") return;
  const model = msg.model || "(unknown)"; t.model = model;
  const m = P(model); const u = msg.usage || {};
  const tok = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
  const parts = Array.isArray(msg.content) ? msg.content.filter((p) => p && p.type === "toolCall").length : 0;
  const hb = H(model, at);
  if (tok > 0) {
    m.calls++; m.input += n(u.input); m.output += n(u.output); m.cacheRead += n(u.cacheRead); m.cacheWrite += n(u.cacheWrite);
    m.ctx.push(n(u.input) + n(u.cacheRead) + n(u.cacheWrite));
    if (parts) m.toolUseCalls++;
    hb[0]++; hb[1] += n(u.input); hb[2] += n(u.output); hb[3] += n(u.cacheRead); hb[4] += n(u.cacheWrite);
    // A long call's part again (HB-1922): in the totals' long, and the hour's 13..16, only once there is one.
    const h = w1(u);
    if (longOf(u)) {
      const l = m.long ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      l.input += n(u.input); l.output += n(u.output); l.cacheRead += n(u.cacheRead); l.cacheWrite += n(u.cacheWrite);
      if (h) l.cacheWrite1h = (l.cacheWrite1h || 0) + h;
      while (hb.length < 17) hb.push(0);
      hb[13] += n(u.input); hb[14] += n(u.output); hb[15] += n(u.cacheRead); hb[16] += n(u.cacheWrite);
    }
    // The one-hour writes (HB-1978): in the totals, and the hour's 17 (18 of a long call), only once there are some.
    if (h) {
      m.cacheWrite1h = (m.cacheWrite1h || 0) + h;
      while (hb.length < 19) hb.push(0);
      hb[17] += h; if (longOf(u)) hb[18] += h;
    }
  }
  if (!m.first || at < m.first) m.first = at; if (at > m.last) m.last = at;
  // A call after a failed one, before anyone wrote again: OpenClaw retried, and
  // the turn goes on — it did not fail after all.
  if (!t.open) {
    if (t.failed) {
      const f = P(t.failed); f.err.retried++; f.turns--; f.failedTurns--; if (t.failedAt >= W7) f.failed7d--;
      const fb = H(t.failed, t.failedAt); fb[5]--; fb[8]--; if (t.failedLimited) fb[11]--;
      t.failed = "";
    }
    t.open = true; t.tools = 0;
  }
  t.tools += parts;
  const sr = msg.stopReason;
  if (sr === "toolUse" && parts) return;
  t.open = false; m.turns++; hb[5]++;
  if (t.tools) { m.toolTurns++; m.toolCalls += t.tools; hb[6]++; hb[7] += t.tools; }
  if (t.tools >= BIG_TURN_FLOOR && HW.big.length < 300) HW.big.push([at, t.tools]);
  if (sr === "error" || sr === "aborted" || sr === "timeout") {
    const e = String(msg.errorMessage || "");
    const limited = LIMITED.test(e);
    if (limited) { m.err.rateLimited++; hb[11]++; }
    else if (MALFORMED.test(e)) { m.err.malformedToolCall++; hb[9]++; }
    else if (sr === "error") m.err.providerError++;
    else m.err.aborted++;
    m.failedTurns++; hb[8]++; if (at >= W7) m.failed7d++; t.failed = model; t.failedAt = at; t.failedLimited = limited;
  } else {
    t.failed = "";
    if (sr === "length") { m.err.truncated++; hb[12]++; if (at >= W7) m.failed7d++; }
  }
};
const ev = (sid, at, e) => {
  if (!e) return;
  if (at > 0 && at < seenFrom) seenFrom = at;
  if (readBefore(sid, e)) return;
  if (e.type === "custom" && /prompt-error/.test(String(e.customType || ""))) { if (at >= W30) promptErrors++; return; }
  if (e.type === "compaction") {
    if (at >= W30) { HW.comp.n++; if (at >= HW.comp.last) { HW.comp.last = at; HW.comp.before = n(e.tokensBefore); } }
    return;
  }
  const msg = e.message; if (!msg || typeof msg !== "object") return;
  srch(at, msg);
  health(sid, at, msg);
  prof(sid, at, msg);
  // At most 100000 of them, saying so past that (idsOver): a call missing from the list is then no sign it is not there (HB-1453).
  if (add(sid, at, msg) && ids && e.id) { if (ids.length < 100000) ids.push(String(e.id)); else idsOver = true; }
};
// Only these lines are parsed: calls, what people wrote, failed tools, web searches, prompt errors, compactions.
const wanted = (s) => s.indexOf('"usage"') >= 0 || s.indexOf('"toolName":"web_search"') >= 0 || s.indexOf('"role":"user"') >= 0 || s.indexOf('"isError":true') >= 0 || s.indexOf("prompt-error") >= 0 || s.indexOf('"compaction"') >= 0;
const add = (sid, at, msg) => {
  const u = msg && msg.usage; if (!u || typeof u !== "object") return;
  // A copy of a reply sent to a channel ("delivery-mirror") carries no tokens: not a call.
  const tok = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite); if (!tok) return;
  const m = models[msg.model || "(unknown)"] ||= { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, maxCtx: 0, s: new Set() };
  // What this call carried in: the prompt, cached or not. Big = a long conversation re-sent every call.
  const ctx = n(u.input) + n(u.cacheRead) + n(u.cacheWrite);
  if (ctx > m.maxCtx) m.maxCtx = ctx;
  if (at >= lastCtxAt) { lastCtxAt = at; lastCtx = ctx; }
  if (at >= dayAgo) { day.calls++; day.tokens += tok; }
  m.calls++; m.input += n(u.input); m.output += n(u.output); m.cacheRead += n(u.cacheRead); m.cacheWrite += n(u.cacheWrite); m.s.add(sid);
  const h = w1(u); if (h) m.cacheWrite1h = (m.cacheWrite1h || 0) + h;
  if (ctx > LONG) { const l = m.long ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; l.input += n(u.input); l.output += n(u.output); l.cacheRead += n(u.cacheRead); l.cacheWrite += n(u.cacheWrite); if (h) l.cacheWrite1h = (l.cacheWrite1h || 0) + h; }
  if (at >= since) { const k = new Date(at - (at % 300000) + 300000).toISOString(); slots[k] = (slots[k] || 0) + tok; callSlots[k] = (callSlots[k] || 0) + 1; }
  sessions.add(sid);
  if (at) { if (at < first) first = at; if (at > last) last = at; }
  return true;
};
const lines = (d, sid, text) => {
  for (const line of text.split(String.fromCharCode(10))) {
    if (!wanted(line)) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    ev(d + ":" + sid, Date.parse(e.timestamp) || 0, e);
  }
};
let dirs = []; try { dirs = fs.readdirSync(root); } catch {}
for (const d of dirs) {
  const dbf = path.join(root, d, "agent", "openclaw-agent.sqlite");
  let usedDb = false;
  let sqlite = null; try { sqlite = require("node:sqlite"); } catch {}
  // A database there that is no regular file is not read (HB-2012): its calls are missing, so the read is partial.
  const dbIs = sqlite && fs.existsSync(dbf) ? ownDb(dbf) : "";
  if (dbIs === "no") bad++;
  if (dbIs === "yes") {
    // Only a DB without the table (2026.7 keeps its calls in the .jsonl files)
    // falls back. Any other failure — busy, locked, corrupt — fails the whole
    // read: on 2026.9 the .jsonl files are pre-migration leftovers, and a
    // much smaller total saved as a reading made the next good one count
    // hundreds of millions of tokens as new use (review, 2026-09-29).
    // A deleted or reset session leaves transcript_events for
    // session_transcript_archives (a cron run, hours after it ran): read both,
    // or a cron-heavy agent's history shrinks (review, 2026-09-29).
    let db = null, rows = null, archives = [];
    try {
      db = new sqlite.DatabaseSync(dbf, { readOnly: true });
      try { db.exec("PRAGMA busy_timeout = 3000"); } catch {}
      try { rows = db.prepare("SELECT session_id, created_at, event_json, event_zstd FROM transcript_events").all(); }
      catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; }
      if (rows) {
        try { archives = db.prepare("SELECT session_id, encoding, archive_blob FROM session_transcript_archives").all(); }
        catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; }
        // Which conversation each session is (main, a chat app's, a scheduled
        // run's): for token health only, so any failure here just leaves it unknown.
        try { for (const k of db.prepare("SELECT session_id, session_key FROM session_windows").all()) if (k.session_key) keyOf[d + ":" + k.session_id] = String(k.session_key); } catch {}
        try { for (const k of db.prepare("SELECT session_id, session_key FROM session_transcript_archives").all()) if (k.session_key && !keyOf[d + ":" + k.session_id]) keyOf[d + ":" + k.session_id] = String(k.session_key); } catch {}
      }
    } catch (e) {
      process.stderr.write("usage read failed for " + d + ": " + String((e && e.message) || e));
      process.exit(3);
    } finally { try { if (db) db.close(); } catch {} }
    if (rows) {
      usedDb = true;
      // In conversation order, so a turn's calls are read in sequence (a stable
      // sort keeps the table's order for events written in the same ms).
      rows.sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : (Number(a.created_at) || 0) - (Number(b.created_at) || 0)));
      for (const r of rows) {
        let j = r.event_json;
        if (j == null && r.event_zstd) { try { j = zlib.zstdDecompressSync(Buffer.from(r.event_zstd)).toString("utf8"); } catch { bad++; continue; } }
        if (!j || !wanted(j)) continue;
        let e; try { e = JSON.parse(j); } catch { continue; }
        ev(d + ":" + r.session_id, Number(r.created_at) || 0, e);
      }
      for (const a of archives) {
        let text; try { text = a.encoding === "zstd" ? zlib.zstdDecompressSync(Buffer.from(a.archive_blob)).toString("utf8") : Buffer.from(a.archive_blob).toString("utf8"); } catch { bad++; continue; }
        lines(d, a.session_id, text);
      }
    }
  }
  // Session files: 2026.7's transcripts, and on 2026.9 what never reached the
  // database — sessions reset before the upgrade (.reset.*), and deleted
  // ones published as .deleted.*(.zst), which the event ids de-duplicate.
  const sd = path.join(root, d, "sessions"); let files = [];
  try { files = fs.readdirSync(sd).filter((f) => /\.jsonl(\.(reset|deleted)\.[^/]*)?$/.test(f) && f.indexOf("trajectory") < 0); } catch {}
  // A pre-migration .jsonl whose session the database already holds is the same calls again.
  if (usedDb) files = files.filter((f) => /\.(reset|deleted)\./.test(f));
  // The index says which conversation each session is (a person's, a scheduled task's): one there that could not be read leaves them unknown, so the read is partial (HB-2012).
  try { const sj = JSON.parse(readOwn(path.join(sd, "sessions.json")).toString("utf8")); for (const [k, v] of Object.entries(sj || {})) if (v && v.sessionId && !keyOf[d + ":" + v.sessionId]) keyOf[d + ":" + v.sessionId] = k; } catch (e) { if (e && (e.code === "EFTYPE" || e.code === "ESHORT")) bad++; }
  for (const f of files) {
    let text = "";
    try { const raw = readOwn(path.join(sd, f)); text = (f.endsWith(".zst") ? zlib.zstdDecompressSync(raw) : raw).toString("utf8"); } catch { bad++; continue; }
    lines(d, f.split(".")[0], text);
  }
}
for (const s of Object.values(hs)) flushStreak(s);
const out = { models: D(), sessions: sessions.size, first: first === Infinity ? 0 : first, last, bad, slots, callSlots, day, lastCtx };
for (const [k, m] of Object.entries(models)) out.models[k] = { calls: m.calls, input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, ...(m.cacheWrite1h ? { cacheWrite1h: m.cacheWrite1h } : {}), maxCtx: m.maxCtx, sessions: m.s.size, ...(m.long ? { long: m.long } : {}) };
// The 30-day profile: context size per call as its median and 90th percentile (nearest rank).
const rank = (c, p) => (c.length ? c[Math.max(0, Math.ceil(p * c.length) - 1)] : 0);
const wm = D();
for (const [k, m] of Object.entries(win)) {
  const c = m.ctx.sort((a, b) => a - b); const { ctx, ...rest } = m;
  // Only the hours with something in them.
  const h = D(); for (const [hk, v] of Object.entries(m.h)) if (v.some((x) => x)) h[hk] = v;
  if (m.calls || m.turns || m.err.toolFailed) wm[k] = { ...rest, h, ctxP50: rank(c, 0.5), ctxP90: rank(c, 0.9) };
}
// What each agent says it is for: the first lines of a Purpose (or Role,
// Mission, "What you do") section of its SOUL.md, else its AGENTS.md.
const purposes = D();
const HEAD = /^#{1,3}[ \t]+(?:your[ \t]+|my[ \t]+)?(purpose|role|mission|job|what you do)\b.*$/im;
for (const d of dirs) {
  for (const f of ["SOUL.md", "AGENTS.md"]) {
    let t = ""; try { t = readOwn(path.join(root, d, "agent", f)).toString("utf8").slice(0, 65536); } catch { continue; }
    const h = HEAD.exec(t); if (!h) continue;
    const body = t.slice(h.index + h[0].length).split(/\n#{1,6}[ \t]/)[0].replace(/\s+/g, " ").trim();
    if (body) { purposes[d] = body.slice(0, 240); break; }
  }
}
// The owner's scheduled tasks (OpenClaw's own upkeep jobs carry a declaration key).
let crons = null;
try {
  const sq = require("node:sqlite"); const sf = path.join(root, "..", "state", "openclaw.sqlite");
  if (ownDb(sf) === "yes") {
    const sdb = new sq.DatabaseSync(sf, { readOnly: true });
    try { sdb.exec("PRAGMA busy_timeout = 2000"); crons = sdb.prepare("SELECT enabled, declaration_key FROM cron_jobs").all().filter((j) => j.enabled && !j.declaration_key).length; }
    finally { sdb.close(); }
  }
} catch { crons = null; }
// Token health: the instruction files OpenClaw puts in every turn (sizes only),
// the thinking and context settings, scheduled runs, and channel messages that
// were retried (the gateway's own ingress queue: counts and times, no payload).
// Sizes in characters, as OpenClaw's limits count them: a file's bytes are up to
// three times that in Chinese or Japanese (HB-0601), and without trailing
// blanks, which OpenClaw leaves out (trimEnd, HB-0518). A file over 1 MB is
// not read: its bytes are given, and it is named in fover. Each count is kept
// by the file's byte size and mtime in OpenClaw's tmp folder (left out of
// snapshots): a file is read again only once it changed, not at every pass
// (seventh review). The "-v2" file: counts kept before trimming are not reused.
const SIZES = path.join(root, "..", "tmp", "hatchabot-instruction-sizes-v2.json");
try { fs.unlinkSync(path.join(root, "..", "tmp", "hatchabot-instruction-sizes.json")); } catch {}
let knownSizes = {};
try { knownSizes = JSON.parse(readOwn(SIZES).toString("utf8")) || {}; } catch {}
const keptSizes = D(); let sizesChanged = false;
const files = D(), fover = D(), ffail = D(), bootDirs = [];
for (const d of dirs) {
  const f = D();
  for (const name of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "BOOTSTRAP.md", "MEMORY.md", "TOOLS.md", "HEARTBEAT.md"]) {
    try {
      const p = path.join(root, d, "agent", name); const st = fs.statSync(p);
      // A FIFO, a device or a folder in its place is a file that could not be measured (HB-2012): named in ffail, below.
      if (!st.isFile()) refuse("EFTYPE");
      if (name === "BOOTSTRAP.md") bootDirs.push(d);
      if (st.size > 1048576) { f[name] = st.size; (fover[d] ||= []).push(name); continue; }
      const k = knownSizes[p];
      if (Array.isArray(k) && k[0] === st.size && k[1] === st.mtimeMs && typeof k[2] === "number") f[name] = k[2];
      else { f[name] = readOwn(p).toString("utf8").trimEnd().length; sizesChanged = true; }
      keptSizes[p] = [st.size, st.mtimeMs, f[name]];
    } catch (e) {
      // Not there is an answer; a file that could not be measured (refused,
      // a loop of links, an I/O error) is not: it is named in ffail, and the
      // pass keeps what it last knew of this directory's files (HB-1977 review).
      const code = e && e.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") (ffail[d] ||= []).push(name);
    }
  }
  files[d] = f;
}
if (sizesChanged || Object.keys(knownSizes).length !== Object.keys(keptSizes).length) {
  try {
    fs.mkdirSync(path.dirname(SIZES), { recursive: true });
    // Made new ("wx"): a FIFO left at its name fails the write at once instead of holding it (HB-2012).
    const t = SIZES + "." + process.pid; fs.writeFileSync(t, JSON.stringify(keptSizes), { flag: "wx" }); fs.renameSync(t, SIZES);
  } catch {}
}
// Which of them have their setup done: OpenClaw drops BOOTSTRAP.md from the
// prompt then, and loads it while it is pending (bootstrap-files.ts
// filterCompletedWorkspaceBootstrapFile). Done is a setupCompletedAt in the
// workspace's state file (2026.6.11) or in the state database's
// workspace_setup_state (2026.9), read below; anything else is pending, as
// OpenClaw takes a state it cannot read.
const setupDone = new Set();
for (const d of bootDirs) {
  for (const p of [path.join(root, d, "agent", "openclaw-workspace-state.json"), path.join(root, d, "agent", ".openclaw", "workspace-state.json")]) {
    try { const st = JSON.parse(readOwn(p).toString("utf8")); if (st && typeof st.setupCompletedAt === "string" && st.setupCompletedAt.trim()) setupDone.add(d); } catch {}
  }
}
// The OpenClaw this container runs: which files go in every turn depends on it
// (2026.9.6 and later leave TOOLS.md out, HB-0516). "" when not found.
const OC_PACKAGE = [path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "openclaw", "package.json"), "/usr/local/lib/node_modules/openclaw/package.json", "/usr/lib/node_modules/openclaw/package.json"];
let ocv = "";
for (const p of OC_PACKAGE) {
  try { const v = JSON.parse(readOwn(p).toString("utf8")).version; if (typeof v === "string" && /^[0-9][0-9A-Za-z.+-]{0,39}$/.test(v)) { ocv = v; break; } } catch {}
}
let cfg = null; const lim = D();
try {
  const c = JSON.parse(readOwn(path.join(root, "..", "openclaw.json")).toString("utf8")) || {};
  const ag = c.agents || {}; const def = ag.defaults || {};
  const lvl = (v) => (typeof v === "string" && v.length < 20 ? v : undefined);
  const agentThinking = D();
  for (const e of Array.isArray(ag.list) ? ag.list : []) if (e && e.id && lvl(e.thinkingDefault)) agentThinking[e.id] = lvl(e.thinkingDefault);
  for (const [id, e] of Object.entries(ag.entries || {})) if (e && lvl(e.thinkingDefault)) agentThinking[id] = lvl(e.thinkingDefault);
  const modelThinking = D();
  for (const [ref, e] of Object.entries(def.models || {})) if (e && e.params && lvl(e.params.thinking)) modelThinking[ref] = lvl(e.params.thinking);
  const caps = D();
  for (const [p, pv] of Object.entries((c.models && c.models.providers) || {})) for (const m of (pv && Array.isArray(pv.models) ? pv.models : [])) if (m && m.id && typeof m.contextTokens === "number") caps[p + "/" + m.id] = m.contextTokens;
  cfg = { thinkingDefault: lvl(def.thinkingDefault), agentThinking, modelThinking, caps };
  // The instruction limits each agent has (HB-0518): its entry's, else the defaults' (OpenClaw 2026.9.8's
  // resolveBootstrapCharLimit). Only a positive number counts; none set leaves OpenClaw's own.
  const entryOf = (d) => (Array.isArray(ag.list) ? ag.list.find((e) => e && typeof e.id === "string" && e.id.trim().toLowerCase() === d.toLowerCase()) : undefined)
    || Object.entries(ag.entries && typeof ag.entries === "object" ? ag.entries : {}).filter(([k]) => k.trim().toLowerCase() === d.toLowerCase()).map(([, e]) => e)[0];
  const pos = (v) => (typeof v === "number" && isFinite(v) && v > 0 ? Math.floor(v) : undefined);
  for (const d of dirs) {
    const e = entryOf(d) || {}; const l = {};
    const max = pos(e.bootstrapMaxChars !== undefined && e.bootstrapMaxChars !== null ? e.bootstrapMaxChars : def.bootstrapMaxChars);
    const total = pos(e.bootstrapTotalMaxChars !== undefined && e.bootstrapTotalMaxChars !== null ? e.bootstrapTotalMaxChars : def.bootstrapTotalMaxChars);
    if (max) l.max = max; if (total) l.total = total;
    if (max || total) lim[d] = l;
  }
} catch { cfg = null; }
let jobs = null, ingress = null;
try {
  const sq = require("node:sqlite"); const sf = path.join(root, "..", "state", "openclaw.sqlite");
  if (ownDb(sf) === "yes") {
    const sdb = new sq.DatabaseSync(sf, { readOnly: true });
    try {
      sdb.exec("PRAGMA busy_timeout = 2000");
      try {
        const names = D(); const system = new Set();
        const off = new Set();
        for (const j of sdb.prepare("SELECT job_id, name, declaration_key, enabled FROM cron_jobs").all()) { if (Number(j.enabled) === 0) off.add(j.job_id); if (j.declaration_key) system.add(j.job_id); else names[j.job_id] = String(j.name || "").slice(0, 60); }
        const byJob = D();
        for (const r of sdb.prepare("SELECT job_id, status, started_at_ms, finished_at_ms FROM cron_run_receipts WHERE started_at_ms >= ? ORDER BY started_at_ms").all(W30)) {
          if (system.has(r.job_id)) continue;
          const j = byJob[r.job_id] ||= { id: r.job_id, name: names[r.job_id], off: off.has(r.job_id) || undefined, runs: 0, ok: 0, error: 0, interrupted: 0, skipped: 0, streak: 0, first: 0, last: 0, lastStatus: "", rr: [], prevErrAt: 0 };
          const at = Number(r.started_at_ms) || 0;
          j.runs++; if (!j.first) j.first = at; j.last = at; j.lastStatus = r.status;
          if (j.prevErrAt && j.rr.length < 50) j.rr.push([at, at - j.prevErrAt]);
          if (r.status === "error" || r.status === "interrupted") { j[r.status]++; j.streak++; j.prevErrAt = Number(r.finished_at_ms) || at; }
          else { if (r.status === "ok") j.ok++; else if (r.status === "skipped") j.skipped++; if (r.status !== "running") { j.streak = 0; j.prevErrAt = 0; } }
        }
        jobs = Object.values(byJob).map(({ prevErrAt, ...j }) => j);
      } catch { jobs = null; }
      try {
        ingress = sdb.prepare("SELECT channel_id, account_id, event_id, status, attempts, received_at, last_attempt_at, updated_at, last_error, failed_reason FROM channel_ingress_events WHERE attempts >= 2 AND updated_at >= ? ORDER BY updated_at DESC LIMIT 50").all(W30)
          .map((r) => ({ ch: String(r.channel_id || "").slice(0, 20), acct: String(r.account_id || "").slice(0, 64), id: String(r.event_id || "").replace(/^0+(?=\d)/, "").slice(0, 40), st: String(r.status || ""), att: Number(r.attempts) || 0,
            first: Number(r.received_at) || 0, last: Number(r.last_attempt_at) || Number(r.updated_at) || 0,
            why: /handler-timeout|stalled/i.test(String(r.last_error || "")) ? "handler-timeout" : r.last_error ? "error" : "", fr: r.failed_reason ? String(r.failed_reason).slice(0, 40) : "" }));
      } catch { ingress = null; }
      if (bootDirs.length) {
        try {
          const done = new Set();
          for (const r of sdb.prepare("SELECT workspace_path, setup_completed_at FROM workspace_setup_state").all()) {
            if (typeof r.workspace_path === "string" && typeof r.setup_completed_at === "string" && r.setup_completed_at.trim()) done.add(path.resolve(r.workspace_path));
          }
          for (const d of bootDirs) {
            const ws = path.join(root, d, "agent"); let real = ws;
            try { real = fs.realpathSync(ws); } catch {}
            if (done.has(path.resolve(ws)) || done.has(real)) setupDone.add(d);
          }
        } catch {}
      }
    } finally { sdb.close(); }
  }
} catch { jobs = null; ingress = null; }
const main = D(); const top = [];
for (const [sid, l] of Object.entries(HW.latest)) {
  const d = sid.split(":")[0];
  if (l.key === "agent:" + d + ":main" && (!main[d] || l.at > main[d].at)) main[d] = { ctx: l.ctx, at: l.at };
  const kind = l.key === "agent:" + d + ":main" ? "main" : /:(group|channel|room):/.test(l.key) ? "group" : /:(direct|dm):|telegram|slack|discord/.test(l.key) ? "chat-app" : l.key ? "other" : "unknown";
  top.push({ kind, ctx: l.ctx, at: l.at, calls: l.calls });
}
top.sort((a, b) => b.ctx - a.ctx);
const cs = HW.conv.sort((a, b) => a - b);
out.health = { v: 1, since: W30, ...(ocv ? { ocv } : {}), fv: 2, fover, ...(Object.keys(ffail).length ? { ffail } : {}), pending: bootDirs.filter((d) => !setupDone.has(d)), lim,
  conv: { calls: cs.length, p50: rank(cs, 0.5), p90: rank(cs, 0.9), max: cs.length ? cs[cs.length - 1] : 0, over100k: HW.over100k },
  main, top: top.slice(0, 5), cache: HW.cache, split: HW.split, jobTokens: HW.jobTok, thinking: { calls: HW.think[0], of: HW.think[1] },
  cfg, files, compactions: HW.comp, jobs, ingress, big: HW.big, guard: HW.guard, streaks: HW.streaks };
out.window = { since: W30, models: wm, promptErrors, hourly: true };
out.searches = { v: 1, since: SW, from: seenFrom === Infinity ? 0 : seenFrom, hours: SR };
out.purposes = purposes; out.crons = crons;
if (ids) { out.ids = ids; if (idsOver) out.idsOver = true; }
process.stdout.write(JSON.stringify(out));
`;

/**
 * `strict`: a failed or unreadable read throws instead of answering zero. The
 * usage sampler needs that — a zero saved as a counter reading made the next
 * good one count the agent's whole lifetime as fresh use (night review).
 */
export async function agentUsage(
  provider: RuntimeProvider,
  runtimeRef: string,
  _slug: string,
  opts: { strict?: boolean } = {},
): Promise<AgentUsage> {
  const b64 = Buffer.from(USAGE_READER_SCRIPT, 'utf8').toString('base64');
  const res = await provider.execShell(runtimeRef, `node -e "$(echo ${b64} | base64 -d)"`);
  if (res.code !== 0) {
    if (opts.strict) throw new Error(`usage read exited ${res.code}: ${res.stderr.slice(-200)}`);
    return EMPTY;
  }
  // A read that skipped rows it could not decode is smaller than the truth: stored
  // as a counter reading, the next whole read counted the skipped rows as fresh use
  // (the 2026-09-28 class; audit, 2026-10-23). Strict callers get the partial read
  // marked, so the sampler preserves its last complete accounting snapshot.
  // Its numbers are checked whole before any is added (usageFromReader, HB-2016 part 1): one that is no count fails the read as bad JSON does.
  try {
    const raw = JSON.parse(res.stdout) as ReaderOutput;
    if (!raw || typeof raw.models !== 'object') throw new Error('no usage object');
    return usageFromReader(raw);
  } catch (err) {
    if (opts.strict) throw err;
    return EMPTY;
  }
}

/** What USAGE_READER_SCRIPT prints. */
type ReaderOutput = { models?: Record<string, UsageSplit & { calls: number; sessions: number; maxCtx?: number; long?: UsageSplit }>; sessions?: number; first?: number; last?: number; slots?: Record<string, number>; callSlots?: Record<string, number>; day?: { calls?: number; tokens?: number }; lastCtx?: number; bad?: number;
    window?: { since?: number; models?: Record<string, WindowModelStats>; promptErrors?: number; hourly?: boolean }; purposes?: Record<string, string>; crons?: number | null;
    health?: TokenHealthRaw; searches?: { v?: number; since?: number; from?: number; hours?: Record<string, Record<string, number>> } };

/** A count as the reader makes one (its `n`, and its sums): a number from none to the largest whole number a double holds exactly. Not a numeric string, a null or a NaN. */
const isCount = (x: unknown): x is number => typeof x === 'number' && x >= 0 && x <= Number.MAX_SAFE_INTEGER;
/** A time in ms that a Date can hold (toISOString takes it), and a count. */
const isStamp = (x: unknown): x is number => isCount(x) && x <= 8.64e15;
/** A time in ms that a Date can hold, before 1970 too (what a database row of OpenClaw's gives). */
const isTime = (x: unknown): x is number => typeof x === 'number' && Math.abs(x) <= 8.64e15;
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const optCount = (x: unknown) => x === undefined || isCount(x);
const counts = <K extends string>(v: unknown, keys: readonly K[]): v is Record<string, unknown> & Record<K, number> => isRecord(v) && keys.every((k) => isCount(v[k]));
const each = (v: unknown, ok: (x: unknown) => boolean) => isRecord(v) && Object.values(v).every(ok);
const list = (v: unknown, ok: (x: unknown) => boolean) => Array.isArray(v) && v.every(ok);
const isString = (x: unknown) => typeof x === 'string';
/** A part no more than the whole it is part of, but for a double's rounding: the reader adds the same calls to both. */
const within = (part: number, whole: number) => part <= whole + whole * 1e-12;
const SPLIT = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
/** A model's long calls' part (and its one-hour writes): each count no more than the model's own (`of`). */
const longHolds = (l: unknown, of: Record<string, unknown>) => l === undefined || (isRecord(l) && SPLIT.every((k) => isCount(l[k]) && within(l[k], of[k] as number))
  && (l.cacheWrite1h === undefined || (isCount(l.cacheWrite1h) && within(l.cacheWrite1h, l.cacheWrite as number) && within(l.cacheWrite1h, (of.cacheWrite1h as number | undefined) ?? 0))));
const MODEL_COUNTS = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'sessions'] as const;
const WINDOW_COUNTS = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'toolUseCalls', 'turns', 'toolTurns', 'toolCalls', 'failedTurns', 'failed7d', 'ctxP50', 'ctxP90'] as const;
const TURN_ERRORS = ['malformedToolCall', 'providerError', 'rateLimited', 'aborted', 'truncated', 'toolFailed', 'retried'] as const;
const field = (f: HourField) => HOUR_FIELDS.indexOf(f);
/** An hour's bucket as the reader makes one: 13 counts, 17 with its long calls' part, 19 with the one-hour writes; each part no more than its whole. */
function hourHolds(v: unknown): boolean {
  if (!Array.isArray(v) || ![13, 17, HOUR_FIELDS.length].includes(v.length) || !v.every(isCount)) return false;
  const at = (f: HourField) => (v[field(f)] as number | undefined) ?? 0;
  return within(at('longInput'), at('input')) && within(at('longOutput'), at('output')) && within(at('longCacheRead'), at('cacheRead')) && within(at('longCacheWrite'), at('cacheWrite'))
    && within(at('cacheWrite1h'), at('cacheWrite')) && within(at('longCacheWrite1h'), at('cacheWrite1h')) && within(at('longCacheWrite1h'), at('longCacheWrite'));
}
/** A token mix of token health's (its split and scheduled tasks'): 4 counts, 8 with a long call's, 10 with the one-hour writes. */
const mixHolds = (v: unknown) => Array.isArray(v) && [4, 8, 10].includes(v.length) && v.every(isCount);
/**
 * Token health as the reader makes it (TokenHealthRaw), what Token Health
 * reads without asking first: the conversations' counts, each directory's main
 * conversation and the largest, the cache tallies, the mixes, the thinking,
 * the instruction files, the compactions, the turns and streaks, each a count
 * or a time; the settings, the scheduled tasks' runs and the retried messages
 * as the reader writes them, or null where it could not read them. The first
 * part that is not, by its name (`health.conv`), or undefined.
 */
function healthProblem(h: unknown): string | undefined {
  if (h === undefined) return undefined;
  if (!isRecord(h)) return 'health';
  const tally = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(isCount);
  const tuple = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every(isTime);
  const cfg = (c: unknown) => c === null || (isRecord(c) && (c.thinkingDefault === undefined || isString(c.thinkingDefault))
    && each(c.agentThinking, isString) && each(c.modelThinking, isString)
    // A number as openclaw.json gives it, or null for one JSON cannot write (1e400 is read as Infinity).
    && each(c.caps, (n) => n === null || typeof n === 'number'));
  const job = (j: unknown) => isRecord(j) && ['runs', 'ok', 'error', 'interrupted', 'skipped', 'streak'].every((k) => isCount(j[k])) && isTime(j.first) && isTime(j.last)
    && (j.name === undefined || isString(j.name)) && (j.off === undefined || j.off === true) && list(j.rr, (r) => Array.isArray(r) && r.length === 2 && isTime(r[0]) && typeof r[1] === 'number' && Number.isFinite(r[1]));
  const message = (m: unknown) => isRecord(m) && ['ch', 'acct', 'id', 'st', 'why', 'fr'].every((k) => isString(m[k])) && isCount(m.att) && isTime(m.first) && isTime(m.last);
  const top = (t: unknown) => isRecord(t) && isString(t.kind) && isCount(t.ctx) && isStamp(t.at) && isCount(t.calls);
  const names = (v: unknown) => v === undefined || each(v, (n) => list(n, isString));
  const parts: Array<[string, (v: unknown) => boolean]> = [
    ['v', (v) => v === 1], ['since', isStamp],
    ['conv', (v) => counts(v, ['calls', 'p50', 'p90', 'max', 'over100k'])],
    ['main', (v) => each(v, (m) => isRecord(m) && isCount(m.ctx) && isStamp(m.at))], ['top', (v) => list(v, top)],
    ['cache', (v) => isRecord(v) && tally(v.first5) && tally(v.firstCold) && tally(v.inside)],
    ['split', (v) => isRecord(v) && ['chat', 'followup', 'scheduled'].every((k) => each(v[k], mixHolds))],
    ['jobTokens', (v) => each(v, (j) => each(j, mixHolds))], ['thinking', (v) => counts(v, ['calls', 'of'])], ['cfg', cfg],
    ['files', (v) => each(v, (f) => each(f, isCount))],
    ['compactions', (v) => isRecord(v) && isCount(v.n) && isStamp(v.last) && isCount(v.before)],
    ['jobs', (v) => v === null || list(v, job)], ['ingress', (v) => v === null || list(v, message)],
    ['big', (v) => list(v, (b) => tuple(b, 2))], ['guard', (v) => list(v, isTime)], ['streaks', (v) => list(v, (t) => tuple(t, 4))],
    ['fv', (v) => v === undefined || v === 2], ['fover', names], ['ffail', names], ['pending', (v) => v === undefined || list(v, isString)],
    ['lim', (v) => v === undefined || each(v, (l) => isRecord(l) && optCount(l.max) && optCount(l.total))], ['ocv', (v) => v === undefined || isString(v)],
  ];
  const bad = parts.find(([k, ok]) => !ok(h[k]));
  return bad ? `health.${bad[0]}` : undefined;
}
/** A 5-minute slot's key as the reader writes it (its end, an ISO time), from the 30 days on when the reading says where they start. */
const SLOT_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;
const HOUR_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
/**
 * Whether the reader's output holds together, before any of it is added up
 * or kept (HB-2016 part 1). Every number that is added or kept as a counter
 * is a count, and what is a part of another is no more than it: the 5-minute
 * slots' tokens and calls, and the last day's, of the totals (a first reading
 * writes the counter as the total less the slots: 101 tokens of slots in a
 * total of 100 opened it at -1); a model's long calls and one-hour writes of
 * its own; an hour bucket's parts of the hour. The 30 days' models have every
 * count the reader writes (a model without its calls was added as `0 +
 * undefined`), with hours and slots dated as the reader dates them and inside
 * its 30 days. Token health and the Purposes are what the reader writes, with
 * its nulls (healthProblem). One that is not makes none of it a reading: the
 * counter, the profile and token health stay as the last good one left them.
 * The name of the first field that is not (one of ours, never one the reading
 * gave, as a model's), or undefined when it all holds.
 */
function readerOutputProblem(raw: ReaderOutput): string | undefined {
  if (!isRecord(raw) || !isRecord(raw.models)) return 'models';
  let tokens = 0, calls = 0;
  for (const m of Object.values(raw.models as Record<string, unknown>)) {
    if (!counts(m, MODEL_COUNTS) || !optCount(m.cacheWrite1h) || !optCount(m.maxCtx) || !longHolds(m.long, m)) return 'models';
    if (m.cacheWrite1h !== undefined && !within(m.cacheWrite1h, m.cacheWrite)) return 'models';
    if (m.maxCtx !== undefined && !within(m.maxCtx, m.input + m.cacheRead + m.cacheWrite)) return 'models';
    tokens += m.input + m.output + m.cacheRead + m.cacheWrite; calls += m.calls;
  }
  const w = raw.window;
  if (w !== undefined && (!isRecord(w) || !isStamp(w.since) || !optCount(w.promptErrors) || !(w.hourly === undefined || typeof w.hourly === 'boolean') || !isRecord(w.models))) return 'window';
  const from = w ? new Date(w.since as number).toISOString() : '';
  const slotsHold = (slots: unknown, whole: number) => {
    if (slots === undefined) return true;
    if (!isRecord(slots)) return false;
    let sum = 0;
    for (const [k, v] of Object.entries(slots)) {
      if (!SLOT_KEY.test(k) || Number.isNaN(Date.parse(k)) || k < from || !isCount(v)) return false;
      sum += v;
    }
    return within(sum, whole);
  };
  if (!slotsHold(raw.slots, tokens)) return 'slots';
  if (!slotsHold(raw.callSlots, calls)) return 'callSlots';
  if (raw.day !== undefined && (!counts(raw.day, ['calls', 'tokens']) || !within(raw.day.calls!, calls) || !within(raw.day.tokens!, tokens))) return 'day';
  for (const [k, v] of [['sessions', raw.sessions], ['lastCtx', raw.lastCtx], ['bad', raw.bad]] as const) if (!optCount(v)) return k;
  for (const [k, v] of [['first', raw.first], ['last', raw.last]] as const) if (!(v === undefined || isStamp(v))) return k;
  if (!(raw.crons === undefined || raw.crons === null || isCount(raw.crons))) return 'crons';
  if (raw.purposes !== undefined && !each(raw.purposes, isString)) return 'purposes';
  if (w) {
    const fromHour = from.slice(0, 13);
    for (const m of Object.values(w.models as Record<string, unknown>)) {
      if (!counts(m, WINDOW_COUNTS) || !isStamp(m.first) || !isStamp(m.last) || !counts(m.err, TURN_ERRORS)) return 'window.models';
      if (!optCount(m.cacheWrite1h) || (m.cacheWrite1h !== undefined && !within(m.cacheWrite1h, m.cacheWrite)) || !longHolds(m.long, m)) return 'window.models';
      if (!isRecord(m.h) || !Object.entries(m.h).every(([k, v]) => HOUR_KEY.test(k) && !Number.isNaN(Date.parse(`${k}:00:00Z`)) && k >= fromHour && hourHolds(v))) return 'window.models.h';
    }
  }
  return healthProblem(raw.health);
}

/** A reading usageFromReader refused, and the first field of it that did not hold (readerOutputProblem): the usage pass logs it (usage.sample_refused). */
export class ReadingRefused extends Error {
  constructor(readonly field: string) { super('the usage reading does not hold together'); }
}

/** The reader's output as an agent's usage (agentUsage, after the read); its numbers checked whole first (readerOutputProblem, ReadingRefused). */
export function usageFromReader(raw: ReaderOutput): AgentUsage {
  const field = readerOutputProblem(raw);
  if (field) throw new ReadingRefused(field);
  const byModel = Object.entries(raw.models ?? {}).map(([model, m]) => {
    const tokens = m.input + m.output + m.cacheRead + m.cacheWrite;
    const hour = typeof m.cacheWrite1h === 'number' && Number.isFinite(m.cacheWrite1h) && m.cacheWrite1h > 0 ? Math.min(m.cacheWrite1h, m.cacheWrite) : 0;
    return { model, tokens, calls: m.calls, sessions: m.sessions, input: m.input, output: m.output, cacheRead: m.cacheRead, cacheWrite: m.cacheWrite, ...(hour > 0 ? { cacheWrite1h: hour } : {}),
      ...(typeof m.maxCtx === 'number' ? { maxContext: m.maxCtx } : {}), ...(longParts(m.long) ? { long: longParts(m.long) } : {}) };
  }).sort((a, b) => b.tokens - a.tokens);
  const sum = (k: keyof UsageSplit | 'calls' | 'tokens') => byModel.reduce((s, m) => s + ((m[k] as number | undefined) ?? 0), 0);
  const totalTokens = sum('tokens');
  // Of all the writes, those to the one-hour cache (HB-1978): a part of cacheWrite, never added to the tokens again.
  const oneHour = sum('cacheWrite1h');
  const first = Number(raw.first) || 0, last = Number(raw.last) || 0;
  const spanMs = first && last > first ? last - first : undefined;
  return {
    totalTokens,
    input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), ...(oneHour > 0 ? { cacheWrite1h: oneHour } : {}),
    calls: sum('calls'),
    sessions: Number(raw.sessions) || 0,
    lastActive: last > 0 ? new Date(last).toISOString() : undefined,
    byModel,
    spanMs,
    tokensPerHour: spanMs && spanMs >= MIN_SPAN_MS ? Math.round(totalTokens / (spanMs / 3_600_000)) : undefined,
    ...(raw.day && typeof raw.day.calls === 'number' ? { lastDay: { calls: raw.day.calls, tokens: Number(raw.day.tokens) || 0 } } : {}),
    ...(typeof raw.lastCtx === 'number' ? { lastContext: raw.lastCtx } : {}),
    ...(typeof raw.bad === 'number' && raw.bad > 0 ? { partial: raw.bad } : {}),
    ...(byModel.some((m) => m.maxContext !== undefined) ? { maxContext: Math.max(...byModel.map((m) => m.maxContext ?? 0)) } : {}),
    recent: Object.entries(raw.slots ?? {}).filter(([k, v]) => !Number.isNaN(Date.parse(k)) && typeof v === 'number').sort(([a], [b]) => a.localeCompare(b)),
    recentCalls: Object.entries(raw.callSlots ?? {}).filter(([k, v]) => !Number.isNaN(Date.parse(k)) && typeof v === 'number').sort(([a], [b]) => a.localeCompare(b)),
    ...(raw.window && typeof raw.window.models === 'object' ? {
      profile: {
        since: Number(raw.window.since) || 0,
        models: raw.window.models ?? {},
        promptErrors: Number(raw.window.promptErrors) || 0,
        ...(raw.window.hourly === true ? { hourly: true } : {}),
        purposes: raw.purposes && typeof raw.purposes === 'object' ? raw.purposes : {},
        crons: typeof raw.crons === 'number' ? raw.crons : null,
        firstCall: first,
      },
    } : {}),
    ...(raw.health && raw.health.v === 1 && typeof raw.health.conv === 'object' ? { health: raw.health } : {}),
    ...(raw.searches?.v === 1 && Number(raw.searches.since) > 0 ? { searches: { since: Number(raw.searches.since), from: Number(raw.searches.from) || 0, hours: searchHoursOf(raw.searches.hours) } } : {}),
  };
}

/** The reader's search hours, kept only where the hour and the counts are what they should be. */
function searchHoursOf(raw: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [hour, by] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) || !by || typeof by !== 'object') continue;
    for (const [p, n] of Object.entries(by as Record<string, unknown>)) {
      if (/^[a-z0-9_-]{1,32}$/.test(p) && typeof n === 'number' && Number.isFinite(n) && n > 0) (out[hour] ??= {})[p] = Math.round(n);
    }
  }
  return out;
}
