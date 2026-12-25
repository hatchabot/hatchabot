import type Database from 'better-sqlite3';
import { DERIVED_HERE, INTERRUPTED_REBUILD, type DerivedImage, type DerivedImageStatus } from '../domain/types.js';

/**
 * The derived images' rows: their reads, and the writes Store makes of them.
 *
 * Every write here of a row bumps `machine_rev` (HB-1572). A write of a
 * record's base, base packages, lines or build time that leaves it as it
 * was is one by a release that does not know the column (v2.210.0 after a
 * rollback, or SQL by hand), and the trigger of schema step 161 then makes
 * the record's machine unknown: what the record now describes may not be
 * the image on the machine it named.
 */

function rowToDerivedImage(r: any): DerivedImage {
  return {
    name: r.name,
    tag: r.tag,
    base: r.base,
    basePackages: String(r.base_packages ?? '').split(' ').filter(Boolean),
    dockerfile: r.dockerfile,
    buildId: r.build_id ?? undefined,
    status: r.status,
    error: r.error ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    builtAt: r.built_at ?? null,
    machine: typeof r.machine === 'string' ? r.machine : null,
  };
}

export function readDerivedImage(db: Database.Database, name: string): DerivedImage | undefined {
  const row = db.prepare('SELECT * FROM derived_images WHERE name = ?').get(name);
  return row ? rowToDerivedImage(row) : undefined;
}

export function readDerivedImages(db: Database.Database): DerivedImage[] {
  return db.prepare('SELECT * FROM derived_images ORDER BY name').all().map(rowToDerivedImage);
}

export interface DerivedImageWrite {
  buildId?: string;
  name: string;
  tag: string;
  base: string;
  basePackages?: string[];
  dockerfile: string;
  createdBy: string;
  /** The machine of its own build (DERIVED_HERE, or a runner's host id); left out, not known. */
  machine?: string | null;
}

/**
 * Create or replace a derived image record, resetting it to BUILDING. Same
 * name = same tag, so a re-derive under an existing name rebuilds in place
 * (and the agents pinned to that tag pick up the new build on next rebuild).
 * `basePackages` left out: a new record has none, a replaced one keeps its own.
 */
export function upsertDerivedRow(db: Database.Database, rec: DerivedImageWrite): void {
  db.prepare(
    `INSERT INTO derived_images (name, build_id, tag, base, base_packages, dockerfile, status, error, created_by, created_at, built_at, machine)
     VALUES (@name, @buildId, @tag, @base, COALESCE(@basePackages, ''), @dockerfile, 'BUILDING', NULL, @createdBy, @now, NULL, @machine)
     ON CONFLICT(name) DO UPDATE SET
       build_id = excluded.build_id, tag = excluded.tag, base = excluded.base, dockerfile = excluded.dockerfile,
       base_packages = COALESCE(@basePackages, derived_images.base_packages),
       status = 'BUILDING', error = NULL, machine = excluded.machine, machine_rev = derived_images.machine_rev + 1`,
  ).run({ ...rec, buildId: rec.buildId ?? null, basePackages: rec.basePackages ? rec.basePackages.join(' ') : null, machine: rec.machine ?? null, now: new Date().toISOString() });
}

/** What an own build ends with (finishDerivedRow). */
export interface DerivedBuildDone {
  /** The image it was built on, on its machine, and the packages laid on that before its lines (HB-0986). */
  base: string;
  basePackages: readonly string[];
  /** DERIVED_HERE, or a runner's host id. */
  machine: string;
  /** A Rebuild here of a record built elsewhere, which wrote nothing at its start: its lines and its build. */
  dockerfile?: string;
  buildId?: string;
}

/**
 * An own build's end, in one statement (HB-1572): its base and base
 * packages, its machine, READY and when. In two, a record was READY with
 * another build's base between them. False: the record is gone.
 */
export function finishDerivedRow(db: Database.Database, name: string, done: DerivedBuildDone): boolean {
  return db.prepare(
    `UPDATE derived_images SET base = @base, base_packages = @basePackages, machine = @machine,
       dockerfile = COALESCE(@dockerfile, dockerfile), build_id = COALESCE(@buildId, build_id),
       status = 'READY', error = NULL, built_at = @now, machine_rev = machine_rev + 1
     WHERE name = @name`,
  ).run({ name, base: done.base, basePackages: done.basePackages.join(' '), machine: done.machine,
    dockerfile: done.dockerfile ?? null, buildId: done.buildId ?? null, now: new Date().toISOString() }).changes > 0;
}

/** BUILDING claims an existing image for an import. A late outcome from a named build only updates its own row. */
export function setDerivedStatusRow(db: Database.Database, name: string, status: DerivedImageStatus, error?: string | null, expectedBuild?: string): boolean {
  return db.prepare(
    `UPDATE derived_images SET status = @status, error = @error,
     build_id = CASE WHEN @status = 'BUILDING' THEN NULL ELSE build_id END,
     built_at = CASE WHEN @status = 'READY' THEN @now ELSE built_at END, machine_rev = machine_rev + 1
     WHERE name = @name AND (@expectedBuild IS NULL OR build_id = @expectedBuild)`,
  ).run({ status, error: error ?? null, now: new Date().toISOString(), name, expectedBuild: expectedBuild ?? null }).changes > 0;
}

/**
 * At service start: a build that was running when the process ended never
 * finishes. One of a runner's record was an import's onto that runner, which
 * the start undoes: import it again, or delete it (HB-1572). One of this
 * machine's, or of a record whose machine is not known (a build of an older
 * release cut off by the upgrade's restart, or an import's repair, which a
 * Rebuild here also repairs), is pressed Rebuild for, as before.
 */
export function failInterruptedDerivedRows(db: Database.Database): number {
  return db.prepare(`UPDATE derived_images SET status = 'FAILED', machine_rev = machine_rev + 1,
    error = CASE WHEN machine IS NULL OR machine = ? THEN ? ELSE 'interrupted by a restart — import it again, or delete it' END
    WHERE status = 'BUILDING'`).run(DERIVED_HERE, INTERRUPTED_REBUILD).changes;
}

/**
 * A Rebuild here of a record built elsewhere writes the record only as it
 * succeeds (HB-1572): when it does not, how it ended goes in the record's
 * error and nowhere else, so its status, lines, base and machine stay as they
 * were, and its lines still travel. Its start writes INTERRUPTED_REBUILD, what
 * a restart in the middle leaves; its failure writes why it failed; its
 * success clears it (finishDerivedRow). Never over a build of the record
 * since (`since`: its build time as the Rebuild began), nor while one is
 * building it. A READY record with an error is that: its last Rebuild here
 * did not finish, and nothing changed. False: nothing written.
 */
export function noteDerivedRebuildRow(db: Database.Database, name: string, error: string, since: string | null): boolean {
  return db.prepare(`UPDATE derived_images SET error = @error, machine_rev = machine_rev + 1
     WHERE name = @name AND status <> 'BUILDING' AND built_at IS @since`).run({ name, error, since }).changes > 0;
}

/** A removed runner's records name no machine: a runner paired again is another row (HB-1572). */
export function forgetDerivedMachine(db: Database.Database, hostId: string): void {
  db.prepare(`UPDATE derived_images SET machine = NULL, machine_rev = machine_rev + 1 WHERE machine = ?`).run(hostId);
}
