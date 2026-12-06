import { chmodSync, closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { SCHEMA_STEPS, stepsText, type SchemaStep } from './schemaVersion.js';

/**
 * A copy of the database before a schema step that a release before it
 * cannot read (HB-1634).
 *
 * A step marked `additive: false` (schemaVersion.ts) leaves a database that
 * every older release refuses to start on. Going back after such an upgrade
 * meant a backup set from before it, and every change since was lost. So the
 * start that is about to run such a step copies the database first, before
 * it changes anything (`Store`, right after `checkSchemaVersion`):
 *
 *   - beside it, as `<database>.from-<release>.<YYYYMMDDTHHMMSSZ>` (UTC),
 *     where <release> is the one that brought the database to the form the
 *     copy has: the release recorded for its newest step in `schema_steps`
 *     (`v2.195.0`), or `schema-<n>` when none is recorded;
 *   - whole and consistent, its WAL in it, by `VACUUM INTO` on the start's
 *     own connection: better-sqlite3's `.backup()` is asynchronous, and the
 *     start and its steps are not. Written under `<copy>.<pid>.part` first
 *     (a CLI command and the service can open the release at once), readable
 *     by its user only, flushed to disk, then renamed. A `.part` whose
 *     process is gone was cut off, and is removed; another's is left alone.
 *     Gone is: no such process (ESRCH), this process (a try before), or a
 *     `.part` last written before the machine started (its pid is another
 *     process's since);
 *   - only when the folder has room for it: its pages in use, plus a tenth
 *     of that and at least 64 MB besides (COPY_SPARE), so that a copy never
 *     takes the last room the agents and the journal need. Without it, the
 *     start says so before it writes anything: under systemd's Restart= the
 *     start comes again every few seconds, and a copy that ran out of room
 *     each time filled the disk again each time. A folder whose system
 *     cannot say (statfs fails, or reports no blocks at all, as some FUSE
 *     systems do) is copied to, and the copy finds out. A Mac's purgeable
 *     space is not counted as free;
 *   - said before it starts ("Saving a copy of …"), since the start takes
 *     longer by its time;
 *   - with a marker beside the database while the copy is made and the
 *     steps run, one for each process (`<database>.schema-work.<pid>`,
 *     0600: `pid <pid>`, since when, and what it is doing; a CLI command
 *     that opens the release while the service copies has one of its own,
 *     and ends without touching the service's). `beginSchemaWork`, which
 *     `Store` calls before the room check, and ends once its steps are done
 *     or the start failed. restart.sh's and deploy-release.sh's health
 *     waits go on while the start they first saw busy is alive
 *     (`schema_work_wait` in scripts/service-env.sh). A start removes the
 *     markers of processes that are gone, as it does a `.part`;
 *   - the newest SCHEMA_COPIES_KEPT kept, the new one always among them
 *     (a clock behind the copies' times sorts it oldest). The older ones go
 *     after the new one is in place, not before: the newest older copy may
 *     be the only way back, and a full disk is said, not made room for.
 *
 * It is the release that runs the step that decides, from its own list, so
 * an install upgrading from any release gets a copy, however it upgrades.
 * Not made, no step runs: `SchemaCopyError`, and the start ends with its
 * message (src/index.ts), as it does for a database too new
 * (`SchemaTooNewError`). An upgrade's restart then fails its health check,
 * and the upgrade puts the release before back, which starts on the
 * database as it was.
 *
 * Each start that runs such a step and fails afterwards makes another copy
 * at its next try, of the database as it then is; the newest three are kept.
 *
 * Nothing is copied when no step marked `additive: false` is due, for a new
 * database (no tables yet), or for one in memory or opened read-only (no
 * step can run on it).
 */
export const SCHEMA_COPIES_KEPT = 3;

/** The room left besides the copy: a tenth of its size, and at least this. */
const COPY_SPARE = 64 * 1048576;

/** The marker beside the database while a start copies it and runs its steps: this, then `.<pid>`. */
export const SCHEMA_WORK_SUFFIX = '.schema-work';

/** A marker's name (`<database>.schema-work.<pid>`), and the file it is written as first (`.tmp`): the pid is in m[1]. */
function workName(dbFile: string): RegExp {
  return new RegExp(`^${escapeRe(basename(dbFile))}${escapeRe(SCHEMA_WORK_SUFFIX)}\\.(\\d+)(\\.tmp)?$`);
}

/** The copy could not be made, and no step was run. */
export class SchemaCopyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaCopyError';
  }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A copy's name, and nothing else: no `.part`, no `-wal`, `-shm` or `-journal` beside one. */
