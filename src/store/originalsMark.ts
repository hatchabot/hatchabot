import type Database from 'better-sqlite3';

/** The store's database, without the store. */
type HasDb = { rawDb(): Database.Database };

/**
 * Its owner's look at an agent's saved originals (HB-1948): the checked map
 * inside `param_files.originalHashes`, written whole, in one statement, and
 * nothing else. Never the fingerprints beside it (`soul`, `agents`): a look
 * says a text is the agent's own, not that it is what setup saved (HB-1696),
 * so a text changed since setup, or one setup kept no fingerprint of, stays
 * as it was. A row with no fingerprints at all is left alone. The caller
 * reads the row again and checks each hash in the same transaction
 * (src/orchestrator/definition/savedOriginals.ts). Whether it was written.
 */
export function writeOriginalsChecked(store: HasDb, agentId: string, checked: { soul?: string; agents?: string }): boolean {
  return store.rawDb().prepare(`UPDATE agents SET param_files = json_set(param_files, '$.originalHashes.checked', json(?)), updated_at = ?
    WHERE id = ? AND json_type(param_files, '$.originalHashes') = 'object'`)
    .run(JSON.stringify(checked), new Date().toISOString(), agentId).changes > 0;
}
