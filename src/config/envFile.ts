import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { currentShutdown } from '../util/appShutdown.js';
import { ENV_GROUPS, ENV_SETTINGS, type EnvSetting } from './envCatalog.js';
import { keyedLock } from '../util/queues.js';

/**
 * .env rebuilt from the catalog (Chris, 2026-09-29): every setting listed,
 * in groups, with what it does. A value the owner set stays in force exactly
 * as written; every other setting is a commented line with its default (or a
 * commented example the owner wrote there). Lines Hatchabot doesn't know —
 * DOCKER_HOST, pre-rename AGENTCLAW_* names — are kept, with the comments just
 * above them, under "Other settings".
 *
 * The one rule that matters: the settings in force never change. `syncEnv`
 * refuses to write unless the new file's active values equal the old file's.
 */

const LINE = /^\s*(#\s*)?([A-Z][A-Z0-9_]*)\s*=(.*)$/;

/**
 * The values in force: the LAST uncommented KEY= line per name (systemd and
 * the shell both take the last). A carriage return ends a line, as it does
 * for systemd (its newlines are "\n\r"): split at "\n" alone, every line of
 * a .env saved with Windows line endings ended in a "\r" that `.` never
 * matches, and was passed over, so doctor found no HATCHABOT_SECRET_KEY and
 * the TLS and sign-in checks read nothing (HB-1530).
 */
export function activeValues(text: string): Map<string, string> {
  return assignedIn(text.split(/[\r\n]/));
}

/** The uncommented KEY= lines among `lines`, the last per name. */
function assignedIn(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    const m = LINE.exec(line);
    if (m && !m[1]) out.set(m[2]!, m[3]!);
  }
  return out;
}

/**
 * A value as the service reads it: systemd's EnvironmentFile drops the
 * whitespace around it and one layer of quotes — single-quoted verbatim (with
 * the `'\''` escape setup-host.sh writes), double-quoted with backslash
 * escapes. Anything else, a `# note` after the value included, is part of the
 * value there.
 */
export function envValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/'\\''/g, "'");
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  return v;
}

/**
 * The settings in force whose line goes on with a ` # note` after the value
 * (HB-0634). systemd keeps the note as part of the value (envValue), and so
 * do the service on Linux and restart.sh there, which reads the file as
 * systemd does (HB-1529); a shell drops it, and the Mac's launchd job (and
 * restart.sh on a Mac) reads the file as a shell does. The same line is two settings,
 * so the one reading both have is a file with comments on lines of their
 * own. A shell starts a comment at a `#` after a space or tab that is
 * neither quoted nor escaped: so a `#` with no space before it (`pa#ss`), one
 * inside quotes (`"a #1"`), or after an escaped space (`a\ #b`, `a #b` to
 * both) is part of the value, while `'a' #x 'b'` and `"a" # "b"`, which
 * start and end with a quote, are two quoted words with a comment between
 * (review of HB-0634).
 */
export function inlineComments(text: string): string[] {
  const out: string[] = [];
  for (const [name, raw] of activeValues(text)) if (shellCommentIndex(raw) >= 0) out.push(name);
  return out;
}
/** Where a shell reading `NAME=<raw>` takes a comment from it: a space or tab, unquoted and unescaped, then `#`. */
function shellCommentIndex(raw: string): number {
  let quote: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote === "'") { if (c === "'") quote = undefined; continue; }
    if (c === '\\') { i++; continue; }
    if (quote === '"') { if (c === '"') quote = undefined; continue; }
    if (c === "'" || c === '"') quote = c;
    else if ((c === ' ' || c === '\t') && raw[i + 1] === '#') return i;
  }
  return -1;
}

