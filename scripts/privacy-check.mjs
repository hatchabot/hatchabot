#!/usr/bin/env node
/**
 * The privacy check: nothing that leaves this machine for the public repo may
 * name this household's private values — its agents' names and slugs, its
 * people's names, ids and emails, its bots, its machines and tailnet, the
 * secrets in its .env. A pattern scanner cannot know those ("Budget Tracker"
 * is just words); this reads them from the live install each time it runs,
 * keeps them in memory only, and prints a hit masked
 * ("[agent name] 'Bu…(14)' CHANGELOG.md:812"). The script itself holds
 * nothing private. Written after the 2026-10-09 review found real agent names
 * in docs, tests and release notes, and the pre-1.0 history on GitHub through
 * 212 v0.* tags pushed with `--tags` (docs/releasing.md).
 *
 *   node scripts/privacy-check.mjs --install-hook     # this clone's pre-push hook (once)
 *   node scripts/privacy-check.mjs --check-hook       # does this clone's pre-push run it?
 *   node scripts/privacy-check.mjs --pre-push <remote> <url>   # the hook: stdin is git's pre-push lines
 *   node scripts/privacy-check.mjs --text <file>...   # e.g. release notes, before `gh release create`
 *   node scripts/privacy-check.mjs --public [--check-hook]   # everything GitHub serves (the `privacy` live test)
 *   node scripts/privacy-check.mjs --sync-ci [--repo owner/name]   # GitHub's keyed fingerprints (scripts/privacy-ci.mjs)
 *   node scripts/privacy-check.mjs --export-digests [--out <file>] # the same fingerprints, to a file or a pipe
 *   node scripts/privacy-check.mjs --export-values | …   # the values themselves, for the publish kit's provider (scripts/private-values)
 *
 * Options: --db <hatchabot.sqlite>, --env <file> (repeatable), --no-machine
 * (skip this machine's host, tailnet and IP values; for tests), --repo
 * <owner/name> (the GitHub repository, when origin's URL does not say),
 * --accepted-history <commit> (the accepted base; for tests).
 * Generic words that happen to be agent names ("Test", "Laptop runner") are
 * in scripts/privacy-ignore.txt. The owner's own author identities, already
 * public on every commit, are in scripts/privacy-identity.txt: not findings as
 * author, committer or in a Co-authored-by trailer (a squash merge adds one).
 *
 * GitHub cannot read these values, so CI checks keyed fingerprints of them
 * instead (2026-10-10): --sync-ci sends HMAC-SHA256(key, the value's words)
 * of each, with the key, as the PRIVACY_FINGERPRINTS secret, and
 * scripts/privacy-ci.mjs looks up the words of every pull request and push.
 * The key is made once and kept in ~/.config/hatchabot/privacy-ci.key (0600).
 * Beside it, ~/.config/hatchabot/privacy-machines.json (0600) keeps the
 * machine and tailnet names `tailscale status` has listed before, so a peer
 * that has left the tailnet is still checked, as the publisher's values still
 * hold it (HB-0504; tailnetValues).
 *
 * Exit 0: clean (of what it says it checked); 1: found something; 2: usage;
 * 3: incomplete — something it needed could not be read (the database, an
 * env file, GitHub's release notes or issues), so it cannot say "clean". It
 * used to say clean, or SKIP with exit 0, in those cases (audit issue #41,
 * 2026-10-09). Every result says what is not covered (pictures and
 * compressed data: no OCR, no unpacking; the text inside binary files is
 * read since 2026-10-10) and, for --public, how many accepted historical commits it
 * did not check (#40). The hook lets a push through, with a warning, on a
 * machine with no install at all: the `privacy` live test covers what it
 * cannot see; an install it can only partly read blocks the push.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as FS, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync, chmodSync } from 'node:fs';
import { homedir, hostname, networkInterfaces, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { IDENTITY_FILE, SECRET_NAME, allowedIdentities, buildFingerprints, decodedViews, publishedIdentities, textInside, withoutAllowedLines, withoutOwnTrailers } from './privacy-ci.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const opts = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const has = (name) => args.includes(name);

export const CLEAN = 0, FOUND = 1, USAGE = 2, INCOMPLETE = 3;
/** Never read, in any mode: said with every result, so "clean" is never unrestricted. */
export const NOT_COVERED = 'pictures and compressed data inside binary files (no OCR, no unpacking); encodings other than percent, HTML and base64 (runs of 8 characters or more), or one inside another';

// ---- what is private --------------------------------------------------------
/** "KEY=value" lines of an env file. */
function envOf(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}
const DEFAULT_ENVS = [join(homedir(), 'hatchabot-prod', '.env'), join(homedir(), 'hatchabot', '.env'), join(homedir(), '.config', 'hatchabot', 'env')];
function defaultDb(envFiles) {
  if (process.env.HATCHABOT_DB) return process.env.HATCHABOT_DB;
  for (const f of envFiles) { const e = envOf(f); if (e.HATCHABOT_DB) return e.HATCHABOT_DB.replace(/^~(?=\/)/, homedir()); }
  return [join(homedir(), 'hatchabot-data', 'hatchabot.sqlite'), join(homedir(), 'hatchabot', 'data', 'hatchabot.sqlite')].find(existsSync);
}

/** Tables every install has: one that cannot be read leaves the check incomplete. */
const REQUIRED_TABLES = ['agents', 'accounts'];

/**
 * The machine and tailnet names this check has seen in `tailscale status`
 * before, kept beside the CI key (0600, never in a repo, never printed). The
 * publisher gates with the names of its last `kit values sync`, and a peer
 * gone from the tailnet since was still one of them: the local check passed
 * four lines naming it that the publisher's gate stopped, an hour after the
 * tag (HB-0504). Named in notes by this short form only.
 */
export const seenMachinesFile = () => join(homedir(), '.config', 'hatchabot', 'privacy-machines.json');
const SEEN_SHOWN = '~/.config/hatchabot/privacy-machines.json';
/** What each kind of remembered name is added as. */
const SEEN_KINDS = { machine: { min: 5 }, tailnet: { min: 6 } };

/** Past this many names the record is said to be large: each is a fingerprint in the 48 KB GitHub and publisher secrets. */
export const SEEN_WARN = 200;
const MOVE_ASIDE = `move it aside (mv ${SEEN_SHOWN} ${SEEN_SHOWN}.bad) and run the check again: it starts a new record from the peers tailscale lists`;

/** A trouble said in a note or a gap: why, and the command that fixes it when there is one. */
const told = (t) => `${t.why}${t.fix ? `; to fix it, run: ${t.fix}` : ''}`;

/**
 * A file this check keeps, the record as it writes it (or the CI key, ciKey;
 * `shown` is its name in what is said), opened without following a link at
 * its name or waiting for a writer of a FIFO there, and taken only as a
 * regular file of this account's that no other account may read or write, as
 * fstat finds what was opened. { text }: read whole; { missing }: none there;
 * { bad, fix, link }: something else is there, with the command that fixes it
 * (no fix: move it aside), and `link` when that is a link; { code }: it could
 * not be opened. A FIFO there held a pre-push check for good, and a record
 * others could read stayed so until a new machine made a save (HB-2028).
 *
 * `tighten` (the key: main made it 0600 on every read): one others may read
 * is made 0600 on the descriptor opened, which fstat has just shown is a
 * regular file of this account's, so nothing is followed or swapped in
 * between; { text, was: its mode before }. Where that fails or the bits stay
 * (a file system that keeps no modes): { bad, stuck }.
 */
function openRecord(file, { shown = SEEN_SHOWN, tighten = false } = {}) {
  let fd;
  try { fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch (e) {
    if (e?.code === 'ENOENT') return { missing: true };
    // A link at the name: ELOOP on Linux and macOS, EMLINK on FreeBSD.
    if (e?.code === 'ELOOP' || e?.code === 'EMLINK') return { bad: 'is a link, which this check does not follow', link: true };
    return { code: e?.code ?? 'error' };
  }
  try {
    const st = fstatSync(fd), uid = process.getuid?.();
    if (!st.isFile()) return { bad: 'is not a regular file' };
    const mode = `mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}`;
    if (uid !== undefined && st.uid !== uid) return { bad: `is another account's (uid ${st.uid}, ${mode})`, fix: `sudo chown "$(id -un)" ${shown} && chmod 600 ${shown}` };
    if (st.mode & 0o077) {
      const bad = `can be read or written by others (${mode})`;
      if (!tighten) return { bad, fix: `chmod 600 ${shown}` };
      let code;
      try { fchmodSync(fd, 0o600); } catch (e) { code = e?.code ?? 'error'; }
      if (code || fstatSync(fd).mode & 0o077) return { bad: `${bad}, and could not be made 0600 (${code ?? 'its mode stayed: a file system that keeps no modes'})`, stuck: true };
      return { text: readFileSync(fd, 'utf8'), was: (st.mode & 0o777).toString(8).padStart(4, '0') };
    }
    return { text: readFileSync(fd, 'utf8') };
  } catch (e) {
    return { code: e?.code ?? 'error' };
  } finally { closeSync(fd); }
}

/**
 * A record's names, or null when it is not the shape this check writes: the
 * lists `machine` and `tailnet`, both there and nothing else, each of names.
 * One of another shape was read as empty or partial ({"machine": "<a name>"}
 * gave no machines), so a machine was lost and the scan could come out clean
 * (HB-2028).
 */
function recordNames(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j) || Object.keys(j).sort().join() !== 'machine,tailnet') return null;
  const names = (list) => Array.isArray(list) && list.every((s) => typeof s === 'string');
  return names(j.machine) && names(j.tailnet) ? { machine: j.machine, tailnet: j.tailnet } : null;
}

