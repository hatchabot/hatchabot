import type { AdoptionRecovery } from './adoptionRecovery.js';
import { LOCAL_OWNER } from '../domain/localOwner.js';
import type Database from 'better-sqlite3';
/**
 * Every column that holds a person's owner id, and what the first account's
 * adoption of password mode's data (adoptLocalOwnerData) does with it:
 *  - move: the rows become the new account's;
 *  - keep-old: the same, and where the new account already has the row
 *    (one per person), the owner's own from before wins;
 *  - keep-new: the same, and there the new account's row stays;
 *  - keep-new-drop: as keep-new, and the old owner's clashing rows go (one
 *    per person a day: the account's is the one it saw that day);
 *  - own-step: moved by a step of its own;
 *  - stays: not moved, for the reason given.
 * A list kept by hand left out the newer tables, so preferences, problem
 * reports, budgets and alerts stayed with dev-owner (HB-0545):
 * test/ownerAdoption.test.ts fails on an owner column of the schema that is
 * not here. What is unique per owner (an agent's slug, a class's name, a
 * connection's account, the management source) can clash with what the
 * account made while a failed try waited: #settleOwnerClashes settles those
 * first, or every retry rolled back for good.
 * `agent`: the column naming the agent a row is about; such a row moves only
 * with its agent. `usedBy`: where agents use the row (a source, a machine, a
 * Google connection): it moves when any of the account's agents uses it, and
 * stays only when agents left behind alone use it — they are the rare,
 * passing case, and the owner is told to rename and restart.
 * test/ownerAdoption.test.ts checks both against the schema. What deleting
 * an account does to each column: OWNER_CLEANUP (src/store/ownerCleanup.ts).
 */
