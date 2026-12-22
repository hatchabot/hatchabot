import type { MgmtCardStore } from './mgmtCardStore.js';
import type { ModelLedgerStore } from './modelLedgerStore.js';
import type { PlannedAgentStore } from './plannedAgentStore.js';
import type { ProblemReportStore } from './problemReportStore.js';
import type { UsageStore } from './usageStore.js';

/**
 * The stores whose own operations forget a deleted account's rows: each
 * table's SQL stays with the store that holds it (Store for the tables it
 * still holds). Store is one.
 */
export interface OwnerRowStores {
  adoptionRecovery: { forget(ownerId: string): number };
  problemReports: Pick<ProblemReportStore, 'forgetOwnerReports'>;
  usage: Pick<UsageStore, 'forgetUsageSnapshots' | 'forgetOwnerIncidents' | 'forgetOwnerAlerts'>;
  modelLedger: Pick<ModelLedgerStore, 'forgetOwnerChanges'>;
  plannedAgents: Pick<PlannedAgentStore, 'forgetAgentTodos'>;
  mgmtCards: Pick<MgmtCardStore, 'forgetMgmtProposals'>;
  forgetAgentClasses(ownerId: string): number;
  forgetOperatorProfile(ownerId: string): number;
  forgetPostureSnapshots(ownerId: string): number;
  forgetGroupOrder(ownerId: string): number;
  forgetMgmtHeartbeat(ownerId: string): number;
  forgetSeenMarks(ownerId: string): number;
  forgetTelegramUnlinks(ownerId: string): number;
  forgetOwnerPrefs(ownerId: string): number;
  forgetRecommendationDismissals(ownerId: string): number;
  forgetTokenActions(ownerId: string): number;
}

/**
 * What deleting an account (AccountStore.deleteLocalAccount) does to each
 * column that holds its id, OWNER_COLUMNS's (src/store/store.ts) and the
 * others that name an account, a person or an address:
 *  - forget: a step, the table's own store deleting the account's rows;
 *  - account: deleteLocalAccount's own statements, for what sign-in holds;
 *  - keep: the rows stay, for the reason given;
 *  - notAnId: the column does not hold an account's id; the reason says
 *    what it holds and where its value goes.
 * Every step runs in the delete's transaction, so a delete that fails leaves
 * every row. A row is deleted only when it is the person's own and nothing
 * another account or the machine needs reads it; there is no cascade.
 * test/ownerCleanup.test.ts holds it three ways: a column whose name may hold
 * an account, a person or an address and is not here fails (the early
 * warning); after an account's delete and the machine's next passes, its id
 * is found only in `keep` columns (the property); and a delete with a row in
 * every table holds each entry to what it says (HB-1742).
 */
export type OwnerCleanup = { table: string; column: string } & (
  | { forget: (stores: OwnerRowStores, ownerId: string) => number }
  | { account: string }
  | { keep: string }
  | { notAnId: string }
);

/** The delete route refuses while the account has one (src/api/signIn/accountsAuth.ts): a person deals with it first. */
const REFUSED = 'the delete refuses while the account has one';
/** A row about an agent, its owner copied from the agent's: the agent's clean-up's, not the account's (HB-1661). */
const AGENTS = "about an agent, its owner copied from the agent's: the agent's own clean-up's (AGENT_CLEANUP, agentCleanup.ts), and the delete refuses a live agent";
/** A revoked seat's ids: a backup restored brings back the approvals of its night, and they are scrubbed again from these (revokedScrubTargets). */
const RESCRUBBED = 'revokedScrubTargets (src/orchestrator/members/members.ts) reads a revoked seat\'s ids after a restore, to take the person off the agent again: cleared, an older backup would let them back in';
/** A window for someone to pair with an agent by its chat app: the agent's. */
const PAIRING = "a window for them to pair with another account's agent: closed when it is claimed or its time is up, and cleared with the agent (scrubAgentResidue)";