/**
 * The names seen before: { machine: [...], tailnet: [...] }. No record yet is
 * said in `notes` (a first run). One that is there and cannot be read (or is
 * a link, not a regular file, another account's, open to others, or of
 * another shape: openRecord, recordNames) is a gap: the check is incomplete
 * (exit 3) until it is fixed or moved aside, and it is never replaced here,
 * so the names in it are not lost in silence. null then.
 */
function readSeen(file, notes, gaps) {
  const record = `the record of machine names seen before, ${SEEN_SHOWN},`;
  const r = openRecord(file);
  if (r.missing) {
    notes.push(`machine names seen before (no record yet in ${SEEN_SHOWN}: only the peers tailscale lists now)`);
    return { machine: [], tailnet: [] };
  }
  if (r.code) {
    const t = folderTrouble(file, { reading: true });
    gaps.push(`${record} could not be read (${r.code}): ${t ? told(t) : MOVE_ASIDE}`);
    return null;
  }
  if (r.bad) {
    gaps.push(`${record} ${r.bad}${r.fix ? `; to fix it, run: ${r.fix}` : `: ${MOVE_ASIDE}`}`);
    return null;
  }
  const names = recordNames(r.text);
  if (!names) gaps.push(`${record} is not the JSON this check writes: ${MOVE_ASIDE}`);
  return names;
}

/**
 * Where a Git repository's .git is, in `folder` or above it (from the first
 * folder of the way that is there, as the system finds it): '~', '~/.config',
 * … or a folder above or outside the home folder, never by its path.
 * undefined: none. Looked for as git looks: a .git is a folder with HEAD and
 * objects/ in it, or a file that says where its repository is (`gitdir:`, a
 * linked worktree's or a submodule's), not an empty folder named .git; and
 * the walk stops before a folder in GIT_CEILING_DIRECTORIES and at another
 * file system (unless GIT_DISCOVERY_ACROSS_FILESYSTEM), where git stops.
 */
function gitAbove(folder, home) {
  const there = (p) => { try { lstatSync(p); return true; } catch { return false; } };
  const repo = (x) => {
    const g = join(x, '.git');
    try {
      const st = statSync(g);
      if (st.isDirectory()) return statSync(join(g, 'HEAD')).isFile() && statSync(join(g, 'objects')).isDirectory();
      return st.isFile() && readFileSync(g, 'utf8').startsWith('gitdir:');
    } catch { return false; }
  };
  let d = folder;
  while (!there(d)) { const up = dirname(d); if (up === d) return undefined; d = up; }
  let real, realHome;
  try { real = realpathSync(d); } catch { return undefined; }
  try { realHome = realpathSync(home); } catch { realHome = resolve(home); }
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? '').split(':').filter((c) => c.startsWith('/'))
    .map((c) => { try { return realpathSync(c); } catch { return resolve(c); } });
  const across = /^(1|true|yes|on)$/i.test(process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? '');
  let dev;
  for (let x = real; ; x = dirname(x)) {
    if (x !== real && ceilings.includes(x)) return undefined;
    let st;
    try { st = statSync(x); } catch { return undefined; }
    if (dev !== undefined && st.dev !== dev && !across) return undefined;
    dev ??= st.dev;
    if (repo(x)) {
      if (x === realHome) return '~';
      if (x.startsWith(realHome + sep)) return `~/${x.slice(realHome.length + 1)}`;
      return realHome.startsWith(x + sep) ? 'a folder above the home folder' : 'a folder outside the home folder';
    }
    if (dirname(x) === x) return undefined;
  }
}

/**
 * Why ~/.config/hatchabot, or ~/.config above it, keeps the record (or the CI
 * key beside it: `what`) from being read or saved, and the command that lets
 * it be: { why, fix }, or undefined when neither folder is why. Before, a run
 * said only that the folder was writable by others, or told to move aside a
 * record it could not even reach, and the same words came back every run
 * (HB-0528). Named from ~ as SEEN_SHOWN is, a uid for another account: no
 * private path or name.
 *
 * For a save (not `reading`), neither folder may be a link and none may be in
 * a Git working tree (HB-2028): chmod 700 went through a link to a shared
 * folder, and one that led into a checkout got the machine list written
 * there (and the CI key, HB-2034). Some of these have no command to give (fix
 * undefined). `before`: only what must hold before anything is made or
 * changed, not what the folder's chmod 700 then sees to.
 */
function folderTrouble(file, { chmodCode, reading = false, before = false, what = 'the record' } = {}) {
  const folder = dirname(file), parent = dirname(folder), home = dirname(parent);
  const F = dirname(SEEN_SHOWN), P = dirname(F);
  const uid = process.getuid?.();
  const mode = (st) => `mode ${(st.mode & 0o777).toString(8).padStart(4, '0')}`;
  const foreign = (st) => uid !== undefined && st.uid !== uid;
  const can = (p, m) => { try { accessSync(p, m); return true; } catch { return false; } };
  // Where a link leads, without its path: a folder's names in it can be a family's (~/Dropbox/<name>/…).
  const leadsTo = (link) => {
    try {
      const real = realpathSync(link), at = realpathSync(home), st = statSync(real);
      const place = real.startsWith(at + sep) ? 'elsewhere in the home folder' : 'outside the home folder';
      return !st.isDirectory() ? `something ${place} that is not a folder`
        : `a folder ${place}${foreign(st) ? `, another account's (uid ${st.uid}, ${mode(st)})` : st.mode & 0o022 ? `, which others may write to (${mode(st)})` : ''}`;
    } catch { return 'something that cannot be reached'; }
  };
  const inGit = () => {
    const at = reading ? undefined : gitAbove(folder, home);
    return at && { why: `${F} is inside a Git working tree (a .git in ${at}), where ${what} could be committed: it is saved only outside one` };
  };
  if (!reading) {
    let pl;
    try { pl = lstatSync(parent); } catch { /* made by the save */ }
    if (pl?.isSymbolicLink()) return { why: `${P} is a link to ${leadsTo(parent)}: ${what} is saved only in folders that are not links` };
  }
  let pst;
  try { pst = statSync(parent); } catch { return inGit() || undefined; }
  const parentFix = `${foreign(pst) ? `sudo chown "$(id -un)" ${P} && ` : ''}chmod u+rwx ${P}`;
  const parentIs = foreign(pst) ? `another account's, uid ${pst.uid}, ${mode(pst)}` : mode(pst);
  if (pst.isDirectory() && !can(parent, FS.X_OK)) return { why: `${P} cannot be searched by this account (${parentIs})`, fix: parentFix };
  // Whoever owns it could put a folder of their own in place of ~/.config/hatchabot between the check and the write.
  if (!reading && foreign(pst)) return { why: `${P} is another account's (uid ${pst.uid}, ${mode(pst)})`, fix: `sudo chown "$(id -un)" ${P}` };
  let lst;
  try { lst = lstatSync(folder); } catch (e) {
    if (e?.code === 'ENOENT' && pst.isDirectory() && !can(parent, FS.W_OK)) return { why: `${P} cannot be written by this account (${parentIs}), so ${F} cannot be made`, fix: parentFix };
    return e?.code === 'ENOENT' ? inGit() || undefined : undefined;
  }
  // A folder of its own, with what the shared one held (the CLI's settings, the channel it follows).
  // cp -p gives the copy the old folder's mode too: the chmod comes after it.
  const own = `mv ${F} ${F}.old && mkdir -m 700 ${F} && cp -pR ${F}.old/. ${F}/ && chmod 700 ${F}`;
  if (lst.isSymbolicLink()) return { why: `${F} is a link to ${leadsTo(folder)}`, fix: own };
  if (!lst.isDirectory()) return { why: `${F} is not a folder`, fix: `mv ${F} ${F}.bad` };
  if (foreign(lst)) return { why: `${F} is another account's (uid ${lst.uid}, ${mode(lst)})`, fix: `sudo chown -R "$(id -un)" ${F} && chmod 700 ${F}` };
  const git = inGit();
  if (git) return git;
  if (before) return undefined;
  if (!can(folder, FS.R_OK | FS.W_OK | FS.X_OK)) return { why: `${F} cannot be read and written by this account (${mode(lst)})`, fix: `chmod 700 ${F}` };
  // Others' write leaves the record readable: a read is refused for another reason (the file's own).
  if (!reading && lst.mode & 0o022) return { why: `${F} can be written by others (${mode(lst)})${chmodCode ? `, and chmod 700 was refused (${chmodCode})` : ''}`, fix: own };
  return undefined;
}

/**
 * How long a save waits for another run's hold on the record, and the age
 * past which a hold is taken as left by a run that was killed: a run holds it
 * only for the milliseconds of a read and a rename.
 */
const LOCK_WAIT_MS = 2_000, LOCK_STALE_MS = 30_000;
const LOCK_SHOWN = `${SEEN_SHOWN}.lock`;

/**
 * What a lock holds, read without following a link at its name or waiting on
 * a FIFO there: its text, '' for something it cannot read as a file, or
 * undefined when none is there.
 */