export const OWNER_COLUMNS: ReadonlyArray<{
  table: string; column: string; how: 'move' | 'keep-old' | 'keep-new' | 'keep-new-drop' | 'own-step' | 'stays'; why?: string; agent?: string;
  /** Credential columns on these rows, including mixed-use hashes. Each reason names its holder. */
  credentials?: Record<string, { ends?: string; moves?: string }>;
  usedBy?: { table: string; column: string; agent: string };
}> = [
  // keep-new: an agent with the same slug as a live one of the account's
  // stays behind (a slug names its container and folder, so it is not
  // renamed); the caller says so.
  // Agent-id consult grants keep their two agents and the same-owner check. Member pairing windows keep their seat.
  { table: 'agents', column: 'owner_id', how: 'keep-new',
    credentials: { gateway_token: { moves: 'An inherited token-mode credential follows its agent until Rebuild replaces it.' },
      pending_gateway_token: { moves: 'A candidate belongs only to the agent whose Rebuild staged it.' },
      browser_logins: { moves: 'The persistent signed-in browser profile belongs to this agent on its volume.' },
      allow_knocks: { moves: 'Strangers can still request approval where the agent allows knocks.' },
      group_access: { moves: 'The agent retains its configured group-chat admission policy.' },
      shared_paths: { moves: 'The agent keeps its existing host folder mounts.' } } },
  { table: 'agents', column: 'transferred_local_owner', how: 'own-step', why: 'a flag set when the agent row moves' },
  { table: 'ai_profiles', column: 'owner_id', how: 'move', usedBy: { table: 'agents', column: 'ai_profile_id', agent: 'id' },
    credentials: { shared: { moves: 'The fleet keeps the existing availability of its shared AI source.' },
      secret_ref: { moves: 'The AI source uses its upstream provider credential.' } } },
  { table: 'hosts', column: 'owner_id', how: 'move', usedBy: { table: 'agents', column: 'host_id', agent: 'id' },
    credentials: { settings: { moves: 'The runner connection belongs to the host used by the fleet.' } } },
  // A colliding seat stays under its old identity. Chat approvals follow the seat.
  { table: 'memberships', column: 'user_id', how: 'keep-new', agent: 'agent_id',
    credentials: { channel_user_id: { moves: 'Chat continues on the seat. An inherited Telegram needs confirmation for recovery.' },
      web_chat: { moves: 'The seat retains its web chat access.' },
      status: { moves: 'A revoked seat stays revoked and an active seat keeps its admission.' },
      role: { moves: 'The member keeps the existing rights on this agent.' } } },
  { table: 'memberships', column: 'invited_by', how: 'move', agent: 'agent_id' },
  // Peer servers: else migration targets vanished on first sign-in.
  { table: 'peers', column: 'owner_id', how: 'move',
    credentials: { secret_ref: { moves: 'The peer connection authenticates outbound moves to its remote machine.' } } },
  { table: 'invites', column: 'created_by', how: 'move', agent: 'agent_id',
    credentials: { web_chat: { moves: 'The invited seat keeps its existing chat entitlement.' },
      role: { moves: 'Redemption grants the existing role scoped to the invited agent.' },
      code: { moves: 'The existing invitation grants a seat on one agent, with the same expiry and single use.' } } },
  { table: 'invites', column: 'redeemed_by', how: 'move', agent: 'agent_id' },
  // Personal tokens end in the adoption transaction before this row is processed.
  { table: 'cli_tokens', column: 'owner_id', how: 'move', agent: 'agent_id',
    credentials: { token_hash: { ends: 'A non-agent bearer with full access represents the shared login.',
      moves: 'An agent call token follows its agent. A rehost token grants a peer only its move routes.' } } },
  // Classes became uneditable orphans; the operator identity text read "Not set".
  { table: 'agent_classes', column: 'owner_id', how: 'move' },
  { table: 'operator_profile', column: 'owner_id', how: 'keep-old' },
  { table: 'posture_snapshots', column: 'owner_id', how: 'keep-new-drop' },
  { table: 'agent_todos', column: 'owner_id', how: 'move' },
  // Google connections vanished from the vault; parked pool bots could not be leased.
  { table: 'connections', column: 'owner_id', how: 'move', usedBy: { table: 'agent_connections', column: 'connection_id', agent: 'agent_id' },
    credentials: { secret_ref: { moves: 'The service grant belongs to the connection used by the agents.' } } },
  // A deleted connection's token still to end: tried in its owner's vault turn, so with the account's own links (HB-0901).
  { table: 'connection_cleanups', column: 'owner_id', how: 'move',
    credentials: { secret_ref: { moves: 'The vault still owes the external service a revocation.' } } },
  // Made by the pool module when it first starts.
  { table: 'telegram_pool', column: 'owner_id', how: 'move', agent: 'leased_to',
    credentials: { secret_ref: { moves: 'The bot credential follows the fleet or its leased agent.' } } },
  { table: 'usage_snapshots', column: 'owner_id', how: 'keep-new-drop' },
  { table: 'agent_group_order', column: 'owner_id', how: 'keep-old' },
  // A delivery ID locates the copy. The recipient must still authenticate to read it.
  { table: 'agent_shares', column: 'from_owner', how: 'move', agent: 'source_agent_id' },
  { table: 'agent_shares', column: 'to_owner', how: 'move' },
  { table: 'mgmt_heartbeat', column: 'owner_id', how: 'keep-old' },
  { table: 'derived_images', column: 'created_by', how: 'move' },
  { table: 'member_identities', column: 'source_user_id', how: 'stays', why: 'keeps the original admission participant' },
  { table: 'member_unlink_epochs', column: 'user_id', how: 'stays', why: 'keeps the original admission participant' },
  { table: 'member_access_intents', column: 'user_id', how: 'stays', why: 'keeps the original admission participant' },
  { table: 'member_access_intents', column: 'source_user_id', how: 'stays', why: 'keeps the original admission participant' },
  { table: 'member_identities', column: 'user_id', how: 'keep-new', agent: 'agent_id',
    credentials: { channel_user_id: { moves: 'Slack and Discord chat continue with the seat. Inherited Discord needs confirmation for recovery.' } } },
  { table: 'discord_bots', column: 'owner_id', how: 'move', agent: 'archived_for',
    credentials: { secret_ref: { moves: 'This credential runs a bot the fleet owns.' } } },
  // A proposal is work for the adopting owner. Confirming it checks the caller and the card.
  { table: 'mgmt_proposals', column: 'owner_id', how: 'move' },
  { table: 'model_changes', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'agent_seen', column: 'owner_id', how: 'keep-new', agent: 'agent_id' },
  { table: 'telegram_unlinks', column: 'owner_id', how: 'keep-new',
    credentials: { channel_user_id: { moves: 'An unlinked Telegram remains excluded from automatic seat-based recovery and pairing.' } } },
  { table: 'ops_tokens', column: 'owner_id', how: 'move', agent: 'agent_id',
    credentials: { token_hash: { moves: 'The management agent authenticates its calls.' },
      doorman_key: { moves: 'The management agent presents its own doorman key.' } } },
  // HB-0545: ownBotsOnly fell back to off, reports and their drafts were
  // lost, and budget and spending alerts went to nobody.
  { table: 'owner_prefs', column: 'owner_id', how: 'keep-old',
    credentials: { value: { ends: 'The Talk network approval includes the old owner in its context hash. Moving the row invalidates that grant.' } } },
  { table: 'recommendation_dismissals', column: 'owner_id', how: 'keep-old' },
  { table: 'problem_reports', column: 'owner_id', how: 'move', agent: 'agent_id' },
  // An agent's budget and alert are keyed by the agent's id (scope).
  { table: 'budgets', column: 'owner_id', how: 'move', agent: 'scope' },
  { table: 'spend_alerts', column: 'owner_id', how: 'move', agent: 'scope' },
  { table: 'usage_alerts', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'token_incidents', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'token_actions', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'operations', column: 'requested_by', how: 'move', agent: 'agent_id' },
  // A move ID locates a receipt for an authenticated peer or owner.
  { table: 'move_receipts', column: 'owner_id', how: 'move' },
  // An offered id and a cancellation belong to the receipt's account.
  { table: 'move_offers', column: 'owner_id', how: 'move' },
  { table: 'move_cancellations', column: 'owner_id', how: 'move' },
  { table: 'security_log', column: 'owner_id', how: 'move' },
  { table: 'security_notices', column: 'owner_id', how: 'move' },
  { table: 'security_notices', column: 'about_owner', how: 'move' },
  { table: 'accounts', column: 'owner_id', how: 'own-step',
    credentials: { telegram_user_id: { moves: 'Preserve the account link for chat. An inherited link needs confirmation for recovery.' } } },
  { table: 'adoption_recovery', column: 'owner_id', how: 'stays', why: 'the adopting account alone confirms an inherited destination' },
  { table: 'known_devices', column: 'owner_id', how: 'stays', why: 'a new account is told of each device it signs in from' },
  // Cookie sessions keep their account and epoch. A password-mode cookie cannot sign in to accounts mode.
  { table: 'session_epochs', column: 'owner_id', how: 'stays', why: 'sessions are each account\'s own' },
  { table: 'second_factors', column: 'owner_id', how: 'stays', why: 'a second factor is a credential: each account adds its own' },
  { table: 'second_factor_generations', column: 'owner_id', how: 'stays', why: 'goes with second_factors' },
  // Claim/reset links, password and recovery hashes are keyed by local_accounts.id and never re-keyed.
  { table: 'local_accounts', column: 'host_owner', how: 'stays', why: 'a flag, not an owner id' },
  { table: 'budgets', column: 'set_by', how: 'stays', why: 'who set it: owner, agent or default, not an id' },
  { table: 'spend_alerts', column: 'set_by', how: 'stays', why: 'who set it: owner, agent or default, not an id' },
  { table: 'budget_pauses', column: 'resumed_by', how: 'stays', why: 'owner or gone, not an id' },
  { table: 'first_account', column: 'owner_id', how: 'stays', why: 'names the account the hand-over is for' },
  { table: 'ai_profile_tombstones', column: 'owner_id', how: 'stays', why: 'a deleted source, read by its id alone for its readings, and pruned with them; it counts for no hand-over' },
];

