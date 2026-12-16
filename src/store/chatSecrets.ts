import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ChatCredentialError, type SecretStore } from '../secrets/secretStore.js';
import { pendingSecretRefs } from '../domain/pendingSecretRefs.js';

// Also protect older references shared with a peer or another feature. Telegram's
// pool is created lazily, and the stocking CLI can open just the pool database.
export const SECRET_REF_TABLES = [
  'agent_env', 'ai_profiles', 'channels', 'connection_cleanups', 'connections',
  'data_source_removals', 'data_sources', 'discord_bots', 'peers', 'telegram_pool',
] as const;

export function rowNamesChatSecret(db: Database.Database, ref: string): boolean {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const table of SECRET_REF_TABLES) {
    if (!exists.get(table)) continue;
    if (db.prepare(`SELECT 1 FROM ${table} WHERE secret_ref = ? LIMIT 1`).get(ref)) return true;
  }
  if (!ref.startsWith('app-pending/') || !exists.get('agent_app_pending')) return false;
  const rows = db.prepare('SELECT agent_id, vals FROM agent_app_pending WHERE json_valid(vals)').iterate() as Iterable<{ agent_id: string; vals: string }>;
  for (const row of rows) {
    const values = JSON.parse(row.vals);
    if (values && pendingSecretRefs(row.agent_id, values).includes(ref)) return true;
  }
  return false;
}

// One service owns setup and farewells. The CLI only changes committed pool rows.
// A fresh process has no holders and sweeps abandoned per-attempt references.
const chatSecretHolds = new WeakMap<Database.Database, Map<string, number>>();

export function heldChatSecret(db: Database.Database, ref: string): boolean {
  return !!chatSecretHolds.get(db)?.has(ref);
}

export function retireChatSecrets(db: Database.Database, secrets: SecretStore, change: () => (string | undefined)[]): void {
  db.transaction(() => {
    for (const ref of new Set(change())) {
      if (!ref || heldChatSecret(db, ref) || rowNamesChatSecret(db, ref)) continue;
      if (!secrets.deleteOn) throw new Error('Chat credential deletion requires the row database connection.');
      secrets.deleteOn(db, ref);
    }
  }).immediate();
}

export function holdChatSecret(db: Database.Database, secrets: SecretStore, ref: string) {
  let holds = chatSecretHolds.get(db);
  if (!holds) chatSecretHolds.set(db, holds = new Map());
  const counts = holds;
  counts.set(ref, (counts.get(ref) ?? 0) + 1);
  let finished = false;
  return { ref, finish: async () => {
    if (finished) return;
    finished = true;
    const left = counts.get(ref)! - 1;
    if (left) counts.set(ref, left);
    else counts.delete(ref);
    retireChatSecrets(db, secrets, () => [ref]);
  } };
}

export async function stageChatSecret(db: Database.Database, secrets: SecretStore, base: string, value: string) {
  const attempt = holdChatSecret(db, secrets, `${base}/${randomUUID()}`);
  try { await secrets.put(attempt.ref, value); }
  catch {
    try { await attempt.finish(); }
    catch { /* The start retries an unowned attempt whose deletion SQLite refused. */ }
    throw new ChatCredentialError('CHAT_WRITE_FAILED', 'Could not store the chat credential.');
  }
  return attempt;
}

type SaveSpare = (writeRow: (storedRef: string) => (string | undefined)[] | void) => void;

/** Run the authorization, credential write, row handoff and retirement under one SQLite write lock. */
export function writeChatSecret<T>(
  db: Database.Database, secrets: SecretStore, ref: string, value: string, handover: (commit: SaveSpare) => T,
): T {
  return db.transaction(() => handover(writeRow => {
    const destination = rowNamesChatSecret(db, ref) || heldChatSecret(db, ref) ? `${ref}/${randomUUID()}` : ref;
    if (!secrets.putWithRow) throw new Error('Chat credential storage requires the row database connection.');
    secrets.putWithRow(db, destination, value, () => {
      const retired = writeRow(destination) ?? [];
      retireChatSecrets(db, secrets, () => retired.filter(key => key !== destination));
    });
  })).immediate();
}

export async function withSpareSecret<T>(
  db: Database.Database, secrets: SecretStore, ref: string, value: string, handover: (commit: SaveSpare) => T,
): Promise<T> {
  return writeChatSecret(db, secrets, ref, value, handover);
}