/** One literal Bash assignment word. A second word, expansion or mixed quoting needs a shell. */
function sourcedValue(raw: string): string | undefined {
  const comment = shellCommentIndex(raw);
  const value = comment < 0 ? raw : raw.slice(0, comment);
  // A backslash quotes the next character, including a final space in the word.
  const literal = /^((?:[a-zA-Z0-9_./:@%+,=#?\[\]-]|\\[^\r\n])*)[ \t]*$/.exec(value);
  if (literal) return literal[1]!.replace(/\\(.)/gs, '$1');
  const word = value.replace(/[ \t]+$/, '');
  // Also accept the '\'' embedded apostrophe written by setup-host.sh.
  if (/^'(?:[^']|'\\'')*'$/.test(word)) return word.slice(1, -1).replace(/'\\''/g, "'");
  if (/^"(?:[^"$`\\]|\\.)*"$/.test(word)) return word.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  return undefined;
}

const SHELL_ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Read launchd settings without evaluating shell code or including its source in an error. */
export function launchdValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const [index, line] of text.split('\n').entries()) {
    if (/^[ \t]*(?:#.*)?$/s.test(line)) continue;
    const assignment = SHELL_ASSIGNMENT.exec(line);
    const value = assignment && sourcedValue(assignment[2]!);
    if (value == null) {
      const setting = assignment?.[1] ?? 'settings';
      throw new Error(`Unresolved ${setting} in .env on line ${index + 1}. Use one literal assignment per line.`);
    }
    values.set(assignment![1]!, value);
  }
  return values;
}

/**
 * The settings the service is given from the file, by the rules of the
 * service manager that starts it: on a Mac the shell its launchd job sources
 * the file with (launchdValues: `export NAME=` sets it, a ` # note` after the
 * value is no part of it, a line that would need the shell throws); elsewhere
 * systemd's EnvironmentFile (activeValues and envValue: a note is part of the
 * value, `export NAME=` sets nothing). Doctor and the CLI's pin read it so
 * (doctor's envMap, installTlsSettings).
 */
export function serviceManagerValues(text: string, platform: NodeJS.Platform = process.platform): Map<string, string> {
  if (platform === 'darwin') return launchdValues(text);
  return new Map(Array.from(activeValues(text), ([name, raw]) => [name, envValue(raw)]));
}

/**
 * The values a shell sourcing the file ends with: plain and exported
 * assignments alike, the last per name. The tidy moves `export` lines under
 * "Other settings", after the plain ones: an `export PORT=1` above a later
 * `PORT=2` would then win (#221), though every line compares equal.
 */
export function sourcedValues(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const assignment = SHELL_ASSIGNMENT.exec(line);
    if (assignment) out.set(assignment[1]!, assignment[2]!);
  }
  return out;
}

interface Parsed {
  active: Map<string, string>;
  /** A commented `# NAME=value` the owner wrote, per name (the last one). */
  commented: Map<string, string>;
  /** The owner's own comments above a known setting (not its generated description). */
  notes: Map<string, string[]>;
  /** Unknown active lines, in order, with the comment lines just above each. */
  others: Array<{ name: string; value: string; notes: string[] }>;
  /** Lines that are no KEY=VALUE at all (`export X=1`, stray text): kept verbatim, never dropped. */
  raw: Array<{ line: string; notes: string[] }>;
}

/** Lines that are neither blank, a comment nor KEY=VALUE: what a rewrite must carry over untouched. */
function rawLines(text: string): string[] {
  return text.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l) && !LINE.test(l));
}

const MARK = '# ~~';  // generated section rules start with this

function parse(text: string, known: Set<string>): Parsed {
  // The lines the tidy writes again, split at "\n" as it keeps them: one with
  // a carriage return stays a line it does not know (rawLines), as written,
  // and its value is not written again in its group, since a shell (the Mac's
  // service) reads that "\r" as part of the value. syncEnvText still checks
  // every value as systemd reads it (activeValues), before and after.
  const active = assignedIn(text.split('\n'));
  const commented = new Map<string, string>();
  const ownNotes = new Map<string, string[]>();
  const others: Parsed['others'] = [];
  const raw: Parsed['raw'] = [];
  const seenOther = new Set<string>();
  let notes: string[] = [];
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m) {
      const name = m[2]!;
      if (known.has(name)) {
        const generated = new Set(helpLines(name));
        const mine = notes.filter((n) => !generated.has(n));
        if (mine.length) ownNotes.set(name, mine);
      }
    }
    if (m && m[1]) { commented.set(m[2]!, m[3]!); notes = []; continue; }
    if (m) {
      const name = m[2]!;
      if (!known.has(name) && !seenOther.has(name)) {
        seenOther.add(name);
        others.push({ name, value: active.get(name)!, notes });
      }
      notes = [];
      continue;
    }
    if (line.trim() !== '' && !/^\s*#/.test(line)) { raw.push({ line, notes }); notes = []; continue; }
    // A plain comment belongs to the line below it — unless it is ours.
    if (/^\s*#/.test(line) && !line.startsWith(MARK) && !line.startsWith('#   ') && !line.startsWith('# Hatchabot settings')) notes.push(line);
    else notes = [];
  }
  return { active, commented, notes: ownNotes, others, raw };
}

const wrap = (text: string, lead: string) => text.match(/.{1,76}(\s|$)/g)!.map((l) => `${lead}${l.trim()}`);
function helpLines(name: string): string[] {
  const set = ENV_SETTINGS.find((x) => x.name === name);
  return set ? wrap(set.help, '# ') : [];
}

function block(set: EnvSetting, p: Parsed): string[] {
  const out = [...wrap(set.help, '# '), ...(p.notes.get(set.name) ?? [])];
  if (p.active.has(set.name)) out.push(`${set.name}=${p.active.get(set.name)}`);
  else {
    const mine = p.commented.get(set.name);
    const shown = mine !== undefined && mine.trim() !== '' && mine.trim() !== (set.default ?? '') ? mine : (set.default ?? '');
    out.push(`# ${set.name}=${shown}`);
  }
  return out;
}

/** The whole file for `existing` (empty for a new install or .env.example). */
export function renderEnv(existing: string, opts: { example?: boolean } = {}): string {
  const known = new Set(ENV_SETTINGS.map((x) => x.name));
  const p = parse(existing, known);
  const out: string[] = [
    '# Hatchabot settings',
    '#   Lines without # are in force. Every other setting is listed with its',
    '#   default: remove the # and change the value to use it, then restart.',
    '#   Hatchabot keeps this file in order when it starts; your values, and',
    '#   anything it does not know (under "Other settings"), are kept as written.',
    '#   KEY=VALUE only: systemd reads it as is (no ~ or $VAR; absolute paths).',
    '#   Comments go on their own line: after a value, systemd keeps one in it.',
    ...(opts.example ? ['#   (This is .env.example: the same file for an empty install.)'] : []),
  ];
  for (const g of ENV_GROUPS) {
    const items = ENV_SETTINGS.filter((x) => x.group === g.id);
    if (!items.length) continue;
    out.push('', `${MARK} ${g.title} ${'~'.repeat(Math.max(3, 70 - g.title.length))}`);
    if (g.intro) out.push(...g.intro.match(/.{1,76}(\s|$)/g)!.map((l) => `#   ${l.trim()}`));
    for (const set of items) out.push('', ...block(set, p));
  }
  if (p.others.length || p.raw.length) {
    out.push('', `${MARK} Other settings (not in Hatchabot's list; kept as written) ~~~~~~~~~~~~~`);
    for (const o of p.others) out.push('', ...o.notes, `${o.name}=${o.value}`);
    for (const r of p.raw) out.push('', ...r.notes, r.line);
  }
  return out.join('\n') + '\n';
}

export type SyncResult =
  | { ok: true; changed: false }
  | { ok: true; changed: true; text: string }
  | { ok: false; error: string };

/**
 * Any assignment a shell sourcing the file runs: plain, `export`, and a
 * lowercase name (`custom_port=8123`), which this file keeps as a line it does
 * not know and moves under "Other settings" (audit, 2026-10-29).
 */
const ASSIGN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
/**
 * The first setting whose value goes on past its line: an opening quote that
 * is not closed on it, or a trailing backslash. systemd (and dotenv) read
 * those as one value across several lines; this file is rewritten line by
 * line, which moves the continuation away under "Other settings" and changes
 * the value while every single line still compares equal (#79).
 */
export function multilineSetting(text: string): { name: string; partWay: boolean; line: number } | undefined {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    // `export NAME="…` too: the tidy keeps it, but the lines inside the value
    // would be read (and moved) as settings of their own (audit, 2026-10-22);
    // and a lowercase name's, kept and moved the same way (audit, 2026-10-29).
    const m = ASSIGN.exec(line);
    if (!m) continue;
    const raw = m[2]!;
    if (/(^|[^\\])(\\\\)*\\$/.test(raw)) return { name: m[1]!, partWay: false, line: index + 1 };
    // The quote state through the whole value, as a shell reads it: a quote
    // opened after a prefix (`pw=prefix"first`) runs on too, and was split
    // from its second line (audit, 2026-10-29). A `#` after a space starts a
    // comment, so a quote in it opens nothing (`NAME=#…` right after the = is
    // the value). Opened part-way (`the family's house`), systemd reads the
    // quote as a plain character on one line; a shell (the macOS launcher)
    // reads on.
    let q = '', at = 0, afterSeparator = false;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i]!;
      if (!q && c === '#' && afterSeparator) break;
      afterSeparator = !q && (c === ' ' || c === '\t');
      if (q === "'") { if (c === "'") q = ''; }
      else if (q === "$'") { if (c === '\\') i++; else if (c === "'") q = ''; }
      else if (q === '"') { if (c === '\\') i++; else if (c === '"') q = ''; }
      else if (c === '\\') i++;
      else if (c === '$' && raw[i + 1] === "'") { q = "$'"; at = i; i++; }
      else if (c === '"' || c === "'") { q = c; at = i; }
    }
    if (q) return { name: m[1]!, partWay: /\S/.test(raw.slice(0, at)), line: index + 1 };
  }
  return undefined;
}