export function schemaCopyName(dbFile: string): RegExp {
  return new RegExp(`^${escapeRe(basename(dbFile))}\\.from-.+\\.(\\d{8}T\\d{6}Z)$`);
}

/** A copy being written, or cut off, by the process its name gives; and the files SQLite may leave beside it. */
function partName(dbFile: string): RegExp {
  return new RegExp(`^${escapeRe(basename(dbFile))}\\.from-.+\\.\\d{8}T\\d{6}Z\\.(\\d+)\\.part(-journal|-wal|-shm)?$`);
}

/** When the machine started, by its clock now. */
const bootMs = (): number => Date.now() - uptime() * 1000;

/**
 * Whether the process that wrote a file (a `.part`, the marker) is still
 * there: one that is another user's is (EPERM). Not this process (what it
 * wrote is from a try before), nor one whose file was last written before
 * the machine started: its pid is another process's since.
 */
export function writerRunning(pid: number, writtenMs?: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (writtenMs !== undefined && writtenMs < bootMs()) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string })?.code !== 'ESRCH'; }
}

const mtimeOf = (f: string): number | undefined => {
  try { return statSync(f).mtimeMs; } catch { return undefined; }
};

function userVersion(db: Database.Database): number {
  const n = Number(db.pragma('user_version', { simple: true }));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** The release that brought the database to its form, for the copy's name. */
function releaseOf(db: Database.Database, at: number): string {
  try {
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_steps'`).get()) {
      const r = db.prepare(`SELECT release FROM schema_steps WHERE step <= ? ORDER BY step DESC LIMIT 1`).get(at) as { release: string | null } | undefined;
      if (r?.release && /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(r.release)) return `v${r.release}`;
    }
  } catch { /* named by its number below */ }
  return `schema-${at}`;
}

/** `20261204T221500Z`. */
const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * Keeps `keep` copies: `made` (the copy just made, by its path), and the
 * newest others by the time in their names. Removes the rest with the files
 * SQLite keeps beside one opened since (`-wal`, `-shm`, `-journal`). Only a
 * copy's exact name counts: those files beside a copy kept, a `.part`, and
 * anything else are never one. Says what it could not remove.
 */
export function pruneSchemaCopies(dbFile: string, keep: number = SCHEMA_COPIES_KEPT, made?: string): string[] {
  const dir = dirname(dbFile);
  const re = schemaCopyName(dbFile);
  const own = made ? basename(made) : undefined;
  const copies = readdirSync(dir)
    .map((f) => ({ f, t: re.exec(f)?.[1] }))
    .filter((c): c is { f: string; t: string } => c.t !== undefined && c.f !== own)
    .sort((a, b) => b.t.localeCompare(a.t) || b.f.localeCompare(a.f));
  const failed: string[] = [];
  for (const c of copies.slice(Math.max(0, own ? keep - 1 : keep))) {
    for (const f of [c.f, `${c.f}-wal`, `${c.f}-shm`, `${c.f}-journal`]) {
      try { rmSync(join(dir, f), { force: true }); } catch (e) { failed.push(`${join(dir, f)}: ${String((e as Error)?.message ?? e)}`); }
    }
  }
  return failed;
}

/** MB, rounded up (what is needed) or down (what there is). */
const mbUp = (bytes: number): number => Math.max(1, Math.ceil(bytes / 1048576));
const mbDown = (bytes: number): number => Math.floor(bytes / 1048576);

