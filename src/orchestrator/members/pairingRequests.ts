import type { ChannelKind } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';

export interface PairingRequest {
  /** Telegram user id of the requester. */
  id: string;
  code: string;
  meta?: { username?: string; firstName?: string; lastName?: string; accountId?: string };
}

/** Where OpenClaw keeps pending Telegram pairing requests, on the volume. */
export const PAIRING_STORE = '/home/node/.openclaw/credentials/telegram-pairing.json';
/** The same store for any channel: OpenClaw names it `<channel>-pairing.json`. */
export const pairingStorePath = (kind: ChannelKind = 'telegram') => `/home/node/.openclaw/credentials/${kind}-pairing.json`;
/**
 * OpenClaw 2026.9 keeps pairing requests and approvals in its state database
 * instead of the credentials files (tables `channel_pairing_requests` and
 * `channel_pairing_allow_entries`); the files are simply absent. Every read
 * or surgery below tries the file first, then the database — a missing file
 * is not "nothing there" (one agent's Discord knock was invisible, and the
 * owner's own first message was never claimed, 2026-09-24).
 */
export const PAIRING_DB = '/home/node/.openclaw/state/openclaw.sqlite';
/** JS for the on-volume scripts (no single quotes: they sit inside `node -e '…'`). */
export const PAIRING_DB_JS = {
  // A read waits for OpenClaw's write too: without it a busy database read as
  // no requests at all (HB-1050).
  open: (readOnly: boolean) => `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(PAIRING_DB)}${readOnly ? ', { readOnly: true }' : ''}); db.exec("PRAGMA busy_timeout=${readOnly ? 3000 : 5000}");`,
};

/**
 * The shell that prints a channel's pending requests in the file's JSON shape:
 * the database's rows first, then the file's not already listed. Both, not
 * whichever exists: 2026.7 creates the tables but keeps requests in the file,
 * and a 2026.9 volume can keep a 2026.7 file its migration left in place
 * (unreadable, say), which used to hide every request in the database (HB-0033).
 * An unreadable file or database adds nothing, and is named in `unread`: a
 * store that is there but could not be read is not "nobody knocking" (HB-1050).
 * A query the database's tables do not fit (SQLITE_ERROR from prepare: no
 * such table, no such column) is not this version's store, as a missing one
 * is not, and is not unread: a 2026.7 volume whose table has other columns
 * keeps its requests in the file, and failing on it failed every strict read
 * there. Busy, damaged, not a database or not openable stays unread.
 * Only the columns scripts/candidate-gate.sh checks before a version is
 * promoted are read (request_id, code, meta_json, and channel_key): any
 * other renamed in a later OpenClaw would make the query not fit, and every
 * knock on every upgraded agent read as nobody knocking, with no gate to
 * catch it. Nothing used created_at or last_seen_at.
 * Neither store found (no table the query fits, no file) is said as `none`:
 * an agent with no knock yet, or a migration between its steps, its table
 * gone for a moment (HB-1369). Nobody is knocking there, as far as a read
 * can tell, but the sweep does not take it for its told knocks gone.
 */
export function pairingListShell(kind: ChannelKind): string {
  const node = [
    'const fs = require("fs"); const out = []; const seen = new Set(); const unread = []; let found = false;',
    `try { if (fs.existsSync(${JSON.stringify(PAIRING_DB)})) { ${PAIRING_DB_JS.open(true)}`,
    'let q = null; try { q = db.prepare("select request_id, code, meta_json from channel_pairing_requests where channel_key = ?"); }',
    'catch (e) { if (!(e && (e.errcode === 1 || /no such (table|column)/i.test(String(e.message))))) throw e; }',
    `if (q) for (const r of q.all(${JSON.stringify(kind)})) {`,
    'let meta = {}; try { meta = JSON.parse(r.meta_json || "{}"); } catch (e) {} seen.add(String(r.code)); out.push({ id: r.request_id, code: r.code, meta }); }',
    'if (q) found = true; } }',
    'catch (e) { unread.push("db"); }',
    `try { const d = JSON.parse(fs.readFileSync(${JSON.stringify(pairingStorePath(kind))}, "utf8")); found = true; for (const r of (d && Array.isArray(d.requests) ? d.requests : [])) { if (r && !seen.has(String(r.code))) { seen.add(String(r.code)); out.push(r); } } }`,
    'catch (e) { if (!e || e.code !== "ENOENT") unread.push("file"); }',
    'process.stdout.write(JSON.stringify(unread.length ? { version: 1, requests: out, unread } : found ? { version: 1, requests: out } : { version: 1, requests: out, none: true }));',
  ].join(' ');
  return `node -e '${node}' 2>/dev/null || true`;
}

