import { pendingSecretRefs, pendingSecretRef } from '../../domain/pendingSecretRefs.js';
export { pendingSecretRefs, pendingSecretRef } from '../../domain/pendingSecretRefs.js';
import { randomUUID } from 'node:crypto';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import type { AppPendingStore } from '../../store/appPendingStore.js';
import { keyedLock } from '../../util/queues.js';
import { AppError, fieldsToAsk, type AppManifest } from './apps.js';

/**
 * An app waiting for its new agent (a new agent "from a repo") keeps the values
 * it was given until it goes in. A field the manifest marks `secret` (an app
 * password, an API key) is kept in the secret store, and the row holds only
 * where: the row is plain JSON in the database, and a failed install kept it,
 * and the secret with it, for as long as the agent existed.
 *
 * Each request keeps its secrets in a place of its own (HB-1735): written
 * once, before its row, and deleted only once its row is gone, so no other
 * request's save, drop, boot move or run reads, overwrites or deletes them,
 * whatever process it runs in. They were at one place per agent and key that
 * every request shared, which a lock in one process could order but a second
 * writer could not: a drop deleted a newer request's secret, the boot move
 * wrote an older password over it, and a run read the newer one's.
 */
const REF = '$secretRef';

/**
 * Where a waiting row keeps the owner's yes to a second copy of its app on
 * one account (the route's `allowShared`), beside its values; the run reads
 * it there. A key starting with `__` is Hatchabot's own (appOwnValues).
 */
export const ALLOW_SHARED = '__allowShared';
/**
 * The values a request was given, less every key starting with `__`:
 * Hatchabot's own (ALLOW_SHARED), never the app's. Kept, a request whose
 * values held `__allowShared: true` was installed as if its owner had said
 * yes to a second copy on one account, the question never asked (HB-1755).
 */
export function appOwnValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([k]) => !k.startsWith('__')));
}

/** What a stash stored, and how to take it back. */
export interface StashedSecrets {
  /** What the row keeps: the plain values, and a reference for each secret one. */
  values: Record<string, unknown>;
  /**
   * Each ref it wrote deleted: they are this request's own, and no row
   * names them until its row is written. A delete that fails is swept at
   * the next start (sweepOrphanAgentSecrets).
   */
  undo: () => Promise<void>;
}

/**
 * Secret values of `values` moved to the secret store, in a place of this
 * request's own; what the row keeps. JSON-encoded, so a number or a list
 * comes back as it went in.
 */
export async function stashPendingSecrets(
  secrets: SecretStore, agentId: string, m: AppManifest, values: Record<string, unknown>,
): Promise<StashedSecrets> {
  const secret = new Set(fieldsToAsk(m).filter((f) => f.secret).map((f) => f.key));
  const id = randomUUID();
  const out: Record<string, unknown> = {};
  // Each ref written. Nothing held them before (they are this request's
  // own), so nothing is put back: an install waiting already keeps its own.
  const written: string[] = [];
  const undo = async (): Promise<void> => {
    for (const ref of written) await secrets.delete(ref).catch(() => {});
  };
  try {
    for (const [k, v] of Object.entries(values)) {
      if (!secret.has(k) || v === undefined || v === '') { out[k] = v; continue; }
      const ref = pendingSecretRef(agentId, id, k);
      written.push(ref);
      await secrets.put(ref, JSON.stringify(v));
      out[k] = { [REF]: ref };
    }
  } catch (e) {
    // All or none: a second value that would not store left the first one
    // with no row to name it (review, 2026-10-22). A delete that fails here
    // is swept at the next start (sweepOrphanAgentSecrets).
    await undo();
    throw e;
  }
  return { values: out, undo };
}

/**
 * The row's values with its secrets read back. A marker is honoured only at
 * this agent's own place for that key: a value typed in to look like one
 * could otherwise read any secret into the app's config.
 */
export async function resolvePendingValues(
  secrets: SecretStore, agentId: string, values: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    const isMarker = !!v && typeof v === 'object' && REF in (v as Record<string, unknown>);
    if (!isMarker) { out[k] = v; continue; }
    const ref = pendingSecretRefs(agentId, { [k]: v })[0];
    if (!ref) continue;
    let raw: string;
    try { raw = await secrets.get(ref); } catch { throw new AppError(`The value for ${k} is no longer stored; install it again and give it.`); }
    try { out[k] = JSON.parse(raw); } catch { out[k] = raw; }
  }
  return out;
}

/**
 * What forgetting a waiting install reads and writes of the store: the
 * waiting row (AppPendingStore, on the Store's connection), and nothing else.
 */
export type PendingDropStore = Pick<Store, 'retireAppSecrets' | 'transact'> & { appPending: Pick<AppPendingStore, 'getAppPending' | 'deleteAppPending'> };

