import type Database from 'better-sqlite3';
import type { AgentEnvStore } from './agentEnvStore.js';
import type { ContextResetStore } from './contextResetStore.js';

/**
 * The stores whose own operations forget a deleted agent's rows, for the
 * tables they hold; the rest of AGENT_CLEANUP's tables Store clears itself
 * (what an agent leaves stays on Store, as each feature store's comment
 * says). Store is one.
 */
export interface AgentRowStores {
  agentEnv: Pick<AgentEnvStore, 'forgetAgentEnv' | 'forgetDeletedAgentsEnv'>;
  contextResets: Pick<ContextResetStore, 'forgetContextReset' | 'forgetDeletedContextResets'>;
}

/**
 * What a deleted agent leaves in each column that names an agent (HB-1661),
 * as OWNER_CLEANUP (ownerCleanup.ts) says it for an account's. One list, used
 * both by an agent's delete (Store.scrubAgentResidue, which every path that
 * makes an agent DELETED runs first: the delete route, an import or a copy
 * undone) and by the start's sweep of every deleted agent (Store's
 * #sweepDeletedAgents), which clears what an older release's delete left. So
 * neither names a table by hand, and a table one of them forgot is no longer
 * possible:
 *  - clear: its rows go, deleted by Store where the column (or `named`, the
 *    SQL of the agent id a row names) is the agent. `alsoArchived`: the
 *    start's sweep takes an archived agent's too, for the reason given;
 *  - forget/sweep: its rows go, by the table's own store (one agent, every
 *    deleted one);
 *  - byDelete: the row is not the agent's own, and the delete route decides
 *    it (the reason says how), knowing what the scrub cannot (what the owner
 *    asked, a downloaded copy), and leaves none naming the tombstone. The
 *    start's sweep empties the column of what an older release's delete
 *    left, at every start (a rollback's delete may leave more), except for a
 *    tombstone `unless` (SQL on its row in agents) holds;
 *  - keep: the rows stay, for the reason given; `pruned`: some go at the
 *    start all the same, by age or once nothing reads them (AgentRowPrune,
 *    pruneAgentRows);
 *  - notAnAgent: the column does not hold an agent's id; the reason says what
 *    it holds.
 * Secrets a row names are deleted before the scrub by the delete route (a
 * data source's key, an environment value, a bot token), and any left are the
 * boot's secret sweeps' (sweepOrphanAgentSecrets, sweepOrphanBotSecrets).
 * test/agentCleanup.test.ts holds it: a column of the schema that may name an
 * agent and is not here fails; after a delete, the agent's id is left only in
 * `keep` columns, another agent's rows untouched; and a restart sweeps a
 * deleted agent's rows and keeps an archived, stopped or failed one's.
 */
export type AgentCleanup = { table: string; column: string } & (
  | { clear: true; named?: string; alsoArchived?: string }
  | { forget: (stores: AgentRowStores, agentId: string) => number; sweep: (stores: AgentRowStores) => number }
  | { byDelete: string; unless: string }
  | { keep: string; pruned?: AgentRowPrune }
  | { notAnAgent: string }
);

/**
 * How a kept table's rows are pruned at the start all the same (HB-1767:
 * they grew for good, a deleted agent's and a live one's), by
 * pruneAgentRows, which Store's constructor runs after the sweep of
 * deleted agents:
 *  - olderThan: rows whose `at` column (an ISO time) is older than `days`,
 *    every agent's, or only a deleted agent's (`deletedOnly`), but none that
 *    `unless` (SQL on the row, never NULL) holds;
 *  - unread: a deleted agent's rows once `unread` (SQL on the row) holds:
 *    nothing reads them any more.
 * The reason beside it says which page or report reads how far back.
 */
export type AgentRowPrune =
  | { olderThan: { at: string; days: number }; deletedOnly?: true; unless?: string }
  | { unread: string };

/** The spend a deleted agent made stays on its days: what a month cost counts it (report B38, 2026-10-22). */
const BILLING = "its billing history: what a day and a month cost counts a deleted agent's spend on the days it spent";

