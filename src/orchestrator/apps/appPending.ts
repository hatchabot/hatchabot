import type { SecretStore } from '../../secrets/secretStore.js';
import type { AppPendingStore } from '../../store/appPendingStore.js';
import { keyedLock } from '../../util/queues.js';
import { AppError, fieldsToAsk, type AppManifest } from './apps.js';

/**
 * An app waiting for its new agent (a new agent "from a repo") keeps the values
 * it was given until it goes in. A field the manifest marks `secret` (an app
 * password, an API key) is kept in the secret store, and the row holds only
 * where: the row is plain JSON in the database, and a failed install kept it,
 * and the secret with it, for as long as the agent existed.
 */
const REF = '$secretRef';

/** Where one waiting secret value is kept. */
export const pendingSecretRef = (agentId: string, key: string): string => `app-pending/${agentId}/${key}`;

/** What a stash stored, and how to take it back. */
export interface StashedSecrets {
  /** What the row keeps: the plain values, and a reference for each secret one. */
  values: Record<string, unknown>;
  /**
   * Each ref it wrote back as it was: what it held put back, or deleted when it
   * held nothing. `keep` false for a ref deletes it whatever it held (no row
   * names it any more). A delete that fails is swept at the next start.
   */
  undo: (keep?: (ref: string) => boolean) => Promise<void>;
}

/**
 * Secret values of `values` moved to the secret store; what the row keeps.
 * JSON-encoded, so a number or a list comes back as it went in.
 */
export async function stashPendingSecrets(
  secrets: SecretStore, agentId: string, m: AppManifest, values: Record<string, unknown>,
): Promise<StashedSecrets> {
  const secret = new Set(fieldsToAsk(m).filter((f) => f.secret).map((f) => f.key));
  const out: Record<string, unknown> = {};
  // Each ref written, with what it held before: an install waiting already
  // (being replaced) keeps its row when this fails, and names the same refs.
  const written: Array<{ ref: string; was: string | undefined }> = [];
  const undo = async (keep: (ref: string) => boolean = () => true): Promise<void> => {
    for (const { ref, was } of written) {
      await (was === undefined || !keep(ref) ? secrets.delete(ref) : secrets.put(ref, was)).catch(() => {});
    }
  };
  try {
    for (const [k, v] of Object.entries(values)) {
      if (!secret.has(k) || v === undefined || v === '') { out[k] = v; continue; }
      const ref = pendingSecretRef(agentId, k);
      let was: string | undefined;
      try { was = await secrets.get(ref); } catch { /* none (or unreadable): deleted on failure, as before */ }
      await secrets.put(ref, JSON.stringify(v));
      written.push({ ref, was });
      out[k] = { [REF]: ref };
    }
  } catch (e) {
    // All or none: a second value that would not store left the first one
    // with no row to name it (review, 2026-10-22). One the waiting install
    // still names is put back as it was, not deleted (final audit,
    // 2026-10-22). A delete that fails here is swept at the next start
    // (sweepOrphanAgentSecrets).
    await undo();
    throw e;
  }
  return { values: out, undo };
}

/** The secret refs a row names: only this agent's own, one per key, whatever else the row says. */
export function pendingSecretRefs(agentId: string, values: Record<string, unknown>): string[] {
  return Object.entries(values).flatMap(([k, v]) => {
    const ref = v && typeof v === 'object' ? (v as Record<string, unknown>)[REF] : undefined;
    return ref === pendingSecretRef(agentId, k) ? [ref] : [];
  });
}

/**
 * The row's values with its secrets read back. A marker is honoured only at
 * this agent's own ref for that key: a value typed in to look like one could
 * otherwise read any secret into the app's config.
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
export type PendingDropStore = { appPending: Pick<AppPendingStore, 'getAppPending' | 'deleteAppPending'> };

/**
 * What moving old rows' secrets reads and writes of the store: every waiting
 * row as stored, its values rewritten while it is still that row, and whether
 * it is there at all; nothing else.
 */
export type OldPendingStore = { appPending: Pick<AppPendingStore, 'listAppPendingRows' | 'replaceAppPendingValues' | 'getAppPending'> };

/**
 * Changes to one agent's waiting install, one at a time: saving a new request
 * (its secrets, then its row) and forgetting one (its secrets, then its row).
 * The secret refs are per agent and key, so a run that finished and forgot its
 * request while a newer one was being saved deleted the newer one's secrets
 * (HB-0256).
 */
const rowLocks = keyedLock();
export function onePendingChange<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  return rowLocks.run(agentId, fn);
}

/**
 * Forget a waiting install: its secrets first, then its row. A secret that
 * would not delete is not forgotten: no row names it once the row is gone,
 * and sweepOrphanAgentSecrets removes it at the next start (review,
 * 2026-10-22). The row cannot wait for it: kept, the install would run again.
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
  const waiting = store.appPending;
  return onePendingChange(agentId, async () => {
    const dropped = await (async () => {
      const p = waiting.getAppPending(agentId);
      if (!p || (gen !== undefined && p.gen !== gen)) return false;
      for (const ref of pendingSecretRefs(agentId, p.values)) await secrets.delete(ref).catch(() => {});
      // Only the request read: one saved while its secrets went stays.
      return waiting.deleteAppPending(agentId, p.gen);
    })();
    inTurn?.();
    return dropped;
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
 * Run before anything else touches waiting installs (the refs are per agent
 * and key, so a row rewritten alongside would share them).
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
      k !== '__allowShared' && v !== undefined && v !== '' && !(v && typeof v === 'object' && REF in (v as Record<string, unknown>))));
    if (!Object.keys(plain).length) continue;
    const m = await manifestFor(row.source, row.ref).catch(() => undefined);
    if (!m) { unknown.push(row.agentId); continue; }
    const { values: kept } = await stashPendingSecrets(secrets, row.agentId, m, plain);
    if (!pendingSecretRefs(row.agentId, kept).length) continue; // none of them secret
    // Only over the row read: a newer request saved meanwhile keeps its values.
    if (waiting.replaceAppPendingValues(row.agentId, row.vals, { ...values, ...kept })) { moved.push(row.agentId); continue; }
    // The row went while its secrets were being stored: they would be left behind.
    if (!waiting.getAppPending(row.agentId)) for (const ref of pendingSecretRefs(row.agentId, kept)) await secrets.delete(ref).catch(() => {});
  }
  return { moved, unknown };
}
