import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { closeSync, constants as flags, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { envFilePath } from '../config/envFile.js';
import type { PublicCleanupStore } from '../store/publicCleanupStore.js';

export const FUNNEL_PORTS = [443, 8443, 10000];

/**
 * The note "public access is being turned on" (docs/public-access.md,
 * "A crash while switching"). Turning it on is several steps in two places
 * that cannot change together: Tailscale's Funnel entry, and the setting in
 * .env. This file is written BEFORE the first of them and removed after the
 * last, so a process that dies anywhere in between leaves a note of what it
 * was doing, and the next start can take all of it
 * back: Funnel's entry, the setting, the address.
 *
 * It sits beside the .env the service reads, because that is the one place
 * the running app and the doctor (which runs without the app) both know.
 */
export interface SwitchTarget { port: number; funnelPort: number }

export interface PublicIntent extends SwitchTarget {
  /** When the switch began (ISO). */
  at?: string;
  /** Other targets recorded before retrying with changed ports, each with its mark once verified gone. */
  additionalTargets?: CleanupTarget[];
  /**
   * "On" wrote this note and has not yet reached its Funnel step: its own
   * target (the first) was never handed to Funnel, so a cleanup from this
   * note never removes it (HB-1707). Absent: Funnel may have been changed.
   */
  beforeFunnel?: true;
  /** Releasing a held-Off mark transfers its startup verification to this note. */
  verifyPrivate?: true;
  /**
   * The first target was verified gone by an earlier pass, as `verified` on
   * the others and in the store's record (CleanupTarget): later passes remove
   * it only where it lands on the public listener (HB-1722 review 1). A note
   * without it, from before, counts as never verified; a release before
   * ignores it, and reads the ports alone.
   */
  verified?: true;
  pid?: number;
}

/** The .env's path: one rule for every writer of the file (src/config/envFile.ts). */
export { envFilePath };
export const publicIntentPath = (envPath: string = envFilePath()): string => `${envPath}.public-access-pending`;

function validPorts(v: Partial<SwitchTarget> | null): v is SwitchTarget {
  return !!v && typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 1 && v.port <= 65535
    && typeof v.funnelPort === 'number' && FUNNEL_PORTS.includes(v.funnelPort);
}

function validIntent(v: Partial<PublicIntent> | null): v is PublicIntent {
  const additional = v?.additionalTargets;
  return validPorts(v) && (additional === undefined || Array.isArray(additional) && additional.every(validPorts));
}

/** Every target of a note, the first one first, each with its mark once verified gone. */
export function switchTargets(note: PublicIntent): CleanupTarget[] {
  return [{ port: note.port, funnelPort: note.funnelPort, ...(note.verified === true ? { verified: true as const } : {}) }, ...(note.additionalTargets ?? [])];
}

/** The ports alone: a mark added since is the same switch. */
const portPairs = (note: PublicIntent): string => JSON.stringify(switchTargets(note).map(({ port, funnelPort }) => ({ port, funnelPort })));

function checkExpected(current: PublicIntent | undefined, expected: PublicIntent): void {
  if (!current || portPairs(current) !== portPairs(expected)) {
    throw Object.assign(new Error('Switch ports changed'), { code: 'EBUSY' });
  }
}

export function writePublicIntent(intent: Omit<PublicIntent, 'at' | 'pid'>, envPath: string = envFilePath(), expected?: PublicIntent): void {
  if (!validIntent(intent)) throw Object.assign(new Error('Invalid switch ports'), { code: 'EINVAL' });
  // Starting a switch needs a settings file. An existing journal still needs
  // to remember failed targets when that file has gone missing.
  if (!expected) statSync(envPath);
  if (expected?.verifyPrivate) intent = { ...intent, verifyPrivate: true };
  const note = publicIntentPath(envPath), tmp = `${note}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });
    if (expected) checkExpected(readPublicIntent(envPath), expected);
    renameSync(tmp, note);
  } finally { rmSync(tmp, { force: true }); }
}

/** Only ENOENT means no switch. Keep unreadable notes for the next recovery. */
export function readPublicIntent(envPath: string = envFilePath()): PublicIntent | undefined {
  let fd: number;
  try { fd = openSync(publicIntentPath(envPath), flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let raw: string;
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error('Invalid switch note type'), { code: 'EINVAL' });
    raw = readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
  try {
    const v = JSON.parse(raw) as Partial<PublicIntent> | null;
    if (validIntent(v)) {
      // Only the port pairs, their marks and the age are needed to recover. Never copy other note text into a report.
      const at = typeof v.at === 'string' ? Date.parse(v.at) : NaN;
      const additionalTargets = v.additionalTargets?.map(markedTarget);
      const { verified } = markedTarget(v);
      return { port: v.port, funnelPort: v.funnelPort, ...(v.verifyPrivate === true ? { verifyPrivate: true } : {}), ...(additionalTargets?.length ? { additionalTargets } : {}), ...(v.beforeFunnel === true ? { beforeFunnel: true } : {}), ...(verified ? { verified } : {}), ...(Number.isFinite(at) ? { at: new Date(at).toISOString() } : {}) };
    }
  } catch { /* an incomplete document is unreadable too */ }
  throw Object.assign(new Error('Invalid switch note'), { code: 'EINVAL' });
}

export function clearPublicIntent(envPath: string = envFilePath(), expected?: PublicIntent): void {
  const current = readPublicIntent(envPath);
  if (!current) return;
  if (expected) checkExpected(current, expected);
  rmSync(publicIntentPath(envPath), { force: true });
}

/**
 * A target of a cleanup the store or the note holds. `verified`: an earlier
 * pass saw Hatchabot's own forward there gone, so whatever Funnel publishes
 * at that HTTPS port now is someone else's unless it lands on the public
 * listener. A record or a note without it (one written before HB-1707's
 * review 2, or HB-1722's review 1 for a note) counts as never verified.
 */
export interface CleanupTarget extends SwitchTarget { verified?: true }
/** A target as read from the note or the store: its ports, and its mark only when that is `true`. */
function markedTarget({ port, funnelPort, verified }: SwitchTarget & { verified?: unknown }): CleanupTarget {
  return { port, funnelPort, ...(verified === true ? { verified: true as const } : {}) };
}
const cleanupJson = (targets: CleanupTarget[]): string =>
  JSON.stringify(targets.map(({ port, funnelPort, verified }) => ({ port, funnelPort, ...(verified === true ? { verified } : {}) })));

/**
 * The cleanup the note could not keep, held in the store beside the data
 * (src/store/publicCleanupStore.ts, HB-1707): every target of it, those
 * still to remove and those verified gone, and by being there, that public
 * access was decided off. Unreadable content throws EINVAL and is kept, like
 * an unreadable note.
 */
export function readCleanupRecord(store: PublicCleanupStore): CleanupTarget[] | undefined {
  const row = store.publicCleanup();
  if (!row) return undefined;
  let targets: unknown;
  try { targets = JSON.parse(row.targets); } catch { /* checked below */ }
  if (Array.isArray(targets) && targets.every(validPorts)) {
    return targets.map(markedTarget);
  }
  throw Object.assign(new Error('Invalid cleanup record'), { code: 'EINVAL' });
}

export function keepCleanupRecord(store: PublicCleanupStore, targets: CleanupTarget[]): void {
  if (!targets.every(validPorts)) throw Object.assign(new Error('Invalid switch ports'), { code: 'EINVAL' });
  store.keepPublicCleanup(cleanupJson(targets), new Date().toISOString());
}

/** Gone only while it still holds `expected`: a record changed meanwhile stays (EBUSY). */
export function releaseCleanupRecord(store: PublicCleanupStore, expected: CleanupTarget[]): void {
  if (!store.releasePublicCleanup(cleanupJson(expected))) {
    throw Object.assign(new Error('Cleanup record changed'), { code: 'EBUSY' });
  }
}

/** A switch takes seconds. A note older than this is a switch that died, not one in progress. */
export const PUBLIC_INTENT_STALE_MS = 5 * 60_000;
export function publicIntentIsStale(intent: Partial<PublicIntent>, now = Date.now()): boolean {
  const at = Date.parse(String(intent.at ?? ''));
  return !Number.isFinite(at) || now - at > PUBLIC_INTENT_STALE_MS || at > now + 60_000;
}

/** Only a known errno can leave the machine with a switch failure. */
export function switchErrorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'EIO';
}