export const AGENT_CLEANUP: readonly AgentCleanup[] = [
  // Cleared: only what nothing reads for a deleted agent (its pages, routes
  // and passes refuse one or skip it), as the tombstone's hygiene has cleared
  // its credentials and the people on it since 2026-09-02. A table any page,
  // tool or report still reads for one is kept below, with where.
  // Its people, links and keys.
  { table: 'member_access_intents', column: 'agent_id', clear: true },
  { table: 'memberships', column: 'agent_id', clear: true },
  { table: 'member_identities', column: 'agent_id', clear: true },
  { table: 'invites', column: 'agent_id', clear: true },
  { table: 'pairing_windows', column: 'agent_id', clear: true },
  { table: 'pairing_window', column: 'agent_id', clear: true }, // the old table, which a start empties into pairing_windows
  { table: 'channels', column: 'agent_id', clear: true },
  { table: 'cli_tokens', column: 'agent_id', clear: true },
  { table: 'cli_tokens', column: 'scope', notAnAgent: 'what a token may do' },
  { table: 'ops_tokens', column: 'agent_id', clear: true },
  { table: 'embed_tokens', column: 'agent_id', clear: true },
  { table: 'agent_peers', column: 'agent_id', clear: true },
  { table: 'agent_peers', column: 'peer_id', clear: true },
  { table: 'agent_connections', column: 'agent_id', clear: true },
  { table: 'connection_removals', column: 'agent_id', clear: true },
  { table: 'connection_removed', column: 'agent_id', clear: true },
  { table: 'access_checks', column: 'agent_id', clear: true },
  { table: 'data_sources', column: 'agent_id', clear: true },
  { table: 'data_source_removals', column: 'agent_id', clear: true },
  { table: 'data_source_removed', column: 'agent_id', clear: true },
  { table: 'agent_env', column: 'agent_id', forget: (s, id) => s.agentEnv.forgetAgentEnv(id), sweep: (s) => s.agentEnv.forgetDeletedAgentsEnv() },
  { table: 'owner_prefs', column: 'key', clear: true, named: "CASE WHEN key LIKE 'voice-network:%' THEN substr(key, 15) END" },
  // What it was making, holding or waiting for, and what is kept of it for a
  // live agent's own page or pass (read by its id); its timeline and
  // snapshots the delete erased before this list (deleteEventsFor, deleteSnapshotsFor).
  { table: 'agent_seed', column: 'agent_id', clear: true },
  { table: 'agent_app_pending', column: 'agent_id', clear: true,
    alsoArchived: 'an archive drops an app still waiting to go in (a restored agent is installed into again by hand); one an older release kept held its values, secrets included, in plain JSON (2026-10-10)' },
  { table: 'agent_apps', column: 'agent_id', clear: true },
  { table: 'adopt_task_routes', column: 'agent_id', clear: true },
  { table: 'adopt_pending', column: 'agent_id', clear: true },
  { table: 'adopt_carried_tasks', column: 'agent_id', clear: true },
  { table: 'adopt_carried_tasks', column: 'source_agent', keep: "the agent the tasks were carried from, on the record of the agent they came to, which is that agent's own" },
  { table: 'agent_holds', column: 'agent_id', clear: true },
  { table: 'managed_crons', column: 'agent_id', clear: true },
  { table: 'cron_notes', column: 'agent_id', clear: true },
  { table: 'cron_quieted', column: 'agent_id', clear: true },
  { table: 'agent_context_caps', column: 'agent_id', clear: true },
  { table: 'agent_context_reset', column: 'agent_id', forget: (s, id) => s.contextResets.forgetContextReset(id), sweep: (s) => s.contextResets.forgetDeletedContextResets() },
  { table: 'agent_proposals', column: 'master_agent_id', clear: true },
  { table: 'agent_proposals', column: 'child_agent_id', keep: "a child's proposal to its master: the master's owner can still review it" },
  { table: 'snapshots', column: 'agent_id', clear: true },
  { table: 'agent_events', column: 'agent_id', clear: true },
  { table: 'agent_seen', column: 'agent_id', clear: true },
  { table: 'agent_disk', column: 'agent_id', clear: true },
  { table: 'agent_recent', column: 'agent_id', clear: true },
  { table: 'agent_token_health', column: 'agent_id', clear: true },
  { table: 'agent_loop_marks', column: 'agent_id', clear: true },
  // Its budget and spending alert, their marks and its budget's pauses: the
  // budget pass skips a deleted agent's scope and closes its open pause as
  // gone, and no page lists them. What was done to them stays in
  // token_actions, below.
  { table: 'budgets', column: 'scope', clear: true },
  { table: 'budget_marks', column: 'scope', clear: true },
  { table: 'spend_alerts', column: 'scope', clear: true },
  { table: 'spend_alert_state', column: 'scope', clear: true },
  { table: 'budget_pauses', column: 'agent_id', clear: true },
  { table: 'budget_pauses', column: 'scope', clear: true },
  // The usage counters that are not spend: a source's chart and its limits stop counting it (night review, 2026-09-27).
  { table: 'model_call_hours', column: 'agent_id', clear: true },
  { table: 'model_call_slots', column: 'agent_id', clear: true },
  { table: 'limit_hits', column: 'agent_id', clear: true },
  { table: 'usage_cursor', column: 'agent_id', clear: true },
  { table: 'usage_calls_through', column: 'agent_id', clear: true },
  { table: 'applied_source_changes', column: 'agent_id', clear: true },
  // What stays.
  { table: 'token_samples', column: 'agent_id', keep: `${BILLING} (numbers only; pruneSourceUsage drops them after a week like every agent's)` },
  { table: 'agent_cost_days', column: 'agent_id', keep: `${BILLING} (pruned by age)` },
  { table: 'practice_usage', column: 'agent_id', keep: `${BILLING} (pruned by age)` },
  { table: 'agent_token_rates', column: 'agent_id', keep: "its price per token, which prices the readings kept above while they last (numbers only; fleet usage prices a day's tokens by it): a deleted agent's goes once none of its readings is left (HB-1767)",
    pruned: { unread: 'NOT EXISTS (SELECT 1 FROM token_samples s WHERE s.agent_id = agent_token_rates.agent_id)' } },
  { table: 'search_hours', column: 'agent_id', keep: "its web searches spent the key's quota (counts only, kept 400 days)" },
  { table: 'token_actions', column: 'agent_id', keep: "the owner's ledger of what was done to its budget, spending alert and tokens (by whom, why, the outcome): the model-changes page and the manager's get_model_changes show a deleted agent's as '(deleted agent)' (the newest 50, however old), Token health lists the owner's last ten, and the context read takes a compaction from the last 30 days; forgotten with the account (OWNER_CLEANUP), and pruned after 400 days at the start, every agent's, as the model ledger beside it is, but never a compaction still running, which the start takes up (HB-1767)",
    pruned: { olderThan: { at: 'at', days: 400 }, unless: "outcome = 'running'" } },
  { table: 'usage_alerts', column: 'agent_id', keep: "the owner's spike warnings: the Usage page lists the last week's with a deleted agent's name (/v1/usage/periods), and the agent list, Recommended and the spike pass read the last day's; forgotten with the account (OWNER_CLEANUP), and pruned after 400 days at the start, every agent's, as the model ledger is (HB-1767)",
    pruned: { olderThan: { at: 'at', days: 400 } } },
  { table: 'model_changes', column: 'agent_id', keep: "the owner's model ledger: its page shows a deleted agent's changes, and Right-size counts what a switch saved in its month; pruned after about 13 months, and forgotten with the account" },
  { table: 'agent_model_profiles', column: 'agent_id', keep: "Right-size reads it to count what a deleted agent's switches still in the ledger saved, and fleet usage prices a day's tokens by its rates on that day: a deleted agent's goes once neither its ledger rows nor its readings are left (HB-1767)",
    pruned: { unread: 'NOT EXISTS (SELECT 1 FROM model_changes m WHERE m.agent_id = agent_model_profiles.agent_id) AND NOT EXISTS (SELECT 1 FROM token_samples s WHERE s.agent_id = agent_model_profiles.agent_id)' } },
  { table: 'token_incidents', column: 'agent_id', keep: "the owner's Alerts history: a deleted agent's open loop is cleared at the watch's next pass, then pruned once old" },
  { table: 'operations', column: 'agent_id', keep: "the machine's record of work: recovery resumes from one not over, and a page polls one by its id while it runs. A finished one is pruned after 90 days at its agent's next operation (its newest 50 kept); a deleted agent's, which has none, at the start after the same 90 days (Activity lists only a live agent's), but never one owing a start (operationsOwingStart) nor an older release's undone import of a copy, which its recipient's inbox still tells of (legacyImportOutcomes) (HB-1767)",
    pruned: { olderThan: { at: 'requested_at', days: 90 }, deletedOnly: true,
      unless: "status IN ('queued', 'running', 'interrupted', 'held') OR NOT json_valid(params) OR json_extract(params, '$.startOwed') IS NOT NULL OR (kind = 'import' AND status = 'rolled_back' AND json_type(params, '$.shareId') IS 'text' AND json_type(params, '$.claim') IS NULL)" } },
  { table: 'problem_reports', column: 'agent_id', keep: "the person's own draft of a problem, maybe with an agent since deleted: theirs to send or delete, and forgotten with the account" },
  { table: 'agent_shares', column: 'source_agent_id', keep: "a copy sent to someone: theirs to accept or dismiss, whatever became of the agent it was made from" },
  { table: 'telegram_pool', column: 'leased_to', keep: "the bot pool's (telegramPool.ts holds the table): the delete releases the agent's bot there, which says goodbye and renames it. A lease a failed retire left on a tombstone is taken out of the pool at the start where a downloaded copy or a move may answer on it, or one its archive or delete marked left to a copy (`left_to_copy`), and any other kept and counted, never freed (settleDeletedLeases; HB-1767, HB-1781)" },
  { table: 'discord_bots', column: 'archived_for', unless: 'exported_at IS NOT NULL',
    byDelete: "a spare Discord or Slack bot kept for an archived agent: its delete (agentRecords.ts, remove) offers each to the next agent, on ?recycleBot=0 too (where it came from is not recorded, and a pool bot's token could not be got back), and forgets it, its token too, while a downloaded copy or its other Docker may answer on it, unless ?recycleBot=1: the copy holds the token (HB-1661 review 2). An older release's delete kept it for the tombstone for good: every start offers those, but not a downloaded agent's" },
];