/** The assignments a shell sourcing the file runs, in order. */
function assignments(text: string): string[] {
  return text.split('\n').filter((l) => ASSIGN.test(l)).map((l) => l.trim());
}

/** A second word or command can assign more names than the one before the first '='. */
function extraShellWords(raw: string): boolean {
  const comment = shellCommentIndex(raw);
  const value = comment < 0 ? raw : raw.slice(0, comment);
  const unquoted = value.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, 'x');
  return /[ \t;&|<>]/.test(unquoted.trimEnd());
}
/** Bash expansions can read shell state and change the exit status of sourcing the file. */
function shellExpansion(raw: string): boolean {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (!quote && (c === ' ' || c === '\t') && raw[i + 1] === '#') break;
    // Bash also expands an assignment's tilde prefix after an unquoted colon.
    if (!quote && c === '~' && (i === 0 || raw[i - 1] === ':')) return true;
    if (c === '"' || (!quote && c === "'")) { quote = quote ? '' : c; continue; }
    const next = raw[i + 1];
    if (c === '`' || (c === '$' && next && (/[a-zA-Z0-9_]/.test(next) || '{([@*#$?!-'.includes(next) || (!quote && next === '"')))) return true;
  }
  return false;
}

/**
 * Whether a value uses bash's $'…' quoting: a `$` outside quotes, not
 * escaped, before a `'`. Inside quotes, or escaped, `$'` is two plain
 * characters (`'made-up-secret$'`), and refusing those left a file untidied
 * with the same warning at every start.
 */
