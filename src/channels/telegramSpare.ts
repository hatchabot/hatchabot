import type Database from 'better-sqlite3';
import type { SecretStore } from '../secrets/secretStore.js';
import { withSpareSecret } from '../store/chatSecrets.js';

export class TelegramParkConflict extends Error {}

/** The pool is created lazily. Once it names a bot, setup needs the lease and
 * credential it was actually given. Read this under the channel insert's write lock. */
export function telegramPoolAllowsSetup(db: Database.Database, username: string, agentId: string, secretRef: string, requiresLease = false): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'telegram_pool'").get()) return !requiresLease;
  const matches = db.prepare('SELECT leased_to, secret_ref, left_to_copy FROM telegram_pool WHERE username = ? COLLATE NOCASE')
    .all(username) as Array<{ leased_to: string | null; secret_ref: string; left_to_copy: string | null }>;
  if (!matches.length) return !requiresLease;
  if (matches.some(row => row.left_to_copy !== null || (row.leased_to !== null && row.leased_to !== agentId))) return false;
  return matches.some(row => row.leased_to === agentId && row.secret_ref === secretRef);
}

export interface TelegramParkOptions {
  afterPark?: () => void;
  checkPark?: () => void;
  handoff?: { agentId: string; secretRef: string };
}

/** Park a verified token. A channel handing over its username-keyed token can still
 * name it until detach or archive finishes. Switch that reference with the pool row. */
export async function parkTelegramSpare(
  db: Database.Database, secrets: SecretStore, asGiven: string, token: string, ownerId: string | null,
  hasChannels: () => boolean, options: TelegramParkOptions,
): Promise<void> {
  const username = asGiven.toLowerCase();
  const canonical = `telegram/bot/${username}`;
  await withSpareSecret(db, secrets, canonical, token, commit => {
    commit(storedRef => db.transaction(() => {
      options.checkPark?.();
      const handoff = options.handoff;
      // CLI stocking and imports compete on the same identity. Read the channel
      // under the pool insert's write lock, beside the credential write.
      if (hasChannels() && db.prepare(`SELECT 1 FROM channels c JOIN agents a ON a.id = c.agent_id
        WHERE c.kind = 'telegram' AND c.account_id = ? COLLATE NOCASE AND a.state != 'DELETED'
          AND (c.agent_id IS NOT ? OR c.secret_ref IS NOT ?)`)
        .get(username, handoff?.agentId ?? null, handoff?.secretRef ?? null)) {
        throw new TelegramParkConflict(`@${username} is the live identity of an agent.`);
      }
      if (db.prepare('SELECT 1 FROM telegram_pool WHERE username = ? COLLATE NOCASE AND leased_to IS NOT NULL').get(username)) {
        throw new TelegramParkConflict('That bot is already leased to an agent.');
      }
      const previous = db.prepare('SELECT secret_ref, owner_id FROM telegram_pool WHERE username = ?').get(username) as
        { secret_ref: string; owner_id: string | null } | undefined;
      const house = handoff && hasChannels() && db.prepare(`SELECT 1 FROM channels WHERE kind = 'telegram'
        AND agent_id = ? AND secret_ref = ? AND json_extract(settings, '$.pooledShared') = 1`).get(handoff.agentId, handoff.secretRef);
      db.prepare(`INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES (?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET secret_ref = excluded.secret_ref, owner_id = excluded.owner_id`)
        .run(username, storedRef, house ? null : ownerId);
      if (hasChannels() && handoff && handoff.secretRef !== storedRef) {
        db.prepare(`UPDATE channels SET secret_ref = ? WHERE kind = 'telegram'
          AND agent_id = ? AND account_id = ? COLLATE NOCASE AND secret_ref = ?`)
          .run(storedRef, handoff.agentId, username, handoff.secretRef);
      }
      options.afterPark?.();
      return [previous?.secret_ref, handoff?.secretRef, canonical];
    }).immediate());
  });
}

/** Legacy rows can share the handle, the credential reference, or both. Only
 * unanimous ownership permits an account other than the machine owner to read it. */
export function telegramCredentialOwner(agentOwner: string, channel: { accountId: string; secretRef: string; settings?: Record<string, unknown> },
  pool: { username: string; secretRef: string; ownerId?: string | null }[]): string | null {
  if (channel.settings?.pooledShared === true) return null;
  const matches = pool.filter(row => row.secretRef === channel.secretRef || row.username.toLowerCase() === channel.accountId.toLowerCase());
  if (!matches.length) return agentOwner;
  const owner = matches[0]!.ownerId;
  return matches.every(row => row.ownerId === owner) ? owner ?? null : null;
}