/**
 * What a deleted agent's own row keeps (it stays as its tombstone): `blank`,
 * emptied at its delete and by the start's sweep, to NULL or '' (a column
 * that may not be NULL); or `keep`, for the reason given. Its own words and
 * its credentials go; what its billing history and the machine's records
 * read of it stays (HB-1661). test/agentCleanup.test.ts fails on a column of
 * `agents` not here.
 */
export type TombstoneColumn = { column: string } & ({ blank: null | '' } | { keep: string });

const IDENTITY = "its tombstone: the id its billing history and records are filed under, its owner, and the name and slug that history shows (releaseDeletedSlug frees the slug)";
const STATE = "its record's state, why and when: Hatchabot's words, not the owner's";
const SPEND = 'the source and model its spend and its model ledger are filed under';
const PLACE = 'where it ran: the machine, the container named for it and the image; ids, not words';
const SETTING = 'a setting or a measure of the agent it was: a flag, a number, a size or a time';

export const TOMBSTONE: readonly TombstoneColumn[] = [
  { column: 'id', keep: IDENTITY },
  { column: 'owner_id', keep: IDENTITY },
  { column: 'name', keep: IDENTITY },
  { column: 'slug', keep: IDENTITY },
  { column: 'icon', keep: 'its picture beside the name its billing history shows' },
  { column: 'icon_color', keep: 'its picture beside the name its billing history shows' },
  { column: 'group_name', keep: "its group's label, which its group's other agents share" },
  { column: 'sort_order', keep: SETTING },
  { column: 'state', keep: STATE },
  { column: 'state_reason', keep: STATE },
  { column: 'created_at', keep: STATE },
  { column: 'updated_at', keep: STATE },
  { column: 'attention_ack', keep: 'a fingerprint the app made of what was cleared from Alerts' },
  { column: 'ai_profile_id', keep: SPEND },
  { column: 'applied_profile_id', keep: SPEND },
  { column: 'applied_model', keep: SPEND },
  { column: 'applied_profile_prev', keep: SPEND },
  { column: 'applied_profile_at', keep: SPEND },
  { column: 'model', keep: SPEND },
  { column: 'model_revision', keep: SPEND },
  { column: 'host_id', keep: PLACE },
  { column: 'runtime_ref', keep: PLACE },
  { column: 'image', keep: PLACE },
  { column: 'transferred_local_owner', keep: 'historical flag that keeps the former owner’s chat separate after handover' },
  { column: 'pool_export_uncertain', keep: 'whether this agent may have been exported, including before export history was retained; no owner content' },
  { column: 'migrated_to', keep: "where it moved: the other Hatchabot's name, as its owner named it, and the day (migrate.ts), the record that this copy left for there; the owner's words for their own machine, not the agent's" },
  { column: 'parent_agent_id', keep: 'the master it was made from; on a child, the master it names, deleted or not' },
  { column: 'applied_peers', keep: 'the ids of the agents it could consult when it was last built' },
  { column: 'embed_index_error', keep: "why its memory index last failed: Hatchabot's words, not the owner's" },
  // Its own words, what it was given and its keys.
  { column: 'persona', blank: '' },
  { column: 'member_persona', blank: null },
  { column: 'params', blank: null },
  { column: 'param_values', blank: null },
  { column: 'param_files', blank: null },
  { column: 'pending_schedules', blank: null },
  { column: 'curated_skills', blank: null },
  { column: 'applied_curated_skills', blank: null },
  { column: 'browser_sites', blank: null },
  { column: 'browser_logins', blank: null },
  { column: 'shared_paths', blank: null },
  { column: 'group_access', blank: null },
  { column: 'pending_action', blank: null },
  { column: 'gateway_token', blank: null },
  { column: 'gateway_handover', blank: null },
  { column: 'pending_gateway_token', blank: null },
  { column: 'pending_gateway_daemon', blank: null },
  { column: 'gateway_port', blank: null },
  { column: 'class_id', blank: null },
  // What it was set to.
  ...([
    'shared_memory', 'rich_messages', 'files_max_mb', 'cron_triggers', 'browser', 'embed_mode', 'applied_embed_mode', 'embed_indexed_at',
    'memory_cap', 'memory_cap_baseline', 'memory_cap_baseline_started', 'memory_peak_since', 'memory_peak_cleared_at',
    'hibernated_at', 'hibernate_sleep_id', 'hibernate', 'woken_at', 'exported_at', 'rebuild_hook_due', 'rebuild_on_start', 'web_only_if_no_bot', 'hibernate_mark',
    'swap_allowance', 'allow_knocks', 'web_only', 'ops', 'applied_app_version', 'applied_search_key',
  ] as const).map((column) => ({ column, keep: SETTING })),
];