function ansiQuoted(v: string): boolean {
  let q = '';
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === '$' && v[i + 1] === "'") return true;
    if (c === "'" || c === '"') q = c;
  }
  return false;
}

/** The new text for a file, refused unless every value in force stays byte-for-byte the same. */
export function syncEnvText(existing: string): SyncResult {
  // Bash's $'…' quoting, where \' does not end the quote, is not read here:
  // taken for plain single quotes, a value of `$'\'\''$CUSTOM_SUFFIX\'` hid
  // the setting it names, and moved above that setting it changed (HB-1054).
  // A file with one is left as it is, unless it is tidy already.
  const ansi = assignments(existing).map((l) => ASSIGN.exec(l)!).find((m) => ansiQuoted(m[2]!));
  if (ansi) return renderEnv(existing) === existing ? { ok: true, changed: false } : { ok: false, error: `${ansi[1]} uses $'…' quoting, which this tidy does not read — left as it was` };
  // The message says which: a quote opened part-way is one line to systemd,
  // and refused only for a shell's reading (audit, 2026-10-29).
  const spans = multilineSetting(existing);
  if (spans?.partWay) return { ok: false, error: `${spans.name} has a quote part-way through its value that is not closed on its line: a shell reading .env (the macOS service) reads on into the next lines, which this tidy cannot keep in order — left as it was` };
  if (spans) return { ok: false, error: `${spans.name} has a value on more than one line, which this tidy cannot keep together — left as it was` };
  const text = renderEnv(existing);
  if (text === existing) return { ok: true, changed: false };
  // Raw lines move after ordinary assignments. A quoted or multi-name export
  // can set a name sourcedValues does not see (HB-1907). Keep the whole file
  // in place unless each such line is a single literal assignment.
  for (const line of rawLines(existing)) {
    const assignment = SHELL_ASSIGNMENT.exec(line.replace(/\r$/, ''));
    if (!assignment || sourcedValue(assignment[2]!) === undefined)
      return { ok: false, error: 'would move a shell line it does not understand — left as it was' };
  }
  const before = activeValues(existing), after = activeValues(text);
  const rawSame = JSON.stringify(rawLines(existing)) === JSON.stringify(rawLines(text));
  const sameMap = (x: Map<string, string>, y: Map<string, string>) => x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
  const sourcedBefore = sourcedValues(existing), sourcedAfter = sourcedValues(text);
  const same = rawSame && sameMap(before, after) && sameMap(sourcedBefore, sourcedAfter);
  const assigned = assignments(existing).map((l) => ASSIGN.exec(l)!);
  const expansion = assigned.find(m => shellExpansion(m[2]!));
  if (expansion) return { ok: false, error: `${expansion[1]} uses shell expansion — left as it was` };
  const reordered = JSON.stringify(assignments(existing)) !== JSON.stringify(assignments(text));
  if (reordered && assigned.some(m => extraShellWords(m[2]!)))
    return { ok: false, error: 'would move a shell line it does not understand — left as it was' };
  if (!same) {
    const diff = [...new Set([...before.keys(), ...after.keys(), ...sourcedBefore.keys(), ...sourcedAfter.keys()])]
      .filter((k) => before.get(k) !== after.get(k) || sourcedBefore.get(k) !== sourcedAfter.get(k));
    return { ok: false, error: `would change ${diff.length ? diff.join(', ') : 'a line it does not understand'} — left as it was` };
  }
  return { ok: true, changed: true, text };
}