/** What fs.statfsSync answers, as much of it as is read here. */
export type FolderRoom = (dir: string) => { bavail: number | bigint; bsize: number | bigint; blocks: number | bigint };

/** What a start is about to do: copy `file`, as it stands at `from`, before the steps `due`. */
interface CopyPlan { file: string; from: number; due: number[] }

function copyPlan(db: Database.Database, steps: readonly SchemaStep[]): CopyPlan | undefined {
  if (db.memory || db.readonly) return undefined;
  const from = userVersion(db);
  const due = steps.filter((s) => s.n > from && !s.additive).map((s) => s.n);
  if (!due.length) return undefined;
  // A new database: nothing in it to go back to.
  if (!db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get()) return undefined;
  return { file: resolve(db.name), from, due };
}

/** The marker of a start at work on the database, while it is: `doing` says what it does now, `end` removes it. */
export interface SchemaWork {
  readonly marker: string;
  doing(what: string): void;
  end(): void;
}

/**
 * Before a start copies the database and runs its steps (`Store`): its
 * marker beside it, `<database>.schema-work.<pid>`, which the health waits
 * read (above). undefined, and nothing written, when this start copies
 * nothing. The markers of processes that are gone (writerRunning) are
 * removed either way; another running process's is never touched. One that
 * cannot be written is said, and the start goes on: it only lets a wait
 * know.
 */
export function beginSchemaWork(db: Database.Database, steps: readonly SchemaStep[] = SCHEMA_STEPS,
  log: (message: string) => void = (m) => console.log(`[store] ${m}`)): SchemaWork | undefined {
  if (db.memory) return undefined;
  const file = resolve(db.name);
  const marker = `${file}${SCHEMA_WORK_SUFFIX}.${process.pid}`;
  try {
    const dir = dirname(file), names = workName(file);
    for (const f of readdirSync(dir)) {
      const m = names.exec(f);
      if (m && !writerRunning(Number(m[1]), mtimeOf(join(dir, f)))) { try { rmSync(join(dir, f), { force: true }); } catch { /* left: a wait passes it over */ } }
    }
  } catch { /* a folder that cannot be read: the start says what is wrong with it */ }
  const plan = copyPlan(db, steps);
  if (!plan) return undefined;
  const since = new Date().toISOString();
  let said = false;
  const write = (what: string): void => {
    const tmp = `${marker}.tmp`;
    try {
      writeFileSync(tmp, `pid ${process.pid}\nsince ${since}\ndoing ${what}\n`, { mode: 0o600 });
      renameSync(tmp, marker);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* said below */ }
      if (!said) log(`Could not write ${marker} (${String((e as Error)?.message ?? e)}): an upgrade's health check does not know this start is busy with the database, and may give up on it.`);
      said = true;
    }
  };
  write(`copying the database before schema ${stepsText(plan.due)}`);
  return {
    marker,
    doing: write,
    end: () => {
      try { rmSync(marker, { force: true }); } catch { /* a wait passes it over once this process is gone, and the next start removes it */ }
    },
  };
}

/**
 * Before the steps a start is about to run: the copy, when one of them is
 * marked `additive: false`. Returns its path, or undefined when none was
 * needed. Throws `SchemaCopyError`, having changed nothing in the database,
 * when it could not be made. `statfs` is the tests' fs.statfsSync.
 */