/** At most this many rows of each table a start (pruneAgentRows): a backlog goes over several starts, none of them held up. */
export const PRUNE_BATCH = 5000;

/**
 * AGENT_CLEANUP's prunes of the rows it keeps (`pruned`, AgentRowPrune), at
 * the start (Store's constructor, after the sweep of deleted agents;
 * HB-1767): at most `batch` rows of each table, in a statement each. How
 * many went, by table. A table or column the database lacks is passed by;
 * an `unless` that comes to NULL keeps the row. Never throws: a prune the
 * database refuses is warned of and left to the next start, the others
 * still run.
 */
export function pruneAgentRows(db: Database.Database, now = Date.now(), batch = PRUNE_BATCH): Record<string, number> {
  const gone: Record<string, number> = {};
  let present: Set<string>;
  try {
    present = new Set(db.prepare(`SELECT m.name || '.' || p.name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table'`).pluck().all() as string[]);
  } catch (err) { console.warn(`[store] kept rows not pruned: ${String((err as Error)?.message ?? err)}`); return gone; }
  for (const e of AGENT_CLEANUP) {
    if (!('keep' in e) || !e.pruned || !present.has(`${e.table}.${e.column}`)) continue;
    const p = e.pruned;
    const deleted = `${e.column} IN (SELECT id FROM agents WHERE state = 'DELETED')`;
    const args: unknown[] = [];
    let where: string;
    if ('unread' in p) where = `${deleted} AND (${p.unread})`;
    else {
      if (!present.has(`${e.table}.${p.olderThan.at}`)) continue;
      args.push(new Date(now - p.olderThan.days * 86_400_000).toISOString());
      where = `${p.olderThan.at} < ?${p.deletedOnly ? ` AND ${deleted}` : ''}${p.unless ? ` AND NOT COALESCE((${p.unless}), 1)` : ''}`;
    }
    try {
      const n = db.prepare(`DELETE FROM ${e.table} WHERE rowid IN (SELECT rowid FROM ${e.table} WHERE ${where} LIMIT ?)`).run(...args, batch).changes;
      if (n) gone[e.table] = n;
    } catch (err) { console.warn(`[store] ${e.table} not pruned: ${String((err as Error)?.message ?? err)}`); }
  }
  return gone;
}

