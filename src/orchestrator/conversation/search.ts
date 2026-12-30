import type { Agent } from '../../domain/types.js';
import { redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { redactSecrets } from '../../domain/redact.js';
import { MESSAGE_KEY_SCRIPT } from '../../openclaw/messageKey.js';
import { OPEN_DB_JS } from '../../openclaw/volumeDb.js';
import type { ExecResult, RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { waitAtMost } from '../../util/appShutdown.js';
import { semaphore } from '../../util/queues.js';
import { reservationBlocksWork } from '../coordination/agentWork.js';
import { cleanPreview, MESSAGE_TEXT_SCRIPT, oneLine, speakerOf, type RecentPeople, type RecentViewer } from './recent.js';

/**
 * "Which agent was I talking to about …?": words looked for in the
 * conversations of every agent a person can open (GET /v1/conversations/search,
 * the home screen's Find, the Hatchabot agent's search_conversations).
 *
 * Nothing is indexed or kept: each agent's own transcripts are read when
 * asked, inside its container, or for one that is asleep, stopped or archived
 * from its volume, mounted read-only in a one-shot. No agent is woken and no
 * model is called. Only the lines around a match leave the container.
 *
 * Privacy: as its console and the Recent list (recent.ts). The owner's search
 * reads every conversation of the agent, a web-chat guest's only their own,
 * anyone else's none. Credentials in a line are masked, and neither the words
 * asked for nor what was found is logged.
 *
 * Conversations only: scheduled runs, with what the agent answered to them,
 * and sub-agents' work are left out, since a daily news brief would name every
 * subject there is. A result posted into somebody's chat is a message there.
 */

/** Alternatives in one search ("real estate", "house", "mortgage"), and the words in one of them. */
export const SEARCH_TERMS_MAX = 8;
const WORDS_MAX = 8;
export const SEARCH_CHARS_MAX = 100;
/** Agents in one answer, best first, and the lines shown of each. */
const AGENTS_MAX = 20;
const LINES_SHOWN = 3;
/** Lines the script hands back of each side (the person's, the agent's), and characters around a match. */
const LINES_READ = 3;
const AROUND = 600;
const LINE_MAX = 200;
/** Characters next to a cut that are never shown: the label that makes them a password may be on its other side. */
const CUT_EDGE = 80;
/** How long one agent's script reads, how long it is waited for, and how long a whole search takes. */
const READ_MS = 12_000;
const AGENT_MS = 20_000;
export const SEARCH_MS = 45_000;

/** One thing looked for, as it was typed, and its words: a message has it when it holds them all. A quoted phrase is one word. */
export interface SearchTerm { text: string; words: string[] }

/**
 * The text as it is compared: no accents, no capitals, one kind of apostrophe,
 * spaces run together. FOLD_SCRIPT is its copy. The marks left out are the
 * accents, and Hebrew's and Arabic's points: elsewhere a mark is a letter
 * (Japanese "bus" without its marks is "lotus").
 */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f\u0591-\u05c7\u064b-\u065f]+/g, '').toLowerCase().replace(/ς/g, 'σ').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ');
}