/** Rekey the adoption catalogue in order, inside the caller's ownership transaction. */
export function adoptOwnerColumns(db: Database.Database, recovery: AdoptionRecovery, owner: string, localOwner: string): number {
  const existing = recovery.bindings(owner, true);
  const shared = recovery.bindings(localOwner, false);
  let rows = 0;
  for (const { table, column, how, agent, usedBy } of OWNER_COLUMNS) {
    if (how === 'stays' || how === 'own-step') continue;
    const verb = how === 'keep-old' ? 'UPDATE OR REPLACE' : how === 'keep-new' || how === 'keep-new-drop' ? 'UPDATE OR IGNORE' : 'UPDATE';
    try {
      // An agent that stayed behind (its slug clashed) keeps what is about
      // it (budget, members, tokens…), and what only it uses (a source,
      // a machine, a connection). Run after the agents row, which is first.
      const users = usedBy && ((who: string) => `SELECT u.${usedBy.column} FROM ${usedBy.table} u JOIN agents a ON a.id = u.${usedBy.agent}
        WHERE a.owner_id = ${who} AND a.state != 'DELETED' AND u.${usedBy.column} IS NOT NULL`);
      const keep = agent ? ` AND (${agent} IS NULL OR ${agent} NOT IN (SELECT id FROM agents WHERE owner_id = ?))`
        : users ? ` AND (id NOT IN (${users('?')}) OR id IN (${users('?')}))` : '';
      const args = agent ? [owner, localOwner, localOwner] : users ? [owner, localOwner, localOwner, owner] : [owner, localOwner];
      // Close the old owner's first-contact window before its agent moves.
      // A remaining member invitation keeps its own seat and generation.
      if (table === 'agents') db.prepare(`DELETE FROM pairing_windows WHERE (opened_for IS NULL OR opened_for = ?)
        AND agent_id IN (SELECT id FROM agents WHERE owner_id = ? AND slug NOT IN (SELECT slug FROM agents WHERE owner_id = ?))`)
        .run(localOwner, localOwner, owner);
      const transfer = table === 'agents' && localOwner === LOCAL_OWNER ? ', transferred_local_owner = 1' : '';
      // A seat that collided above stays with the shared owner, including its channel identities.
      const seatMoved = table === 'member_identities'
        ? ' AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.agent_id = member_identities.agent_id AND m.user_id = member_identities.user_id)' : '';
      rows += db.prepare(`${verb} ${table} SET ${column} = ?${transfer} WHERE ${column} = ?${keep}${seatMoved}`).run(...args).changes;
      // What is left of the old owner's clashed with the account's own day.
      if (how === 'keep-new-drop') db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(localOwner);
    } catch (err) {
      // telegram_pool is created lazily by the pool module; a store that
      // never leased a bot has no such table yet.
      if (table !== 'telegram_pool' || !/no such table: telegram_pool/.test(String(err))) throw err;
    }
  }
  // Keep the adopter’s own explicit link on a collision. The old account
  // releases its claim even when both accounts already have an accounts row.
  rows += db.prepare(`UPDATE accounts SET telegram_user_id = shared.telegram_user_id FROM accounts AS shared
    WHERE accounts.owner_id = ? AND accounts.telegram_user_id IS NULL
      AND shared.owner_id = ? AND shared.telegram_user_id IS NOT NULL`).run(owner, localOwner).changes;
  rows += db.prepare(`UPDATE OR IGNORE accounts SET owner_id = ? WHERE owner_id = ?`).run(owner, localOwner).changes;
  db.prepare(`UPDATE accounts SET telegram_user_id = NULL WHERE owner_id = ?`).run(localOwner);
  recovery.markInherited(owner, existing, shared);
  return rows;
}