/**
 * Read pending pairing requests by reading the store FILE, not by running
 * `openclaw pairing list`.
 *
 * This is polled for every running agent on a timer, and booting the OpenClaw
 * Node CLI inside a container costs ~2s each — measured 7.7s of wall time and
 * 26 concurrent `docker exec`s per sweep on a 26-agent fleet, which made every
 * button press in the app 6x slower while it ran. Reading the file is ~0.04s,
 * and it is the same JSON the CLI would print (`{version, requests:[…]}`);
 * denyPairing already edits this exact file.
 *
 * Approving still goes through the CLI — that mutates state and updates the
 * allowlist, which is the CLI's job, not ours.
 */
export async function listPairingRequests(
  provider: RuntimeProvider,
  runtimeRef: string,
  accountId: string,
  kind: ChannelKind = 'telegram',
  opts: { strict?: boolean; needsStore?: boolean } = {},
): Promise<PairingRequest[]> {
  const res = await provider.execShell(runtimeRef, pairingListShell(kind));
  // The shell always prints {version, requests} when it ran. `strict`: a read
  // that did not run (an exec that failed, no output, not that shape), or
  // found a store it could not read, throws, rather than answering "nobody
  // is knocking" (HB-1050). Otherwise it is what could be read.
  // `needsStore` (the knock sweep): one that found no store at all throws
  // too, so the knocks it told are kept as told (HB-1369).
  if (opts.strict) {
    const a = pairingListAnswer(res.code, res.stdout);
    // The database unread (busy past its wait, damaged) is a failed read. The
    // file is one when the database had none: with the database's rows, a
    // file that cannot be read is the 2026.7 one a 2026.9 upgrade left, and
    // failing on it would hide those rows every sweep (HB-0033).
    const failed = !a ? `exit ${res.code}${res.stdout.trim() ? '' : ', no output'}`
      : a.unread.includes('db') ? 'its database could not be read'
      : a.unread.includes('file') && !a.requests.length ? 'its file could not be read'
      : a.none && opts.needsStore ? 'no store of them was found' : '';
    if (failed) throw new Error(`the pairing requests could not be read (${failed})`);
  }
  if (res.code !== 0 || !res.stdout.trim()) return [];
  // The file holds every account's requests for this agent; the CLI filtered by
  // --account, so keep that behaviour where the entry says which one it is.
  return parsePairingList(res.stdout).filter(
    (r) => !r.meta?.accountId || r.meta.accountId.toLowerCase() === accountId.toLowerCase(),
  );
}

export async function approvePairing(
  provider: RuntimeProvider,
  runtimeRef: string,
  accountId: string,
  code: string,
  kind: ChannelKind = 'telegram',
): Promise<boolean> {
  const res = await provider.exec(runtimeRef, [
    'pairing',
    'approve',
    kind,
    code,
    '--account',
    accountId,
  ]);
  return res.code === 0;
}

/**
 * Tolerant parser for `openclaw pairing list --json`. Verified 2026.6.11 shape
 * (from credentials/telegram-pairing.json): {version, requests: [{id, code,
 * meta}]}. Also accepts a bare array in case the CLI wraps differently.
 */
/** The pairing list shell's answer ({version, requests: […], unread?, none?}), or undefined when it did not run. */
function pairingListAnswer(code: number, stdout: string): { requests: unknown[]; unread: string[]; none: boolean } | undefined {
  if (code !== 0 || !stdout.trim()) return undefined;
  try {
    const j = JSON.parse(stdout) as { requests?: unknown; unread?: unknown; none?: unknown } | unknown[];
    // A bare list is an answer too, as parsePairingList reads one.
    if (Array.isArray(j)) return { requests: j, unread: [], none: false };
    if (!j || typeof j !== 'object' || !Array.isArray(j.requests)) return undefined;
    return { requests: j.requests, unread: Array.isArray(j.unread) ? j.unread.map(String) : [], none: j.none === true };
  } catch { return undefined; }
}

export function parsePairingList(stdout: string): PairingRequest[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as any).requests)
      ? (parsed as any).requests
      : [];
  return arr
    .filter((r: any) => r && typeof r.id !== 'undefined' && typeof r.code === 'string')
    // Discord's meta says `tag`/`name` where Telegram's says `username`/`firstName`; the app reads the latter.
    .map((r: any) => ({ id: String(r.id), code: r.code, meta: r.meta && typeof r.meta === 'object' ? { ...r.meta, username: r.meta.username ?? r.meta.tag, firstName: r.meta.firstName ?? r.meta.name } : r.meta }));
}