/** One typed word without the punctuation round it ("house?", "(lake"), or the words a comma holds together. */
const bare = (w: string): string[] => fold(w).split(/(?<!\d),|,(?!\d)|[;、，。！？；：]/)
  .map((x) => x.replace(/^[.,:;!?…'()[\]{}<>«»„*_~`¿¡-]+|[.,:;!?…'()[\]{}<>«»„*_~`-]+$/g, ''));

/** The query as terms, or what is wrong with it. */
export function searchTerms(asked: readonly string[]): SearchTerm[] | { error: string } {
  const terms: SearchTerm[] = [];
  const seen = new Set<string>();
  for (const raw of asked) {
    const text = oneLine(raw);
    if (!text) continue;
    if (text.length > SEARCH_CHARS_MAX) return { error: `That is too long to search for: at most ${SEARCH_CHARS_MAX} characters.` };
    const words = [...text.matchAll(/["“”]([^"“”]+)["“”]|[^\s"“”]+/g)].flatMap((m) => m[1] !== undefined ? [fold(m[1]).trim()] : bare(m[0])).filter((w) => /[\p{L}\p{N}]/u.test(w));
    if (words.length > WORDS_MAX) return { error: `That is too many words at once: at most ${WORDS_MAX}.` };
    // One letter is in every message ever written; one Chinese character is a word.
    if (!words.some((w) => w.length > 1 || /\p{Script=Han}/u.test(w))) continue;
    const id = words.join('\n');
    if (seen.has(id)) continue;
    seen.add(id);
    terms.push({ text, words });
  }
  if (!terms.length) return { error: 'Type a word to look for (two letters or more).' };
  if (terms.length > SEARCH_TERMS_MAX) return { error: `At most ${SEARCH_TERMS_MAX} things to look for at once.` };
  return terms;
}

/** `fold` and a word's place, for the script. A word is found at the start of one: "house" is in "houses", not in "warehouse". */
const FOLD_SCRIPT = String.raw`
const fold = (s) => /^[\x21-\x7e ]*$/.test(s) ? s.toLowerCase().replace(/ +/g, " ")
  : s.normalize("NFD").replace(/[\u0300-\u036f\u0591-\u05c7\u064b-\u065f]+/g, "").toLowerCase().replace(/\u03c2/g, "\u03c3").replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, " ");
const SPACED = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]/u, LETTER = /[\p{L}\p{N}]/u;
const placeOf = (hay, word) => {
  const starts = SPACED.test(word[0]);
  for (let i = hay.indexOf(word); i >= 0; i = hay.indexOf(word, i + 1)) if (!starts || i === 0 || !LETTER.test(hay[i - 1])) return i;
  return -1;
};
// Where in a text the place "at" of its folded copy came from.
const placeIn = (text, at) => {
  let from = 0, to = 0, space = false;
  for (const ch of text) {
    const f = fold(ch), n = f === " " && space ? 0 : f.length;
    if (to + n > at) break;
    if (n) space = f === " ";
    to += n; from += ch.length;
  }
  return from;
};`;

/**
 * Looks for ASK_B64 ({ terms: [[word, …], …], keys: the only conversations to
 * read, or null for all, ms }) in one agent's transcripts: 2026.9's database
 * (current windows, earlier ones, archived ones), then the 2026.7 files it
 * does not hold. Prints { v: 1, n: messages that match, by: [how many for each
 * term], lines: [{ k: conversation, r: role, at, t: text around the match, cs,
 * ce: cut at its start, its end, m: [terms], si, sn: sender }], partial: true when it could not read them all }.
 */
export const SEARCH_SCRIPT = String.raw`
// hatchabot-search
const fs = require("fs"), path = require("path"), zlib = require("zlib");
${OPEN_DB_JS}
${MESSAGE_KEY_SCRIPT}
${MESSAGE_TEXT_SCRIPT}
${FOLD_SCRIPT}
const env = process.env;
const root = (env.AGENTS_DIR || "/home/node/.openclaw/agents") + "/" + env.SLUG; // AGENTS_DIR: tests only
const ask = JSON.parse(Buffer.from(env.ASK_B64, "base64").toString("utf8"));
const only = ask.keys ? new Set(ask.keys) : null, until = Date.now() + ask.ms;
const WEB = /^\s*\[[^\]\n]{1,60} via the web app(?:; message [0-9a-f-]{36})?\]\s*/;
const AUTO = /^\[(?:cron|subagent|heartbeat)/i;
let n = 0, partial = false;
const by = ask.terms.map(() => 0), lines = { user: [], assistant: [] }, seen = new Set();
const late = () => Date.now() > until && (partial = true);
const fail = (what, e) => { process.stderr.write("search failed: " + what + ": " + String((e && e.message) || e)); process.exitCode = 3; };
// Whether a conversation is one to look in, by its key: a guest's only when it is known to be theirs.
const wanted = (key) => only ? !!key && only.has(key) : !key || !/:(?:cron|subagent|heartbeat)(?::|$)/.test(key.replace(/^agent:[^:]*/, "")); // not an agent of that name
// One conversation. With no key left to go by, its first message says whether it was a scheduled run.
const open = (key, sid) => ({ key: key || "", sid, auto: key ? false : null, answering: false, said: null });
const feed = (c, e) => {
  if (c.auto || !e || e.type !== "message" || !e.message) return;
  const raw = usable(e.message);
  if (raw == null) return;
  const user = e.message.role === "user", u = user ? unwrap(raw) : { body: raw, sender: null };
  let body = u.body.trim();
  if (user) {
    const auto = AUTO.test(body);
    if (c.auto === null) c.auto = auto;
    c.answering = auto; // what the agent says next, up to a person's next message, answers a scheduled run
    if (auto) return;
    body = body.replace(WEB, "");
  } else if (c.answering) return;
  const hay = fold(body), m = [];
  ask.terms.forEach((words, i) => { if (words.every((w) => placeOf(hay, w) >= 0)) m.push(i); });
  if (!m.length) return;
  // Written again by OpenClaw, or kept twice across an upgrade: one message.
  const same = messageKey(e, c.sid);
  if ((e.id && seen.has(e.id)) || (same && seen.has(same))) return;
  if (e.id) seen.add(e.id);
  if (same) seen.add(same);
  const ts = e.timestamp || e.message.timestamp, d = new Date(typeof ts === "string" && /^\d+$/.test(ts) ? Number(ts) : ts || NaN).getTime();
  const at = d === d ? d : 0, side = lines[user ? "user" : "assistant"];
  // A reply delivered to a chat app is recorded twice, seconds apart (as webChat.ts settles it).
  const twice = !user && c.said && c.said.text === body && Math.abs(c.said.at - at) < 60000;
  c.said = user ? null : { text: body, at };
  if (twice) return;
  n++; for (const i of m) by[i]++;
  if (side.length === ${LINES_READ} && side[side.length - 1].at >= at) return;
  const p = placeIn(body, placeOf(hay, ask.terms[m[0]][0]));
  const from = Math.max(0, p - ${AROUND}), o = { k: c.key, r: user ? "user" : "assistant", at, t: body.slice(from, p + ${AROUND}), m };
  if (from > 0) o.cs = 1;
  if (body.length > p + ${AROUND}) o.ce = 1;
  if (u.sender && u.sender.id) o.si = String(u.sender.id).slice(0, 64);
  if (u.sender && u.sender.name) o.sn = String(u.sender.name).slice(0, 64);
  side.push(o); side.sort((a, b) => b.at - a.at); if (side.length > ${LINES_READ}) side.pop();
};
const eachLine = (text, fn) => { let at = 0, i; while ((i = text.indexOf(NL, at)) >= 0) { if (i > at && fn(text.slice(at, i)) === false) return false; at = i + 1; } if (at < text.length) return fn(text.slice(at)); };
const fileLines = (file, fn) => {
  const fd = fs.openSync(file, "r");
  try {
    const dec = new (require("string_decoder").StringDecoder)("utf8"), buf = Buffer.alloc(1 << 20);
    let rest = "";
    for (let got; (got = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      rest += dec.write(buf.subarray(0, got));
      const cut = rest.lastIndexOf(NL);
      if (cut >= 0) { if (eachLine(rest.slice(0, cut), fn) === false) return; rest = rest.slice(cut + 1); }
    }
    eachLine(rest + dec.end(), fn);
  } finally { try { fs.closeSync(fd); } catch {} }
};
// A tool's output is most of a transcript, and nobody said it: passed over before it is parsed.
const TOOL = '"role":"toolResult"';
const line = (c) => (l) => { if (late()) return false; if (l.slice(0, 400).indexOf(TOOL) < 0) { const e = parse(l); if (e) feed(c, e); else partial = true; } };
// Bounded: a small record can be written to unpack to more memory than the machine has.
const inflate = (b, max) => zlib.zstdDecompressSync(Buffer.from(b), { maxOutputLength: max }).toString("utf8");
const EVENT_MAX = 32 * 1048576, ARCHIVE_MAX = 192 * 1048576;
function database(dbf, held) {
  const db = openDb(dbf);
  try {
    const rowsOf = (sql) => { try { return db.prepare(sql).all(); } catch (e) { if (/no such (table|column)/i.test(String(e && e.message))) return []; throw e; } };
    if (!rowsOf("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'transcript_events'").length) return;
    // The conversations being had now first, then the earlier ones, the newest first. Each is read from its
    // start (what the agent says is judged by what it answers), so one too long for the time given is read up to some day, and "partial".
    const keys = new Map();
    for (const r of rowsOf("SELECT session_key AS k, current_session_id AS id FROM session_nodes")) keys.set(r.id, r.k);
    for (const r of rowsOf("SELECT session_key AS k, session_id AS id FROM session_windows ORDER BY rowid DESC")) if (!keys.has(r.id)) keys.set(r.id, r.k);
    for (const r of rowsOf("SELECT DISTINCT session_id AS id FROM transcript_events")) { held.add(r.id); if (!keys.has(r.id)) keys.set(r.id, ""); }
    const events = db.prepare("SELECT event_json AS j, event_zstd AS z FROM transcript_events WHERE session_id = ? ORDER BY seq");
    for (const [id, key] of keys) {
      if (!wanted(key)) continue;
      const read = line(open(key, id));
      for (const r of events.iterate(id)) {
        let j = r.j;
        if (j == null && r.z) { try { j = inflate(r.z, EVENT_MAX); } catch { partial = true; continue; } }
        if (typeof j === "string" && read(j) === false) return;
      }
    }
    if (!rowsOf("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_transcript_archives'").length) return;
    for (const a of db.prepare("SELECT * FROM session_transcript_archives").iterate()) {
      if (late()) return;
      if (a.session_id) held.add(a.session_id);
      if (!wanted(a.session_key)) continue;
      let text;
      try { text = a.encoding === "zstd" ? inflate(a.archive_blob, ARCHIVE_MAX) : Buffer.from(a.archive_blob).toString("utf8"); } catch { partial = true; continue; }
      if (eachLine(text, line(open(a.session_key, a.session_id))) === false) return;
    }
  } finally { try { db.close(); } catch {} }
}
// 2026.7: a file for each conversation; sessions.json names the current one of each key, and an ended one's own log its key.
function files(dir, held) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e && e.code === "ENOENT") return; throw e; }
  const keys = new Map();
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, "sessions.json"), "utf8")) || {})) if (v && v.sessionId) keys.set(v.sessionId, k); } catch (e) { if (!e || e.code !== "ENOENT") partial = true; }
  const started = (id) => {
    const f = names.find((x) => x.indexOf(id + ".trajectory.jsonl") === 0);
    let key = "";
    if (f) try { let k = 0; fileLines(path.join(dir, f), (l) => { const t = parse(l); if (t && t.type === "session.started") key = String(t.sessionKey || ""); return !key && ++k < 50; }); } catch {}
    return key;
  };
  const chats = names.filter((f) => /\.jsonl(\.reset\..*)?$/.test(f) && f.indexOf(".trajectory.") < 0 && !held.has(f.split(".")[0]));
  const ended = (f) => /\.reset\./.test(f);
  chats.sort((a, b) => ended(a) - ended(b) || (a < b ? 1 : -1));
  for (const f of chats) {
    if (late()) return;
    const id = f.split(".")[0], key = keys.get(id) || started(id);
    if (wanted(key)) fileLines(path.join(dir, f), line(open(key, id)));
  }
}
(() => {
  const dbf = path.join(root, "agent", "openclaw-agent.sqlite"), held = new Set();
  if (fs.existsSync(dbf)) { try { database(dbf, held); } catch (e) { return fail("the agent database", e); } }
  if (!late()) { try { files(path.join(root, "sessions"), held); } catch (e) { return fail("the sessions folder", e); } }
  process.stdout.write(JSON.stringify({ v: 1, n, by, lines: [...lines.user, ...lines.assistant], partial }));
})();
`;

/** The shell that runs SEARCH_SCRIPT. The words travel base64, so nothing in them reaches the shell. */
export function searchShell(slug: string, terms: readonly SearchTerm[], keys: readonly string[] | null, ms = READ_MS): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) throw new Error('unexpected agent slug');
  const s64 = Buffer.from(SEARCH_SCRIPT, 'utf8').toString('base64');
  const ask = Buffer.from(JSON.stringify({ terms: terms.map((t) => t.words), keys, ms }), 'utf8').toString('base64');
  return `T=/tmp/hatchabot-search-$$.cjs; echo ${s64} | base64 -d > $T && SLUG='${slug}' ASK_B64='${ask}' node --no-warnings $T; rc=$?; rm -f $T; exit $rc`;
}

interface RawLine { key: string; role: 'user' | 'assistant'; at: number; text: string; cut: { start: boolean; end: boolean }; terms: number[]; senderId?: string; senderName?: string }
const timeOf = (v: unknown): number => (typeof v === 'number' && v > 0 && Number.isFinite(new Date(v).getTime()) ? v : 0);
export interface SearchRead { messages: number; byTerm: number[]; lines: RawLine[]; partial: boolean }

/**
 * What SEARCH_SCRIPT printed, checked field by field and held to its own
 * sizes: it ran in the agent's container, which may answer with anything
 * (as parseRecentRead, HB-2093). Undefined when it is not an answer.
 */
export function parseSearch(stdout: string, terms: number): SearchRead | undefined {
  let j: unknown;
  try { j = JSON.parse(stdout); } catch { return undefined; }
  const o = j as { v?: unknown; n?: unknown; by?: unknown; lines?: unknown; partial?: unknown } | null;
  if (!o || typeof o !== 'object' || o.v !== 1 || !Array.isArray(o.lines)) return undefined;
  const count = (v: unknown) => (typeof v === 'number' && v > 0 && Number.isFinite(v) ? Math.min(Math.floor(v), 1_000_000) : 0);
  const by = Array.isArray(o.by) ? o.by : [];
  const lines: RawLine[] = [];
  for (const raw of o.lines.slice(0, 2 * LINES_READ) as Array<Record<string, unknown> | null>) {
    if (!raw || (raw.r !== 'user' && raw.r !== 'assistant') || typeof raw.t !== 'string') continue;
    const name = (v: unknown) => (typeof v === 'string' && v ? oneLine(v.slice(0, 64)) || undefined : undefined);
    lines.push({
      key: typeof raw.k === 'string' ? raw.k.slice(0, 300) : '', role: raw.r, at: timeOf(raw.at), text: raw.t.slice(0, 2 * AROUND),
      cut: { start: !!raw.cs, end: !!raw.ce || raw.t.length > 2 * AROUND },
      terms: Array.isArray(raw.m) ? raw.m.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < terms) : [],
      ...(name(raw.si) ? { senderId: name(raw.si)! } : {}), ...(name(raw.sn) ? { senderName: name(raw.sn)! } : {}),
    });
  }
  return { messages: count(o.n), byTerm: Array.from({ length: terms }, (_, i) => count(by[i])), lines, partial: o.partial === true };
}

const SPACED = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]/u, LETTER = /[\p{L}\p{N}]/u;
/** Where `words` are in `text`, as [start, end) in order, none over another: found as the script finds them. */
export function marksOf(text: string, words: readonly string[]): Array<[number, number]> {
  // The folded text, and for each of its characters the place in `text` it came from.
  let hay = '';
  const from: number[] = [];
  let at = 0;
  for (const ch of text) {
    let f = fold(ch);
    if (f === ' ' && hay.endsWith(' ')) f = '';
    for (let i = 0; i < f.length; i++) from.push(at);
    hay += f;
    at += ch.length;
  }
  from.push(text.length);
  const found: Array<[number, number]> = [];
  for (const w of words) {
    const starts = SPACED.test(w[0]!);
    for (let i = hay.indexOf(w); i >= 0; i = hay.indexOf(w, i + 1)) {
      if (starts && i > 0 && LETTER.test(hay[i - 1]!)) continue;
      found.push([from[i]!, from[i + w.length]!]);
    }
  }
  const out: Array<[number, number]> = [];
  for (const m of found.sort((a, b) => a[0] - b[0] || b[1] - a[1])) if (m[1] > m[0] && (!out.length || m[0] >= out[out.length - 1]![1])) out.push(m);
  return out;
}

/**
 * A message around its first match, as one plain line of at most LINE_MAX
 * characters, credentials masked, with the matches' places in it. "cut": the
 * text is a piece of the message, and what is by a cut end is left out.
 */
export function shownLine(text: string, words: readonly string[], cut: { start: boolean; end: boolean } = { start: false, end: false }): { text: string; marks: Array<[number, number]> } {
  // Masked before it is cut: half a key is no longer one the rules know. A run of 60 with no space is a key, a
  // picture's data or a link nobody reads here.
  let masked = redactConsoleIdentities(redactSecrets(text)).replace(/[A-Za-z0-9+/=_-]{60,}/g, '…');
  if (cut.start || cut.end) {
    // Before a link's address and the like are taken out: that would bring the cut's edge near the match.
    // The match it was cut round (AROUND from a cut start) is always kept, unless masking took a match away: then nobody can say which it is.
    const all = marksOf(text, words), found = marksOf(masked, words);
    const [from, to] = (all.length === found.length && found[cut.start ? all.findIndex(([at]) => at >= AROUND) : 0]) || [masked.length, 0];
    const end = cut.end ? Math.max(to, 0, masked.lastIndexOf(' ', masked.length - CUT_EDGE)) : masked.length;
    const space = masked.indexOf(' ', CUT_EDGE);
    masked = masked.slice(cut.start ? Math.min(from, space < 0 ? from : space) : 0, end);
  }
  const whole = cleanPreview(masked, Infinity);
  const first = marksOf(whole, words)[0]?.[0] ?? 0;
  let start = 0;
  if (whole.length > LINE_MAX && first > 60) {
    const back = Math.min(first - 60, whole.length - LINE_MAX);
    const space = whole.indexOf(' ', back);
    start = space >= 0 && space < first ? space + 1 : back;
  }
  const line = (start || cut.start ? '…' : '') + cleanPreview(whole.slice(start), LINE_MAX);
  return { text: line, marks: marksOf(line, words) };
}

export interface FoundLine { by: 'you' | 'person' | 'agent'; name?: string; at?: string; text: string; marks: Array<[number, number]> }
export interface FoundAgent {
  id: string;
  name: string;
  icon?: string;
  /** Not running now: asleep, stopped, or archived. */
  state?: 'asleep' | 'stopped' | 'archived';
  /** Messages that match, and which of the things asked for they hold. */
  messages: number;
  matched: string[];
  /** The newest of them. */
  at?: string;
  lines: FoundLine[];
}
export interface SearchAnswer {
  /** The agents that match, likeliest first. */
  agents: FoundAgent[];
  /** Agents that match past those. */
  more?: number;
  /** How many agents were looked in. */
  searched: number;
  /** Those that could not be, or not to the end. */
  missed: Array<{ id: string; name: string; why: string }>;
}

/** What the search reads of the store: the agents a person sees, and one as it is now. */
export type ConversationSearchStore = Pick<Store, 'getAgent' | 'listVisibleAgents'>;
export interface ConversationSearchDeps {
  store: ConversationSearchStore;
  providerFor: (hostId: string) => RuntimeProvider;
  /** Whose conversations this person may read in an agent, and the people its lines can be from (conversations.ts). */
  viewerOf: (a: Agent, me: string) => RecentViewer;
  peopleOf: (a: Agent) => RecentPeople;
}

export interface SearchOptions {
  /** Leave out the Hatchabot agent's own chats: its search would find the question it was just asked. */
  skipManager?: boolean;
  /** The person went away: no further agent is read. */
  signal?: AbortSignal;
}

export function createConversationSearch({ store, providerFor, viewerOf, peopleOf }: ConversationSearchDeps) {
  // For everybody together: a container's own read is light, a one-shot container is a start of Docker's.
  const awake = semaphore(4), volumes = semaphore(3);
  const visible = (me: string) => store.listVisibleAgents(me).filter((a) => a.state !== 'DELETING' && a.state !== 'DELETED');

  return async function search(me: string, terms: readonly SearchTerm[], opts: SearchOptions = {}): Promise<SearchAnswer> {
    const ends = Date.now() + SEARCH_MS;
    const looked = visible(me).flatMap((a) => {
      const viewer = viewerOf(a, me);
      return viewer.kind === 'none' || !a.runtimeRef || (opts.skipManager && a.ops) ? [] : [{ a, viewer }];
    });
    const stopped = new Promise<void>((done) => opts.signal?.addEventListener('abort', () => done(), { once: true }));
    const read = async ({ a: asked, viewer }: { a: Agent; viewer: RecentViewer }): Promise<SearchRead | { why: string }> => {
      const gate = asked.state === 'RUNNING' ? awake : volumes;
      const turn = gate.acquire();
      const came = await waitAtMost(() => Promise.race([turn.then(() => true), stopped.then(() => false)]), Math.max(0, ends - Date.now()));
      if (!came) { void turn.then(gate.release, () => {}); return { why: 'the search ran out of time' }; }
      let running: Promise<ExecResult> | undefined;
      try {
        const left = ends - Date.now();
        if (opts.signal?.aborted || left <= 0) return { why: 'the search ran out of time' };
        // As it is now: it may have been stopped, started or moved while it waited its turn.
        const a = store.getAgent(asked.id);
        if (!a?.runtimeRef) return { why: 'it changed during the search' };
        // Its volume may be on its way elsewhere, or being written: never a mount in the way of that.
        if (reservationBlocksWork(a.id)) return { why: 'it is busy with another operation' };
        const shell = searchShell(a.slug, terms, viewer.kind === 'guest' ? viewer.keys : null, Math.min(READ_MS, left));
        const res = await waitAtMost(() => (running = a.state === 'RUNNING'
          ? providerFor(a.hostId).execShell(a.runtimeRef!, shell, { timeoutMs: AGENT_MS })
          : providerFor(a.hostId).execShellOnVolume(a.runtimeRef!, shell, { readOnly: true })), Math.min(AGENT_MS, left));
        if (!res || res.timedOut) return { why: 'its machine did not answer in time' };
        if (res.volumeMissing) return { why: 'its stored data is not on its machine' };
        return (res.code === 0 && parseSearch(res.stdout, terms.length)) || { why: 'its conversations could not be read' };
      } catch {
        return { why: 'its machine is not answering' };
      } finally {
        // One given up on still runs: its place is free when it has ended.
        if (running) void running.then(gate.release, gate.release); else gate.release();
      }
    };
    const reads = await Promise.all(looked.map(read));

    // What each person may read is asked again now: access taken away meanwhile counts.
    const now = new Map(visible(me).map((a) => [a.id, a]));
    const agents: FoundAgent[] = [], missed: SearchAnswer['missed'] = [];
    let searched = 0;
    looked.forEach(({ a: before, viewer }, i) => {
      const a = now.get(before.id), r = reads[i]!;
      if (!a) return;
      const still = viewerOf(a, me);
      if (still.kind !== viewer.kind) return;
      if ('why' in r) { missed.push({ id: a.id, name: a.name, why: r.why }); return; }
      searched++;
      if (r.partial) missed.push({ id: a.id, name: a.name, why: 'only part of its conversations could be read' });
      if (!r.messages) return;
      const people = peopleOf(a);
      const lines = r.lines.map((l) => ({ l, who: speakerOf(l.key, l, still, people) ?? { by: 'person' as const, name: 'Someone' } }))
        .sort((x, y) => y.l.at - x.l.at);
      // The newest, and among them one of the person's own when there is any: what they said is what they remember.
      const shown = lines.slice(0, LINES_SHOWN);
      const mine = lines.find((x) => x.who.by === 'you');
      if (mine && !shown.includes(mine)) shown[shown.length - 1] = mine;
      agents.push({
        id: a.id, name: a.name, ...(a.icon ? { icon: a.icon } : {}),
        ...(a.state === 'ARCHIVED' ? { state: 'archived' as const } : a.state === 'RUNNING' ? {} : { state: a.hibernatedAt ? 'asleep' as const : 'stopped' as const }),
        messages: r.messages, matched: terms.filter((_, t) => r.byTerm[t]).map((t) => t.text),
        ...(lines[0]?.l.at ? { at: new Date(lines[0].l.at).toISOString() } : {}),
        lines: shown.map(({ l, who }) => ({
          by: who.by, ...(who.name ? { name: cleanPreview(who.name, 40) } : {}), ...(l.at ? { at: new Date(l.at).toISOString() } : {}),
          ...shownLine(l.text, (l.terms.length ? l.terms : terms.map((_, t) => t)).flatMap((t) => terms[t]!.words), l.cut),
        })),
      });
    });
    const said = (f: FoundAgent) => Number(f.lines.some((l) => l.by === 'you'));
    agents.sort((x, y) => y.matched.length - x.matched.length || said(y) - said(x) || y.messages - x.messages || (y.at ?? '').localeCompare(x.at ?? '') || x.name.localeCompare(y.name));
    return { agents: agents.slice(0, AGENTS_MAX), ...(agents.length > AGENTS_MAX ? { more: agents.length - AGENTS_MAX } : {}), searched, missed };
  };
}
