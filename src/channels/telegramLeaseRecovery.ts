import type Database from 'better-sqlite3';

const archives = `FROM operations o WHERE o.agent_id = telegram_pool.leased_to AND o.kind = 'archive'`;
const recordedHandoff = `EXISTS (SELECT 1 FROM operations o WHERE o.kind = 'archive'
  AND json_extract(o.params, '$.accountId') = username COLLATE NOCASE
  AND json_extract(o.params, '$.leaveToCopy') = 1 AND (leased_at IS NULL OR leased_at <= o.updated_at))`;

/** A legacy restore could reconnect the copy's bot. Keep its credential until the replacement commits. */
export function telegramLeaseHandedOff(db: Database.Database, username: string, agentId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM telegram_pool WHERE username = ? COLLATE NOCASE AND leased_to = ?
    AND (left_to_copy IS NOT NULL OR ${recordedHandoff})`).get(username, agentId);
}

/** Return an interrupted claim only when every spelling has a known local history. */
export function returnUnusedTelegramLeases(db: Database.Database, connectedTo: string, idleName: string, renameAfter: string): number {
  // Older databases may have several spellings. A protected lease reserves the
  // handle across all of them. Return only the leased rows selected by exact key.
  return db.prepare(`WITH protected AS MATERIALIZED (
    SELECT p.username FROM telegram_pool p LEFT JOIN agents a ON a.id = p.leased_to
    WHERE p.left_to_copy IS NOT NULL OR p.leased_to IS NOT NULL AND (a.id IS NULL OR a.state IN ('DELETING', 'DELETED')
      OR a.migrated_to IS NOT NULL OR a.exported_at IS NOT NULL OR a.pool_export_uncertain != 0
      OR EXISTS (SELECT 1 FROM operations o WHERE o.agent_id = a.id AND o.kind = 'export')
      OR EXISTS (SELECT 1 FROM agent_holds h WHERE h.agent_id = a.id AND h.kind = 'docker-elsewhere')
      OR EXISTS (SELECT 1 FROM operations o WHERE o.agent_id = a.id AND o.kind = 'archive'
        AND o.status IN ('queued', 'running', 'held', 'interrupted')))
  ) UPDATE telegram_pool SET leased_to = NULL, leased_at = NULL, left_to_copy = NULL,
      desired_name = ?, rename_after = ?
    WHERE leased_to IS NOT NULL AND username COLLATE NOCASE NOT IN (SELECT username FROM protected)
      AND ${connectedTo} IS NULL`).run(idleName, renameAfter).changes;
}

/** Keep the copy's identity reserved even after restore or operations pruning. */
export function markTelegramCopyLeases(db: Database.Database): number {
  // Persist recorded handoffs even after Restore cleared exported_at. Operation
  // history can be pruned, whereas the mark stays with the lease until retirement.
  return db.prepare(`WITH handed_off AS MATERIALIZED (
    SELECT lower(username) AS handle, min(leased_to) AS holder FROM telegram_pool WHERE leased_to IS NOT NULL AND (
      left_to_copy IS NOT NULL OR ${recordedHandoff}
      OR (leased_to IN (SELECT id FROM agents WHERE state = 'ARCHIVED')
        AND (username = (SELECT json_extract(o.params, '$.accountId') ${archives} ORDER BY o.requested_at DESC, o.rowid DESC LIMIT 1) COLLATE NOCASE
          OR NOT EXISTS (SELECT 1 ${archives})))) GROUP BY lower(username))
    UPDATE telegram_pool SET leased_to = coalesce(leased_to, holder), left_to_copy = coalesce(leased_to, holder)
      FROM handed_off WHERE username = handle COLLATE NOCASE AND (leased_to IS NULL OR left_to_copy IS NOT leased_to)
      AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.kind = 'telegram'
        AND c.account_id = handle COLLATE NOCASE AND c.agent_id = coalesce(telegram_pool.leased_to, holder))`).run().changes;
}

/** SQLite trigger messages and unknown backend codes may contain private data. */
export function leaseRecoveryErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const allowed = ['SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_READONLY', 'SQLITE_FULL', 'SQLITE_CONSTRAINT_TRIGGER'];
  return typeof code === 'string' && allowed.includes(code) ? code : 'DATABASE_ERROR';
}