const envLocks = keyedLock();

/**
 * The .env this install reads and the app writes its changes to:
 * HATCHABOT_ENV_FILE as the process has it, else .env in the folder the
 * process runs from now; empty is kept as written. HATCHABOT_ENV_FILE is for
 * tests only (HB-1906): the command line, doctor, backups and uninstall read
 * the install folder's .env and never follow it, and a purge refuses while it
 * is set. No install sets it.
 * Never a live value: it is where the settings are kept, not one of them, and
 * every writer of the file (the public switch and its note, machine defaults,
 * the automatic rebuild settings, the start's sync) must name the same one.
 * src/ops/publicIntent.ts hands this one on.
 */
export const envFilePath = (env: NodeJS.ProcessEnv = process.env): string => env.HATCHABOT_ENV_FILE ?? join(process.cwd(), '.env');

/**
 * Run one read-modify-write of the .env at `path` with no other in flight on
 * the same file. Each writer reads the whole file, changes a line and renames
 * a copy over it: two settings saved at once each wrote their own snapshot,
 * so the second rename silently dropped the first change (#160).
 */
export async function withEnvFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const { resolve } = await import('node:path');
  return envLocks.run(resolve(path), fn);
}

/**
 * Write `text` to a staging file of its own beside `path`, then rename it over
 * `path`. With `unchanged`, only while `path` still reads exactly that, looked at
 * once the copy is written: otherwise the copy is removed, `path` left as it is,
 * and false returned. The lock above orders this process's writers; a change by
 * hand or by another process takes no lock, and this look is what keeps it
 * (HB-1753). Only one made in the instant between that look and the rename is lost.
 */