/**
 * What moving old rows' secrets reads and writes of the store: every waiting
 * row as stored, and its values rewritten while it is still that row;
 * nothing else.
 */
export type OldPendingStore = { appPending: Pick<AppPendingStore, 'listAppPendingRows' | 'replaceAppPendingValues'> };

/**
 * Changes to one agent's waiting install, one at a time in this process:
 * saving a new request (its secrets, then its row), forgetting one (its row,
 * then its secrets) and a run's read of its secrets. Each request's secrets
 * are its own (HB-1735), so this is no longer what keeps one request's from
 * another's; it keeps a run from reading a request a save is replacing (its
 * secrets go as the newer row is written, and the run would fail for want of
 * them) and orders an archive's ARCHIVED before the next save looks (HB-0627).
 */
const rowLocks = keyedLock({ name: 'rowLocks' });
export function onePendingChange<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  return rowLocks.run(agentId, fn);
}

/**
 * Forget a waiting install: its row, then its secrets. Only the request read:
 * one saved meanwhile, by this process or another, keeps its row, and its
 * secrets with it (they are its own: HB-1735). Deleted before the row, they
 * went from under a newer request whose row came between this read and this
 * delete. SQLite rolls the row and its unshared values back together if a delete fails.
 *
 * `gen`: only that request (getAppPending's `gen`). An install that
 * finished forgot the request saved while it ran, and that App never went in
 * (HB-0256). False when there was nothing of it to forget.
 *
 * `inTurn`: run in the same turn on the row, once it is dropped (or there was
 * none), before any change waiting behind it looks. An archive writes
 * ARCHIVED there: written after the turn, a save whose turn came next could
 * look before it, by as little as a microtask, and save onto the archived
 * agent (HB-0627).
 */
export async function dropAppPending(store: PendingDropStore, secrets: SecretStore, agentId: string, gen?: string | null, inTurn?: () => void): Promise<boolean> {
  return onePendingChange(agentId, async () => {
    const dropped = dropAppPendingInTurn(store, secrets, agentId, gen);
    inTurn?.();
    return dropped;
  });
}

/** For a caller already in onePendingChange, so its check and the drop share that turn. */
export function dropAppPendingInTurn(store: PendingDropStore, secrets: SecretStore, agentId: string, gen?: string | null): boolean {
  const waiting = store.appPending;
  const p = waiting.getAppPending(agentId);
  return !!p && (gen === undefined || p.gen === gen) && store.transact(() => {
    if (!waiting.deleteAppPending(agentId, p.gen)) return false;
    store.retireAppSecrets(secrets, pendingSecretRefs(agentId, p.values));
    return true;
  });
}

/**
 * Rows written before v2.160.0 kept their secret values in plain text until
 * the install went in or the agent went. Move those values to the secret
 * store and leave references, as stashPendingSecrets does for a new row. The
 * row doesn't carry its manifest: `manifestFor` reads the one it would
 * install (source and ref), on this machine only. A row whose manifest can't
 * be read now is left as it is and named in `unknown`, for the next boot.
 *
 * Each row's secrets go to a place of their own (stashPendingSecrets), so a
 * newer request saved alongside, here or by another process, keeps its own:
 * at the place every request shared, the move wrote the old password over
 * the newer request's (HB-1735).
 */
export async function stashOldPendingSecrets(
  store: OldPendingStore, secrets: SecretStore, manifestFor: (source: string, ref: string) => Promise<AppManifest | undefined>,
): Promise<{ moved: string[]; unknown: string[] }> {
  const waiting = store.appPending;
  const moved: string[] = [], unknown: string[] = [];
  for (const row of waiting.listAppPendingRows()) {
    let values: Record<string, unknown>;
    try { values = JSON.parse(row.vals) as Record<string, unknown>; } catch { unknown.push(row.agentId); continue; }
    // Values still in the row itself (a marker is already a reference).
    const plain = Object.fromEntries(Object.entries(values).filter(([k, v]) =>
      !k.startsWith('__') && v !== undefined && v !== '' && !(v && typeof v === 'object' && REF in (v as Record<string, unknown>))));
    if (!Object.keys(plain).length) continue;
    const m = await manifestFor(row.source, row.ref).catch(() => undefined);
    if (!m) { unknown.push(row.agentId); continue; }
    const { values: kept, undo } = await stashPendingSecrets(secrets, row.agentId, m, plain);
    if (!pendingSecretRefs(row.agentId, kept).length) continue; // none of them secret
    // Only over the row read: a newer request saved meanwhile keeps its values.
    if (waiting.replaceAppPendingValues(row.agentId, row.vals, { ...values, ...kept })) { moved.push(row.agentId); continue; }
    // The row changed or went while its secrets were being stored: they are this move's own, and no row names them.
    await undo();
  }
  return { moved, unknown };
}