function readLock(path) {
  let fd;
  try { fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch (e) { return e?.code === 'ENOENT' ? undefined : ''; }
  try { return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : ''; } catch { return ''; } finally { closeSync(fd); }
}

/**
 * The record's lock, `<record>.lock`, made with O_EXCL (a link planted at its
 * name is refused, never written through) and holding this run's token: its
 * pid, host, its own time and a nonce. One run at a time reads the record
 * again and saves it, and a run lets go of a lock only while it holds its
 * token. A lock is stale when its run is gone (this host, and no such
 * process) or its written time is more than LOCK_STALE_MS from this clock (a
 * run that hung, or a pid used again; its file's time only when it holds no
 * token). A stale one is taken over by moving it to a name of this run's own
 * and checking it is still the one judged stale, so of two runs that judged
 * it so only one can take it; one that is not (another run's, made meanwhile)
 * is put back. A run waits LOCK_WAIT_MS for a live one, then gives up:
 * { held: its age in seconds }. { release } once held; { code }: it could not
 * be made.
 */
function lockRecord(file) {
  const lock = `${file}.lock`, until = Date.now() + LOCK_WAIT_MS, host = hostname();
  const token = `${process.pid} ${host} ${Date.now()} ${randomBytes(6).toString('hex')}\n`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const takeOver = (text, st) => {
    const aside = `${lock}.${process.pid}.${randomBytes(4).toString('hex')}`;
    try { renameSync(lock, aside); } catch { return false; }
    let moved;
    try { moved = lstatSync(aside); } catch { return false; }
    if (moved.ino === st.ino && moved.mtimeMs === st.mtimeMs && readLock(aside) === text) { try { unlinkSync(aside); } catch { /* gone */ } return true; }
    // Another run's, made since it was judged stale: back where it was, unless one was made there meanwhile.
    try { linkSync(aside, lock); } catch (e) { if (e?.code !== 'EEXIST') try { renameSync(aside, lock); } catch { /* lost */ } }
    try { unlinkSync(aside); } catch { /* moved back */ }
    return false;
  };
  let age = 0;
  for (;;) {
    let fd;
    try { fd = openSync(lock, 'wx', 0o600); } catch (e) {
      if (e?.code !== 'EEXIST') return { code: e?.code ?? 'error' };
    }
    if (fd !== undefined) {
      try { writeSync(fd, token); } catch (e) {
        closeSync(fd);
        try { unlinkSync(lock); } catch { /* gone */ }
        return { code: e?.code ?? 'error' };
      }
      closeSync(fd);
      return { release: () => { if (readLock(lock) === token) try { unlinkSync(lock); } catch { /* gone */ } } };
    }
    let st;
    try { st = lstatSync(lock); } catch { st = undefined; }
    if (st) {
      const text = readLock(lock) ?? '';
      const [pid, from, at] = text.trim().split(' ');
      const written = Number(at) > 0 ? Number(at) : st.mtimeMs;
      age = Date.now() - written;
      let gone = false;
      if (from === host && Number(pid) > 0) try { process.kill(Number(pid), 0); } catch (e) { gone = e?.code === 'ESRCH'; }
      if ((gone || Math.abs(age) > LOCK_STALE_MS) && takeOver(text, st)) continue;
    }
    if (Date.now() >= until) return { held: Math.max(0, Math.round(age / 1000)) };
    if (st) Atomics.wait(pause, 0, 0, 25);
  }
}

/**
 * The folder a file of this check's is saved in (the record, the CI key:
 * `what`, as folderTrouble says it), made ready for it. Before anything is
 * made or changed, it and the folder above are checked (folderTrouble,
 * `before`): no link, no Git working tree, a folder of this account's. It is
 * then made, and made the owner's alone (a folder others may write to could
 * swap the file under it; nothing is written then). undefined once ready;
 * else { trouble, why }: folderTrouble's, or `why` when it names none.
 */
function readyFolder(file, what) {
  let chmodCode;
  const unready = (why) => ({ trouble: folderTrouble(file, { chmodCode, what }), why });
  const first = folderTrouble(file, { before: true, what });
  if (first) return { trouble: first };
  const folder = dirname(file);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const st = lstatSync(folder);
    if (st.isSymbolicLink() || !st.isDirectory()) return unready(`${dirname(SEEN_SHOWN)} changed while it was made`);
    if ((st.mode & 0o777) !== 0o700) try { chmodSync(folder, 0o700); } catch (e) { chmodCode = e?.code ?? 'error'; /* checked below */ }
    if (lstatSync(folder).mode & 0o022) return unready(`its folder ${dirname(SEEN_SHOWN)} is writable by others and could not be made the owner's alone`);
  } catch (e) { return unready(e?.code ?? 'error'); }
  return undefined;
}

/**
 * The names this run adds (`seen`), saved into the record, in a folder made
 * ready for it (readyFolder). Under the record's lock it is read again, as
 * openRecord takes it, and the names added to what it holds then: two runs
 * that saw different machines both report success, and the last rename
 * dropped the other's (HB-2028). One it cannot read then is left as it is. A
 * fresh temp file is opened with O_EXCL so a link planted at its name is
 * refused, renamed over the record, and removed again if anything fails. What
 * kept it from being saved is said in `notes`.
 */
export function writeSeen(file, seen, notes) {
  const say = (t, why) => notes.push(`machine names seen before (${SEEN_SHOWN} not saved: ${t ? told(t) : why}; this run checked them all)`);
  const unsaved = (why) => say(folderTrouble(file), why);
  const unready = readyFolder(file);
  if (unready) { say(unready.trouble, unready.why); return; }
  const lock = lockRecord(file);
  if (lock.code) { unsaved(`its lock ${LOCK_SHOWN} could not be made (${lock.code})`); return; }
  if (!lock.release) {
    say(undefined, `another run of the check is saving it (its lock ${LOCK_SHOWN} is ${lock.held} s old; one whose run has ended is taken over at once, any over ${LOCK_STALE_MS / 1000} s old too, or remove it: rm ${LOCK_SHOWN})`);
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  let made = false;
  try {
    const now = openRecord(file);
    const held = now.missing ? { machine: [], tailnet: [] } : now.text === undefined ? null : recordNames(now.text);
    if (!held) {
      unsaved(`the record ${now.bad ?? (now.code ? `could not be read again (${now.code})` : 'is not the JSON this check writes')}, and is left as it is`);
      return;
    }
    // By name, not count: a name twice in a record edited by hand hid a new one.
    const has = { machine: new Set(held.machine), tailnet: new Set(held.tailnet) };
    if (seen.machine.every((n) => has.machine.has(n)) && seen.tailnet.every((n) => has.tailnet.has(n))) return; // saved already, by another run
    const merged = { machine: [...new Set([...held.machine, ...seen.machine])], tailnet: [...new Set([...held.tailnet, ...seen.tailnet])] };
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(merged, null, 1) + '\n', { mode: 0o600, flag: 'wx' });
    made = true;
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    made = false;
  } catch (e) {
    unsaved(e?.code ?? 'error');
  } finally {
    if (made) try { rmSync(tmp, { force: true }); } catch { /* gone */ }
    lock.release();
  }
}

/**
 * This machine's tailnet names and addresses: the peers `tailscale status`
 * lists now, and every machine and tailnet name it listed before (`seenFile`).
 * With `remember`, what it lists now is added to the record; --export-values
 * reads the record and never writes it (the publish kit's provider writes
 * nothing to disk, publish-kit SPEC.md section 6). No tailscale command, or one
 * that fails, is said in `notes` (not covered); a record that cannot be read
 * goes in `gaps` (incomplete), and is left as it is.
 */
export function tailnetValues(add, notes, cmd = 'tailscale', seenFile = seenMachinesFile(), { gaps = [], remember = true } = {}) {
  const seen = readSeen(seenFile, notes, gaps);
  if (seen) for (const [kind, names] of Object.entries(seen)) for (const s of names) add(s, kind, SEEN_KINDS[kind]);
  const now = { machine: [], tailnet: [] };
  const ts = spawnSync(cmd, ['status', '--json'], { encoding: 'utf8', timeout: 10_000 });
  if (ts.error) notes.push('tailnet names (no tailscale command here)');
  else if (ts.status !== 0) notes.push('tailnet names (tailscale status failed)');
  else {
    try {
      const j = JSON.parse(ts.stdout);
      if (j.MagicDNSSuffix) { add(j.MagicDNSSuffix, 'tailnet', SEEN_KINDS.tailnet); if (String(j.MagicDNSSuffix).trim()) now.tailnet.push(String(j.MagicDNSSuffix).trim()); }
      for (const p of [j.Self || {}, ...Object.values(j.Peer || {})]) {
        const dns = (p.DNSName || '').replace(/\.$/, '');
        add(p.HostName, 'machine', { min: 5 });
        add(dns, 'machine', { min: 8 });
        for (const s of [p.HostName, dns]) if (typeof s === 'string' && s.trim()) now.machine.push(s.trim());
        for (const ip of p.TailscaleIPs || []) if (ip.includes('.')) add(ip, 'ip', { min: 7 });
      }
    } catch { notes.push('tailnet names (tailscale status unreadable)'); }
  }
  if (!seen) return;
  const merged = { machine: [...new Set([...seen.machine, ...now.machine])], tailnet: [...new Set([...seen.tailnet, ...now.tailnet])] };
  const size = merged.machine.length + merged.tailnet.length;
  if (size > SEEN_WARN) notes.push(`machine names seen before: ${SEEN_SHOWN} holds ${size} names, each a fingerprint in the 48 KB secrets; forget the machines that are gone for good (docs/releasing.md, "The privacy check")`);
  // What tailscale lists now, added to the record as it is when saved (writeSeen), when a name is
  // new to it: by name, not count, as a name twice in a record edited by hand hid a new one.
  const known = { machine: new Set(seen.machine), tailnet: new Set(seen.tailnet) };
  const fresh = now.machine.some((n) => !known.machine.has(n)) || now.tailnet.some((n) => !known.tailnet.has(n));
  if (remember && fresh) writeSeen(seenFile, now, notes);
}

/**
 * value → { cat, secret }. Names keep their case: a real name is matched as
 * written ("Condo B" is not "condo board"); slugs, emails and machine names
 * match in any case. What it needed and could not read goes in `gaps` (the
 * result is then incomplete); what it chose not to read, in `notes`.
 */