export async function replaceEnvFile(path: string, text: string, mode: number, unchanged?: string): Promise<boolean> {
  const { readFile, writeFile, unlink } = await import('node:fs/promises');
  const { randomUUID } = await import('node:crypto');
  // Never a shared `.env.tmp`: another writer (or another process) staging at
  // the same name could rename our half-written copy, or its own, into place.
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmp, text, { mode, flag: 'wx' });
    if (unchanged !== undefined && await readFile(path, 'utf8').catch(() => undefined) !== unchanged) {
      await unlink(tmp).catch(() => {});
      return false;
    }
    // Keep permission to publish and the atomic replace in the same turn.
    currentShutdown()?.deadlineSignal.throwIfAborted();
    renameSync(tmp, path);
    return true;
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** A tidy that finds the file changed under it starts again from what is there, this many times at most. */
const TIDY_TRIES = 3;

/**
 * Rewrite the .env at `path` in place, keeping its mode (0600), with a dated
 * copy of the old file beside it (the newest 3 kept). Never throws: a file
 * it can't read or write is left alone and the reason returned. A file changed
 * since it was read (by hand, or by another process) is never written over:
 * the tidy starts again from what is there, and after TIDY_TRIES leaves it be.
 */
export function syncEnvFile(path: string, now = new Date()): Promise<{ changed: boolean; error?: string; backup?: string }> {
  return withEnvFileLock(path, () => syncEnvFileNow(path, now));
}

async function syncEnvFileNow(path: string, now: Date): Promise<{ changed: boolean; error?: string; backup?: string }> {
  const { readFile, writeFile, stat, readdir, unlink } = await import('node:fs/promises');
  const { dirname, basename, join } = await import('node:path');
  for (let tries = 1; ; tries++) {
    let existing: string;
    try { existing = await readFile(path, 'utf8'); } catch (err) { return { changed: false, error: `can't read ${path}: ${(err as Error).message}` }; }
    const r = syncEnvText(existing);
    if (!r.ok) return { changed: false, error: r.error };
    if (!r.changed) return { changed: false };
    try {
      const mode = (await stat(path)).mode & 0o777;
      const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      // Written with `wx`: a copy already at the stamp (another process's tidy in the same second)
      // is never taken over, and this try removes only a copy it wrote itself.
      let backup = '';
      for (let n = 0; !backup; n++) {
        const name = n === 0 ? `${path}.bak-${stamp}` : `${path}.bak-${stamp}-${process.pid}${n === 1 ? '' : `-${n}`}`;
        try { await writeFile(name, existing, { mode: 0o600, flag: 'wx' }); backup = name; }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 20) throw err; }
      }
      let replaced = false;
      try { replaced = await replaceEnvFile(path, r.text, mode, existing); }
      finally { if (!replaced) await unlink(backup); }
      if (!replaced) {
        if (tries < TIDY_TRIES) continue;
        return { changed: false, error: `${path} kept changing while it was being put in order: left as it is` };
      }
      // Keep the newest three copies: they hold secrets, so not forever.
      const dir = dirname(path), base = basename(path);
      const olds = (await readdir(dir)).filter((f) => f.startsWith(`${base}.bak-`)).sort();
      for (const f of olds.slice(0, Math.max(0, olds.length - 3))) await unlink(join(dir, f)).catch(() => {});
      return { changed: true, backup };
    } catch (err) {
      return { changed: false, error: `can't write ${path}: ${(err as Error).message}` };
    }
  }
}