/**
 * AGENT_CLEANUP's and TOMBSTONE's clean-up, in one transaction: for the agent
 * being deleted (`agentId`: Store.scrubAgentResidue), or for every deleted
 * agent (undefined: the start's sweep, Store's #sweepDeletedAgents). A cleared
 * row an archived agent's too when its entry says so (`alsoArchived`), at the
 * sweep only. A database built with fewer schema steps (an older schema,
 * under test) lacks some columns: those are passed by.
 */
export function forgetAgentRows(db: Database.Database, stores: AgentRowStores, agentId: string | undefined): void {
  const args = agentId === undefined ? [] : [agentId];
  const present = new Set(db.prepare(`SELECT m.name || '.' || p.name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table'`).pluck().all() as string[]);
  db.transaction(() => {
    for (const e of AGENT_CLEANUP) {
      if ('keep' in e || 'notAnAgent' in e || !present.has(`${e.table}.${e.column}`)) continue;
      if ('forget' in e) { if (agentId === undefined) e.sweep(stores); else e.forget(stores, agentId); continue; }
      if ('byDelete' in e) {
        if (agentId === undefined) db.prepare(`UPDATE ${e.table} SET ${e.column} = NULL WHERE ${e.column} IN (SELECT id FROM agents WHERE state = 'DELETED' AND NOT (${e.unless}))`).run();
        continue;
      }
      const named = e.named ?? e.column;
      const states = 'clear' in e && e.alsoArchived ? `'DELETED', 'ARCHIVED'` : `'DELETED'`;
      const where = agentId === undefined ? `${named} IN (SELECT id FROM agents WHERE state IN (${states}))` : `${named} = ?`;
      db.prepare(`DELETE FROM ${e.table} WHERE ${where}`).run(...args);
    }
    const blanks = TOMBSTONE.flatMap((c) => ('blank' in c && present.has(`agents.${c.column}`) ? [{ column: c.column, value: c.blank === '' ? `''` : 'NULL' }] : []));
    if (!blanks.length) return;
    const set = blanks.map((c) => `${c.column} = ${c.value}`).join(', ');
    const done = blanks.map((c) => (c.value === 'NULL' ? `${c.column} IS NULL` : `${c.column} = ${c.value}`)).join(' AND ');
    db.prepare(agentId === undefined ? `UPDATE agents SET ${set} WHERE state = 'DELETED' AND NOT (${done})` : `UPDATE agents SET ${set} WHERE id = ?`).run(...args);
  })();
}