export function privateValues({ db, envFiles, machine = true, remember = true, gaps = [], notes = [] }) {
  const v = new Map();
  const add = (value, cat, { secret = false, min = 4 } = {}) => {
    if (value === null || value === undefined) return;
    const s = String(value).trim();
    if (s.length < min || /^\d{1,5}$/.test(s)) return;
    if (!v.has(s)) v.set(s, { cat, secret });
  };
  if (db && existsSync(db)) {
    let d;
    try {
      const Database = createRequire(join(ROOT, 'package.json'))('better-sqlite3');
      d = new Database(db, { readonly: true, fileMustExist: true });
    } catch (e) { gaps.push(`the database ${db} could not be opened (${String(e?.message ?? e).split('\n')[0]})`); }
    if (d) {
      // A required table that cannot be read used to give [] in silence, and
      // the check then said clean on the env file's values alone (#41).
      const rows = (sql) => {
        try { return d.prepare(sql).all(); } catch {
          const table = /\bfrom (\w+)/.exec(sql)?.[1];
          if (REQUIRED_TABLES.includes(table)) gaps.push(`the database ${db} has no readable ${table} table`);
          return [];
        }
      };
      for (const r of rows('select name, slug from agents')) { add(r.name, 'agent name'); add(r.slug, 'agent slug', { min: 5 }); }
      for (const r of rows('select agent_name, from_email, to_email from agent_shares')) { add(r.agent_name, 'agent name'); add(r.from_email, 'email'); add(r.to_email, 'email'); }
      for (const r of rows('select email, telegram_user_id from accounts')) { add(r.email, 'email'); add(r.telegram_user_id, 'person id', { min: 6 }); }
      // A Google account taken off is still somebody's.
      for (const t of ['connections', 'connection_removals', 'connection_removed', 'connection_cleanups']) for (const r of rows(`select email from ${t}`)) add(r.email, 'email');
      for (const r of rows('select username, display_name from local_accounts')) { add(r.username, 'person name', { min: 4 }); add(r.display_name, 'person name'); }
      for (const r of rows('select channel_user_id, display_name from memberships')) { add(r.channel_user_id, 'person id', { min: 6 }); add(r.display_name, 'person name'); }
      for (const r of rows('select channel_user_id from member_identities')) add(r.channel_user_id, 'person id', { min: 6 });
      for (const r of rows('select expect_handle from invites')) add(r.expect_handle, 'person name', { min: 4 });
      for (const r of rows('select expect from pairing_windows')) add(r.expect, 'person name', { min: 4 });
      // People no seat or account names any more: a Telegram id unlinked, a sender whose removal is still under way, those a bot in the pool
      // talked with in its earlier lives (HB-2122's review).
      for (const r of rows('select channel_user_id from telegram_unlinks')) add(r.channel_user_id, 'person id', { min: 6 });
      for (const r of rows('select sender_id from member_access_intents')) add(r.sender_id, 'person id', { min: 6 });
      for (const [t, c] of [['telegram_pool', 'prior_chat_ids'], ['telegram_pool', 'farewell_told'], ['discord_bots', 'prior_chat_ids'], ['pairing_windows', 'exclude_ids']]) {
        for (const r of rows(`select ${c} as kept from ${t}`)) {
          // A list of ids, or what they are kept for with the list in it ({ agent, reason, ids }).
          let kept; try { kept = JSON.parse(r.kept || '[]'); } catch { continue; }
          const ids = Array.isArray(kept) ? kept : kept?.ids;
          if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' || typeof id === 'number') add(id, 'person id', { min: 6 });
        }
      }
      for (const r of rows('select username, desired_name from telegram_pool')) { add(r.username, 'bot', { min: 5 }); add(r.desired_name, 'bot', { min: 6 }); }
      for (const r of rows('select bot_user_id, bot_name from discord_bots')) { add(r.bot_user_id, 'bot', { min: 8 }); add(r.bot_name, 'bot', { min: 6 }); }
      // A bot given to an agent by its token is in no pool, only on the agent's
      // channel, so its name passed every gate (HB-2122). Telegram's is the
      // channel's account; Slack's and Discord's is in its settings.
      for (const r of rows('select * from channels')) {
        add(r.account_id, 'bot', { min: 5 });
        try { const st = JSON.parse(r.settings || '{}'); add(st.botName, 'bot', { min: 6 }); add(st.botUserId, 'bot', { min: 8 }); } catch { /* settings that do not parse name nothing */ }
      }
      for (const r of rows('select bot_username from mgmt_heartbeat')) add(r.bot_username, 'bot', { min: 5 });
      for (const r of rows('select name, settings from hosts')) {
        add(r.name, 'machine', { min: 5 });
        try { for (const s of Object.values(JSON.parse(r.settings || '{}'))) if (typeof s === 'string' && /ssh:\/\/|tcp:\/\/|\.ts\.net|\d+\.\d+\.\d+\.\d+/.test(s)) add(s.replace(/^\w+:\/\//, '').replace(/^[^@]*@/, '').replace(/[:/].*$/, ''), 'machine', { min: 6 }); } catch { /* not JSON */ }
      }
      for (const r of rows('select name from peers')) add(r.name, 'machine', { min: 5 });
      for (const r of rows('select rp_id from second_factors')) add(r.rp_id, 'machine', { min: 6 });
      // The machine in another Hatchabot's address, or a model server's: its tailnet name, its IP, its name on the home network. Not this
      // machine by a name every install has, nor a public service.
      for (const [t, c] of [['peers', 'url'], ['ai_profiles', 'base_url']]) {
        for (const r of rows(`select ${c} as url from ${t}`)) {
          let h; try { h = new URL(r.url).hostname; } catch { continue; }
          if (/^(127\.|0\.0\.0\.0$|172\.17\.0\.1$|host\.docker\.internal$)/.test(h)) continue;
          if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || /\.(ts\.net|local|lan|home|internal|home\.arpa)$/.test(h)) add(h, 'machine', { min: 6 });
        }
      }
      for (const r of rows('select host_path from data_sources')) add(r.host_path, 'path', { min: 8 });
      d.close();
    }
  }
  for (const f of envFiles) {
    for (const [k, val] of Object.entries(envOf(f))) {
      if (/KEY|SECRET|TOKEN|PASSWORD|PASSWD|COOKIE|CLIENT_ID/.test(k) && val.length >= 8 && !/^(true|false|\d+|\/[\w./-]*)$/.test(val)) add(val, 'secret', { secret: true, min: 8 });
      else if (/EMAIL|ALLOWED|OWNER/.test(k)) for (const p of val.split(/[,\s]+/)) if (p.includes('@')) add(p, 'email');
      else if (/PUBLIC_URL|DOMAIN|HOSTNAME/.test(k)) { const h = val.replace(/^\w+:\/\//, '').replace(/[:/].*$/, ''); add(h, 'machine', { min: 6 }); const t = /([a-z0-9-]+\.ts\.net)$/.exec(h.split('.').slice(1).join('.')); if (t) add(t[1], 'tailnet'); }
    }
  }
  if (machine) {
    add(hostname(), 'machine', { min: 4 });
    add(userInfo().username, 'person name', { min: 5 });
    add(homedir(), 'path', { min: 8 });
    for (const [name, list] of Object.entries(networkInterfaces())) {
      if (/^(lo|docker|br-|veth|lxdbr|virbr|tailscale|utun)/.test(name)) continue;
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) add(a.address, 'ip', { min: 7 });
    }
    tailnetValues(add, notes, 'tailscale', seenMachinesFile(), { gaps, remember });
  } else notes.push("this machine's host, tailnet and IP names (--no-machine)");
  const ignore = new Set(readFileSync(join(ROOT, 'scripts', 'privacy-ignore.txt'), 'utf8').split('\n')
    .map((l) => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean));
  // The live tests' own agents are named "zz … test" (scripts/live-lib.mjs).
  for (const k of [...v.keys()]) if (ignore.has(k.toLowerCase()) || /^zz[ -]/i.test(k)) v.delete(k);
  return v;
}

// ---- matching ------------------------------------------------------------------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Between a value's words: spaces, or one line break and what starts the next
// line (indent, a comment's * // #, a quote's >). Wrapped text split names
// across lines and only the publisher's gate saw them (2026-10-22); its rule
// is the same, a value split across one line break.
const GAP = '(?:[^\\S\\n]+|[^\\S\\n]*\\r?\\n[^A-Za-z0-9\\n]*)';
// Every apostrophe as the plain one, in values and in text alike: a name
// written with a typographic one (O’Neil) passed as not the value (HB-0070).
// One character for one, so a hit's line is where it was.
const flat = (s) => s.replace(/[\u2018\u2019\u02bc\u2032\u00b4]/g, "'");
/** One matcher per value: names as written, the rest in any case; whole words. */
function matchers(values) {
  return [...values].map(([raw, meta]) => {
    const value = flat(raw);
    const named = ['agent name', 'person name', 'bot'].includes(meta.cat) && /[A-Z]/.test(value);
    const caseless = !meta.secret && !named;
    const edge = meta.secret ? '' : '(?<![A-Za-z0-9])';
    const tail = meta.secret ? '' : '(?![A-Za-z0-9])';
    const body = meta.secret ? esc(value) : value.split(/\s+/).map(esc).join(GAP);
    // `look` is the quick look before the pattern: the first word, as a gap may come after it.
    const look = (meta.secret ? value : value.split(/\s+/)[0]).toLowerCase();
    return { value: raw, ...meta, low: value.toLowerCase(), look, re: new RegExp(edge + body + tail, caseless ? 'i' : '') };
  });
}
export const mask = (value) => `${value.slice(0, 2)}…(${value.length})`;
/**
 * Hits in one text: { where, line, cat, shown }, one per value. A value not
 * in the text as it is may be in a line of it decoded (percent, HTML, base64:
 * decodedViews), and is then marked `how`.
 */
export function scan(text, where, ms) {
  text = flat(text);
  const low = text.toLowerCase();
  const out = [];
  let views;
  for (const m of ms) {
    const r = low.includes(m.look) ? m.re.exec(text) : null;
    if (r) { out.push({ where, line: text.slice(0, r.index).split('\n').length, cat: m.cat, shown: mask(m.value) }); continue; }
    views ??= text.split('\n').flatMap((l, i) => decodedViews(l).map((v) => ({ ...v, text: flat(v.text), low: flat(v.text).toLowerCase(), line: i + 1 })));
    const v = views.find((x) => x.low.includes(m.look) && m.re.test(x.text));
    if (v) out.push({ where, line: v.line, cat: m.cat, shown: mask(m.value), how: v.how });
  }
  return out;
}
const report = (hits, say = console.log) => { for (const h of hits) say(`  [${h.cat}${h.how ? `, ${h.how}` : ''}] '${h.shown}' ${h.where}${h.line ? ':' + h.line : ''}`); };

/**
 * The publishing clone's own git identity (user.name, user.email): it is on
 * every commit by choice, so as an author or committer it is not a finding.
 * The same value anywhere else (a file, a message) still is.
 */
function ownIdentity(cwd) {
  return new Set(['user.name', 'user.email'].map((k) => git(cwd, 'config', '--get', k).stdout.trim().toLowerCase()).filter(Boolean));
}
const withoutOwn = (ms, own) => ms.filter((m) => !own.has(m.low));

/**
 * The identities that are not findings where git puts one (author, committer,
 * a Co-authored-by or Signed-off-by trailer): the clone's own, and the lines
 * of scripts/privacy-identity.txt (as `fileRev` has it) that a commit on
 * `revs` already carries as its author or committer. A squash merge on GitHub
 * puts the owner's address in a Co-authored-by trailer, and the hook and
 * --public flagged it (2026-10-10). → { pairs, names, emails, low } (`low`:
 * lowercased names and emails, for withoutOwn).
 */
function allowedHere(cwd, revs, fileRev) {
  const file = git(cwd, 'show', `${fileRev}:${IDENTITY_FILE}`);
  const a = allowedIdentities(file.status === 0 ? file.stdout : '', publishedIdentities(cwd, revs));
  const name = git(cwd, 'config', '--get', 'user.name').stdout.trim(), email = git(cwd, 'config', '--get', 'user.email').stdout.trim().toLowerCase();
  if (name) a.names.add(name);
  if (email) a.emails.add(email);
  return { ...a, low: new Set([...ownIdentity(cwd), ...[...a.names].map((n) => n.toLowerCase()), ...a.emails]) };
}

// ---- git helpers ---------------------------------------------------------------
/** With file names as they are: git escapes an accent in one ("Cr\303\250me.md"), and a private name in it was not found (HB-2125). */
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'core.quotePath=false', ...a], { encoding: 'utf8', maxBuffer: 1 << 30 });
/** Contents of many objects at once: [{ id, type, data }]. */
function catBatch(cwd, ids) {
  if (!ids.length) return [];
  const buf = execFileSync('git', ['-C', cwd, 'cat-file', '--batch'], { input: ids.join('\n') + '\n', maxBuffer: 1 << 30 });
  const out = [];
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    const [id, type, size] = buf.slice(at, nl).toString().split(' ');
    if (type === 'missing' || !size) { at = nl + 1; continue; }
    const start = nl + 1, n = Number(size);
    out.push({ id, type, data: buf.slice(start, start + n) });
    at = start + n + 1;
  }
  return out;
}
const isText = (b) => !b.subarray(0, 4096).includes(0);
// textInside (the text inside a binary file) lives in privacy-ci.mjs, which CI runs alone: one reader for both checks.
export { textInside };