export function copyBeforeSchemaSteps(db: Database.Database, steps: readonly SchemaStep[] = SCHEMA_STEPS,
  opts: { now?: Date; keep?: number; log?: (message: string) => void; statfs?: FolderRoom } = {}): string | undefined {
  const plan = copyPlan(db, steps);
  if (!plan) return undefined;
  const { file, from, due } = plan;
  const log = opts.log ?? ((m: string) => console.log(`[store] ${m}`));
  const dir = dirname(file);
  const which = `schema ${stepsText(due)}`;
  const verb = due.length === 1 ? 'changes' : 'change';
  const release = releaseOf(db, from);
  const dest = join(dir, `${basename(file)}.from-${release}.${stamp(opts.now ?? new Date())}`);
  const part = `${dest}.${process.pid}.part`;
  // The copy's size: the pages in use, as this connection sees them (the WAL's too).
  const pages = (n: string): number => Number(db.pragma(n, { simple: true })) || 0;
  const used = Math.max(0, pages('page_count') - pages('freelist_count')) * pages('page_size');
  const want = used + Math.max(COPY_SPARE, Math.ceil(used / 10));
  const room = (): number | undefined => {
    try {
      const st = (opts.statfs ?? statfsSync)(dir);
      // No blocks at all (some FUSE systems): it cannot say, as when statfs fails.
      return Number(st.blocks) > 0 ? Number(st.bavail) * Number(st.bsize) : undefined;
    } catch { return undefined; }   // a system that cannot say: the copy finds out
  };
  const again = 'then start Hatchabot again, or upgrade again if an upgrade put the release before back';
  const failed = (why: string, full: boolean): SchemaCopyError => new SchemaCopyError(
    `Could not save a copy of ${file} before ${which}, which ${verb} it in a way a release before this one cannot read: ${why}. `
    + 'Hatchabot is not starting, and has changed nothing in the database. '
    + (full
      ? `The disk is full: the copy needs about ${mbUp(want)} MB free in ${dir} (its ${mbUp(used)} MB and room to spare). `
        + `Free some room there (the copies kept from earlier upgrades, ${basename(file)}.from-*, can go), ${again} (hatchabot doctor).`
      : `Fix that (hatchabot doctor), ${again}.`),
  );
  // A copy cut off before, by a process that is gone: never a copy, and it
  // holds the room this one needs. Another opener's, still writing, stays.
  const parts = partName(file);
  try {
    for (const f of readdirSync(dir)) {
      const m = parts.exec(f);
      if (m && !writerRunning(Number(m[1]), mtimeOf(join(dir, f)))) { try { rmSync(join(dir, f), { force: true }); } catch { /* the copy below says what is wrong */ } }
    }
  } catch { /* the copy below says what is wrong with the folder */ }
  const free = room();
  if (free !== undefined && free < want) throw failed(`only ${mbDown(free)} MB is free in ${dir}`, true);
  log(`Saving a copy of ${file} (about ${mbUp(used)} MB) before ${which}, which ${verb} it in a way a release before this one cannot read: the start waits for it.`);
  try {
    closeSync(openSync(part, 'w', 0o600));
    db.prepare('VACUUM INTO ?').run(part);
    chmodSync(part, 0o600);
    const fd = openSync(part, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(part, dest);
  } catch (e) {
    try { rmSync(part, { force: true }); } catch { /* said below */ }
    const err = e as { code?: string; message?: string };
    const why = String(err?.message ?? e);
    throw failed(why, err?.code === 'SQLITE_FULL' || err?.code === 'ENOSPC' || err?.code === 'EDQUOT' || /disk is full|no space left|quota exceeded/i.test(why));
  }
  try {
    const dfd = openSync(dir, 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* the rename is done; some systems cannot flush a folder */ }
  // Its own try: the copy is in place, and nothing here may say it is not.
  let notRemoved: string[];
  try { notRemoved = pruneSchemaCopies(file, opts.keep ?? SCHEMA_COPIES_KEPT, dest); } catch (e) { notRemoved = [`${dir}: ${String((e as Error)?.message ?? e)}`]; }
  log(`${which[0]!.toUpperCase()}${which.slice(1)} ${verb} the database in a way a release before this one cannot read, so a copy of it as it was (${release}'s form) is in ${dest}. `
    + `To go back to the release this install was on: stop Hatchabot, put that copy in place of ${file}, then install that release (the playbook, docs/troubleshooting.md: "Going back past an upgrade that changed the database's form").`);
  if (notRemoved.length) log(`Could not remove an older copy of the database (the newest ${opts.keep ?? SCHEMA_COPIES_KEPT} are kept): ${notRemoved.join('; ')}`);
  return dest;
}