export const OWNER_CLEANUP: readonly OwnerCleanup[] = [
  { table: 'agents', column: 'persona', notAnId: "the agent's instructions, on its row (agents.owner_id): blanked when it is deleted (TOMBSTONE, agentCleanup.ts)" },
  { table: 'agents', column: 'member_persona', notAnId: "the agent's words for its members, on its row (agents.owner_id): blanked when it is deleted (TOMBSTONE, agentCleanup.ts)" },
  { table: 'agents', column: 'owner_id', keep: `${REFUSED} live; a deleted one's row is its tombstone (its id, slug and name, which its billing history shows), its words and credentials blanked (TOMBSTONE, agentCleanup.ts)` },
  { table: 'ai_profiles', column: 'owner_id', keep: `${REFUSED}: its key is deleted through the sources service` },
  { table: 'hosts', column: 'owner_id', keep: "only the machine's owner adds a machine, and the delete refuses that account" },
  { table: 'memberships', column: 'user_id', keep: `a seat on an agent: ${REFUSED} active on a live agent; a revoked one stays because ${RESCRUBBED}; a deleted agent's go with it` },
  { table: 'memberships', column: 'channel_user_id', notAnId: `a member's chat-app id, on the seat (memberships.user_id): kept because ${RESCRUBBED}` },
  { table: 'memberships', column: 'invited_by', keep: "who invited a seat that is another person's" },
  { table: 'peers', column: 'owner_id', keep: `${REFUSED}: its token is ended through the peers service` },
  { table: 'invites', column: 'created_by', keep: "an invite is its agent's, for the agent's owner to see and withdraw; a deleted agent's go with it" },
  { table: 'invites', column: 'redeemed_by', keep: "the agent owner's record of who used the invite" },
  { table: 'cli_tokens', column: 'owner_id', account: 'deleted: a token left would go on signing in as them' },
  { table: 'agent_classes', column: 'owner_id', forget: (s, id) => s.forgetAgentClasses(id) },
  { table: 'operator_profile', column: 'owner_id', forget: (s, id) => s.forgetOperatorProfile(id) },
  { table: 'posture_snapshots', column: 'owner_id', forget: (s, id) => s.forgetPostureSnapshots(id) },
  { table: 'agent_todos', column: 'owner_id', forget: (s, id) => s.plannedAgents.forgetAgentTodos(id) },
  { table: 'connections', column: 'owner_id', keep: `${REFUSED}: its Google token is ended through the connections service` },
  { table: 'connections', column: 'email', notAnId: `the Google address of a connection: ${REFUSED}` },
  { table: 'connection_cleanups', column: 'email', notAnId: 'the Google address a token still being ended was for, which the end needs: the row goes as connection_cleanups.owner_id says' },
  { table: 'connection_removals', column: 'email', notAnId: "a Google address being taken off an agent: the agent's, cleared with it (scrubAgentResidue)" },
  { table: 'connection_removed', column: 'email', notAnId: "a Google address taken off an agent, to take off again after a restore: the agent's, cleared with it (scrubAgentResidue)" },
  { table: 'connection_cleanups', column: 'owner_id', account: "a notice given up is deleted; a token still being ended goes on being ended as nobody's (REMOVED_OWNER): work still owed" },
  { table: 'telegram_pool', column: 'owner_id', keep: `${REFUSED} (a spare bot)` },
  { table: 'telegram_pool', column: 'username', notAnId: "the spare bot's own name" },
  { table: 'usage_snapshots', column: 'owner_id', forget: (s, id) => s.usage.forgetUsageSnapshots(id) },
  { table: 'agent_group_order', column: 'owner_id', forget: (s, id) => s.forgetGroupOrder(id) },
  { table: 'agent_shares', column: 'from_owner', keep: "a share sent waits in its addressee's inbox, theirs to accept or dismiss" },
  { table: 'agent_shares', column: 'from_email', notAnId: "the sender's address, on the share (agent_shares.from_owner)" },
  { table: 'agent_shares', column: 'to_email', notAnId: "the addressee's address, on the share (agent_shares.to_owner)" },
  { table: 'agent_shares', column: 'to_owner', keep: "a share sent to the account holds its sender's agent, not theirs; the inbox settles shares" },
  { table: 'mgmt_heartbeat', column: 'owner_id', forget: (s, id) => s.forgetMgmtHeartbeat(id) },
  { table: 'mgmt_heartbeat', column: 'bot_username', notAnId: "the management bot's own name, on the row its step deletes (mgmt_heartbeat.owner_id)" },
  { table: 'derived_images', column: 'created_by', keep: "an image is the machine's: any agent may run on it, and only the machine's owner builds one" },
  { table: 'member_identities', column: 'channel_user_id', notAnId: `a member's Slack or Discord id, on the seat (member_identities.user_id): kept because ${RESCRUBBED}` },
  { table: 'member_access_intents', column: 'bot_account', notAnId: 'the OpenClaw bot account on the target volume' },
  { table: 'member_access_intents', column: 'user_id', keep: 'the target of outstanding volume cleanup' },
  { table: 'member_access_intents', column: 'source_user_id', keep: 'the supplier of an identity with outstanding volume cleanup' },
  { table: 'member_unlink_epochs', column: 'user_id', keep: 'fences delayed admissions on every agent' },
  { table: 'member_identities', column: 'source_user_id', keep: 'the original supplier of a Discord binding, until it is unlinked' },
  { table: 'member_identities', column: 'user_id', keep: `part of a seat (memberships.user_id): kept because ${RESCRUBBED}; a deleted agent's go with it` },
  { table: 'discord_bots', column: 'owner_id', keep: `${REFUSED} (a spare bot)` },
  { table: 'discord_bots', column: 'bot_user_id', notAnId: "the spare bot's own Discord id" },
  { table: 'discord_bots', column: 'archived_for', notAnId: 'the agent a spare bot was kept for' },
  { table: 'mgmt_proposals', column: 'owner_id', forget: (s, id) => s.mgmtCards.forgetMgmtProposals(id) },
  { table: 'model_changes', column: 'owner_id', forget: (s, id) => s.modelLedger.forgetOwnerChanges(id) },
  { table: 'agent_seen', column: 'owner_id', forget: (s, id) => s.forgetSeenMarks(id) },
  { table: 'adoption_recovery', column: 'owner_id', forget: (s, id) => s.adoptionRecovery.forget(id) },
  { table: 'telegram_unlinks', column: 'owner_id', forget: (s, id) => s.forgetTelegramUnlinks(id) },
  { table: 'telegram_unlinks', column: 'channel_user_id', notAnId: 'a Telegram id the account let go, on the row its step deletes (telegram_unlinks.owner_id)' },
  { table: 'ops_tokens', column: 'owner_id', keep: `${AGENTS}; the management agent's key, retired when it is archived or deleted` },
  { table: 'owner_prefs', column: 'owner_id', forget: (s, id) => s.forgetOwnerPrefs(id) },
  { table: 'recommendation_dismissals', column: 'owner_id', forget: (s, id) => s.forgetRecommendationDismissals(id) },
  { table: 'problem_reports', column: 'owner_id', forget: (s, id) => s.problemReports.forgetOwnerReports(id) },
  { table: 'budgets', column: 'owner_id', keep: `${AGENTS} (scope), or the machine's, set by its owner` },
  { table: 'spend_alerts', column: 'owner_id', keep: `${AGENTS} (scope), or the machine's, set by its owner` },
  { table: 'usage_alerts', column: 'owner_id', forget: (s, id) => s.usage.forgetOwnerAlerts(id) },
  { table: 'token_incidents', column: 'owner_id', forget: (s, id) => s.usage.forgetOwnerIncidents(id) },
  { table: 'token_actions', column: 'owner_id', forget: (s, id) => s.forgetTokenActions(id) },
  { table: 'agent_events', column: 'detail', keep: "the agent's timeline, its owner's record of who used it (a web chat turn, a seat admitted or revoked), holding its newest 200; a deleted agent's go with it (AGENT_CLEANUP)" },
  { table: 'operations', column: 'params', keep: 'kept with operations.requested_by: a migrate operation names its owner there' },
  { table: 'agent_holds', column: 'value', keep: "a watch for their window on another account's agent (first-contact, pending-joins), let go once the removal has closed that window" },
  { table: 'operations', column: 'requested_by', keep: "the machine's record of work: recovery resumes from it, and it is pruned by age" },
  { table: 'move_offers', column: 'owner_id', keep: 'first admission consumes the offer for this account, or it expires after 90 days' },
  { table: 'move_cancellations', column: 'owner_id', keep: 'late deliveries remain blocked until the receipt expires after 90 days' },
  { table: 'move_receipts', column: 'owner_id', keep: 'a move another Hatchabot announced, which it asks after by this (work still owed); pruned after 90 days' },
  { table: 'security_log', column: 'owner_id', keep: "the machine's security record, which its owner reads; pruned after a year or 20,000 entries" },
  { table: 'security_log', column: 'detail', keep: "an event's details in the machine's security record (security_log.owner_id), which may name the account" },
  { table: 'security_notices', column: 'owner_id', account: 'deleted: nobody is left to read them' },
  { table: 'security_notices', column: 'about_owner', keep: 'a notice to another account about this one: theirs to read' },
  { table: 'accounts', column: 'owner_id', account: 'deleted: their address and Telegram link' },
  { table: 'accounts', column: 'email', notAnId: 'their address, on the row the delete takes (accounts.owner_id)' },
  { table: 'accounts', column: 'telegram_user_id', notAnId: 'their Telegram id, on the row the delete takes (accounts.owner_id)' },
  { table: 'known_devices', column: 'owner_id', account: 'deleted: an account made again with the name must not inherit them' },
  { table: 'session_epochs', column: 'owner_id', keep: "the delete's own bump, a number: a cookie of theirs is refused by its epoch, not only by the account being gone" },
  { table: 'second_factors', column: 'owner_id', account: 'deleted: an account made again with the name must not inherit them' },
  { table: 'second_factor_generations', column: 'owner_id', keep: 'a number: the generation a public pass is checked against' },
  { table: 'agents', column: 'transferred_local_owner', notAnId: 'historical flag set when the shared-password agent changes hands' },
  { table: 'local_accounts', column: 'host_owner', notAnId: 'a flag; the delete removes the row itself' },
  { table: 'local_accounts', column: 'username', notAnId: 'their name, on the row the delete removes' },
  { table: 'pairing_windows', column: 'opened_for', keep: PAIRING },
  { table: 'pairing_windows', column: 'seat', keep: `the window's seat, "<chat app>:<whom it is for>": ${PAIRING}` },
  { table: 'pairing_window', column: 'opened_for', keep: 'the old table, kept empty for its migration: a start moves its rows to pairing_windows' },
  { table: 'budgets', column: 'set_by', notAnId: 'who set it: owner, agent or default' },
  { table: 'spend_alerts', column: 'set_by', notAnId: 'who set it: owner, agent or default' },
  { table: 'budget_pauses', column: 'resumed_by', notAnId: 'owner or gone' },
  { table: 'first_account', column: 'owner_id', keep: 'the record of whom the first hand-over was for' },
  { table: 'ai_profile_tombstones', column: 'owner_id', account: "deleted, but for one another account's usage still names, which is nobody's from then (HB-1179)" },
  { table: 'signin_links', column: 'sub', keep: 'a spent sign-in link, naming its account by username: the record of who signed in by link, pruned weeks on (keep_until)' },
  { table: 'channels', column: 'account_id', notAnId: "the channel's own account (its bot's), not a person's" },
];

/** Every step, in order, for one account: run by its delete, in the delete's transaction. */
export function forgetOwnerRows(stores: OwnerRowStores, ownerId: string): void {
  for (const entry of OWNER_CLEANUP) if ('forget' in entry) entry.forget(stores, ownerId);
}