/**
 * The history the maintainer decided to keep, not rewrite (docs/releasing.md,
 * "Retained history"): up to the scrub (2026-10-09, #40), since 2026-10-27
 * up to 9673997 (2026-10-12), whose files name agents split across two lines,
 * which the check found only from v2.164.3, and since 2026-12-28 up to
 * v2.211.1, whose older files hold a value the check did not know before
 * v2.212.0 (HB-2236). --public checks what came after
 * it, main's files as they are now, and every release note and issue, and
 * says how many commits it leaves out.
 */
export const ACCEPTED_HISTORY = '9a8682cc16f9d2588091e3a22aca3fbb321fa1b3';
/**
 * Pull request branches of the public repo from that same time (2026-10-09 to
 * 10-11), kept by GitHub for good and not on main, that hold the same split
 * names: accepted with it (2026-10-27); #196's and #197's older files hold the
 * value accepted on 2026-12-28.
 */
export const ACCEPTED_PULL_HEADS = [
  'ec947d01252bfde648e6ec6bfb8ae4e2eadd8a2c', // #36
  '433d94e3382707d6c60ce868567335b4195ca812', // #186
  '5a4e25738a2558d440effa0b5bf3fbcf42446f4a', // #187
  '0d016d23d4b777f10f8b27a12f737e6f1ca74fa0', // #188
  'ecb8d9983bdd40080a9794161e1580f354eadbfd', // #229
  '8df9e931dc718dd528248b3e864bc65caa6ef83e', // #197 (since 2026-12-28, with v2.211.1)
  '4bd567ab7ce2f448921c2f0f605428a855f9b224', // #196 (the same value, in the version before)
];

/** v0.* tags, and tags whose commit is not on main: what --tags once leaked. */
function tagRefusals(cwd, tags, main) {
  const bad = [];
  for (const { name, commit } of tags) {
    if (/^v0\./.test(name)) { bad.push(`${name}: a pre-1.0 tag (that history is private)`); continue; }
    if (main && git(cwd, 'merge-base', '--is-ancestor', commit, main).status !== 0) bad.push(`${name}: its commit is not on main`);
  }
  return bad;
}

// ---- the hook --------------------------------------------------------------------
const HOOK_BODY = '#!/bin/sh\n# Hatchabot\'s privacy check: this household\'s private values and the tag guard (scripts/privacy-check.mjs).\nexec node "$(git rev-parse --show-toplevel)/scripts/privacy-check.mjs" --pre-push "$@"\n';
const executable = (f) => { try { return statSync(f).isFile() && (statSync(f).mode & 0o111) !== 0; } catch { return false; } };
const runsCheck = (f) => executable(f) && /privacy-check\.mjs"?\s+--pre-push/.test(readFileSync(f, 'utf8'));

/**
 * Does this clone's pre-push hook run the privacy check? Git runs
 * <core.hooksPath>/pre-push when core.hooksPath is set (a machine-wide hook
 * folder), else the repo's own hooks/pre-push; a machine-wide hook counts only
 * when it runs the check itself or hands on to the repo's own hook and that one
 * runs it. --install-hook alone never showed whether it was in place (#41).
 * → { ok, how } or { ok: false, why }.
 */
export function hookStatus(cwd) {
  const common = git(cwd, 'rev-parse', '--git-common-dir').stdout.trim();
  if (!common) return { ok: false, why: `${cwd} is not a git checkout` };
  const own = join(resolve(cwd, common), 'hooks', 'pre-push');
  const ownState = () => (runsCheck(own) ? null : existsSync(own) ? `${own} does not run the privacy check` : `there is no ${own}`);
  let path = git(cwd, 'config', '--get', 'core.hooksPath').stdout.trim();
  if (path) {
    path = path.replace(/^~(?=\/|$)/, homedir());
    const top = git(cwd, 'rev-parse', '--show-toplevel').stdout.trim() || cwd;
    const dir = resolve(top, path);
    if (dir === '/dev/null') return { ok: false, why: 'git hooks are off here (core.hooksPath=/dev/null)' };
    const hook = join(dir, 'pre-push');
    if (resolve(hook) !== resolve(own)) {
      if (runsCheck(hook)) return { ok: true, how: `${hook} runs it (core.hooksPath)` };
      if (!executable(hook)) return { ok: false, why: `core.hooksPath is ${dir} and has no pre-push hook, so the repo's own hook never runs` };
      const text = readFileSync(hook, 'utf8');
      if (!/hooks\/pre-push/.test(text) || !/--git-(common-)?dir|GIT_DIR/.test(text)) return { ok: false, why: `core.hooksPath is ${dir}; its pre-push runs neither the privacy check nor the repo's own hook` };
      const why = ownState();
      return why ? { ok: false, why: `${hook} hands on to the repo's own hook, but ${why}` } : { ok: true, how: `${hook} hands on to ${own}, which runs it` };
    }
  }
  const why = ownState();
  return why ? { ok: false, why } : { ok: true, how: `${own} runs it` };
}
const hookLine = (s) => (s.ok ? `✓ pre-push hook: ${s.how}` : `✗ pre-push hook: ${s.why} — node scripts/privacy-check.mjs --install-hook`);

// ---- modes ---------------------------------------------------------------------
/**
 * The private values, as matchers, with what could not be read (`gaps`) and
 * what is not read (`notes`). null: no install here at all (no database and
 * no env file). A database missing beside an env file that is there used to
 * read as "no install", and the hook let the push through (#41).
 */
export function load({ remember = true } = {}) {
  const asked = opts('--env');
  const envFiles = asked.length ? asked : DEFAULT_ENVS.filter(existsSync);
  const present = envFiles.filter(existsSync);
  const db = opt('--db') || defaultDb(present);
  const haveDb = Boolean(db && existsSync(db));
  if (!haveDb && !present.length) return null;
  const gaps = [], notes = [];
  for (const f of envFiles) if (!existsSync(f)) gaps.push(`the env file ${f} is not there`);
  if (!haveDb) gaps.push(`the database ${db || '(none named in the env file, none in the usual places)'} is not there — only the env file's values could be read`);
  const values = privateValues({ db: haveDb ? db : undefined, envFiles: present, machine: !has('--no-machine'), remember, gaps, notes });
  return { ms: matchers(values), gaps, notes };
}

/** The last lines of every result: what could not be read, and what is never read. */
function coverage(say, { gaps, notes }, extra = []) {
  for (const g of gaps) say(`✗ incomplete: ${g}`);
  say(`not covered: ${[NOT_COVERED, ...notes, ...extra].join('; ')}`);
}

function prePush() {
  const cwd = process.cwd();
  const remote = args[args.indexOf('--pre-push') + 1] || 'origin';
  const lines = readFileSync(0, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 4);
  const zero = /^0+$/;
  const tags = [], commits = new Set(), annotated = [], refs = [];
  for (const [, localSha, remoteRef] of lines) {
    if (zero.test(localSha)) continue; // a delete
    refs.push(remoteRef);
    if (remoteRef.startsWith('refs/tags/')) {
      const commit = git(cwd, 'rev-parse', `${localSha}^{commit}`).stdout.trim();
      tags.push({ name: remoteRef.slice('refs/tags/'.length), commit });
      if (git(cwd, 'cat-file', '-t', localSha).stdout.trim() === 'tag') annotated.push(localSha);
    }
    for (const c of git(cwd, 'rev-list', localSha, '--not', `--remotes=${remote}`).stdout.split('\n').filter(Boolean)) commits.add(c);
  }
  const main = git(cwd, 'rev-parse', '-q', '--verify', 'refs/heads/main').stdout.trim();
  const refused = tagRefusals(cwd, tags, main || undefined);
  if (refused.length) {
    console.error('\n🔒 Privacy check: these tags may not be pushed:');
    for (const r of refused) console.error('  ' + r);
    console.error('Push a release tag by name (git push origin main vX.Y.Z), never --tags. docs/releasing.md\n');
    return FOUND;
  }
  const loaded = load();
  if (!loaded) {
    console.error('Privacy check: no Hatchabot install here to read private values from — not checked (the `privacy` live test covers it).');
    return CLEAN;
  }
  const { ms } = loaded;
  const allowed = allowedHere(cwd, [`--remotes=${remote}`], 'HEAD');
  const people = withoutOwn(ms, allowed.low);
  const hits = [];
  // The names being published, not only what is in them (#41).
  for (const r of refs) hits.push(...scan(r, 'ref name', ms));
  let binary = 0;
  for (const c of commits) {
    const short = c.slice(0, 7);
    // One line of context: a name split across a line break may join a new line to an old one.
    const show = git(cwd, 'show', '--format=%B%x00', '--unified=1', '--no-color', '--no-ext-diff', c).stdout;
    const [msg, diff = ''] = show.split('\0');
    hits.push(...scan(withoutOwnTrailers(msg, allowed), `commit ${short} message`, ms));
    hits.push(...scan(git(cwd, 'show', '-s', '--format=%an%n%ae%n%cn%n%ce', c).stdout, `commit ${short} author/committer`, people));
    for (const f of git(cwd, 'show', '--format=', '--name-only', '--no-renames', '--diff-filter=d', c).stdout.split('\n').filter(Boolean)) hits.push(...scan(f, `file name (commit ${short})`, ms));
    let file = '?', line = 0, prev = null;
    const text = (l) => file === IDENTITY_FILE ? withoutAllowedLines(l, allowed) : l;
    // A value split across the break between two lines, one of them new: only what neither line has alone.
    const across = (a, b) => {
      const alone = new Set([...scan(a.text, '', ms), ...scan(b.text, '', ms)].map((x) => x.cat + x.shown));
      for (const x of scan(`${a.text}\n${b.text}`, `${file} (commit ${short})`, ms)) {
        if (!alone.has(x.cat + x.shown)) hits.push({ ...x, line: a.line });
      }
    };
    for (const l of diff.split('\n')) {
      if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); prev = null; continue; }
      if (/^Binary files .* differ$/.test(l)) { prev = null; continue; } // read whole, below
      const h = /^@@ -\S+ \+(\d+)/.exec(l);
      if (h) { line = Number(h[1]); prev = null; continue; }
      if (l.startsWith('+') || l.startsWith(' ')) {
        const cur = { text: text(l.slice(1)), line, added: l.startsWith('+') };
        if (cur.added) for (const x of scan(cur.text, `${file} (commit ${short})`, ms)) hits.push({ ...x, line });
        if (prev && (prev.added || cur.added)) across(prev, cur);
        prev = cur;
        line++;
      }
      // A removed line is not in the new file: the lines around it are neighbours there.
    }
    // Files git treats as binary: the text inside them (#9 of the 2026-10-10 review).
    const numstat = git(cwd, 'show', '--format=', '--numstat', '--no-renames', '--diff-filter=d', '-z', c).stdout.split('\0');
    const binaries = numstat.filter((e) => e.startsWith('-\t-\t')).map((e) => e.slice(4));
    for (const f of binaries) {
      binary++;
      const data = spawnSync('git', ['-C', cwd, 'cat-file', 'blob', `${c}:${f}`], { maxBuffer: 1 << 30 }).stdout;
      hits.push(...scan(textInside(data), `${f} (commit ${short}, text inside a binary file)`, ms).map((h) => ({ ...h, line: 0 })));
    }
  }
  for (const t of catBatch(cwd, annotated)) {
    const [head, ...body] = t.data.toString().split('\n\n');
    hits.push(...scan(head.split('\n').filter((l) => l.startsWith('tagger ')).join('\n'), `tag ${t.id.slice(0, 7)} tagger`, people));
    hits.push(...scan(body.join('\n\n'), `tag message ${t.id.slice(0, 7)}`, ms));
  }
  const extra = binary ? [`${binary} binary file(s) in this push read for the text inside them`] : [];
  if (hits.length) {
    console.error(`\n🔒 Privacy check blocked this push: ${hits.length} private value(s) in what it would publish:`);
    report(hits, console.error);
    console.error('Use a made-up value (the invented household: docs/deck/shot-data.mjs). A generic word that is only by chance an agent\'s name can go in scripts/privacy-ignore.txt, but the publisher\'s gate counts it as private until `kit values sync` runs again: reword it if you can.');
    coverage(console.error, loaded, extra);
    console.error('');
    return FOUND;
  }
  if (loaded.gaps.length) {
    console.error('\n🔒 Privacy check could not read all of this install\'s private values, so it cannot pass this push:');
    coverage(console.error, loaded, extra);
    console.error('Fix what it names (or pass --db/--env to the hook\'s script), then push again.\n');
    return INCOMPLETE;
  }
  console.error(`privacy: ${commits.size} commit(s) and ${refs.length} ref(s) checked — contents, file and ref names, authors, messages, tags`);
  coverage(console.error, loaded, extra);
  return CLEAN;
}

function text() {
  const files = args.slice(args.indexOf('--text') + 1).filter((a) => !a.startsWith('--') && !opts('--env').includes(a) && a !== opt('--db'));
  if (!files.length) { console.error('usage: privacy-check.mjs --text <file>...'); return USAGE; }
  const loaded = load();
  if (!loaded) { console.log('✗ privacy: incomplete — no Hatchabot install here to read private values from; nothing was checked'); return INCOMPLETE; }
  const { ms, gaps } = loaded;
  const hits = [], extra = [];
  for (const f of files) {
    let b;
    try { b = readFileSync(f); } catch { gaps.push(`${f} could not be read`); continue; }
    if (!isText(b)) { extra.push(`${f} (binary: the text inside it was read)`); hits.push(...scan(textInside(b), `${f} (text inside a binary file)`, ms).map((h) => ({ ...h, line: 0 }))); continue; }
    hits.push(...scan(b.toString('utf8'), f, ms));
  }
  if (hits.length) { console.log(`✗ privacy: ${hits.length} private value(s):`); report(hits); coverage(console.log, loaded, extra); return FOUND; }
  if (gaps.length) { console.log(`✗ privacy: incomplete — ${files.join(', ')} could not be fully checked`); coverage(console.log, loaded, extra); return INCOMPLETE; }
  console.log(`✓ privacy: ${files.join(', ')} name nothing private`);
  coverage(console.log, loaded, extra);
  return CLEAN;
}

function publicScan() {
  const loaded = load();
  const accepted = opt('--accepted-history') || ACCEPTED_HISTORY;
  const acceptedHeads = opt('--accepted-history') ? [] : ACCEPTED_PULL_HEADS;
  const hook = has('--check-hook') ? hookStatus(ROOT) : null;
  if (!loaded) {
    console.log('✗ privacy: incomplete — no Hatchabot install here to read private values from; nothing was checked');
    if (hook) console.log(hookLine(hook));
    return INCOMPLETE;
  }
  const { ms, gaps } = loaded;
  const url = publicUrl();
  const repo = opt('--repo') || /github\.com[:/](.+?)(?:\.git)?$/.exec(url)?.[1];
  const work = mkdtempSync(join(tmpdir(), 'hb-privacy-'));
  const mirror = join(work, 'public.git');
  try {
    const clone = spawnSync('git', ['clone', '-q', '--mirror', url, mirror], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (clone.status !== 0) {
      console.log(`✗ privacy: incomplete — could not fetch ${url}: ${clone.stderr.trim()}`);
      if (hook) console.log(hookLine(hook));
      return INCOMPLETE;
    }
    const hits = [];
    const allowed = allowedHere(mirror, ['refs/heads/main'], 'refs/heads/main');
    for (const v of ownIdentity(ROOT)) allowed.low.add(v);
    const people = withoutOwn(ms, allowed.low);
    // Tags: none from before 1.0, none off main.
    const tagLines = git(mirror, 'for-each-ref', 'refs/tags', '--format=%(refname:short) %(*objectname)%(objectname)').stdout.split('\n').filter(Boolean);
    const tags = tagLines.map((l) => { const [name, ids] = l.split(' '); return { name, commit: ids.slice(0, 40) }; });
    const refused = tagRefusals(mirror, tags, 'refs/heads/main');
    // Every ref GitHub serves, by name: branches, tags, pull requests (#41).
    hits.push(...scan(git(mirror, 'for-each-ref', '--format=%(refname)').stdout, 'ref names', ms));
    // Every unique file version, with a path that names it.
    const paths = new Map();
    for (const l of git(mirror, 'rev-list', '--all', '--objects').stdout.split('\n')) { const i = l.indexOf(' '); if (i > 0 && !paths.has(l.slice(0, i))) paths.set(l.slice(0, i), l.slice(i + 1)); }
    const haveBase = git(mirror, 'cat-file', '-e', `${accepted}^{commit}`).status === 0;
    const heads = haveBase ? acceptedHeads.filter((h) => git(mirror, 'cat-file', '-e', `${h}^{commit}`).status === 0) : [];
    const base = haveBase ? [`^${accepted}`, ...heads.map((h) => `^${h}`)] : [];
    const newerLines = git(mirror, 'rev-list', '--objects', '--all', ...base).stdout.split('\n').filter(Boolean);
    const newer = newerLines.map((l) => l.split(' ')[0]);
    const nowLines = git(mirror, 'ls-tree', '-r', '-t', '--format=%(objectname) %(path)', 'refs/heads/main').stdout.split('\n').filter(Boolean);
    const now = nowLines.map((l) => l.split(' ')[0]);
    // File and folder names, not only what is in them (#41).
    const names = [...new Set([...newerLines, ...nowLines].filter((l) => l.includes(' ')).map((l) => l.slice(l.indexOf(' ') + 1)))];
    hits.push(...scan(names.join('\n'), 'file/folder names', ms).map((h) => ({ ...h, line: 0 })));
    const blobs = [...new Set([...newer, ...now])];
    let files = 0, binary = 0;
    for (const b of catBatch(mirror, blobs)) {
      if (b.type !== 'blob') continue;
      if (!isText(b.data)) {
        binary++;
        hits.push(...scan(textInside(b.data), `${paths.get(b.id) ?? b.id.slice(0, 7)} (${b.id.slice(0, 7)}, text inside a binary file)`, ms).map((h) => ({ ...h, line: 0 })));
        continue;
      }
      files++;
      const body = paths.get(b.id) === IDENTITY_FILE ? withoutAllowedLines(b.data.toString(), allowed) : b.data.toString();
      hits.push(...scan(body, `${paths.get(b.id) ?? b.id.slice(0, 7)} (${b.id.slice(0, 7)})`, ms));
    }
    hits.push(...scan(withoutOwnTrailers(git(mirror, 'log', '--all', '--format=%B', ...base).stdout, allowed), 'commit messages', ms));
    hits.push(...scan(git(mirror, 'log', '--all', '--format=%an%n%ae%n%cn%n%ce', ...base).stdout, 'commit authors/committers', people));
    const newTags = tags.filter((t) => !haveBase || git(mirror, 'merge-base', '--is-ancestor', t.commit, accepted).status !== 0).map((t) => `refs/tags/${t.name}`);
    if (newTags.length) {
      // A lightweight tag's "message" is its commit's: the owner's identity in a
      // squash merge's Co-authored-by trailer is no more a finding here than in
      // the commit messages above (it failed the v2.160.2 live run).
      hits.push(...scan(withoutOwnTrailers(git(mirror, 'for-each-ref', '--format=%(contents)', ...newTags).stdout, allowed), 'tag messages', ms));
      hits.push(...scan(git(mirror, 'for-each-ref', '--format=%(taggername)%0a%(taggeremail)', ...newTags).stdout, 'taggers', people));
    }
    // What GitHub publishes beside the code. Not reading it is incomplete,
    // never a pass: it used to print SKIP and exit 0 (#41).
    const ghRead = [];
    const gh = (path) => spawnSync('gh', ['api', '--paginate', path, '-q', '.[] | (.tag_name // .html_url // "") + "\\n" + (.title // "") + "\\n" + (.body // "") + "\\n" + ([.assets[]?.name] | join("\\n"))'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const ghOk = spawnSync('gh', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!repo) gaps.push(`release notes and issues: ${url} is not a GitHub address (pass --repo <owner/name>)`);
    else if (!ghOk) gaps.push('release notes and issues: no gh command here');
    else {
      for (const [path, what] of [[`repos/${repo}/releases?per_page=100`, 'release notes'], [`repos/${repo}/issues?state=all&per_page=100`, 'issues'], [`repos/${repo}/issues/comments?per_page=100`, 'issue comments']]) {
        const r = gh(path);
        if (r.status !== 0) { gaps.push(`${what}: GitHub did not answer (${(r.stderr || '').trim().split('\n')[0] || `gh exit ${r.status}`})`); continue; }
        ghRead.push(what);
        hits.push(...scan(r.stdout, what, ms));
      }
    }
    if (hook && !hook.ok) gaps.push(`this checkout's pre-push hook: ${hook.why}`);
    const historyCount = haveBase ? Number(git(mirror, 'rev-list', '--count', accepted, ...heads).stdout.trim()) : 0;
    const historyLine = haveBase
      ? `${historyCount} accepted historical commits not checked (retained by decision, docs/releasing.md): up to ${accepted.slice(0, 7)}${heads.length ? `, and ${heads.length} pull request branch(es) of that time` : ''}`
      : `0 accepted historical commits: ${accepted.slice(0, 7)} is not in ${repo ?? url}, so all of its history was checked`;
    console.log(`privacy: ${ms.length} private values; ${files} file versions (main now, and all since ${haveBase ? accepted.slice(0, 7) : 'the start'}), file and ref names, commits, authors and tags of ${repo ?? url}${ghRead.length ? `, ${ghRead.join(', ')}` : ''}`);
    console.log(historyLine);
    if (hook) console.log(hookLine(hook));
    for (const r of refused) console.log(`✗ tag ${r}`);
    if (hits.length) { console.log(`✗ ${hits.length} private value(s):`); report(hits); }
    coverage(console.log, loaded, binary ? [`${binary} binary file versions read for the text inside them`] : []);
    if (refused.length || hits.length) return FOUND;
    if (gaps.length) { console.log('✗ privacy: incomplete — not everything GitHub serves could be checked (above); this is not a pass'); return INCOMPLETE; }
    console.log(`✓ privacy: what was checked is clean — main now and everything since ${haveBase ? accepted.slice(0, 7) : 'the start'}; the accepted history before it was not checked`);
    return CLEAN;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

// ---- GitHub's copy: keyed fingerprints (scripts/privacy-ci.mjs) ---------------------
/** GitHub's limit for one secret. */
const SECRET_MAX = 48 * 1024;
export const keyFile = () => join(homedir(), '.config', 'hatchabot', 'privacy-ci.key');

const KEY_SHOWN = '~/.config/hatchabot/privacy-ci.key';
/** The key a link at its name leads to, put in its place: a copy, renamed over the link. */
const KEY_KEEP = `rm -f ${KEY_SHOWN}.new && (umask 077 && cp ${KEY_SHOWN} ${KEY_SHOWN}.new) && mv -f ${KEY_SHOWN}.new ${KEY_SHOWN}`;

/**
 * The fingerprint key: 32 random bytes, made once, 0600. It is held to the
 * record's rules, by the same helpers (HB-2034). It was made with mkdirSync
 * and writeFileSync and chmod-ed on every read, all through links, so a
 * linked ~/.config/hatchabot or one in a checkout got it written there.
 *
 * Read as openRecord takes a file: no link at its name followed, no FIFO
 * waited on, a regular file of this account's; one others may read is made
 * 0600 on its descriptor, as main made it 0600 by name, and said. A key read
 * in a folder where a new one would not be made (a link, a Git working tree:
 * folderTrouble) is used, and that is said. A key there that is not taken (a
 * link, not a file, another account's, garbled, its mode stuck) is said with
 * what to do, never replaced: the CI secret is synced from it.
 *
 * Made only in a folder made ready as the record's is (readyFolder: no link,
 * no Git working tree, this account's, the owner's alone), written whole and
 * synced under a name of its own (O_EXCL, 0600), then given the key's name
 * with link(2), which follows no link there and fails if anything is there:
 * another run never finds the key empty or half written, and one that made
 * it first has its key read, not replaced.
 */
export function ciKey() {
  const f = keyFile();
  for (let again = false; ; again = true) {
    const r = openRecord(f, { shown: KEY_SHOWN, tighten: true });
    if (r.text !== undefined) {
      if (r.was) console.error(`${KEY_SHOWN} was ${r.was}, made 0600`);
      const k = Buffer.from(r.text.trim(), 'base64url');
      if (k.length !== 32) throw new Error(`${KEY_SHOWN} is not a 32-byte key — remove it to make a new one`);
      const t = folderTrouble(f, { before: true, what: 'the key' });
      if (t) console.error(`${KEY_SHOWN} is read where it is, but a new key would not be made there: ${told(t)}`);
      return k;
    }
    if (r.link) throw new Error(`${KEY_SHOWN} ${r.bad} (one that leads to no key: remove it, and a new key is made); to fix it, run: ${KEY_KEEP}`);
    if (r.stuck) throw new Error(`${KEY_SHOWN} ${r.bad}: keep ~/.config/hatchabot on a file system that keeps modes`);
    if (r.bad) throw new Error(`${KEY_SHOWN} ${r.bad}${r.fix ? `; to fix it, run: ${r.fix}` : `: move it aside (mv ${KEY_SHOWN} ${KEY_SHOWN}.bad) and run the check again, which makes a new key (--sync-ci sends it)`}`);
    if (r.code) {
      const t = folderTrouble(f, { reading: true, what: 'the key' });
      throw new Error(`${KEY_SHOWN} could not be read (${r.code})${t ? `: ${told(t)}` : ''}`);
    }
    const unready = readyFolder(f, 'the key');
    if (unready) throw new Error(`${KEY_SHOWN} cannot be made: ${unready.trouble ? told(unready.trouble) : unready.why}`);
    const tmp = `${f}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`, k = randomBytes(32);
    let fd, made = false, linked = false;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      made = true;
      writeFileSync(fd, k.toString('base64url') + '\n');
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      try { linkSync(tmp, f); linked = true; } catch (e) { if (e?.code !== 'EEXIST' || again) throw e; }
    } catch (e) {
      throw new Error(`${KEY_SHOWN} could not be made (${e?.code ?? 'error'})`);
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
      if (made) try { unlinkSync(tmp); } catch { /* gone */ }
    }
    if (linked) return k;
    // Another run gave a key that name meanwhile, whole: read as it is.
  }
}

/**
 * The fingerprint blob for this install, or why not. An install it cannot
 * fully read is refused (load's rules), as the hook does: half the values
 * would let the other half through on GitHub.
 */
function exportBlob() {
  const loaded = load();
  if (!loaded) return { why: 'no Hatchabot install here to read private values from' };
  if (loaded.gaps.length) return { why: 'this install could not be fully read', loaded };
  let key;
  try { key = ciKey(); } catch (e) { return { why: e.message, loaded }; }
  // The same case rule as the local matchers: a value matched in any case goes in `lower`.
  const blob = buildFingerprints(loaded.ms.map((m) => ({ value: m.value, cat: m.cat, caseless: m.re.flags.includes('i') })), key);
  return { blob, json: JSON.stringify(blob), loaded };
}
const blobSummary = (b, json) => {
  const kinds = {};
  for (const l of Object.values(b.cats)) kinds[l] = (kinds[l] ?? 0) + 1;
  return `${b.exact.length + b.lower.length} fingerprints (${b.exact.length} as written, ${b.lower.length} in any case; ${Object.entries(kinds).sort().map(([k, n]) => `${k}=${n}`).join(' ')}), word lengths ${b.lengths.join(',')}, ${Math.ceil(Buffer.byteLength(json) / 1024)} KB`;
};
function refuseExport(r, say) {
  say(`✗ privacy fingerprints: not made — ${r.why}`);
  if (r.loaded) coverage(say, r.loaded);
  return INCOMPLETE;
}

/**
 * The public repository's URL: the remote `public` (read only, in a clone
 * whose origin is the private dev repo), else origin.
 */
function publicUrl() {
  const pub = git(ROOT, 'remote', 'get-url', 'public');
  return (pub.status === 0 ? pub.stdout : git(ROOT, 'remote', 'get-url', 'origin').stdout).trim();
}

/**
 * gh's environment for `gh secret set`: the token in
 * ~/.config/hatchabot/secrets.token (HATCHABOT_SECRETS_TOKEN_FILE) when there
 * is one — a fine-grained token that can only write the public repos'
 * Actions and Dependabot secrets, since the everyday one cannot write them —
 * else gh's own login. `via` says which, for a failure to name: a token
 * saved anywhere else is silently not used (2026-10-20).
 */
function secretsTokenEnv() {
  const f = process.env.HATCHABOT_SECRETS_TOKEN_FILE || join(homedir(), '.config', 'hatchabot', 'secrets.token');
  if (!existsSync(f)) return { env: process.env, via: `gh's own login: there is no ${f}` };
  return { env: { ...process.env, GH_TOKEN: readFileSync(f, 'utf8').trim() }, via: `the token in ${f}` };
}

/**
 * --export-values: the private values themselves, one JSON line each,
 * {"cat", "match": "exact"|"lower", "value"}, for the publish kit's provider
 * (scripts/private-values, never published), which `kit values sync` runs and
 * fingerprints as it reads. Only into a pipe, never a terminal or a file; an
 * install it cannot fully read gives nothing (exit 3), as --sync-ci.
 */
function exportValues() {
  if (process.stdout.isTTY) { console.error('usage: privacy-check.mjs --export-values | <reader> (the output is the private values themselves)'); return USAGE; }
  // The provider writes nothing to disk (publish-kit SPEC.md section 6): the record of machines is read, not added to.
  const loaded = load({ remember: false });
  if (!loaded) { console.error('✗ privacy values: not given — no Hatchabot install here to read private values from'); return INCOMPLETE; }
  if (loaded.gaps.length) { console.error('✗ privacy values: not given — this install could not be fully read'); coverage(console.error, loaded); return INCOMPLETE; }
  process.stdout.write(loaded.ms.map((m) => JSON.stringify({ cat: m.cat, match: m.re.flags.includes('i') ? 'lower' : 'exact', value: m.value }) + '\n').join(''));
  console.error(`✓ privacy values: ${loaded.ms.length} given`);
  return CLEAN;
}

/**
 * Whether stdout is a pipe or a socket, a reader at its other end: not a
 * terminal, a file or a device, as fstat finds what fd 1 is. isTTY saw only a
 * terminal, and a redirect to a file in a checkout wrote the secret there and
 * exited 0 (HB-2028). A shell's pipe is a FIFO; Node's and Python's are a
 * socket or a FIFO.
 */
function stdoutIsPipe() {
  try { const st = fstatSync(1); return st.isFIFO() || st.isSocket(); } catch { return false; }
}

/**
 * --export-digests [--out file]: the blob, to a 0600 file or into a pipe
 * (never a terminal or a file stdout was sent to). What it did not read, and
 * a record of machines it could not save, are said on stderr after it.
 */
function exportDigests() {
  const out = opt('--out');
  if (!out && !stdoutIsPipe()) { console.error('usage: privacy-check.mjs --export-digests --out <file>, or --export-digests | <reader> (into a pipe, never a terminal or a file): the output is a secret'); return USAGE; }
  const r = exportBlob();
  if (!r.blob) return refuseExport(r, console.error);
  if (out) { writeFileSync(out, r.json + '\n', { mode: 0o600 }); chmodSync(out, 0o600); } else process.stdout.write(r.json + '\n');
  console.error(`✓ privacy fingerprints: ${blobSummary(r.blob, r.json)}`);
  coverage(console.error, r.loaded);
  return CLEAN;
}

/**
 * --sync-ci: the blob as the repository's PRIVACY_FINGERPRINTS secret. It goes
 * to `gh secret set` on stdin — never in its arguments, where any process on
 * the machine could read it — and only counts are printed.
 */
function syncCi() {
  const r = exportBlob();
  if (!r.blob) return refuseExport(r, console.log);
  const url = publicUrl();
  const repo = opt('--repo') || /github\.com[:/](.+?)(?:\.git)?$/.exec(url)?.[1];
  if (!repo) { console.log(`✗ privacy fingerprints: not sent — ${url || 'the public remote'} is not a GitHub address (pass --repo <owner/name>)`); return USAGE; }
  if (Buffer.byteLength(r.json) > SECRET_MAX) { console.log(`✗ privacy fingerprints: not sent — ${Math.ceil(Buffer.byteLength(r.json) / 1024)} KB is over GitHub's 48 KB for a secret`); return FOUND; }
  // Twice: for Actions, and for Dependabot — its pull requests get only
  // Dependabot secrets, so without this their required privacy check could
  // never pass (2026-10-10).
  const { env, via } = secretsTokenEnv();
  for (const app of ['actions', 'dependabot']) {
    const set = spawnSync('gh', ['secret', 'set', SECRET_NAME, '--repo', repo, '--app', app], { input: r.json, encoding: 'utf8', env });
    if (set.error || set.status !== 0) {
      console.log(`✗ privacy fingerprints: not sent to ${app} — gh secret set failed (${(set.stderr || String(set.error?.message ?? '')).trim().split('\n')[0] || `exit ${set.status}`}; with ${via})`);
      return FOUND;
    }
  }
  console.log(`✓ ${SECRET_NAME} set on ${repo} (Actions and Dependabot): ${blobSummary(r.blob, r.json)}`);
  coverage(console.log, r.loaded);
  return CLEAN;
}

function installHook() {
  const dir = join(git(ROOT, 'rev-parse', '--git-common-dir').stdout.trim().replace(/^(?!\/)/, ROOT + '/'), 'hooks');
  const file = join(dir, 'pre-push');
  if (existsSync(file) && readFileSync(file, 'utf8') !== HOOK_BODY) { console.error(`${file} exists and is not this hook: add the line from scripts/privacy-check.mjs to it by hand.`); return FOUND; }
  writeFileSync(file, HOOK_BODY); chmodSync(file, 0o755);
  const s = hookStatus(ROOT);
  console.log(`✓ installed ${file}`);
  console.log(hookLine(s));
  return s.ok ? CLEAN : FOUND;
}

function checkHook() {
  const s = hookStatus(ROOT);
  console.log(hookLine(s));
  return s.ok ? CLEAN : FOUND;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const code = has('--install-hook') ? installHook() : has('--pre-push') ? prePush() : has('--text') ? text() : has('--public') ? publicScan()
    : has('--sync-ci') ? syncCi() : has('--export-digests') ? exportDigests() : has('--export-values') ? exportValues()
    : has('--check-hook') ? checkHook()
    : (console.error('usage: privacy-check.mjs --install-hook | --check-hook | --pre-push <remote> <url> | --text <file>... | --public [--check-hook] | --sync-ci [--repo owner/name] | --export-digests [--out file] | --export-values'), USAGE);
  process.exitCode = code;
}
