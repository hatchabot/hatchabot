import { InboxStore, shareEmailMatches } from './inboxStore.js';
import { ModelLedgerStore } from './modelLedgerStore.js';
import { MemoryProposalStore } from './memoryProposalStore.js';
import { AgentCallStore } from './agentCallStore.js';
import { AppPendingStore } from './appPendingStore.js';
import { ProblemReportStore } from './problemReportStore.js';
import { CronMarkStore } from './cronMarkStore.js';
import { forgetOwnerRows } from './ownerCleanup.js';
export type { ProblemReportRow } from './problemReportStore.js';
import { hashToken } from './tokenHash.js';
export type { ModelChangeRow } from './modelLedgerStore.js';
import { CommitEffects } from './commitEffects.js';
import { AiSourceStore } from './aiSourceStore.js';
import { expectedHandle, MemberStore, pairingSeat } from './memberStore.js';
export { expectedHandle, handleText, HANDLE_MAX, NAMES_NOBODY, normalizeHandle } from './memberStore.js';
import { BudgetStore, type BudgetPauseRow } from './budgetStore.js';
export type { BudgetPauseRow } from './budgetStore.js';
import { AccountStore, rowToLocalAccount, rowToSecondFactor, type LocalAccountRow, type SecondFactorRow } from './accountStore.js';
export type { SecondFactorKind, SecondFactorRow } from './accountStore.js';
import { ConsoleImageDigests } from './consoleImageDigests.js';
import { PublicCleanupStore } from './publicCleanupStore.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  Agent,
  AgentClass,
  AgentEnvVar,
  AgentState,
  AIProfile,
  Channel,
  DataSource,
  DerivedImage,
  DerivedImageStatus,
  GroupAccess,
  TemplateParam,
  Host,
  LocalAccount,
  Membership,
  MemberRole,
  ChannelKind,
  DiscordBotRow,
} from '../domain/types.js';
import { assertTransition } from '../domain/stateMachine.js';
import { SCHEMA_STEPS, applySchemaSteps, checkSchemaVersion, type SchemaStanding, type SchemaStep } from './schemaVersion.js';
import { beginSchemaWork, copyBeforeSchemaSteps, type FolderRoom, type SchemaWork } from './schemaCopy.js';
import { machineOwners } from './machineOwner.js';
import { ConnectionStore } from './connectionStore.js';
export { REMOVED_OWNER, type ConnectionCleanup } from './connectionStore.js';
import { UsageStore } from './usageStore.js';
export { lastOkFrom, tokenRise, type PracticeUsageRow, type TokenIncidentRow } from './usageStore.js';

/**
 * What is kept for an agent across a restart (the `agent_holds` table,
 * HB-0809; docs/architecture.md, "In-memory state, sorted"):
 *  - `class-detach`: the class (its id) it may leave once that class's edit
 *    is done, decided at the next start when a restart came first
 *    (lifecycle/classChanges.ts, HB-0820);
 *  - `model-waits-image`: the class's model it runs only once the image
 *    that can run it is on (classChanges.ts);
 *  - `model-apply`: a model stored for it that its runtime has still to be
 *    told; the value names the ask (lifecycle/modelRuntime.ts);
 *  - `embed-reindex`: the memory index to rebuild after a build that changed
 *    its memory search engine, as JSON (provisioning/memoryIndex.ts, reindexMemoryIfSwitched);
 *  - `skip-pool`: a new agent whose owner declined a pool bot, until its
 *    channel step is parked for a token or has its bot (provisioning/setup.ts);
 *  - `pending-joins`: the people who joined it by an invite, each waiting
 *    for their first message, with the up-time their window had left, as
 *    JSON (members/invitations.ts; HB-0992, and one to a running agent too,
 *    HB-0838);
 *  - `budget-pause`: a budget's pause whose stop is under way, until its
 *    pause is recorded or the stop did not take, as JSON (the month, the
 *    budget's scope, when): a restart between the stop and the record left a
 *    stopped agent the next pass read as stopped by hand (usage/budgets.ts,
 *    HB-0835);
 *  - `docs-sync`: a sync of its managed AGENTS.md sections that is owed, from
 *    the change that asked for it until the sections are on the file (a
 *    sync refused because the agent was busy, or that failed, leaves it
 *    owed); the value names the ask (routes.ts `syncDocsHeld`, and the
 *    operator profile's push to every running agent, ops/hatchabotAgent.ts,
 *    HB-0834);
 *  - `first-contact`: each watch for a first message under way, with what
 *    its window needs that its `pairing_windows` row does not say, as JSON
 *    (members/claim.ts `claimFirstContact`, watched again at the next start
 *    by `resumeFirstContacts`, HB-0838);
 *  - `download-stop`: a download (its file made, transfer/copies.ts) that
 *    stops a running agent for its copy, from before the stop until the
 *    download ends: a restart in the copy left it stopped with no file, and
 *    the next start starts it again unless the file was made after it
 *    (transfer.ts `startCutOffDownloads`, HB-1479);
 *  - `knock-door`: "Anyone can knock" turned on while a change held the
 *    agent, its door to open once the agent is free, until it has been (or
 *    the setting was turned off, or the agent is not running then: its next
 *    build writes the door); the value names the ask (channels/knocks.ts
 *    `openDoorWhenFree`, opened again at the next start by
 *    `resumeKnockDoors`, HB-1264);
 *  - `ops-tools-restart`: the manager container and host whose tool-list
 *    refresh owes a start, kept before stopping it and until its applied
 *    tool fingerprint is stored (ops/opsToolsRefresh.ts, HB-1478);
 *  - `owner-start`: its owner's Start, kept before the runtime is asked to
 *    start and until the Start is recorded, as JSON (when it was asked): a
 *    restart in between left a running agent whose budget pause the next
 *    pass enforced again; that pass settles it against the runtime
 *    (lifecycle/power.ts, usage/budgets.ts `settleOwnerStarts`, HB-1709);
 *  - `docker-elsewhere`: held while this machine's Docker has none of its
 *    agents, its state then, as JSON (coordination/dockerHold.ts, HB-1733);
 *  - `setup-purged`: its own failed first setup purged its volume, until a
 *    provision makes it or a sweep finds it (dockerHold.ts `SETUP_PURGED`).
 */
export type AgentHoldKind = 'class-detach' | 'model-waits-image' | 'model-apply' | 'embed-reindex' | 'skip-pool' | 'pending-joins' | 'budget-pause' | 'docs-sync' | 'first-contact' | 'download-stop' | 'knock-door' | 'ops-tools-restart' | 'bot-handover' | 'owner-start' | 'docker-elsewhere' | 'setup-purged';

/** How a group section sorts itself: A→Z by name, or newest first. */
export type SectionSort = 'name' | 'time' | 'activity';

/**
 * An agent's peers as a rebuild installs them, sorted and comma-joined: the
 * one form both sides of "its peers changed" are compared in (HB-0465).
 */
export function peersCsv(ids: readonly string[]): string {
  return [...ids].sort().join(',');
}

/**
 * The AI source a write names is gone: deleted while the request that chose
 * it was still waiting (HB-0570). 409, with words for the owner.
 */
export class SourceGoneError extends Error {
  readonly statusCode = 409;
  readonly userMessage = 'That AI source was deleted meanwhile. Pick another one and try again.';
  constructor() {
    super('That AI source was deleted meanwhile. Pick another one and try again.');
    this.name = 'SourceGoneError';
  }
}

/**
 * SQLite for the MVP; the interface is narrow enough that swapping in Postgres
 * is one file. Every write that changes agent state goes through
 * `setAgentState`, which enforces the §11.4 transition table — there is no
 * other way to move an agent between states.
 */
/** The bot is already another agent's: the unique index said so. */
export class ChannelTakenError extends Error {
  constructor(readonly kind: ChannelKind, readonly accountId: string) {
    super(`channel ${kind}:${accountId} is already attached to an agent`);
    this.name = 'ChannelTakenError';
  }
}

/** The highest TCP port. */
const MAX_PORT = 65535;

/** An app installed in an agent (orchestrator/apps/apps.ts). */
export interface AgentApp {
  agentId: string; app: string; source: string; ref: string; sha: string; manifest: unknown;
  previousSha?: string; previousManifest?: unknown; installedAt: string; testOk?: boolean;
}

/** The person-level preferences the app keeps (owner_prefs). */
export type OwnerPrefKey = 'ownBotsOnly' | 'webSearch' | 'webSearchPrice';
export interface OwnerPrefs {
  /** Telegram: my agents take only bots I parked myself, never a shared house bot. */
  ownBotsOnly: boolean;
}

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
  usedBy?: { table: string; column: string; agent: string };
}> = [
  // keep-new: an agent with the same slug as a live one of the account's
  // stays behind (a slug names its container and folder, so it is not
  // renamed); the caller says so.
  { table: 'agents', column: 'owner_id', how: 'keep-new' },
  { table: 'ai_profiles', column: 'owner_id', how: 'move', usedBy: { table: 'agents', column: 'ai_profile_id', agent: 'id' } },
  { table: 'hosts', column: 'owner_id', how: 'move', usedBy: { table: 'agents', column: 'host_id', agent: 'id' } },
  { table: 'memberships', column: 'user_id', how: 'keep-new', agent: 'agent_id' },
  { table: 'memberships', column: 'invited_by', how: 'move', agent: 'agent_id' },
  // Peer servers: else migration targets vanished on first sign-in.
  { table: 'peers', column: 'owner_id', how: 'move' },
  { table: 'invites', column: 'created_by', how: 'move', agent: 'agent_id' },
  { table: 'invites', column: 'redeemed_by', how: 'move', agent: 'agent_id' },
  // A CLI token left with the old owner returned an EMPTY fleet.
  { table: 'cli_tokens', column: 'owner_id', how: 'move', agent: 'agent_id' },
  // Classes became uneditable orphans; the operator identity text read "Not set".
  { table: 'agent_classes', column: 'owner_id', how: 'move' },
  { table: 'operator_profile', column: 'owner_id', how: 'keep-old' },
  { table: 'posture_snapshots', column: 'owner_id', how: 'keep-new-drop' },
  { table: 'agent_todos', column: 'owner_id', how: 'move' },
  // Google connections vanished from the vault; parked pool bots could not be leased.
  { table: 'connections', column: 'owner_id', how: 'move', usedBy: { table: 'agent_connections', column: 'connection_id', agent: 'agent_id' } },
  // A deleted connection's token still to end: tried in its owner's vault turn, so with the account's own links (HB-0901).
  { table: 'connection_cleanups', column: 'owner_id', how: 'move' },
  // Made by the pool module when it first starts.
  { table: 'telegram_pool', column: 'owner_id', how: 'move', agent: 'leased_to' },
  { table: 'usage_snapshots', column: 'owner_id', how: 'keep-new-drop' },
  { table: 'agent_group_order', column: 'owner_id', how: 'keep-old' },
  { table: 'agent_shares', column: 'from_owner', how: 'move', agent: 'source_agent_id' },
  { table: 'agent_shares', column: 'to_owner', how: 'move' },
  { table: 'mgmt_heartbeat', column: 'owner_id', how: 'keep-old' },
  { table: 'derived_images', column: 'created_by', how: 'move' },
  // The owner's Slack/Discord links: else left out of their own agents' allowlists.
  { table: 'member_identities', column: 'user_id', how: 'keep-new', agent: 'agent_id' },
  { table: 'discord_bots', column: 'owner_id', how: 'move', agent: 'archived_for' },
  { table: 'mgmt_proposals', column: 'owner_id', how: 'move' },
  { table: 'model_changes', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'agent_seen', column: 'owner_id', how: 'keep-new', agent: 'agent_id' },
  { table: 'telegram_unlinks', column: 'owner_id', how: 'keep-new' },
  { table: 'ops_tokens', column: 'owner_id', how: 'move', agent: 'agent_id' },
  // HB-0545: ownBotsOnly fell back to off, reports and their drafts were
  // lost, and budget and spending alerts went to nobody.
  { table: 'owner_prefs', column: 'owner_id', how: 'keep-old' },
  { table: 'recommendation_dismissals', column: 'owner_id', how: 'keep-old' },
  { table: 'problem_reports', column: 'owner_id', how: 'move', agent: 'agent_id' },
  // An agent's budget and alert are keyed by the agent's id (scope).
  { table: 'budgets', column: 'owner_id', how: 'move', agent: 'scope' },
  { table: 'spend_alerts', column: 'owner_id', how: 'move', agent: 'scope' },
  { table: 'usage_alerts', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'token_incidents', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'token_actions', column: 'owner_id', how: 'move', agent: 'agent_id' },
  { table: 'operations', column: 'requested_by', how: 'move', agent: 'agent_id' },
  { table: 'move_receipts', column: 'owner_id', how: 'move' },
  { table: 'security_log', column: 'owner_id', how: 'move' },
  { table: 'security_notices', column: 'owner_id', how: 'move' },
  { table: 'security_notices', column: 'about_owner', how: 'move' },
  { table: 'accounts', column: 'owner_id', how: 'own-step' },
  { table: 'known_devices', column: 'owner_id', how: 'stays', why: 'a new account is told of each device it signs in from' },
  { table: 'session_epochs', column: 'owner_id', how: 'stays', why: 'sessions are each account\'s own' },
  { table: 'second_factors', column: 'owner_id', how: 'stays', why: 'a second factor is a credential: each account adds its own' },
  { table: 'second_factor_generations', column: 'owner_id', how: 'stays', why: 'goes with second_factors' },
  { table: 'local_accounts', column: 'host_owner', how: 'stays', why: 'a flag, not an owner id' },
  { table: 'budgets', column: 'set_by', how: 'stays', why: 'who set it: owner, agent or default, not an id' },
  { table: 'spend_alerts', column: 'set_by', how: 'stays', why: 'who set it: owner, agent or default, not an id' },
  { table: 'budget_pauses', column: 'resumed_by', how: 'stays', why: 'owner or gone, not an id' },
  { table: 'first_account', column: 'owner_id', how: 'stays', why: 'names the account the hand-over is for' },
  { table: 'ai_profile_tombstones', column: 'owner_id', how: 'stays', why: 'a deleted source, read by its id alone for its readings, and pruned with them; it counts for no hand-over' },
];

interface StoreOpenOptions {
  /** Available space for a pre-migration copy, supplied by schema tests. */
  statfs?: FolderRoom;
  /** A service startup check after schema compatibility and before the first migration write. */
  beforeMigrate?: (db: Database.Database) => void;
}

export class Store {
  readonly cronMarks: CronMarkStore;
  readonly problemReports: ProblemReportStore;
  readonly appPending: AppPendingStore;
  readonly agentCalls: AgentCallStore;
  readonly memoryProposals: MemoryProposalStore;
  readonly modelLedger: ModelLedgerStore;
  readonly inbox: InboxStore;
  readonly aiSources: AiSourceStore;
  readonly members: MemberStore;
  readonly budgets: BudgetStore;
  readonly accounts: AccountStore;
  readonly connections: ConnectionStore;
  readonly consoleImageDigests: ConsoleImageDigests;
  readonly publicCleanup: PublicCleanupStore;
  readonly usage: UsageStore;

  constructor(private readonly db: Database.Database, steps: readonly SchemaStep[] = SCHEMA_STEPS, options: StoreOpenOptions = {}) {
    this.cronMarks = new CronMarkStore(db);
    this.problemReports = new ProblemReportStore(db);
    this.appPending = new AppPendingStore(db);
    this.agentCalls = new AgentCallStore(db);
    this.memoryProposals = new MemoryProposalStore(db);
    this.modelLedger = new ModelLedgerStore(db);
    this.inbox = new InboxStore(db);
    this.aiSources = new AiSourceStore(db, ownerId => this.listAIProfiles(ownerId));
    this.members = new MemberStore(db);
    this.budgets = new BudgetStore(db);
    this.accounts = new AccountStore(db, (ownerId) => forgetOwnerRows(this, ownerId));
    this.connections = new ConnectionStore(db);
    this.consoleImageDigests = new ConsoleImageDigests(db);
    this.publicCleanup = new PublicCleanupStore(db);
    this.usage = new UsageStore(db);
    // Before anything here touches it: a database a newer release changed in
    // a way this one cannot work with stops the start (SchemaTooNewError);
    // one newer by additive steps only is warned of once (schemaVersion.ts).
    const schema = checkSchemaVersion(this.db, steps);
    options.beforeMigrate?.(this.db);
    // Then, before anything changes it either: a copy of it, when a step due
    // here is one a release before this cannot read. Not made, the start
    // stops with nothing changed (SchemaCopyError; schemaCopy.ts, HB-1634).
    // From before the copy until all below is done, or the start failed, a
    // marker beside the database (<database>.schema-work, this pid) lets the
    // health waits of restart.sh and deploy-release.sh know the start is busy.
    const work = beginSchemaWork(this.db, schema.kind === 'behind' ? steps : []);
    try {
      if (work) copyBeforeSchemaSteps(this.db, steps, options);
      this.#migrateTables(schema, steps, work);
    } finally {
      work?.end();
    }
  }

  /** The tables, the schema steps due and the one-time changes to data: all of a start's work on the database after the copy. */
  #migrateTables(schema: SchemaStanding, steps: readonly SchemaStep[], work: SchemaWork | undefined): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS ai_profiles (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        vendor TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
        secret_ref TEXT, created_at TEXT NOT NULL
      );

      -- Agent classes: owner-defined tiers that carry a model and/or AI source,
      -- so agents can be tagged by complexity ("Light"→sonnet, "Heavy"→fable)
      -- and retuned as a group. Assigning a class writes the agent's source +
      -- model (via the normal fields); editing a class re-applies to its agents.
      CREATE TABLE IF NOT EXISTS agent_classes (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        model TEXT, ai_profile_id TEXT, created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_classes_owner_name ON agent_classes (owner_id, name);

      -- The owner's "About the operator" identity text, injected into every one
      -- of their agents' AGENTS.md so each agent already knows who it serves.
      -- One row per owner; private to that owner.
      CREATE TABLE IF NOT EXISTS operator_profile (
        owner_id TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL
      );

      -- "Agents to create later": an owner's launchpad of planned agents (name
      -- + note). Purely a to-do list; creating one turns it into a real agent.
      CREATE TABLE IF NOT EXISTS agent_todos (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        note TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_todos_owner ON agent_todos (owner_id);

      CREATE TABLE IF NOT EXISTS hosts (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        provider TEXT NOT NULL, name TEXT NOT NULL, settings TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        slug TEXT NOT NULL, state TEXT NOT NULL, state_reason TEXT,
        ai_profile_id TEXT NOT NULL, host_id TEXT NOT NULL, runtime_ref TEXT,
        persona TEXT NOT NULL, shared_memory INTEGER NOT NULL DEFAULT 0,
        pending_action TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agents_owner_slug ON agents (owner_id, slug);

      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
        account_id TEXT NOT NULL, secret_ref TEXT NOT NULL, deep_link TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS channels_agent ON channels (agent_id);

      CREATE TABLE IF NOT EXISTS memberships (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, user_id TEXT NOT NULL,
        role TEXT NOT NULL, channel_user_id TEXT, status TEXT NOT NULL,
        invited_by TEXT, joined_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS memberships_agent_user
        ON memberships (agent_id, user_id);

      -- Point-in-time copies of an agent's core files. Small (KBs) and cheap,
      -- so they can be taken automatically before anything risky.
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, label TEXT NOT NULL,
        reason TEXT NOT NULL, files TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS snapshots_agent ON snapshots (agent_id, created_at);

      -- Long-lived tokens for non-browser clients (the CLI, scripts, a future
      -- phone app). Stored hashed: a database leak must not yield usable
      -- credentials. Independent of how the owner signs in, so Google-only
      -- accounts get CLI access too.
      CREATE TABLE IF NOT EXISTS cli_tokens (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS cli_tokens_owner ON cli_tokens (owner_id);

      -- Last heartbeat from the (separate-process) management bot, so the web
      -- UI can show that it exists, is alive, and how it's armed. One row per
      -- owner; staleness is derived from seen_at, never stored.
      CREATE TABLE IF NOT EXISTS mgmt_heartbeat (
        owner_id TEXT PRIMARY KEY, bot_username TEXT NOT NULL,
        mode TEXT NOT NULL, llm TEXT, allowlisted INTEGER NOT NULL,
        seen_at TEXT NOT NULL
      );

      -- Child→master distillation proposals (lineage flows): a child's
      -- generalized learning awaiting the owner's review on the master.
      CREATE TABLE IF NOT EXISTS agent_proposals (
        id TEXT PRIMARY KEY, master_agent_id TEXT NOT NULL,
        child_agent_id TEXT NOT NULL, child_name TEXT NOT NULL,
        text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS proposals_master ON agent_proposals (master_agent_id, status);

      -- Platform-managed external-service connections (Phase 2 of
      -- docs/connections-design.md): the refresh token is a credential, so
      -- only its SecretStore ref is here. Per-owner; attached to agents via
      -- agent_connections and materialized onto the volume at provision.
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        email TEXT NOT NULL, services TEXT, secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS connections_owner_email
        ON connections (owner_id, kind, email);
      -- A deleted connection still materialized on a stopped agent: the next
      -- sync (start, wake, rebuild) removes it (night review, 2026-09-28).
      CREATE TABLE IF NOT EXISTS connection_removals (
        agent_id TEXT NOT NULL, email TEXT NOT NULL, PRIMARY KEY (agent_id, email)
      );
      -- An account taken off an agent and verified gone, and when: a backup
      -- restored puts back a volume as it was, and one made before then
      -- holds the account again, with nothing left that names it (HB-1085).
      CREATE TABLE IF NOT EXISTS connection_removed (
        agent_id TEXT NOT NULL, email TEXT NOT NULL, removed_at TEXT NOT NULL, PRIMARY KEY (agent_id, email)
      );
      -- A deleted connection's refresh token still to end (HB-0901): its
      -- row went and this came in one step. It is revoked at Google unless
      -- a connection still here shares its grant, then deleted from the
      -- secret store; the row goes once both are done. Until then the
      -- vault's pass tries again (tries, tried_at, error: the last try).
      CREATE TABLE IF NOT EXISTS connection_cleanups (
        secret_ref TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL,
        email TEXT NOT NULL, client_id TEXT, created_at TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0, tried_at TEXT, error TEXT
      );
      -- What Hatchabot last found inside a running agent, per thing it can
      -- reach (docs/access-overview-design.md): present 1/0, NULL = could not
      -- check. The newest result only; checked_at says when.
      CREATE TABLE IF NOT EXISTS access_checks (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
        present INTEGER, detail TEXT, checked_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, kind, subject)
      );
      CREATE TABLE IF NOT EXISTS agent_connections (
        agent_id TEXT NOT NULL, connection_id TEXT NOT NULL,
        gmail_no_send INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, connection_id)
      );

      -- Agent-to-agent: which other agents this one may CONSULT (call and get a
      -- reply from). Owner-granted, same-owner only (enforced in the route). The
      -- caller agent holds a call token; the /message endpoint checks a grant
      -- row exists before running a turn on the peer.
      CREATE TABLE IF NOT EXISTS agent_peers (
        agent_id TEXT NOT NULL, peer_id TEXT NOT NULL,
        -- A consult is normally framed as UNTRUSTED input the peer must not act
        -- on: without that, anything able to steer one agent (an injected email,
        -- a household member) reaches through A2A into another agent's mail,
        -- files and calendar. This flag is the owner saying "these two are both
        -- mine and one drives the other on purpose" — a QA agent resetting the
        -- system under test is the case it exists for. Off unless asked for.
        allow_actions INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, peer_id)
      );
      CREATE INDEX IF NOT EXISTS agent_peers_peer ON agent_peers (peer_id);

      -- Daily fleet-usage snapshots per owner, so the usage view can show a
      -- trend (live usage is otherwise a point-in-time read with no history —
      -- and a trend is what makes active-memory's per-turn cost visible over
      -- time). Upserted by day; total_tokens is the cumulative fleet figure at
      -- capture, by_billing a JSON split {included, api, local}.
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        owner_id TEXT NOT NULL, day TEXT NOT NULL,
        total_tokens INTEGER NOT NULL, by_billing TEXT NOT NULL,
        cost_low REAL, cost_high REAL, captured_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, day)
      );

      -- AI-source usage (src/orchestrator/sourceUsage.ts): model calls per agent
      -- per UTC hour (ok / 429 rate-limited / other failures), the log cursor per
      -- agent, individual 429s, and sampled cumulative token counters. 8 days kept.
      CREATE TABLE IF NOT EXISTS model_call_hours (
        agent_id TEXT NOT NULL, profile_id TEXT, hour TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
        -- profile_id is PART OF THE KEY: an agent can move between sources
        -- mid-hour, and the counts already recorded belong to the source that
        -- served them. Keying on (agent_id, hour) alone let the later upsert
        -- retag the whole bucket — and since a source can be SHARED across
        -- accounts, that moved one account's counts onto another's dashboard
        -- (audit 2026-09-16).
        PRIMARY KEY (agent_id, profile_id, hour)
      );
      CREATE INDEX IF NOT EXISTS model_call_hours_profile ON model_call_hours (profile_id, hour);
      -- The same counts in five-minute slots ("2026-09-25T01:25"), for the
      -- hour and day views of the usage chart; pruned with the hours.
      CREATE TABLE IF NOT EXISTS model_call_slots (
        agent_id TEXT NOT NULL, profile_id TEXT, slot TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, profile_id, slot)
      );
      CREATE INDEX IF NOT EXISTS model_call_slots_profile ON model_call_slots (profile_id, slot);
      -- Web searches per agent per UTC hour, by the provider that answered
      -- (searchUsage.ts, HB-0532): "brave", "duckduckgo", …, "cached" for an
      -- answer from OpenClaw's cache (no request made). From the transcripts,
      -- re-read whole for the reader's 30 days; the Hatchabot agent's own
      -- searches and Hatchabot's checks under fixed ids. Counts only; kept
      -- 400 days, and a deleted agent's stay: they spent the key's quota.
      CREATE TABLE IF NOT EXISTS search_hours (
        agent_id TEXT NOT NULL, hour TEXT NOT NULL, provider TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, hour, provider)
      );
      CREATE INDEX IF NOT EXISTS search_hours_hour ON search_hours (hour);
      -- Spare Discord bots (discordPool.ts): a parked token, its servers and
      -- warnings, owned by an account or shared (owner_id NULL).
      CREATE TABLE IF NOT EXISTS discord_bots (
        application_id TEXT PRIMARY KEY, bot_user_id TEXT, bot_name TEXT, secret_ref TEXT NOT NULL,
        owner_id TEXT, servers TEXT, warnings TEXT, add_to_server_url TEXT, checked_at TEXT, added_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_cursor (
        agent_id TEXT PRIMARY KEY, last_ts TEXT NOT NULL, last_ok TEXT, last_limited TEXT, last_ok_profile TEXT
      );
      -- One row per refusal: log_key is docker's nanosecond stamp of its log
      -- line, so two refusals in one millisecond are two rows (HB-0003).
      CREATE TABLE IF NOT EXISTS limit_hits (
        agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, model TEXT, log_key TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (agent_id, at, log_key)
      );
      CREATE INDEX IF NOT EXISTS limit_hits_profile ON limit_hits (profile_id, at);
      CREATE TABLE IF NOT EXISTS token_samples (
        agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY (agent_id, at)
      );
      -- A deleted AI source, as its readings above still name it: how its
      -- tokens were paid for (a plan's stay included, not billed API), its
      -- name and model (HB-0931; formerAIProfile). Kept while anything that
      -- is read by it is, and gone with its account when nothing is
      -- (owner_id, step 118; pruneSourceUsage, deleteLocalAccount; HB-1179).
      CREATE TABLE IF NOT EXISTS ai_profile_tombstones (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, kind TEXT NOT NULL, model TEXT, deleted_at TEXT NOT NULL
      );
      -- Which reading token_samples holds. Before 2026-09-28 it was each
      -- session's context size (OpenClaw's totalTokens), not usage: those
      -- rows are dropped once, and the first real reading backfills 8 days.
      CREATE TABLE IF NOT EXISTS token_samples_source (source TEXT NOT NULL);
      -- Successful calls are counted from the transcripts (OpenClaw logs only
      -- calls slower than 1 s): the newest slot each agent's count was written
      -- through. No row = its log-derived counts not yet replaced (v2.104.0).
      CREATE TABLE IF NOT EXISTS usage_calls_through (agent_id TEXT PRIMARY KEY, slot TEXT NOT NULL);
      -- Every change of the source an agent's container runs (setAgentApplied):
      -- a rewritten hour of calls is filed under the source that made each
      -- one, however many changes it holds (audit #056), and a window's spend
      -- billed by the source each hour ran on (HB-1180). Pruned after 31 days.
      CREATE TABLE IF NOT EXISTS applied_source_changes (
        agent_id TEXT NOT NULL, at TEXT NOT NULL, from_profile TEXT NOT NULL, to_profile TEXT NOT NULL,
        PRIMARY KEY (agent_id, at)
      );
      -- One-time data cleanups that have run (name = the cleanup), so each
      -- runs once per database rather than on every start.
      CREATE TABLE IF NOT EXISTS store_migrations (name TEXT PRIMARY KEY, at TEXT NOT NULL);
      -- Warnings sent when an agent used far more than its usual day (v2.102.0).
      CREATE TABLE IF NOT EXISTS usage_alerts (
        agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, at TEXT NOT NULL,
        tokens INTEGER NOT NULL, usual INTEGER NOT NULL, told INTEGER NOT NULL,
        PRIMARY KEY (agent_id, at)
      );
      -- Recommended (recommendations.ts): an item the owner put away with
      -- "Not now", and the fingerprint of its cause then — it comes back when
      -- the cause changes (a new loop, a new month, a bigger conversation).
      CREATE TABLE IF NOT EXISTS recommendation_dismissals (
        owner_id TEXT NOT NULL, item_id TEXT NOT NULL, fingerprint TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (owner_id, item_id)
      );
      -- Each agent's API price per token at its own mix of input, output and
      -- cache (from its transcripts), so a window's cost needs no guessing.
      CREATE TABLE IF NOT EXISTS agent_token_rates (
        agent_id TEXT PRIMARY KEY, usd_per_token REAL NOT NULL, partial INTEGER NOT NULL, at TEXT NOT NULL
      );
      -- Each agent's last 30 days by model (calls, token split, context size,
      -- tool use, how turns ended), as the usage sampler last read it from its
      -- transcripts: the model scorecard reads this, never the container, so a
      -- review wakes nothing and execs nothing (modelScorecard.ts).
      CREATE TABLE IF NOT EXISTS agent_model_profiles (
        agent_id TEXT PRIMARY KEY, profile TEXT NOT NULL, at TEXT NOT NULL
      );
      -- The model-change ledger (modelLedger.ts, docs/features.md "Right-size"):
      -- every change of an agent's model, by any path, with who made it and
      -- why, the old model's figures at that moment, and — a week on — the
      -- new model's, with a verdict. JSON columns: before/after figures.
      CREATE TABLE IF NOT EXISTS model_changes (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        from_model TEXT, to_model TEXT NOT NULL, profile_id TEXT,
        at TEXT NOT NULL,
        by TEXT NOT NULL, via TEXT NOT NULL, source TEXT NOT NULL,
        why TEXT, proposal_id TEXT, approx INTEGER NOT NULL DEFAULT 0,
        before TEXT, after TEXT,
        outcome TEXT NOT NULL DEFAULT 'pending', outcome_at TEXT, reasons TEXT,
        guard_proposal_id TEXT
      );
      CREATE INDEX IF NOT EXISTS model_changes_agent ON model_changes (agent_id, at);
      CREATE INDEX IF NOT EXISTS model_changes_owner ON model_changes (owner_id, at);
      -- Scheduled tasks Hatchabot itself put on an agent (the weekly model
      -- review), so it makes each once and can take it away again.
      CREATE TABLE IF NOT EXISTS managed_crons (
        agent_id TEXT NOT NULL, name TEXT NOT NULL, job_id TEXT, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, name)
      );
      -- Tasks the delivery repair made quiet because there was no one to post
      -- to yet (crons.ts retargetImplicitCrons): pointed at the owner's chat
      -- once there is one, instead of staying quiet for good.
      -- An adopt whose re-point (its files' paths, its scheduled tasks) has
      -- not run yet: into a stopped agent, or one busy at the time. Runs once
      -- the agent is running (routes.ts finishDeferredAdopts).
      CREATE TABLE IF NOT EXISTS adopt_pending (
        agent_id TEXT PRIMARY KEY, path TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cron_quieted (
        agent_id TEXT NOT NULL, job_id TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, job_id)
      );
      -- A note on the owner's phone each time one of these tasks has run
      -- (HB-0537, taskNotes.ts): since_ms is when it was turned on, seen_run_ms
      -- the run last noted (the task's lastRunAtMs), so each run is told once.
      CREATE TABLE IF NOT EXISTS cron_notes (
        agent_id TEXT NOT NULL, job_id TEXT NOT NULL, since_ms INTEGER NOT NULL, seen_run_ms INTEGER,
        PRIMARY KEY (agent_id, job_id)
      );
      -- Token health (tokenHealth.ts, docs/features.md "Token steward"): what
      -- the usage sampler's transcript read said about each agent's
      -- conversations, cache, scheduled runs, instruction files and loops, as
      -- it last read it. Read by get_token_health: no container, no wake.
      CREATE TABLE IF NOT EXISTS agent_token_health (
        agent_id TEXT PRIMARY KEY, health TEXT NOT NULL, at TEXT NOT NULL
      );
      -- Loop lines the usage pass saw in an agent's gateway log (a channel
      -- message stalled and retried, a compaction that failed): one row per
      -- line, keyed so a re-read window adds nothing twice; pruned after 8 days.
      CREATE TABLE IF NOT EXISTS agent_loop_marks (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL,
        ms INTEGER, channel TEXT,
        PRIMARY KEY (agent_id, kind, key, at)
      );
      -- Loops Hatchabot's watcher found (tokenWatch.ts): open until the loop
      -- stops; shown under Alerts, told once on the manager's chat.
      CREATE TABLE IF NOT EXISTS token_incidents (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        kind TEXT NOT NULL, key TEXT NOT NULL,
        opened_at TEXT NOT NULL, updated_at TEXT NOT NULL, cleared_at TEXT, told_at TEXT,
        count INTEGER NOT NULL, first_at TEXT, last_at TEXT, text TEXT NOT NULL, fix TEXT
      );
      CREATE INDEX IF NOT EXISTS token_incidents_agent ON token_incidents (agent_id, kind, key);
      -- A per-agent context cap (compaction.ts): the model entry's
      -- contextTokens Hatchabot writes into the agent's openclaw.json, and
      -- which model it last wrote it for (so it can take it away again).
      CREATE TABLE IF NOT EXISTS agent_context_caps (
        agent_id TEXT PRIMARY KEY, tokens INTEGER, applied_model TEXT, applied_at TEXT, set_at TEXT NOT NULL
      );
      -- Compactions and context caps, recorded like model changes: who, how, why, before and after.
      CREATE TABLE IF NOT EXISTS token_actions (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        at TEXT NOT NULL, by TEXT NOT NULL, via TEXT NOT NULL, why TEXT, proposal_id TEXT,
        detail TEXT, outcome TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS token_actions_owner ON token_actions (owner_id, at);
      -- Budgets (budgets.ts, docs/features.md "Budgets"): a monthly limit in
      -- US dollars at API prices, per agent (scope = its id) or for the whole
      -- machine (scope = 'machine'), and what happens when it is reached.
      CREATE TABLE IF NOT EXISTS budgets (
        scope TEXT PRIMARY KEY, owner_id TEXT NOT NULL, usd REAL NOT NULL,
        at_limit TEXT NOT NULL DEFAULT 'warn', set_at TEXT NOT NULL, set_by TEXT
      );
      -- What each agent cost per day (the machine's own calendar day), at API
      -- prices, from the usage sampler's hour buckets: a month's spend needs
      -- more than the 30 days those keep.
      CREATE TABLE IF NOT EXISTS agent_cost_days (
        agent_id TEXT NOT NULL, day TEXT NOT NULL, usd REAL NOT NULL,
        unpriced_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, day)
      );
      -- A budget's 80% and 100% marks, once per month and amount: told once.
      CREATE TABLE IF NOT EXISTS budget_marks (
        scope TEXT NOT NULL, month TEXT NOT NULL, level INTEGER NOT NULL, usd REAL NOT NULL,
        at TEXT NOT NULL, told_at TEXT,
        PRIMARY KEY (scope, month, level, usd)
      );
      -- "Report a problem" drafts (problemReport.ts): private until the person
      -- opens the GitHub issue themselves; sent_at when they say they did.
      CREATE TABLE IF NOT EXISTS problem_reports (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at TEXT NOT NULL, by TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, agent_id TEXT, sent_at TEXT
      );
      -- "Tell me every $X" (budgets.ts): a message each time a month's spend
      -- passes the next multiple of the step, per agent or for the machine.
      CREATE TABLE IF NOT EXISTS spend_alerts (
        scope TEXT PRIMARY KEY, owner_id TEXT NOT NULL, step_usd REAL NOT NULL, set_at TEXT NOT NULL, set_by TEXT
      );
      -- How far each step alert got this month: the multiple told, and when.
      CREATE TABLE IF NOT EXISTS spend_alert_state (
        scope TEXT NOT NULL, month TEXT NOT NULL, step_usd REAL NOT NULL, k_told INTEGER NOT NULL, told_at TEXT,
        PRIMARY KEY (scope, month)
      );
      -- Agents a budget paused: started again on the 1st, when the budget is
      -- raised, or by hand (resumed_by 'owner': not paused again that month).
      CREATE TABLE IF NOT EXISTS budget_pauses (
        agent_id TEXT NOT NULL, month TEXT NOT NULL, scope TEXT NOT NULL,
        paused_at TEXT NOT NULL, resumed_at TEXT, resumed_by TEXT,
        PRIMARY KEY (agent_id, month)
      );

      -- Daily security-posture risk snapshots per owner: the set of active risk
      -- keys, so a run can be diffed against the previous one to flag what newly
      -- appeared (e.g. an agent gained send-email while reachable by a group).
      CREATE TABLE IF NOT EXISTS posture_snapshots (
        owner_id TEXT NOT NULL, day TEXT NOT NULL,
        risk_keys TEXT NOT NULL, captured_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, day)
      );

      -- Other Hatchabot installations this owner can move agents to. The
      -- access token is a credential, so it lives in the SecretStore and only
      -- its ref is here.
      CREATE TABLE IF NOT EXISTS peers (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        url TEXT NOT NULL, secret_ref TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS peers_owner ON peers (owner_id);

      -- What has happened to each agent. The orchestrators already emit these
      -- as log lines; persisting them is what turns "it broke on Tuesday" from
      -- unanswerable into a card the owner can read.
      CREATE TABLE IF NOT EXISTS agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL, at TEXT NOT NULL,
        event TEXT NOT NULL, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_events_at ON agent_events (agent_id, id DESC);

      -- The app installed in an agent (orchestrator/apps.ts): where it came from,
      -- the commit running, and the one before it (rollback).
      -- An app to install once the agent is up (a new agent "from a repo").
      CREATE TABLE IF NOT EXISTS agent_app_pending (
        agent_id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT NOT NULL, vals TEXT NOT NULL,
        created_at TEXT NOT NULL, error TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_apps (
        agent_id TEXT PRIMARY KEY, app TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
        sha TEXT NOT NULL, manifest TEXT NOT NULL, previous_sha TEXT, previous_manifest TEXT,
        installed_at TEXT NOT NULL, test_ok INTEGER
      );

      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL, redeemed_at TEXT, redeemed_by TEXT
      );

      -- Everything an agent can access, unified across kinds (folder, git, …)
      -- so "what data does this agent have?" is one query. Legacy read-only
      -- folders still live on agents.shared_paths; these are the richer sources.
      CREATE TABLE IF NOT EXISTS data_sources (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        kind TEXT NOT NULL, access TEXT NOT NULL, mount_name TEXT NOT NULL,
        host_path TEXT, repo_url TEXT, secret_ref TEXT, pub_key TEXT,
        created_at TEXT NOT NULL
      );
      -- A removed repo source's credentials still to scrub: the deploy key
      -- on the volume (mount_name, NULL once gone) and its private half in
      -- the secret store (secret_ref, NULL once gone). Kept until both are
      -- confirmed gone; retried at start, wake and rebuild.
      CREATE TABLE IF NOT EXISTS data_source_removals (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        mount_name TEXT, secret_ref TEXT, created_at TEXT NOT NULL
      );
      -- What a restart may not lose for an agent (HB-0809; AgentHoldKind): a
      -- step one process has still to take, or a fact only it knew, kept
      -- here so the next process takes it up (the agent settings service at
      -- its start, a resumed rebuild). One row per agent and kind; the value
      -- is the kind's own. Never a secret.
      CREATE TABLE IF NOT EXISTS console_image_digests (image_id TEXT PRIMARY KEY, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS public_cleanup (id INTEGER PRIMARY KEY CHECK (id = 1), targets TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_holds (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, kind)
      );
      CREATE TABLE IF NOT EXISTS agent_env (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        name TEXT NOT NULL, secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(agent_id, name)
      );
      -- Manual ordering of group SECTIONS, per viewer (each account orders its
      -- own list). Absent groups fall back to alphabetical.
      CREATE TABLE IF NOT EXISTS agent_group_order (
        owner_id TEXT NOT NULL, group_name TEXT NOT NULL, sort_order INTEGER NOT NULL,
        PRIMARY KEY (owner_id, group_name)
      );
      -- An OPEN DOOR, for as long as a claim window lasts. A fresh agent opens
      -- one for its owner; redeeming an invite opens one for the invitee. While
      -- no window is open and the sender is nobody we know, a Telegram DM to
      -- the bot is a stranger knocking, and an invite-only agent turns it away
      -- without ever bothering the owner (2026-09-20).
      CREATE TABLE IF NOT EXISTS pairing_window (
        agent_id TEXT PRIMARY KEY, until TEXT NOT NULL, opened_for TEXT,
        -- Who the window is FOR, when the owner said so when inviting: a
        -- Telegram @handle or numeric id. Only a knock that matches is
        -- claimed, so an open window is not "whoever messages first wins".
        expect TEXT
      );
      -- One window per PERSON and channel (the seat: "<kind>:<userId>"), not
      -- one per agent: the owner's first-contact window and an invitee's ran
      -- at once, and whichever bound first shut the door on the other (30th
      -- audit). pairing_window above is kept empty for its ALTER migration.
      CREATE TABLE IF NOT EXISTS pairing_windows (
        agent_id TEXT NOT NULL, seat TEXT NOT NULL, until TEXT NOT NULL, opened_for TEXT, expect TEXT, generation TEXT,
        PRIMARY KEY (agent_id, seat)
      );
      -- Verbatim workspace files a template import wants seeded at first provision
      -- (its trained SOUL.md / AGENTS.md). Read by buildRuntimeSpec; the seed
      -- script only writes files that don't already exist, so it's a one-time seed.
      CREATE TABLE IF NOT EXISTS agent_seed (
        agent_id TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY (agent_id, name)
      );
      CREATE INDEX IF NOT EXISTS data_sources_agent ON data_sources (agent_id);

      -- Accounts mode (HATCHABOT_AUTH=accounts): local sign-in credentials —
      -- one row per person, no cloud identity provider. The id IS the owner id
      -- every other table scopes by, so an account owns its agents the same
      -- way an identity-mode subject does. Passwords are scrypt hashes; the
      -- hash also seeds the session epoch, so changing it logs that account
      -- out everywhere. host_owner marks account #1 (manages the rest).
      CREATE TABLE IF NOT EXISTS local_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT,
        pw_hash TEXT NOT NULL,
        pw_salt TEXT NOT NULL,
        host_owner INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        -- An account the host owner created but nobody has claimed yet: no
        -- usable password until the person opens the claim link and sets one,
        -- so the owner never has to invent a password and send it over
        -- WhatsApp. Cleared on claim.
        claim_code TEXT,
        claim_expires TEXT
      );
      -- Logins are matched case-insensitively, so uniqueness must be too:
      -- the column's own UNIQUE would happily hold both "Chris" and "chris",
      -- and the lookup would then return an arbitrary one of them.
      CREATE UNIQUE INDEX IF NOT EXISTS local_accounts_username_ci ON local_accounts (lower(username));

      -- Who has signed in, so a share can be addressed by email. Email is
      -- mutable, so owner_id (the stable subject) is the key; email is the
      -- lookup. Refreshed on every sign-in.
      CREATE TABLE IF NOT EXISTS accounts (
        owner_id TEXT PRIMARY KEY,
        email TEXT,
        last_seen TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS accounts_email ON accounts (email);

      -- A person's own choices about how the app treats them (not an agent's
      -- settings): one row per key. Read with getOwnerPref; unknown = default.
      CREATE TABLE IF NOT EXISTS owner_prefs (
        owner_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, key)
      );

      -- Telegram ids an account UNLINKED. knownChannelUserId's membership
      -- fallback skips them: the owner seats still bound to an unlinked id
      -- otherwise went on seeding it into every new agent (A069). Linking an
      -- id again takes it off this list.
      CREATE TABLE IF NOT EXISTS telegram_unlinks (
        owner_id TEXT NOT NULL,
        channel_user_id TEXT NOT NULL,
        unlinked_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, channel_user_id)
      );

      -- An agent handed to another user in-app: a secret-free TEMPLATE blob
      -- waiting in their inbox. to_owner is bound once the recipient email is
      -- a known account (possibly on their first sign-in). status:
      -- pending | accepted | dismissed.
      CREATE TABLE IF NOT EXISTS agent_shares (
        id TEXT PRIMARY KEY,
        from_owner TEXT NOT NULL,
        from_email TEXT,
        to_email TEXT NOT NULL,
        to_owner TEXT,
        agent_name TEXT NOT NULL,
        message TEXT,
        blob BLOB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS shares_to_owner ON agent_shares (to_owner, status);
      CREATE INDEX IF NOT EXISTS shares_to_email ON agent_shares (to_email, status);

      -- NOCASE variants: the email/account lookups query with COLLATE NOCASE,
      -- which a binary-collated index cannot serve (full scan). Tiny today;
      -- structurally wrong forever (audit 2026-09-02).
      CREATE INDEX IF NOT EXISTS accounts_email_nocase ON accounts (email COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS shares_to_email_nocase ON agent_shares (to_email COLLATE NOCASE, status);
      CREATE INDEX IF NOT EXISTS channels_account_nocase ON channels (account_id COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS invites_agent ON invites (agent_id);

      -- Runtime images an owner built FROM the base + their own Dockerfile lines
      -- (system packages a volume install can't provide). The dockerfile is kept
      -- so the image can be rebuilt against a newer base. Host-scoped, not
      -- owner-partitioned: an image is a machine-level artifact (like the base),
      -- and building/pinning is already host-owner gated at the API. status:
      -- BUILDING | READY | FAILED.
      CREATE TABLE IF NOT EXISTS derived_images (
        name TEXT PRIMARY KEY,
        tag TEXT NOT NULL,
        base TEXT NOT NULL,
        dockerfile TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'BUILDING',
        error TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        built_at TEXT
      );
    `);

    this.db.exec(`
      -- The scheduled tasks an adopt gave an agent (HB-0985): each by the
      -- OpenClaw agent it came from and its id in that store, and the copy it
      -- became here (NULL: the gateway did not say). A later adopt or retry
      -- knows a task it carried by this, not by what the copy looks like now:
      -- the sweep re-points a carried copy, and OpenClaw gives one with no
      -- delivery its own. The row ('*', '*') says an adopt's copies may be on
      -- the agent unrecorded: an older release made it (or adopted into it),
      -- or an adopt carried tasks from a store that gives them no ids. The
      -- row ('+', '+') says this release made it (Store.insertAgent). Its
      -- fingerprint, what the source task held when carried (HB-1200), is
      -- schema step 117's.
      CREATE TABLE IF NOT EXISTS adopt_carried_tasks (
        agent_id TEXT NOT NULL, source_agent TEXT NOT NULL, source_id TEXT NOT NULL,
        copy_id TEXT, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, source_agent, source_id)
      );
      -- What each skill Practice spent (HB-0933), per model, read before its
      -- temporary folder was removed: its calls were in that folder's
      -- transcript (or, when no transcript held them, are what the run
      -- reported), which nothing else reads, so the usage, spike and source
      -- rollups and the budget totals add these rows. usd and unpriced_tokens
      -- are priced when written, as a cost day is. Numbers only, kept as
      -- long as cost days (budgets.ts KEEP_DAYS), and kept for a deleted
      -- agent, whose spend still counts on its days.
      CREATE TABLE IF NOT EXISTS practice_usage (
        agent_id TEXT NOT NULL, run TEXT NOT NULL, model TEXT NOT NULL,
        profile_id TEXT, at TEXT NOT NULL, day TEXT NOT NULL,
        skill TEXT NOT NULL, status TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0, input REAL NOT NULL DEFAULT 0, output REAL NOT NULL DEFAULT 0,
        cache_read REAL NOT NULL DEFAULT 0, cache_write REAL NOT NULL DEFAULT 0,
        usd REAL NOT NULL DEFAULT 0, unpriced_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, run, model)
      );
      CREATE INDEX IF NOT EXISTS practice_usage_day ON practice_usage (day);
    `);
    // Checked at every start, not once (HB-0985): a live agent with no row
    // at all was made by an older release, before this table or since (an
    // upgrade rolled back: an additive change, so the older release runs),
    // and an adopt there kept no record of what it carried. Marked, a task
    // with no record is matched on it the old way (cronImport.ts migrateCrons).
    this.db.prepare(`INSERT OR IGNORE INTO adopt_carried_tasks (agent_id, source_agent, source_id, copy_id, at)
      SELECT id, '*', '*', NULL, ? FROM agents
       WHERE state != 'DELETED' AND NOT EXISTS (SELECT 1 FROM adopt_carried_tasks c WHERE c.agent_id = agents.id)`)
      .run(new Date().toISOString());
    // Management proposals: a change the assistant prepared, waiting for its
    // owner's Confirm. In the database so they survive a restart, show on the
    // home screen, and (later) can be filed by a propose-only agent.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mgmt_proposals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        record TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        resolved_at_ms INTEGER
      );
      -- The management agent's key: read + propose, nothing else. One per
      -- agent, replaced on every rebuild; only its hash is kept.
      CREATE TABLE IF NOT EXISTS embed_tokens (
        agent_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        prev_token_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS ops_tokens (
        agent_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mgmt_proposals_owner ON mgmt_proposals (owner_id, status);
      -- A member's identity on a channel other than Telegram (Telegram's stays
      -- on memberships.channel_user_id, unchanged). One per member per kind.
      CREATE TABLE IF NOT EXISTS member_identities (
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        channel_user_id TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS agent_seen (
        owner_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, agent_id)
      );
      -- A conversation that lost its context, so the owner is told instead of
      -- discovering it mid-chat (2026-09-20). One row per agent, newest only.
      CREATE TABLE IF NOT EXISTS agent_context_reset (
        agent_id TEXT PRIMARY KEY,
        reset_at TEXT NOT NULL,
        lost_messages INTEGER NOT NULL,
        found_at TEXT NOT NULL,
        dismissed_at TEXT
      );
      -- A person's sign-in generation. Every session cookie carries (or is
      -- signed with) the epoch it was minted under; bumping it ends every
      -- session that person has, on every device. No row = epoch 0, which is
      -- what cookies from before this table were minted under (review,
      -- 2026-09-29).
      CREATE TABLE IF NOT EXISTS session_epochs (
        owner_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        bumped_at TEXT NOT NULL
      );
      -- Each agent's measured storage, from the daily posture sweep, so the
      -- "Disk warning at N GB" the security check shows is backed by a
      -- measurement (2026-09-30; before, nothing measured it).
      CREATE TABLE IF NOT EXISTS agent_disk (
        agent_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL,
        measured_at TEXT NOT NULL
      );
      -- Each agent's last line per recent conversation, for the home screen's
      -- Recent list (orchestrator/recent.ts): kept so an agent that is asleep
      -- or stopped still shows it without being woken. Cleaned, cut text.
      CREATE TABLE IF NOT EXISTS agent_recent (
        agent_id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Long changes (a move, an import…), recorded as they go so a restart
      -- in the middle is recovered on purpose (orchestrator/operations.ts,
      -- docs/operations-and-one-interface-design.md). params and recovery are
      -- JSON and never hold a secret. A 'running' row from another boot_id was
      -- interrupted.
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        host_id TEXT,
        kind TEXT NOT NULL,
        requested_by TEXT,
        requested_at TEXT NOT NULL,
        params TEXT NOT NULL,
        step TEXT,
        step_at TEXT,
        status TEXT NOT NULL,
        outcome TEXT,
        recovery TEXT,
        boot_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS operations_agent ON operations (agent_id, requested_at DESC);
      CREATE INDEX IF NOT EXISTS operations_status ON operations (status);
      -- Moves another Hatchabot announced (orchestrator/migrate.ts
      -- receiveMove): the id its restore request carried, written before the
      -- import awaits anything, so the mover can ask about THAT import. Its
      -- agent row comes later (after the image is looked at), and an empty
      -- agent list in between proved nothing (issue #19, 2026-10-09).
      -- op_id: the import's operation once it has one; boot_id: the process
      -- that took it (another one means it was cut off before any row).
      CREATE TABLE IF NOT EXISTS move_receipts (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        op_id TEXT,
        outcome TEXT,
        boot_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Hourly limits that must survive a restart (web chat per person,
      -- consults per agent): one row per counted event, pruned after an hour.
      -- They lived in memory and every deploy reset them (2026-09-30).
      CREATE TABLE IF NOT EXISTS rate_hits (
        bucket TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rate_hits_bucket_at ON rate_hits (bucket, at);
      -- One-time sign-in links (docs/signin-links.md): every nonce a valid
      -- link has spent, so it cannot be spent again. A row outlives its
      -- link's expiry by weeks (keep_until), which makes the table a record of
      -- who signed in by link and when, beside the journal's line.
      CREATE TABLE IF NOT EXISTS signin_links (
        nonce TEXT PRIMARY KEY,
        sub TEXT NOT NULL,
        used_at TEXT NOT NULL,
        keep_until INTEGER NOT NULL
      );
      -- Second factors (docs/public-access.md): passkeys, an authenticator
      -- app's secret, one-time backup codes. kind: passkey | totp | backup.
      -- data: a passkey's public key (JSON), the TOTP secret (sealed with the
      -- install's key), a backup code's keyed hash. A totp row with
      -- confirmed_at NULL is an enrolment nobody finished: it counts for nothing.
      CREATE TABLE IF NOT EXISTS second_factors (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT,
        credential_id TEXT,
        rp_id TEXT,
        data TEXT NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        last_step INTEGER,
        created_at TEXT NOT NULL,
        confirmed_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS second_factors_owner ON second_factors (owner_id, kind);
      CREATE UNIQUE INDEX IF NOT EXISTS second_factors_credential ON second_factors (credential_id) WHERE credential_id IS NOT NULL;
      -- Browsers that have signed in through the public address, per person,
      -- so a sign-in from one never seen before can be announced.
      CREATE TABLE IF NOT EXISTS known_devices (
        owner_id TEXT NOT NULL,
        device_hash TEXT NOT NULL,
        label TEXT,
        source TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (owner_id, device_hash)
      );
      -- The security record: every public sign-in, failure burst, and the
      -- public-access switch going on or off. Append-only; pruned by age.
      CREATE TABLE IF NOT EXISTS security_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_id TEXT,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS security_log_at ON security_log (at);
      -- Notices for a person's in-app inbox (a sign-in from a new device).
      CREATE TABLE IF NOT EXISTS security_notices (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        about_owner TEXT,
        text TEXT NOT NULL,
        seen_at TEXT
      );
      CREATE INDEX IF NOT EXISTS security_notices_owner ON security_notices (owner_id, seen_at);
      -- Public passes that were signed out (publicAccess.ts): a copy of the
      -- cookie must not outlive "Sign out". id = session hash + when minted.
      CREATE TABLE IF NOT EXISTS public_pass_revocations (
        id TEXT PRIMARY KEY,
        until INTEGER NOT NULL
      );
      -- A person's second-factor generation (publicAccess.ts): a public pass
      -- records the generation its second factor was given under, and counts
      -- it only while that is still current. Resetting or removing factors
      -- bumps it, so a cookie verified with a factor that is gone stays
      -- unverified after a new one is added (#9). No row = generation 0.
      CREATE TABLE IF NOT EXISTS second_factor_generations (
        owner_id TEXT PRIMARY KEY,
        gen INTEGER NOT NULL,
        bumped_at TEXT NOT NULL
      );
      -- The account the data from before accounts goes to: the first one
      -- that asked, kept even when that hand-over failed (pinFirstAccount).
      -- done_at: handed over whole; from then on, nothing more is.
      CREATE TABLE IF NOT EXISTS first_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_id TEXT NOT NULL,
        at TEXT NOT NULL,
        done_at TEXT
      );
    `);
    // Windows that were open when this version arrived move to the per-seat
    // table once; the old table is then left empty (its schema step still applies to it).
    try {
      const old = this.db.prepare(`SELECT agent_id, until, opened_for, expect FROM pairing_window`).all() as Array<{ agent_id: string; until: string; opened_for: string | null; expect: string | null }>;
      for (const r of old) {
        this.db.prepare(`INSERT OR IGNORE INTO pairing_windows (agent_id, seat, until, opened_for, expect) VALUES (?, ?, ?, ?, ?)`)
          .run(r.agent_id, `telegram:${r.opened_for ?? 'owner'}`, r.until, r.opened_for, r.expect);
      }
      if (old.length) this.db.prepare(`DELETE FROM pairing_window`).run();
    } catch { /* a database from before the expect column: its schema step below adds it and the next boot moves the rows */ }
    // Columns added to tables that already existed: the numbered steps in
    // schemaVersion.ts, each run once (HB-0813). A new column gets a step
    // there, appended; before, they were a list of ALTERs here that ran on
    // every start.
    if (schema.kind === 'behind') {
      work?.doing('running the schema steps');
      applySchemaSteps(this.db, steps);
    }
    // token_samples held context sizes until 2026-09-28: dropped once, so the
    // first real reading does not count the whole history as that moment's use.
    // 'transcripts-archives' (v2.104.0): the counter also holds deleted and
    // reset sessions (cron runs OpenClaw archives hours later). A reading of
    // the new kind is larger by all that history, so the old readings go once
    // and the first new one backfills 8 days again — or that history would
    // count as new use in one slot.
    if (!this.db.prepare(`SELECT 1 FROM token_samples_source WHERE source = 'transcripts-archives'`).get()) {
      this.db.transaction(() => {
        this.db.exec(`DELETE FROM token_samples`);
        // The daily snapshots summed the same readings (context sizes before
        // v2.100.0, archive-less since); the trend restarts from real readings.
        this.db.exec(`DELETE FROM usage_snapshots`);
        this.db.exec(`DELETE FROM token_samples_source`);
        this.db.exec(`INSERT INTO token_samples_source (source) VALUES ('transcripts-archives')`);
      })();
    }
    // Before v2.68.0 every settle logged "channel.dm_policy unchanged": 8,000+
    // rows that filled a dozen agents' 200-row Setup logs with noise. The
    // logging stopped; the rows stayed. Dropped once (review, 2026-09-29) —
    // the real history they pushed out is gone for good.
    // Memory is one per agent in OpenClaw: every conversation can reach
    // MEMORY.md and memory search, whatever the agent was told. "Private to
    // each person" could never be true, so every agent is shared and the
    // switch is gone (2026-09-29, Chris). The Hatchabot agent keeps its own
    // owner-only wording: it can have no members.
    this.runOnce('2026-09-29-memory-always-shared', () => {
      this.db.exec(`UPDATE agents SET shared_memory = 1 WHERE ops = 0 AND shared_memory = 0`);
    });
    // v2.124.0–v2.164.1: Start closed a budget's cheaper-model row as the owner's
    // and an archive as gone, the cheaper model left on, so nothing put the
    // agent's own back. Reopened while it still runs on that model (its newest
    // row, none open), the next budget pass restores it under today's rules: a
    // new month, a raised budget, archived (final audit, 2026-10-22). Not when
    // its model was changed since the row closed (model_changes records every
    // change): an owner who chose the cheap model again by hand keeps it.
    this.runOnce('2026-10-22-budget-cheaper-reopen', () => {
      this.db.exec(`UPDATE budget_pauses SET resumed_at = NULL, resumed_by = NULL
        WHERE kind = 'cheaper' AND resumed_by IN ('owner', 'gone') AND to_model IS NOT NULL
          AND month = (SELECT MAX(p2.month) FROM budget_pauses p2 WHERE p2.agent_id = budget_pauses.agent_id)
          AND NOT EXISTS (SELECT 1 FROM budget_pauses o WHERE o.agent_id = budget_pauses.agent_id AND o.resumed_at IS NULL)
          AND EXISTS (SELECT 1 FROM agents a WHERE a.id = budget_pauses.agent_id AND a.state NOT IN ('DELETED', 'DELETING') AND a.model = budget_pauses.to_model)
          AND NOT EXISTS (SELECT 1 FROM model_changes mc WHERE mc.agent_id = budget_pauses.agent_id AND mc.at > budget_pauses.resumed_at)`);
    });
    // The one change each agent's record kept before every change was (audit #056).
    this.runOnce('2026-10-25-applied-source-changes', () => {
      this.db.exec(`INSERT OR IGNORE INTO applied_source_changes (agent_id, at, from_profile, to_profile)
        SELECT id, applied_profile_at, applied_profile_prev, applied_profile_id FROM agents
         WHERE applied_profile_prev IS NOT NULL AND applied_profile_at IS NOT NULL AND applied_profile_id IS NOT NULL
           AND applied_profile_prev != applied_profile_id`);
    });
    // Pauses v2.165.0 recorded on an agent already stopped by hand came before
    // already_stopped and read as the budget's own: lifting one started an
    // agent its owner had stopped. That pass's event says which they were
    // (budget.paused with alreadyStopped, written moments after the row): an
    // open pause with that event is marked; one with no event left is as it was (HB-0095).
    this.runOnce('2026-10-26-budget-pause-already-stopped', () => {
      this.db.exec(`UPDATE budget_pauses SET already_stopped = 1
        WHERE already_stopped = 0 AND kind = 'pause' AND resumed_at IS NULL
          AND EXISTS (SELECT 1 FROM agent_events e WHERE e.agent_id = budget_pauses.agent_id AND e.event = 'budget.paused'
            AND CASE WHEN json_valid(e.detail) THEN json_extract(e.detail, '$.alreadyStopped') END = 1
            AND e.at >= budget_pauses.paused_at AND julianday(e.at) - julianday(budget_pauses.paused_at) < 10.0 / 1440)`);
    });
    // Before 2.191.0 the quality guard claimed a worse model change and wrote
    // its card in two writes, and a process that ended between them left the
    // change claimed for a card never written: no later pass filed it (HB-0956
    // made them one write). Such a claim is let go of, for the next pass to
    // file, where its card cannot have been pruned: a card is written after
    // the verdict and kept a week after it is answered, so the card of a
    // verdict less than a week old is still there if it was ever written.
    // Checked at every start, not once: a rollback to an older release can
    // leave one again (HB-1178).
    this.db.prepare(`UPDATE model_changes SET guard_proposal_id = NULL
      WHERE outcome = 'worse' AND guard_proposal_id LIKE 'c\\_%' ESCAPE '\\' AND outcome_at > ?
        AND NOT EXISTS (SELECT 1 FROM mgmt_proposals p WHERE p.id = model_changes.guard_proposal_id)`).run(new Date(Date.now() - 7 * 86_400_000).toISOString());
    this.runOnce('2026-09-29-dm-policy-unchanged', () => {
      this.db.exec(`DELETE FROM agent_events WHERE event = 'channel.dm_policy' AND CASE WHEN json_valid(detail) THEN json_extract(detail, '$.result') END = 'unchanged'`);
    });
    // model_call_hours was first keyed on (agent_id, hour), which let a later
    // upsert retag an already-counted hour onto whatever source the agent had
    // moved to — across accounts, for a shared source. Rebuild it under the
    // three-column key, folding any rows that collide (audit 2026-09-16).
    const hoursKey = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_call_hours'`)
      .get() as { sql?: string } | undefined;
    if (hoursKey?.sql && !/PRIMARY KEY \(agent_id, profile_id, hour\)/.test(hoursKey.sql)) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE model_call_hours_v2 (
            agent_id TEXT NOT NULL, profile_id TEXT, hour TEXT NOT NULL,
            ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (agent_id, profile_id, hour)
          );
          INSERT INTO model_call_hours_v2 (agent_id, profile_id, hour, ok, limited, failed)
            SELECT agent_id, profile_id, hour, SUM(ok), SUM(limited), SUM(failed)
              FROM model_call_hours GROUP BY agent_id, profile_id, hour;
          DROP TABLE model_call_hours;
          ALTER TABLE model_call_hours_v2 RENAME TO model_call_hours;
          CREATE INDEX IF NOT EXISTS model_call_hours_profile ON model_call_hours (profile_id, hour);
        `);
      })();
    }

    // limit_hits was keyed on (agent_id, at): a second refusal in the same
    // millisecond was ignored. Rebuilt with the log line's own stamp in the
    // key; older rows keep '' there (HB-0003).
    const hitsKey = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'limit_hits'`)
      .get() as { sql?: string } | undefined;
    if (hitsKey?.sql && !/log_key/.test(hitsKey.sql)) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE limit_hits_v2 (
            agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, model TEXT, log_key TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (agent_id, at, log_key)
          );
          INSERT INTO limit_hits_v2 (agent_id, profile_id, at, model) SELECT agent_id, profile_id, at, model FROM limit_hits;
          DROP TABLE limit_hits;
          ALTER TABLE limit_hits_v2 RENAME TO limit_hits;
          CREATE INDEX IF NOT EXISTS limit_hits_profile ON limit_hits (profile_id, at);
        `);
      })();
    }

    // Indexes on columns a schema step adds must come AFTER the steps — on a
    // fresh DB the CREATE TABLE block doesn't have the column yet.
    this.db.exec(`CREATE INDEX IF NOT EXISTS agents_image ON agents (image)`);
    // One channel of each kind per agent. Guarded: a database that somehow holds
    // two rows of one kind keeps working (the old code read only the first).
    try {
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS channels_agent_kind ON channels (agent_id, kind)`);
    } catch { /* duplicate rows: leave the index off rather than refuse to start */ }
    // One agent per bot: two attaches racing past the "already connected"
    // check (each waiting on the platform's verify) both inserted, and two
    // containers then polled one token (2026-09-25). The database is the
    // last check; insertChannel turns the refusal into ChannelTakenError.
    // A deleted agent keeps no bot: remnants from before delete scrubbed its
    // channel rows would otherwise block the index below for ever.
    this.db.exec(`DELETE FROM channels WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED')`);
    try {
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS channels_kind_account ON channels (kind, account_id)`);
    } catch { /* duplicate rows: leave the index off rather than refuse to start */ }
    // Telegram names are case-insensitive: @KitchenBot and @kitchenbot are one
    // bot, and the pool stores names lower-case (night review, 2026-09-27).
    try {
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS channels_kind_account_ci ON channels (kind, account_id COLLATE NOCASE)`);
    } catch (err) {
      console.warn(`[store] one-agent-per-bot index (any case) not created: ${String((err as Error)?.message ?? err)}`);
    }
    // The vault health view looks up attachments by connection_id (not the PK's
    // leading agent_id column), so give that its own index.
    this.db.exec(`CREATE INDEX IF NOT EXISTS agent_connections_conn ON agent_connections (connection_id)`);
    // The one-management-source-per-owner invariant, enforced by the schema
    // instead of living only in setAIProfileMgmtLlm's clear-then-set.
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS ai_profiles_mgmt_llm_one
         ON ai_profiles (owner_id) WHERE mgmt_llm = 1`,
    );
    // One installation-wide default source, schema-enforced like mgmt_llm.
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS ai_profiles_default_one
         ON ai_profiles (default_source) WHERE default_source = 1`,
    );

    // Backfill order for agents created before sort_order existed: rowid is the
    // insertion sequence, so this preserves the old created-at order. Runs once
    // (new agents get an explicit sort_order); idempotent via the NULL guard.
    this.db.exec(`UPDATE agents SET sort_order = rowid WHERE sort_order IS NULL`);
    // Sources ordered before ▲▼ existed: the default first, the rest as they
    // were made. Only NULL rows, so a hand-made order is never clobbered.
    this.db.exec(
      `UPDATE ai_profiles SET sort_order = CASE WHEN default_source = 1 THEN -1 ELSE rowid END
        WHERE sort_order IS NULL`,
    );
    this.db.exec(`CREATE INDEX IF NOT EXISTS agents_class ON agents (class_id)`);

    // Agents provisioned before applied-tracking existed were configured with
    // whatever profile they still point at. Backfill, so the "will switch on
    // rebuild" badge doesn't fire spuriously for every pre-existing agent.
    this.db.exec(`
      UPDATE agents SET
        applied_profile_id = ai_profile_id,
        applied_model = (SELECT model FROM ai_profiles WHERE id = agents.ai_profile_id)
      WHERE applied_profile_id IS NULL AND state != 'DELETED'
    `);
    // Same idea for peers: assume any existing agent's CURRENT peer set is the
    // applied one, so the new "peers changed — rebuild" flag doesn't fire for
    // agents already running. GROUP_CONCAT over an ordered subquery gives a
    // deterministic csv matching what setAgentApplied writes (JS-sorted). Only
    // rows still NULL (pre-migration) are touched.
    this.db.exec(`
      UPDATE agents SET applied_peers = COALESCE(
        (SELECT GROUP_CONCAT(peer_id) FROM (
           SELECT peer_id FROM agent_peers WHERE agent_id = agents.id ORDER BY peer_id
        )), '')
      WHERE applied_peers IS NULL AND state != 'DELETED'
    `);

    // CLI tokens minted before expires_at existed carry NULL — which
    // ownerForCliToken treats as ETERNAL, contradicting the bounded-lifetime
    // design (a pre-migration token was found live in prod, audit 2026-09-02).
    // Bound them to 90 days from now: long enough that whoever depends on one
    // sees it working while they rotate, finite so it can't outlive everyone.
    this.db
      .prepare(`UPDATE cli_tokens SET expires_at = ? WHERE expires_at IS NULL`)
      .run(new Date(Date.now() + 90 * 86400000).toISOString());

    // Tombstone hygiene: DELETED agents are kept as rows (slug bookkeeping),
    // but must not retain credential material or member PII. Older deletes
    // left gateway tokens and memberships behind (13 tokens / 24 membership
    // rows found in prod, audit 2026-09-02), and grants and call tokens (HB-1661);
    // scrub them here, and the delete path scrubs going forward (scrubAgentResidue).
    this.db.exec(`
      UPDATE agents SET gateway_token = NULL, gateway_port = NULL
        WHERE state = 'DELETED' AND (gateway_token IS NOT NULL OR gateway_port IS NOT NULL);
      DELETE FROM memberships WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM invites     WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM data_sources WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM agent_env   WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM agent_seed  WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM agent_proposals WHERE master_agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM agent_peers WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED') OR peer_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      DELETE FROM cli_tokens WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED');
      -- An app that never went in kept its values, secrets included, in plain JSON (2026-10-10).
      DELETE FROM agent_app_pending WHERE agent_id IN (SELECT id FROM agents WHERE state IN ('DELETED', 'ARCHIVED'));
    `);
    // Older hand-overs missed ancillary rows or stopped when another valid
    // account owned data. Repair only the leftovers present at this upgrade,
    // using an established owner; never infer ownership from sign-in order.
    this.runOnce('legacy-owner-leftovers-v1', () => {
      const owner = this.identityInstallOwner();
      if (!owner || !this.localOwnerHasAnything()) return;
      this.db.prepare(`INSERT INTO first_account (id, owner_id, at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET done_at = NULL`).run(owner, new Date().toISOString());
      this.adoptLocalOwnerData(owner, 'dev-owner', { pinned: true });
    });
  }

  /** A one-time data cleanup: runs, and is recorded, in one transaction. */
  private runOnce(name: string, fn: () => void): void {
    if (this.db.prepare(`SELECT 1 FROM store_migrations WHERE name = ?`).get(name)) return;
    this.db.transaction(() => {
      fn();
      this.db.prepare(`INSERT INTO store_migrations (name, at) VALUES (?, ?)`).run(name, new Date().toISOString());
    })();
  }

  /**
   * Remove everything a tombstone must not keep: gateway credentials and the
   * child rows (memberships hold Telegram user IDs = PII; source/env/seed rows
   * would dangle). Secrets themselves are deleted by the caller first — this
   * only clears rows and refs. Idempotent. The start's sweep above clears some
   * of these tables for every tombstone, not all: only those it names.
   */
  scrubAgentResidue(agentId: string): void {
    this.db.prepare(`DELETE FROM owner_prefs WHERE key = ?`).run(`voice-network:${agentId}`);
    this.db
      .prepare(`UPDATE agents SET gateway_token = NULL, gateway_port = NULL WHERE id = ?`)
      .run(agentId);
    for (const t of ['memberships', 'invites', 'data_sources', 'agent_env', 'agent_seed', 'model_call_hours', 'usage_cursor', 'limit_hits', 'agent_app_pending'] as const) {
      this.db.prepare(`DELETE FROM ${t} WHERE agent_id = ?`).run(agentId);
    }
    // Not token_samples: the daily cost counts a deleted agent's readings on
    // the days it spent (report B38, 2026-10-22); they hold only numbers and
    // pruneSourceUsage drops them after a week like everyone's.
    // Night review, 2026-09-27: the five-minute usage slots (a source's chart
    // kept counting a deleted agent for days), claim windows (they carry an
    // invitee's @handle) and the lost-context note. Tables that may not exist
    // yet on an old database are skipped.
    for (const t of ['model_call_slots', 'pairing_windows', 'agent_context_reset', 'connection_removals', 'connection_removed', 'access_checks', 'data_source_removals', 'applied_source_changes', 'cron_notes', 'agent_holds', 'adopt_carried_tasks'] as const) {
      try { this.db.prepare(`DELETE FROM ${t} WHERE agent_id = ?`).run(agentId); }
      catch (err) { if (!/no such table/.test(String(err))) throw err; }
    }
    // Proposals addressed TO a deleted master are unreachable (no route can
    // list or resolve them) and hold up to 20KB of model-written text about
    // the household — same tombstone-hygiene rule as the rows above. Child-
    // side rows stay: a live master's owner can still review them.
    this.db.prepare(`DELETE FROM agent_proposals WHERE master_agent_id = ?`).run(agentId);
    this.db.prepare(`DELETE FROM agent_connections WHERE agent_id = ?`).run(agentId);
    // A2A residue: peer grants in BOTH directions, and this agent's call token.
    this.db.prepare(`DELETE FROM agent_peers WHERE agent_id = ? OR peer_id = ?`).run(agentId, agentId);
    this.db.prepare(`DELETE FROM cli_tokens WHERE agent_id = ?`).run(agentId);
    this.db.prepare(`UPDATE agents SET class_id = NULL WHERE id = ?`).run(agentId);
  }

  /**
   * Delete telegram bot-token secrets no table references anymore. A failed
   * best-effort pool release on agent delete leaks exactly this way (2 live
   * orphaned tokens found in prod, audit 2026-09-02). Only 'telegram/bot/*'
   * refs are eligible — fixed-ref secrets (media key) and per-channel/env/
   * source secrets have their own lifecycles. The referencing tables span
   * modules (channels here, telegram_pool/peers elsewhere in the same DB), so
   * call this AFTER all stores are constructed; missing tables abort silently.
   */
  sweepOrphanBotSecrets(): string[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT ref FROM secrets
           WHERE ref LIKE 'telegram/bot/%'
             AND ref NOT IN (SELECT secret_ref FROM channels)
             AND ref NOT IN (SELECT secret_ref FROM telegram_pool)
             AND ref NOT IN (SELECT secret_ref FROM peers)`,
        )
        .all() as Array<{ ref: string }>;
      // Channel tokens too (Discord, Slack, an imported Telegram bot): a
      // deleted agent's rows purged at boot left theirs behind (2026-09-28).
      let channelRows: Array<{ ref: string }> = [];
      try {
        channelRows = this.db
          .prepare(
            `SELECT ref FROM secrets
             WHERE ref LIKE 'channel/%'
               AND ref NOT IN (SELECT secret_ref FROM channels)
               AND ref NOT IN (SELECT secret_ref FROM discord_bots)`,
          )
          .all() as Array<{ ref: string }>;
      } catch { /* no discord_bots yet */ }
      const all = [...rows, ...channelRows];
      if (all.length) {
        const del = this.db.prepare(`DELETE FROM secrets WHERE ref = ?`);
        for (const { ref } of all) del.run(ref);
      }
      return all.map((r) => r.ref);
    } catch {
      return []; // a table doesn't exist yet (fresh install mid-boot) — skip
    }
  }

  /**
   * The agent-scoped secrets nothing references any more: env values and
   * deploy keys whose row is gone, and call tokens of agents that are gone;
   * and a deleted Google connection's token nothing names.
   * A failed delete (an agent's removal, an import's rollback, a source's
   * removal) left these with nothing to retry them; at boot they go. A
   * removed source's key still waiting in data_source_removals goes too —
   * deleting it is that record's whole purpose, and its retry then finds
   * nothing to delete and settles.
   */
  sweepOrphanAgentSecrets(): string[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT s.ref FROM secrets s
           WHERE (s.ref LIKE 'agent-env/%' AND s.ref NOT IN (SELECT secret_ref FROM agent_env))
              OR (s.ref LIKE 'data-source/%' AND s.ref NOT IN (SELECT secret_ref FROM data_sources WHERE secret_ref IS NOT NULL))
              OR (s.ref LIKE 'agent-call-token/%' AND substr(s.ref, ${'agent-call-token/'.length + 1}) NOT IN (SELECT id FROM agents WHERE state != 'DELETED'))
              -- A pasted bot token held for setup (telegramManual.ts) of an agent that is gone.
              OR (s.ref LIKE 'telegram/pending/%' AND substr(s.ref, ${'telegram/pending/'.length + 1}) NOT IN (SELECT id FROM agents WHERE state != 'DELETED'))
              -- A waiting app's secret values no waiting row names (a delete that
              -- failed when it went in or was dropped; review, 2026-10-22).
              OR (s.ref LIKE 'app-pending/%' AND NOT EXISTS (SELECT 1 FROM agent_app_pending p WHERE instr(p.vals, '"' || s.ref || '"') > 0))
              -- A deleted Google connection's token that no connection and no
              -- cleanup names: one an older release failed to delete (HB-0901).
              -- Whose grant it was is not known, so it is deleted, not revoked.
              OR (s.ref LIKE 'connection/%' AND s.ref NOT IN (SELECT secret_ref FROM connections) AND s.ref NOT IN (SELECT secret_ref FROM connection_cleanups))`,
        )
        .all() as Array<{ ref: string }>;
      const del = this.db.prepare(`DELETE FROM secrets WHERE ref = ?`);
      for (const { ref } of rows) del.run(ref);
      return rows.map((r) => r.ref);
    } catch {
      return []; // no secrets table here (another secret store) — nothing to sweep
    }
  }

  // ---- AI profiles -------------------------------------------------------

  insertAIProfile(...args: Parameters<AiSourceStore['insertAIProfile']>) {
    return this.aiSources.insertAIProfile(...args);
  }
  setAIProfileShared(...args: Parameters<AiSourceStore['setAIProfileShared']>) {
    return this.aiSources.setAIProfileShared(...args);
  }
  setAIProfileMgmtLlm(...args: Parameters<AiSourceStore['setAIProfileMgmtLlm']>) {
    return this.aiSources.setAIProfileMgmtLlm(...args);
  }
  setAIProfileDefault(...args: Parameters<AiSourceStore['setAIProfileDefault']>) {
    return this.aiSources.setAIProfileDefault(...args);
  }
  moveAIProfile(...args: Parameters<AiSourceStore['moveAIProfile']>) {
    return this.aiSources.moveAIProfile(...args);
  }
  setAIProfileModel(...args: Parameters<AiSourceStore['setAIProfileModel']>) {
    return this.aiSources.setAIProfileModel(...args);
  }
  deleteAIProfile(...args: Parameters<AiSourceStore['deleteAIProfile']>) {
    return this.aiSources.deleteAIProfile(...args);
  }

  /** A deleted AI source, as it was: what its readings were paid by (usage, HB-0931). Never a source to use. */
  formerAIProfile(id: string): Pick<AIProfile, 'id' | 'name' | 'vendor' | 'kind' | 'model'> | undefined {
    const r = this.db.prepare(`SELECT id, name, vendor, kind, model FROM ai_profile_tombstones WHERE id = ?`).get(id) as { id: string; name: string; vendor: AIProfile['vendor']; kind: AIProfile['kind']; model: string | null } | undefined;
    return r ? { id: r.id, name: r.name, vendor: r.vendor, kind: r.kind, model: r.model ?? '' } : undefined;
  }

  setAIProfileModels(...args: Parameters<AiSourceStore['setAIProfileModels']>) {
    return this.aiSources.setAIProfileModels(...args);
  }

  getAIProfile(id: string): AIProfile | undefined {
    const r = this.db.prepare(`SELECT * FROM ai_profiles WHERE id = ?`).get(id) as any;
    return r ? rowToAIProfile(r) : undefined;
  }

  /** Every profile on the installation — for the host owner's posture view only. */
  listAllAIProfiles(): AIProfile[] {
    return (this.db.prepare(`SELECT * FROM ai_profiles ORDER BY sort_order, created_at, rowid`).all() as any[]).map(rowToAIProfile);
  }

  listAIProfiles(ownerId: string): AIProfile[] {
    // Own profiles plus any another account deliberately shared with the
    // installation (see AIProfile.shared) — the shared-host counterpart for
    // credentials, opt-in instead of automatic because it is shared spend.
    const rows = this.db
      .prepare(`SELECT * FROM ai_profiles WHERE owner_id = ? OR shared = 1 ORDER BY sort_order, created_at, rowid`)
      .all(ownerId) as any[];
    return rows.map(rowToAIProfile);
  }

  // ---- agent classes (model/source tiers) -----------------------------------
  #rowToClass = (r: any): AgentClass => ({
    id: r.id, ownerId: r.owner_id, name: r.name,
    model: r.model ?? undefined, aiProfileId: r.ai_profile_id ?? undefined,
    image: r.image ?? undefined, memoryCap: r.memory_cap ?? undefined, swapAllowance: r.swap_allowance ?? undefined, createdAt: r.created_at,
  });
  listAllAgentClasses(): AgentClass[] {
    return (this.db.prepare(`SELECT * FROM agent_classes ORDER BY name`).all() as any[]).map(this.#rowToClass);
  }
  listAgentClasses(ownerId: string): AgentClass[] {
    return (this.db.prepare(`SELECT * FROM agent_classes WHERE owner_id = ? ORDER BY name`).all(ownerId) as any[]).map(this.#rowToClass);
  }
  getAgentClass(id: string): AgentClass | undefined {
    const r = this.db.prepare(`SELECT * FROM agent_classes WHERE id = ?`).get(id) as any;
    return r ? this.#rowToClass(r) : undefined;
  }
  upsertAgentClass(c: { id: string; ownerId: string; name: string; model?: string; aiProfileId?: string; image?: string; memoryCap?: string; swapAllowance?: string }): void {
    this.db
      .prepare(
        `INSERT INTO agent_classes (id, owner_id, name, model, ai_profile_id, image, memory_cap, swap_allowance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, model = excluded.model, ai_profile_id = excluded.ai_profile_id, image = excluded.image, memory_cap = excluded.memory_cap, swap_allowance = excluded.swap_allowance`,
      )
      .run(c.id, c.ownerId, c.name, c.model ?? null, c.aiProfileId ?? null, c.image ?? null, c.memoryCap ?? null, c.swapAllowance ?? null, new Date().toISOString());
  }
  deleteAgentClass(id: string): void {
    this.transact(() => {
      this.db.prepare(`UPDATE agents SET class_id = NULL WHERE class_id = ?`).run(id);
      this.db.prepare(`DELETE FROM agent_classes WHERE id = ?`).run(id);
    });
  }
  /**
   * Its class set to `next` only while it is still `expected`, the class the
   * caller read: false, and nothing written, when another change moved it
   * first. Membership changes go through it, in one transaction with the
   * model, source and image they write.
   */
  setAgentClassIf(agentId: string, expected: string | null, next: string | null): boolean {
    return this.db.prepare(`UPDATE agents SET class_id = ? WHERE id = ? AND class_id IS ?`).run(next, agentId, expected).changes === 1;
  }
  listAgentsInClass(classId: string): Agent[] {
    return (this.db.prepare(`SELECT * FROM agents WHERE class_id = ? AND state != 'DELETED'`).all(classId) as any[]).map(rowToAgent);
  }

  // ---- planned agents (launchpad) --------------------------------------------
  listAgentTodos(ownerId: string): Array<{ id: string; name: string; note?: string; createdAt: string }> {
    return (this.db.prepare(`SELECT id, name, note, created_at FROM agent_todos WHERE owner_id = ? ORDER BY created_at`).all(ownerId) as any[])
      .map((r) => ({ id: r.id, name: r.name, note: r.note ?? undefined, createdAt: r.created_at }));
  }
  addAgentTodo(ownerId: string, name: string, note?: string): { id: string; name: string; note?: string; createdAt: string } {
    const id = randomUUID(); const createdAt = new Date().toISOString();
    this.db.prepare(`INSERT INTO agent_todos (id, owner_id, name, note, created_at) VALUES (?, ?, ?, ?, ?)`).run(id, ownerId, name, note ?? null, createdAt);
    return { id, name, note, createdAt };
  }
  deleteAgentTodo(ownerId: string, id: string): boolean {
    return this.db.prepare(`DELETE FROM agent_todos WHERE id = ? AND owner_id = ?`).run(id, ownerId).changes === 1;
  }

  // ---- operator identity profile --------------------------------------------
  getOperatorProfile(ownerId: string): string {
    const r = this.db.prepare(`SELECT content FROM operator_profile WHERE owner_id = ?`).get(ownerId) as { content: string } | undefined;
    return r?.content ?? '';
  }
  setOperatorProfile(ownerId: string, content: string): void {
    this.db
      .prepare(
        `INSERT INTO operator_profile (owner_id, content, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
      )
      .run(ownerId, content, new Date().toISOString());
  }

  // ---- Hosts -------------------------------------------------------------

  insertHost(h: Host): void {
    this.db
      .prepare(
        `INSERT INTO hosts (id, owner_id, kind, provider, name, settings, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(h.id, h.ownerId, h.kind, h.provider, h.name, JSON.stringify(h.settings), h.createdAt);
  }

  /** Who owns this machine, the row's owner first: the one answer (machineOwner.ts). */
  machineOwners(): string[] {
    return machineOwners(this.db);
  }
  isMachineOwner(ownerId: string): boolean {
    return this.machineOwners().includes(ownerId);
  }
  /** Is this machine the account's to run: a runner it added, or this one and the account an owner of it? */
  ownsHost(host: Pick<Host, 'kind' | 'ownerId'>, ownerId: string): boolean {
    return host.kind === 'local' ? this.isMachineOwner(ownerId) : host.ownerId === ownerId;
  }

  listHosts(ownerId: string): Host[] {
    // A local host IS this machine — an installation resource, not one
    // account's possession. Every signed-in account may run agents on it
    // (the row's owner_id still records who set the server up; see the
    // subscription-profile guard in routes.ts for where that distinction
    // matters). Cloud hosts, when they exist, stay strictly per-owner.
    const rows = this.db
      .prepare(`SELECT id FROM hosts WHERE owner_id = ? OR kind = 'local' ORDER BY created_at`)
      .all(ownerId) as { id: string }[];
    return rows.map((r) => this.getHost(r.id)!).filter(Boolean);
  }

  /** Every runner (any owner): the machines whose memory search service the health loop watches. */
  listRunnerHostIds(): string[] {
    return (this.db.prepare(`SELECT id FROM hosts WHERE kind != 'local' ORDER BY created_at`).all() as { id: string }[]).map((r) => r.id);
  }

  deleteHost(id: string): void {
    this.db.prepare(`DELETE FROM hosts WHERE id = ?`).run(id);
  }

  getHost(id: string): Host | undefined {
    const r = this.db.prepare(`SELECT * FROM hosts WHERE id = ?`).get(id) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      ownerId: r.owner_id,
      kind: r.kind,
      provider: r.provider,
      name: r.name,
      settings: safeJson(r.settings, {}),
      createdAt: r.created_at,
    };
  }

  // ---- Agents ------------------------------------------------------------

  /** Whether this AI source is there: what a write that names one checks in the same tick (HB-0570). */
  aiProfileExists(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ai_profiles WHERE id = ?`).get(id);
  }

  /**
   * A new agent, on a source that is there now: refused (SourceGoneError)
   * when it was deleted while the caller waited (an import's checks wait on
   * the network). The creators use this; insertAgent itself stays plain.
   */
  insertAgentOnSource(a: Agent): void {
    if (!this.aiProfileExists(a.aiProfileId)) throw new SourceGoneError();
    this.insertAgent(a);
  }

  insertAgent(a: Agent): void {
    this.db.transaction(() => this.#insertAgentRow(a))();
  }

  #insertAgentRow(a: Agent): void {
    this.db
      .prepare(
        `INSERT INTO agents (id, owner_id, name, slug, state, state_reason, ai_profile_id,
                             host_id, runtime_ref, persona, shared_memory, model, pending_action,
                             group_name, sort_order, icon, icon_color, web_only, ops, curated_skills, created_at, updated_at)
         VALUES (@id, @ownerId, @name, @slug, @state, @stateReason, @aiProfileId,
                 @hostId, @runtimeRef, @persona, @sharedMemory, @model, @pendingAction,
                 @group, @sortOrder, @icon, @iconColor, @webOnly, @ops, @curatedSkills, @createdAt, @updatedAt)`,
      )
      .run({
        stateReason: null,
        runtimeRef: null,
        model: null,
        group: null,
        icon: null,
        iconColor: null,
        ...a,
        // Land new agents strictly last in their section. A per-owner max+1
        // avoids the ties a wall-clock stamp produced when two agents were
        // created in the same millisecond — which made "move up/down" (a swap)
        // a silent no-op.
        sortOrder: a.sortOrder ?? this.firstSortOrder(a.ownerId, a.group ?? null),
        sharedMemory: a.sharedMemory ? 1 : 0,
        webOnly: a.webOnly ? 1 : 0,
        ops: a.ops ? 1 : 0,
        curatedSkills: a.curatedSkills === undefined ? null : JSON.stringify(a.curatedSkills),
        pendingAction: a.pendingAction ? JSON.stringify(a.pendingAction) : null,
      });
    // Made by this release, which records what an adopt into it carries: the
    // start does not take it for an older release's (HB-0985).
    this.db.prepare(`INSERT OR IGNORE INTO adopt_carried_tasks (agent_id, source_agent, source_id, copy_id, at) VALUES (?, '+', '+', NULL, ?)`)
      .run(a.id, new Date().toISOString());
  }

  /**
   * `keepClear`: the step is put back as it was before an answer that did
   * not go in (the channel-token route could not hold the token), not asked
   * again, so a Clear the owner gave it stands.
   */
  setAgentPendingAction(id: string, action: Agent['pendingAction'] | null, opts: { keepClear?: boolean } = {}): void {
    // A step done, a new one where none was waiting, or one asked again after
    // it was answered (setup did not find the answer, or the answer was
    // refused): not what a Clear covered (HB-0409).
    const was = this.getAgent(id)?.pendingAction;
    if (!action || !was || (was.received && !action.received && !opts.keepClear)) this.dropAttentionAckKeys(id, ['pending']);
    this.db
      .prepare(`UPDATE agents SET pending_action = ?, updated_at = ? WHERE id = ?`)
      .run(action ? JSON.stringify(action) : null, new Date().toISOString(), id);
  }

  getAgent(id: string): Agent | undefined {
    const r = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as any;
    return r ? rowToAgent(r) : undefined;
  }

  /** Every non-deleted agent regardless of owner — reconcile and ops sweeps. */
  listAllActiveAgents(): Agent[] {
    const rows = this.db
      .prepare(`SELECT * FROM agents WHERE state != 'DELETED' ORDER BY created_at`)
      .all() as any[];
    return rows.map(rowToAgent);
  }

  /** Live agents across every owner — what the fleet-wide cap counts. */
  countLiveAgents(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE state NOT IN ('ARCHIVED', 'DELETED')`).get() as { n: number }).n;
  }

  /**
   * The owners with a deleted agent, for a day's usage to finish once the last
   * agent is gone. Not a removed account (an `acct-` id no account has): its
   * trend went with it, and a pass over its agents' tombstones wrote it back
   * (HB-1742 review). A Google or password-mode owner has no local account.
   */
  deletedAgentOwners(): string[] {
    return (this.db.prepare(
      `SELECT DISTINCT owner_id FROM agents WHERE state = 'DELETED' AND (owner_id NOT LIKE 'acct-%' OR owner_id IN (SELECT id FROM local_accounts))`,
    ).all() as Array<{ owner_id: string }>).map((r) => r.owner_id);
  }
  /** An owner's deleted agents (the rows stay as tombstones), for what they used before they went. */
  listDeletedAgents(ownerId: string): Agent[] {
    return (this.db.prepare(`SELECT * FROM agents WHERE owner_id = ? AND state = 'DELETED' ORDER BY created_at`).all(ownerId) as any[]).map(rowToAgent);
  }
  listAgents(ownerId: string): Agent[] {
    const rows = this.db
      // Ungrouped first, then groups (order applied in JS), each by sort_order.
      .prepare(`SELECT * FROM agents WHERE owner_id = ? AND state != 'DELETED' ORDER BY group_name, sort_order, created_at`)
      .all(ownerId) as any[];
    return this.orderByGroup(rows.map(rowToAgent), ownerId);
  }

  /** The viewer's manual section order: group_name → rank. */
  private groupOrder(ownerId: string): Map<string, number> {
    const rows = this.db
      .prepare(`SELECT group_name, sort_order FROM agent_group_order WHERE owner_id = ?`)
      .all(ownerId) as Array<{ group_name: string; sort_order: number }>;
    return new Map(rows.map((r) => [r.group_name, r.sort_order]));
  }

  /**
   * Stable-reorder a group_name-sorted agent list so SECTIONS follow the viewer's
   * manual order: ungrouped first, then ranked groups, then any unranked group
   * alphabetically. Within a group the incoming (sort_order) order is preserved.
   */
  private orderByGroup(agents: Agent[], ownerId: string): Agent[] {
    const rank = this.groupOrder(ownerId);
    const key = (a: Agent): [number, number, string] => {
      const g = a.group ?? null;
      if (g === null) return [0, 0, '']; // ungrouped first
      if (rank.has(g)) return [1, rank.get(g)!, g]; // ranked
      return [2, 0, g]; // unranked → after ranked, alphabetical
    };
    return agents.sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka[0] !== kb[0]) return ka[0] - kb[0];
      if (ka[1] !== kb[1]) return ka[1] - kb[1];
      if (ka[2] !== kb[2]) return ka[2] < kb[2] ? -1 : 1;
      return 0; // same section — keep the incoming (within-group) order
    });
  }

  /**
   * Move a group section one place up/down in the viewer's list, by rewriting
   * the whole section order after the swap. Returns false at the boundary.
   */
  /** Forget an agent's peaks: cap hits count from `capHitsNow` (read from a container that started at `startedAt`), the peak from the next reading. */
  clearMemoryPeaks(agentId: string, capHitsNow: number, startedAt?: string): void {
    this.db.prepare(`UPDATE agents SET memory_cap_baseline = ?, memory_cap_baseline_started = ?, memory_peak_since = 0, memory_peak_cleared_at = ?, updated_at = ? WHERE id = ?`)
      .run(capHitsNow, startedAt ?? null, new Date().toISOString(), new Date().toISOString(), agentId);
  }
  /** The cap-hit counter restarted (a new container): count from zero, unless a newer baseline was set meanwhile. */
  rebaseMemoryCapHits(agentId: string, from: number): void {
    this.db.prepare(`UPDATE agents SET memory_cap_baseline = NULL, memory_cap_baseline_started = NULL WHERE id = ? AND memory_cap_baseline = ?`).run(agentId, from);
  }
  /** A reading above the high-water mark kept since the last clear raises it; returns the mark. */
  bumpMemoryPeak(agentId: string, bytes: number): number {
    const r = this.db.prepare(`SELECT memory_peak_since AS p, memory_peak_cleared_at AS at FROM agents WHERE id = ?`).get(agentId) as { p: number | null; at: string | null } | undefined;
    if (!r?.at) return bytes;
    const mark = Math.max(r.p ?? 0, bytes);
    if (mark > (r.p ?? 0)) this.db.prepare(`UPDATE agents SET memory_peak_since = ? WHERE id = ?`).run(mark, agentId);
    return mark;
  }

  /** Rename a group: every agent of the owner in it, and its place in the order. */
  renameGroup(ownerId: string, from: string, to: string): number {
    return this.db.transaction(() => {
      const n = this.db.prepare(`UPDATE agents SET group_name = ?, updated_at = ? WHERE owner_id = ? AND group_name = ? AND state != 'DELETED'`)
        .run(to, new Date().toISOString(), ownerId, from).changes;
      const order = this.db.prepare(`SELECT sort_order FROM agent_group_order WHERE owner_id = ? AND group_name = ?`).get(ownerId, from) as { sort_order: number } | undefined;
      if (order) {
        this.db.prepare(`DELETE FROM agent_group_order WHERE owner_id = ? AND group_name IN (?, ?)`).run(ownerId, from, to);
        this.db.prepare(`INSERT INTO agent_group_order (owner_id, group_name, sort_order) VALUES (?, ?, ?)`).run(ownerId, to, order.sort_order);
      }
      return n;
    })();
  }

  moveGroup(ownerId: string, groupName: string, dir: 'up' | 'down'): boolean {
    // The groups on the owner's home screen: their own live agents (archived
    // or shared ones made the arrows swap with groups nobody could see).
    const groups = [
      ...new Set(this.listAgents(ownerId).filter((a) => a.state !== 'ARCHIVED' && a.state !== 'DELETED').map((a) => a.group).filter((g): g is string => !!g)),
    ];
    const i = groups.indexOf(groupName);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= groups.length) return false;
    [groups[i], groups[j]] = [groups[j]!, groups[i]!];
    const upsert = this.db.prepare(
      `INSERT INTO agent_group_order (owner_id, group_name, sort_order) VALUES (?, ?, ?)
       ON CONFLICT(owner_id, group_name) DO UPDATE SET sort_order = excluded.sort_order`,
    );
    this.db.transaction(() => groups.forEach((g, idx) => upsert.run(ownerId, g, idx)))();
    return true;
  }

  // ---- Template seed files (one-time, at first provision) -----------------

  setAgentSeed(agentId: string, files: Record<string, string>): void {
    const ins = this.db.prepare(
      `INSERT INTO agent_seed (agent_id, name, content) VALUES (?, ?, ?)
       ON CONFLICT(agent_id, name) DO UPDATE SET content = excluded.content`,
    );
    this.db.transaction(() => {
      for (const [name, content] of Object.entries(files)) ins.run(agentId, name, content);
    })();
  }

  /** Forget the seeds a clone carried from its source's memory (memory/…, USER.md) once they are on the volume. */
  dropCarriedMemorySeed(agentId: string): void {
    this.db.prepare(`DELETE FROM agent_seed WHERE agent_id = ? AND (name LIKE 'memory/%' OR name = 'USER.md')`).run(agentId);
  }

  getAgentSeed(agentId: string): Record<string, string> {
    const rows = this.db
      .prepare(`SELECT name, content FROM agent_seed WHERE agent_id = ?`)
      .all(agentId) as Array<{ name: string; content: string }>;
    return Object.fromEntries(rows.map((r) => [r.name, r.content]));
  }

  /**
   * Agents this account can see: the ones it owns, plus the ones it is an
   * active member of (docs/identity.md phase 4 — a family member logs in and
   * sees the shared agent, not an empty page).
   */
  listVisibleAgents(userId: string): Agent[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT a.* FROM agents a
         LEFT JOIN memberships m ON m.agent_id = a.id AND m.user_id = ? AND m.status = 'active'
         WHERE a.state != 'DELETED' AND (a.owner_id = ? OR m.user_id IS NOT NULL)
         ORDER BY a.group_name, a.sort_order, a.created_at`,
      )
      .all(userId, userId) as any[];
    return this.orderByGroup(rows.map(rowToAgent), userId);
  }

  /**
   * What this account may do with an agent: 'owner' (everything), 'admin',
   * 'user' (chat-level), or undefined (no access at all).
   */
  accessRole(agentId: string, userId: string): MemberRole | undefined {
    const agent = this.getAgent(agentId);
    if (!agent || agent.state === 'DELETED') return undefined;
    if (agent.ownerId === userId) return 'owner';
    const m = this.getMembership(agentId, userId);
    if (!m || m.status !== 'active') return undefined;
    return m.role as MemberRole;
  }

  /** The only path that changes agent state. Enforces the §11.4 transitions. */
  setAgentState(id: string, next: AgentState, reason?: string): Agent {
    const agent = this.getAgent(id);
    if (!agent) throw new Error(`No such agent: ${id}`);
    if (agent.state !== next) assertTransition(agent.state, next);
    this.db
      .prepare(`UPDATE agents SET state = ?, state_reason = ?, updated_at = ? WHERE id = ?`)
      .run(next, reason ?? null, new Date().toISOString(), id);
    // A failure that ended, or a new one: not what a Clear covered (HB-0409).
    if (agent.state !== next && (agent.state === 'FAILED' || next === 'FAILED')) this.dropAttentionAckKeys(id, ['failed', 'state:FAILED']);
    // Running is awake, whichever path got it there (a rebuild, a reconcile,
    // a start): a sleeper's mark left on a RUNNING agent showed it ASLEEP and
    // sent the next sweep to stop it again (30th audit).
    if (next === 'RUNNING' && agent.hibernatedAt) this.setHibernated(id, null);
    // Running again here: the downloaded copy is no longer the one that counts.
    if (next === 'RUNNING' && agent.exportedAt) this.setAgentExportedAt(id, null);
    // Retire the keys at once. Waiting for the door's next health tick
    // left a running container with access for up to five minutes (HB-0027).
    if (next === 'ARCHIVED' || next === 'DELETING' || next === 'DELETED') {
      if (agent.ops) this.deleteOpsToken(id);
      const keyHost = this.embedTokenHost(id);
      this.deleteEmbedToken(id);
      if (keyHost !== undefined) {
        for (const notify of this.embedKeyListeners) notify(keyHost);
        this.onEmbedKeyRetired?.(keyHost);
      }
    }
    // A deleted agent leaves nothing behind: its unread marks and channel
    // identities go with it (the rows are keyed by agent id, which is never reused).
    if (next === 'DELETED') {
      this.db.prepare(`DELETE FROM agent_seen WHERE agent_id = ?`).run(id);
      this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ?`).run(id);
      this.db.prepare(`DELETE FROM agent_disk WHERE agent_id = ?`).run(id);
      this.db.prepare(`DELETE FROM agent_recent WHERE agent_id = ?`).run(id);
    }
    return this.getAgent(id)!;
  }

  /**
   * Stopped, and nobody meant it to be: what happened and what brings it back, for
   * its card and Alerts (HB-0416). Its next state change clears it, as any reason.
   * A Clear from Alerts names this kind, so it would hide the next one: it goes.
   */
  markNotStarted(id: string, reason: string): void {
    const state = this.getAgent(id)?.state;
    if (state !== 'RUNNING' && state !== 'STOPPED') return;
    this.setAgentState(id, 'STOPPED', reason);
    this.dropAttentionAckKeys(id, ['not-started']);
  }

  /**
   * Debug access to the agent's own OpenClaw Control UI: a host port and a
   * gateway auth token, allocated once and stable across rebuilds. Ports
   * start at 19100 and count up per installation. Allocation runs in a
   * transaction — two concurrent provisions must not get the same port.
   */
  ensureGatewayAccess(id: string): { port: number; token: string } {
    const alloc = this.db.transaction((agentId: string) => {
      const agent = this.getAgent(agentId);
      if (!agent) throw new Error(`No such agent: ${agentId}`);
      // A port past 65535, saved by an older release, is allocated again:
      // returned as it was, every provision failed on it (HB-0554).
      if (agent.gatewayPort && agent.gatewayPort <= MAX_PORT && agent.gatewayToken) {
        return { port: agent.gatewayPort, token: agent.gatewayToken };
      }
      const row = this.db
        .prepare(`SELECT MAX(gateway_port) AS p FROM agents WHERE gateway_port <= ${MAX_PORT}`)
        .get() as { p: number | null };
      // Base is configurable so a second installation on the same host uses a
      // different range (docker publishes these on the shared loopback). A
      // non-numeric override would poison Math.max with NaN, so validate it.
      const envBase = Number(process.env.HATCHABOT_GATEWAY_PORT_BASE);
      const base = Number.isInteger(envBase) && envBase > 0 && envBase <= MAX_PORT ? envBase : 19100;
      let port = Math.max(base - 1, row.p ?? 0) + 1;
      // Counted up past the top of the range: then the first port from the
      // base that no agent holds (a deleted agent's is free again).
      if (port > MAX_PORT) {
        const held = new Set((this.db
          .prepare(`SELECT gateway_port AS p FROM agents WHERE gateway_port IS NOT NULL AND state != 'DELETED' AND id != ?`)
          .all(agentId) as Array<{ p: number }>).map((r) => r.p));
        port = base;
        while (port <= MAX_PORT && held.has(port)) port++;
        if (port > MAX_PORT) throw new Error(`No gateway port is free from ${base} to ${MAX_PORT}: set HATCHABOT_GATEWAY_PORT_BASE lower, or delete agents you no longer use.`);
      }
      const token = agent.gatewayToken ?? randomBytes(16).toString('hex');
      this.db
        .prepare(`UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?`)
        .run(port, token, agentId);
      return { port, token };
    });
    return alloc(id);
  }

  setAgentRuntimeRef(id: string, runtimeRef: string): void {
    this.db
      .prepare(`UPDATE agents SET runtime_ref = ?, updated_at = ? WHERE id = ?`)
      .run(runtimeRef, new Date().toISOString(), id);
  }

  /** Reassign which host runs the agent — the Move-to-host flow only. The
   *  caller (moveHost.ts) owns the invariant that the runtime actually follows:
   *  flip, provision there, and on failure flip back. */
  setAgentHost(id: string, hostId: string): void {
    this.db
      .prepare(`UPDATE agents SET host_id = ?, updated_at = ? WHERE id = ?`)
      .run(hostId, new Date().toISOString(), id);
  }

  // ---- Channels ----------------------------------------------------------

  insertChannel(c: Channel): void {
    // A tombstone (DELETED agent) that still holds this bot's row is a
    // remnant, not a claim: the bot is free again, and the unique index
    // below must not hold it against the next agent.
    this.db
      .prepare(`DELETE FROM channels WHERE kind = ? AND account_id = ? COLLATE NOCASE AND agent_id IN (SELECT id FROM agents WHERE state = 'DELETED')`)
      .run(c.kind, c.accountId);
    try {
      this.db
        .prepare(
          `INSERT INTO channels (id, agent_id, kind, account_id, secret_ref, deep_link, created_at, settings)
           VALUES (@id, @agentId, @kind, @accountId, @secretRef, @deepLink, @createdAt, @settings)`,
        )
        .run({ ...c, settings: c.settings ? JSON.stringify(c.settings) : null });
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      if (code.startsWith('SQLITE_CONSTRAINT') && /channels\.account_id/.test(String((err as Error).message))) {
        throw new ChannelTakenError(c.kind, c.accountId);
      }
      throw err;
    }
  }

  /** The agent's channel of one kind. Telegram by default: every older caller means Telegram. */
  getChannelForAgent(agentId: string, kind: ChannelKind = 'telegram'): Channel | undefined {
    const r = this.db.prepare(`SELECT * FROM channels WHERE agent_id = ? AND kind = ? LIMIT 1`).get(agentId, kind) as any;
    return r ? rowToChannel(r) : undefined;
  }

  /** Every channel the agent has, Telegram first. */
  listChannelsForAgent(agentId: string): Channel[] {
    return (this.db.prepare(`SELECT * FROM channels WHERE agent_id = ? ORDER BY CASE kind WHEN 'telegram' THEN 0 ELSE 1 END, created_at`).all(agentId) as any[])
      .map(rowToChannel);
  }

  setChannelSettings(agentId: string, kind: ChannelKind, settings: Record<string, unknown>): void {
    this.db.prepare(`UPDATE channels SET settings = ? WHERE agent_id = ? AND kind = ?`).run(JSON.stringify(settings), agentId, kind);
  }

  /**
   * The live agent (if any) already bound to this messaging identity. Guards
   * against wiring one bot token into two agents — Telegram delivers each
   * message to exactly one poller, so a double-use flip-flops between them.
   */
  /**
   * Is this Telegram bot a row in this machine's pool (spare or leased)? An
   * import or rehost that wires it too would give two agents one token: the
   * pool hands it out again at the next create (night review, 2026-09-27).
   */
  telegramPoolHas(username: string): boolean {
    try {
      return !!this.db.prepare(`SELECT 1 FROM telegram_pool WHERE username = ? COLLATE NOCASE`).get(username);
    } catch {
      return false; // no pool table in an isolated harness
    }
  }

  findAgentUsingAccount(accountId: string, kind: ChannelKind = 'telegram'): Agent | undefined {
    const row = this.db
      .prepare(
        // Telegram usernames are case-insensitive — match that way so this
        // two-poller guard can't be evaded by a differently-cased accountId
        // (e.g. one read verbatim from a hand-edited OpenClaw config).
        `SELECT a.id FROM channels c JOIN agents a ON a.id = c.agent_id
         WHERE c.account_id = ? COLLATE NOCASE AND c.kind = ? AND a.state != 'DELETED' LIMIT 1`,
      )
      .get(accountId, kind) as { id: string } | undefined;
    return row ? this.getAgent(row.id) : undefined;
  }

  /** Remove the agent's channel of one kind (Telegram by default), or with 'all' every one. */
  // ---- spare Discord bots (discordPool.ts) ----------------------------------
  #rowToDiscordBot = (r: any): DiscordBotRow => ({
    applicationId: r.application_id, botUserId: r.bot_user_id ?? undefined, botName: r.bot_name ?? undefined,
    secretRef: r.secret_ref, ownerId: r.owner_id ?? null,
    servers: r.servers ? safeJson(r.servers, []) : [], warnings: r.warnings ? safeJson(r.warnings, []) : [],
    addToServerUrl: r.add_to_server_url ?? undefined, checkedAt: r.checked_at ?? undefined, addedAt: r.added_at,
    priorChatIds: r.prior_chat_ids ? safeJson(r.prior_chat_ids, []) : [], archivedFor: r.archived_for ?? undefined,
    kind: (r.kind ?? 'discord') as 'discord' | 'slack',
  });
  upsertDiscordBot(b: DiscordBotRow): void {
    this.db.prepare(
      `INSERT INTO discord_bots (application_id, bot_user_id, bot_name, secret_ref, owner_id, servers, warnings, add_to_server_url, checked_at, added_at, prior_chat_ids, archived_for, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(application_id) DO UPDATE SET bot_user_id = excluded.bot_user_id, bot_name = excluded.bot_name, secret_ref = excluded.secret_ref,
         owner_id = excluded.owner_id, servers = excluded.servers, warnings = excluded.warnings, add_to_server_url = excluded.add_to_server_url, checked_at = excluded.checked_at,
         prior_chat_ids = excluded.prior_chat_ids, archived_for = excluded.archived_for, kind = excluded.kind`,
    ).run(b.applicationId, b.botUserId ?? null, b.botName ?? null, b.secretRef, b.ownerId, JSON.stringify(b.servers), JSON.stringify(b.warnings), b.addToServerUrl ?? null, b.checkedAt ?? null, b.addedAt,
      b.priorChatIds?.length ? JSON.stringify(b.priorChatIds) : null, b.archivedFor ?? null, b.kind ?? 'discord');
  }
  /** The parked bot an archived agent left behind on that app, if nobody took it meanwhile. */
  discordBotArchivedFor(agentId: string, kind: 'discord' | 'slack' = 'discord'): DiscordBotRow | undefined {
    const r = this.db.prepare(`SELECT * FROM discord_bots WHERE archived_for = ? AND kind = ?`).get(agentId, kind) as any;
    return r ? this.#rowToDiscordBot(r) : undefined;
  }
  getDiscordBot(applicationId: string): DiscordBotRow | undefined {
    const r = this.db.prepare(`SELECT * FROM discord_bots WHERE application_id = ?`).get(applicationId) as any;
    return r ? this.#rowToDiscordBot(r) : undefined;
  }
  /** A viewer's own parked bots plus the shared ones, on one app. */
  listDiscordBots(viewerId: string, kind: 'discord' | 'slack' = 'discord'): DiscordBotRow[] {
    return (this.db.prepare(`SELECT * FROM discord_bots WHERE (owner_id = ? OR owner_id IS NULL) AND kind = ? ORDER BY added_at`).all(viewerId, kind) as any[]).map(this.#rowToDiscordBot);
  }
  /** Every parked bot on one app, for the machine owner's view. */
  listAllDiscordBots(kind: 'discord' | 'slack' = 'discord'): DiscordBotRow[] {
    return (this.db.prepare(`SELECT * FROM discord_bots WHERE kind = ? ORDER BY added_at`).all(kind) as any[]).map(this.#rowToDiscordBot);
  }
  deleteDiscordBot(applicationId: string): void {
    this.db.prepare(`DELETE FROM discord_bots WHERE application_id = ?`).run(applicationId);
  }
  deleteChannelForAgent(agentId: string, kind: ChannelKind | 'all' = 'telegram'): void {
    if (kind === 'all') {
      this.db.prepare(`DELETE FROM channels WHERE agent_id = ?`).run(agentId);
      this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ?`).run(agentId);
      return;
    }
    this.db.prepare(`DELETE FROM channels WHERE agent_id = ? AND kind = ?`).run(agentId, kind);
    if (kind !== 'telegram') this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ? AND kind = ?`).run(agentId, kind);
  }

  // ---- Memberships -------------------------------------------------------

  insertMembership(m: Membership): void {
    this.db
      .prepare(
        `INSERT INTO memberships (id, agent_id, user_id, role, display_name, channel_user_id,
                                  status, invited_by, joined_at, web_chat)
         VALUES (@id, @agentId, @userId, @role, @displayName, @channelUserId, @status,
                 @invitedBy, @joinedAt, @webChat)`,
      )
      .run({ channelUserId: null, invitedBy: null, joinedAt: null, displayName: null, ...m, webChat: m.webChat ? 1 : 0 });
  }

  readonly #commitEffects = new CommitEffects();
  afterCommit(effect: () => void): void { this.#commitEffects.afterCommit(effect); }

  /**
   * Run a synchronous unit of work atomically. The callback must not await.
   * Use immediate mode for read-then-write decisions that need SQLite's
   * writer lock before the first SELECT establishes the transaction snapshot.
   */
  transact<T>(fn: () => T, mode: 'deferred' | 'immediate' = 'deferred'): T {
    return this.#commitEffects.run(() => this.db.transaction(fn)[mode]());
  }

  // ---- local accounts -------------------------------------------------------

  countLocalAccounts(...args: Parameters<AccountStore['countLocalAccounts']>) {
    return this.accounts.countLocalAccounts(...args);
  }
  localAccountByUsername(...args: Parameters<AccountStore['localAccountByUsername']>) {
    return this.accounts.localAccountByUsername(...args);
  }
  localAccount(id: string): LocalAccount | undefined {
    const r = this.db.prepare(`SELECT * FROM local_accounts WHERE id = ?`).get(id) as
      | LocalAccountRow
      | undefined;
    return r ? rowToLocalAccount(r) : undefined;
  }
  listLocalAccounts(...args: Parameters<AccountStore['listLocalAccounts']>) {
    return this.accounts.listLocalAccounts(...args);
  }
  insertLocalAccount(...args: Parameters<AccountStore['insertLocalAccount']>) {
    return this.accounts.insertLocalAccount(...args);
  }
  /** The unclaimed account behind a claim code, if the code is live. */
  localAccountByClaim(code: string): LocalAccount | undefined {
    const r = this.db
      .prepare(`SELECT * FROM local_accounts WHERE claim_code = ? AND claim_expires > ?`)
      .get(code, new Date().toISOString()) as LocalAccountRow | undefined;
    return r ? rowToLocalAccount(r) : undefined;
  }
  claimLocalAccount(...args: Parameters<AccountStore['claimLocalAccount']>) {
    return this.accounts.claimLocalAccount(...args);
  }
  setLocalAccountClaim(...args: Parameters<AccountStore['setLocalAccountClaim']>) {
    return this.accounts.setLocalAccountClaim(...args);
  }
  setLocalAccountPassword(...args: Parameters<AccountStore['setLocalAccountPassword']>) {
    return this.accounts.setLocalAccountPassword(...args);
  }
  recoverLocalAccount(...args: Parameters<AccountStore['recoverLocalAccount']>) {
    return this.accounts.recoverLocalAccount(...args);
  }
  setLocalAccountRecovery(...args: Parameters<AccountStore['setLocalAccountRecovery']>) {
    return this.accounts.setLocalAccountRecovery(...args);
  }
  setLocalAccountDisabled(id: string, disabled: boolean): void {
    this.db.prepare(`UPDATE local_accounts SET disabled = ? WHERE id = ?`).run(disabled ? 1 : 0, id);
    // Disabling ends their sessions for good: without a bump, re-enabling the
    // account brought every old cookie back to life (review, 2026-09-29).
    if (disabled) this.bumpSessionEpoch(id);
  }

  /**
   * What an account still holds that nothing could clean up once it is gone:
   * Google links and peer servers (their tokens), parked bots (theirs), and
   * seats on other people's agents (their Telegram stays admitted there).
   */
  accountLeftovers(id: string): { connections: number; peers: number; bots: number; seats: number } {
    const n = (sql: string): number => {
      try { return (this.db.prepare(sql).get(id) as { n: number }).n; }
      catch (err) { if (/no such table/.test(String(err))) return 0; throw err; }
    };
    return {
      connections: n(`SELECT COUNT(*) AS n FROM connections WHERE owner_id = ?`),
      peers: n(`SELECT COUNT(*) AS n FROM peers WHERE owner_id = ?`),
      bots: n(`SELECT COUNT(*) AS n FROM discord_bots WHERE owner_id = ?`) + n(`SELECT COUNT(*) AS n FROM telegram_pool WHERE owner_id = ?`),
      seats: n(`SELECT COUNT(*) AS n FROM memberships m JOIN agents a ON a.id = m.agent_id WHERE m.user_id = ? AND m.status = 'active' AND a.state != 'DELETED'`),
    };
  }

  // ---- what is only a deleted account's, gone with it: steps of OWNER_CLEANUP (src/store/ownerCleanup.ts, HB-1742) ----
  /**
   * Its classes. An agent still naming one (another account's, a row an older
   * release left) is left with none, as deleteAgentClass leaves it, but keeps
   * the class's memory cap and swap allowance as its own where it had none, as
   * an export does: they are read live, and it would drop to the default
   * untold (HB-1742 review).
   */
  forgetAgentClasses(ownerId: string): number {
    this.db.prepare(
      `UPDATE agents SET
         memory_cap = COALESCE(memory_cap, (SELECT c.memory_cap FROM agent_classes c WHERE c.id = agents.class_id)),
         swap_allowance = COALESCE(swap_allowance, (SELECT c.swap_allowance FROM agent_classes c WHERE c.id = agents.class_id)),
         class_id = NULL
       WHERE class_id IN (SELECT id FROM agent_classes WHERE owner_id = ?)`,
    ).run(ownerId);
    return this.db.prepare(`DELETE FROM agent_classes WHERE owner_id = ?`).run(ownerId).changes;
  }
  forgetOperatorProfile(ownerId: string): number { return this.db.prepare(`DELETE FROM operator_profile WHERE owner_id = ?`).run(ownerId).changes; }
  forgetPostureSnapshots(ownerId: string): number { return this.db.prepare(`DELETE FROM posture_snapshots WHERE owner_id = ?`).run(ownerId).changes; }
  forgetAgentTodos(ownerId: string): number { return this.db.prepare(`DELETE FROM agent_todos WHERE owner_id = ?`).run(ownerId).changes; }
  forgetGroupOrder(ownerId: string): number { return this.db.prepare(`DELETE FROM agent_group_order WHERE owner_id = ?`).run(ownerId).changes; }
  forgetMgmtHeartbeat(ownerId: string): number { return this.db.prepare(`DELETE FROM mgmt_heartbeat WHERE owner_id = ?`).run(ownerId).changes; }
  forgetMgmtProposals(ownerId: string): number { return this.db.prepare(`DELETE FROM mgmt_proposals WHERE owner_id = ?`).run(ownerId).changes; }
  forgetSeenMarks(ownerId: string): number { return this.db.prepare(`DELETE FROM agent_seen WHERE owner_id = ?`).run(ownerId).changes; }
  forgetTelegramUnlinks(ownerId: string): number { return this.db.prepare(`DELETE FROM telegram_unlinks WHERE owner_id = ?`).run(ownerId).changes; }
  forgetOwnerPrefs(ownerId: string): number { return this.db.prepare(`DELETE FROM owner_prefs WHERE owner_id = ?`).run(ownerId).changes; }
  forgetRecommendationDismissals(ownerId: string): number { return this.db.prepare(`DELETE FROM recommendation_dismissals WHERE owner_id = ?`).run(ownerId).changes; }
  /** Its agents' token actions (every one deleted: the delete refuses a live one), and the words given for them. */
  forgetTokenActions(ownerId: string): number { return this.db.prepare(`DELETE FROM token_actions WHERE owner_id = ?`).run(ownerId).changes; }

  // ---- second factors, known devices, the security record (docs/public-access.md) ----

  /** The database itself, for the one reader shared with `hatchabot doctor` (safeguards.ts adminAccounts). */
  rawDb(): Database.Database {
    return this.db;
  }

  /**
   * Identity mode at the public address: is this Google account someone this
   * installation already knows or has invited? An account that has signed in
   * here before (from the private address), a member of an agent, or the
   * addressee of a share waiting in an inbox. Anyone else may hold a perfectly
   * good Google account and is still a stranger.
   */
  identityIsInvited(sub: string, email: string | undefined): boolean {
    const ownerId = `user-${sub}`;
    if (this.db.prepare(`SELECT 1 FROM accounts WHERE owner_id = ?`).get(ownerId)) return true;
    if (this.db.prepare(`SELECT 1 FROM memberships WHERE user_id = ? AND status = 'active' LIMIT 1`).get(ownerId)) return true;
    if (this.db.prepare(`SELECT 1 FROM hosts WHERE owner_id = ? LIMIT 1`).get(ownerId)) return true;
    if (email && this.db.prepare(`SELECT 1 FROM agent_shares WHERE lower(to_email) = lower(?) AND status = 'pending' LIMIT 1`).get(email)) return true;
    return false;
  }

  insertSecondFactor(...args: Parameters<AccountStore['insertSecondFactor']>) {
    return this.accounts.insertSecondFactor(...args);
  }
  listSecondFactors(...args: Parameters<AccountStore['listSecondFactors']>) {
    return this.accounts.listSecondFactors(...args);
  }
  secondFactorByCredential(credentialId: string): SecondFactorRow | undefined {
    const r = this.db.prepare(`SELECT * FROM second_factors WHERE credential_id = ? AND confirmed_at IS NOT NULL`).get(credentialId) as any;
    return r ? rowToSecondFactor(r) : undefined;
  }
  confirmSecondFactor(...args: Parameters<AccountStore['confirmSecondFactor']>) {
    return this.accounts.confirmSecondFactor(...args);
  }
  touchPasskey(...args: Parameters<AccountStore['touchPasskey']>) {
    return this.accounts.touchPasskey(...args);
  }
  advanceTotpStep(...args: Parameters<AccountStore['advanceTotpStep']>) {
    return this.accounts.advanceTotpStep(...args);
  }
  spendBackupCode(...args: Parameters<AccountStore['spendBackupCode']>) {
    return this.accounts.spendBackupCode(...args);
  }
  replaceBackupCodes(...args: Parameters<AccountStore['replaceBackupCodes']>) {
    return this.accounts.replaceBackupCodes(...args);
  }
  deleteSecondFactor(...args: Parameters<AccountStore['deleteSecondFactor']>) {
    return this.accounts.deleteSecondFactor(...args);
  }
  deleteSecondFactors(...args: Parameters<AccountStore['deleteSecondFactors']>) {
    return this.accounts.deleteSecondFactors(...args);
  }
  secondFactorGeneration(...args: Parameters<AccountStore['secondFactorGeneration']>) {
    return this.accounts.secondFactorGeneration(...args);
  }
  /** Their factors were reset or one was removed: every second factor given before now stops counting. Returns the new generation. */
  bumpSecondFactorGeneration(ownerId: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO second_factor_generations (owner_id, gen, bumped_at) VALUES (?, 1, ?)
         ON CONFLICT(owner_id) DO UPDATE SET gen = second_factor_generations.gen + 1, bumped_at = excluded.bumped_at
         RETURNING gen`,
      )
      .get(ownerId, new Date().toISOString()) as { gen: number };
    return row.gen;
  }

  /** A public sign-in was signed out: remember its pass until no session cookie could still carry it. */
  revokePublicPass(id: string, untilMs: number): void {
    this.db.prepare(`INSERT INTO public_pass_revocations (id, until) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET until = excluded.until`).run(id.slice(0, 200), untilMs);
    if (Math.random() < 0.05) this.db.prepare(`DELETE FROM public_pass_revocations WHERE until < ?`).run(Date.now());
  }
  revokedPublicPasses(nowMs: number): string[] {
    return (this.db.prepare(`SELECT id FROM public_pass_revocations WHERE until >= ?`).all(nowMs) as Array<{ id: string }>).map((r) => r.id);
  }

  /** Has this person signed in from this browser before? Records it either way; true = it is new. */
  noteDevice(ownerId: string, deviceHash: string, label: string, source: string): boolean {
    const now = new Date().toISOString();
    const seen = this.db.prepare(`UPDATE known_devices SET last_seen = ?, source = ? WHERE owner_id = ? AND device_hash = ?`).run(now, source, ownerId, deviceHash).changes === 1;
    if (seen) return false;
    this.db.prepare(`INSERT INTO known_devices (owner_id, device_hash, label, source, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(ownerId, deviceHash, label.slice(0, 200), source.slice(0, 80), now, now);
    return true;
  }
  listDevices(ownerId: string): Array<{ label?: string; source?: string; firstSeen: string; lastSeen: string }> {
    return (this.db.prepare(`SELECT label, source, first_seen, last_seen FROM known_devices WHERE owner_id = ? ORDER BY last_seen DESC LIMIT 50`).all(ownerId) as any[])
      .map((r) => ({ label: r.label ?? undefined, source: r.source ?? undefined, firstSeen: r.first_seen, lastSeen: r.last_seen }));
  }
  forgetDevices(...args: Parameters<AccountStore['forgetDevices']>) {
    return this.accounts.forgetDevices(...args);
  }
  recordSecurity(...args: Parameters<AccountStore['recordSecurity']>) {
    return this.accounts.recordSecurity(...args);
  }
  listSecurityLog(limit = 200, ownerId?: string): Array<{ id: number; at: string; kind: string; ownerId?: string; detail: Record<string, unknown> }> {
    const rows = this.db.prepare(`SELECT * FROM security_log${ownerId ? ' WHERE owner_id = ?' : ''} ORDER BY id DESC LIMIT ?`)
      .all(...(ownerId ? [ownerId, limit] : [limit])) as any[];
    return rows.map((r) => ({ id: r.id, at: r.at, kind: r.kind, ownerId: r.owner_id ?? undefined, detail: safeJson(r.detail ?? '{}', {}) }));
  }

  addSecurityNotice(n: { id: string; ownerId: string; kind: string; aboutOwner?: string; text: string }): void {
    this.db.prepare(`INSERT INTO security_notices (id, owner_id, at, kind, about_owner, text) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(n.id, n.ownerId, new Date().toISOString(), n.kind, n.aboutOwner ?? null, n.text.slice(0, 1000));
    this.db.prepare(`DELETE FROM security_notices WHERE owner_id = ? AND id NOT IN (SELECT id FROM security_notices WHERE owner_id = ? ORDER BY at DESC LIMIT 50)`).run(n.ownerId, n.ownerId);
  }
  listSecurityNotices(ownerId: string, opts: { unseenOnly?: boolean } = {}): Array<{ id: string; at: string; kind: string; aboutOwner?: string; text: string; seenAt?: string }> {
    return (this.db.prepare(`SELECT * FROM security_notices WHERE owner_id = ?${opts.unseenOnly ? ' AND seen_at IS NULL' : ''} ORDER BY at DESC LIMIT 50`).all(ownerId) as any[])
      .map((r) => ({ id: r.id, at: r.at, kind: r.kind, aboutOwner: r.about_owner ?? undefined, text: r.text, seenAt: r.seen_at ?? undefined }));
  }
  markSecurityNoticeSeen(...args: Parameters<AccountStore['markSecurityNoticeSeen']>) {
    return this.accounts.markSecurityNoticeSeen(...args);
  }
  /** The sign-in generation a session of this owner must carry; 0 until the first bump. */
  sessionEpoch(ownerId: string): number {
    const row = this.db.prepare(`SELECT epoch FROM session_epochs WHERE owner_id = ?`).get(ownerId) as { epoch: number } | undefined;
    return row?.epoch ?? 0;
  }

  /** Record an agent's measured storage (bytes on its volume). */
  setAgentDiskBytes(agentId: string, bytes: number, at = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO agent_disk (agent_id, bytes, measured_at) VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET bytes = excluded.bytes, measured_at = excluded.measured_at`,
      )
      .run(agentId, Math.max(0, Math.round(bytes)), at);
  }

  /** Every measured agent's storage, newest measurement each. */
  agentDiskBytes(): Map<string, { bytes: number; measuredAt: string }> {
    const rows = this.db.prepare(`SELECT agent_id, bytes, measured_at FROM agent_disk`).all() as Array<{ agent_id: string; bytes: number; measured_at: string }>;
    return new Map(rows.map((r) => [r.agent_id, { bytes: r.bytes, measuredAt: r.measured_at }]));
  }

  /** Times (ms) of the events counted in `bucket` since `sinceMs`, oldest first. */
  rateHitsSince(bucket: string, sinceMs: number): number[] {
    return (this.db.prepare(`SELECT at FROM rate_hits WHERE bucket = ? AND at >= ? ORDER BY at`).all(bucket, sinceMs) as Array<{ at: number }>).map((r) => r.at);
  }

  /** Count one event in `bucket`; rows older than `keepMs` (every bucket) go. */
  addRateHit(bucket: string, at: number, keepMs = 3_600_000): void {
    this.db.prepare(`DELETE FROM rate_hits WHERE at < ?`).run(at - keepMs);
    this.db.prepare(`INSERT INTO rate_hits (bucket, at) VALUES (?, ?)`).run(bucket, at);
  }
  /**
   * The sign-in lockouts (auth.ts, HB-0836) keep their counts in rate_hits
   * too, each as `n` rows of its bucket whose `at` is when the count ends,
   * not when one was made: a lock lasts up to a day, and the hour's pruning
   * above (every bucket's rows an hour past their `at`) then keeps a live
   * count whole and drops one an hour after it ended. Set in one
   * transaction; 0 forgets it. The prune runs once a minute at most, by
   * `at`'s index (step 114): run on every miss, with no index, it read the
   * whole table each time a sign-in failed (HB-0836).
   */
  setRateCount(bucket: string, n: number, untilMs: number, nowMs = Date.now()): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM rate_hits WHERE bucket = ?`).run(bucket);
      if (Math.abs(nowMs - this.#ratePrunedAt) >= 60_000) {
        this.#ratePrunedAt = nowMs;
        this.db.prepare(`DELETE FROM rate_hits WHERE at < ?`).run(nowMs - 3_600_000);
      }
      const add = this.db.prepare(`INSERT INTO rate_hits (bucket, at) VALUES (?, ?)`);
      for (let i = 0; i < n; i++) add.run(bucket, untilMs);
    })();
  }
  #ratePrunedAt = 0;
  /** Every count set by setRateCount under `prefix` that has not ended: its bucket, how many, and until when. */
  rateCounts(prefix: string, nowMs = Date.now()): Array<{ bucket: string; n: number; until: number }> {
    return this.db.prepare(
      `SELECT bucket, COUNT(*) AS n, MAX(at) AS until FROM rate_hits WHERE substr(bucket, 1, length(?)) = ? AND at >= ? GROUP BY bucket`,
    ).all(prefix, prefix, nowMs) as Array<{ bucket: string; n: number; until: number }>;
  }

  spendSigninNonce(...args: Parameters<AccountStore['spendSigninNonce']>) {
    return this.accounts.spendSigninNonce(...args);
  }
  /** Recent sign-ins by link, newest first: who (as the link named them) and when. */
  recentSigninLinks(limit = 50): Array<{ sub: string; usedAt: string }> {
    return (this.db.prepare(`SELECT sub, used_at FROM signin_links ORDER BY used_at DESC LIMIT ?`).all(limit) as Array<{ sub: string; used_at: string }>)
      .map((r) => ({ sub: r.sub, usedAt: r.used_at }));
  }

  /** A Google (identity-mode) account by the verified email its last sign-in recorded. Local accounts never match. */
  identityOwnerForEmail(email: string): string | undefined {
    const r = this.db
      .prepare(`SELECT owner_id FROM accounts WHERE email = ? COLLATE NOCASE AND owner_id LIKE 'user-%' ORDER BY last_seen DESC LIMIT 1`)
      .get(email.trim()) as { owner_id: string } | undefined;
    return r?.owner_id;
  }
  /** The email recorded for an owner, if any. */
  emailForOwner(ownerId: string): string | undefined {
    const r = this.db.prepare(`SELECT email FROM accounts WHERE owner_id = ?`).get(ownerId) as { email: string | null } | undefined;
    return r?.email ?? undefined;
  }
  bumpSessionEpoch(...args: Parameters<AccountStore['bumpSessionEpoch']>) {
    return this.accounts.bumpSessionEpoch(...args);
  }
  deleteLocalAccount(...args: Parameters<AccountStore['deleteLocalAccount']>) {
    return this.accounts.deleteLocalAccount(...args);
  }
  recordAccount(...args: Parameters<AccountStore['recordAccount']>) {
    return this.accounts.recordAccount(...args);
  }
  /** The verified identity behind an email; password usernames never qualify. */
  ownerForEmail(email: string): string | undefined {
    return this.identityOwnerForEmail(email);
  }
  listAccounts(...args: Parameters<AccountStore['listAccounts']>) {
    return this.accounts.listAccounts(...args);
  }
  listRelatedAccounts(...args: Parameters<AccountStore['listRelatedAccounts']>) {
    return this.accounts.listRelatedAccounts(...args);
  }
  /**
   * Everyone who can sign in here, marked which way: Google accounts by the
   * email their last sign-in recorded, password accounts by username. A Google
   * account and a password account named with the same email are two
   * accounts, never one person (2026-11-10). Disabled accounts are left out.
   */
  listSignInAccounts(): Array<{ id: string; kind: 'google' | 'password'; email?: string; username?: string; displayName?: string }> {
    const google = (
      this.db
        .prepare(`SELECT owner_id, email FROM accounts WHERE owner_id LIKE 'user-%' AND email IS NOT NULL ORDER BY email`)
        .all() as Array<{ owner_id: string; email: string }>
    ).map((r) => ({ id: r.owner_id, kind: 'google' as const, email: r.email }));
    const local = this.listLocalAccounts()
      .filter((a) => !a.disabled)
      .map((a) => ({ id: a.id, kind: 'password' as const, username: a.username, ...(a.displayName ? { displayName: a.displayName } : {}) }));
    return [...google, ...local];
  }

  // ---- agent shares (the inbox) -------------------------------------------

  insertShare(...args: Parameters<InboxStore['insertShare']>) {
    return this.inbox.insertShare(...args);
  }
  setShareParameters(...args: Parameters<InboxStore['setShareParameters']>) {
    return this.inbox.setShareParameters(...args);
  }
  listInbox(...args: Parameters<InboxStore['listInbox']>) {
    return this.inbox.listInbox(...args);
  }
  countInbox(...args: Parameters<InboxStore['countInbox']>) {
    return this.inbox.countInbox(...args);
  }

  /** A share the given owner may act on (theirs by owner or unclaimed email). */
  getShareFor(
    id: string,
    ownerId: string,
    email?: string,
  ): { blob: Buffer; agentName: string; sourceAgentId?: string } | undefined {
    if (!ownerId.startsWith('user-')) return undefined;
    const r = this.db
      .prepare(
        `SELECT blob, agent_name, to_owner, to_email, status, source_agent_id FROM agent_shares WHERE id = ?`,
      )
      .get(id) as any;
    if (!r || r.status !== 'pending') return undefined;
    const mine = r.to_owner === ownerId || (r.to_owner == null && shareEmailMatches(r.to_email, email));
    return mine
      ? { blob: r.blob as Buffer, agentName: r.agent_name, sourceAgentId: r.source_agent_id ?? undefined }
      : undefined;
  }

  setShareStatus(...args: Parameters<InboxStore['setShareStatus']>) {
    return this.inbox.setShareStatus(...args);
  }
  reopenShare(...args: Parameters<InboxStore['reopenShare']>) {
    return this.inbox.reopenShare(...args);
  }

  /** On sign-in, bind any email-addressed pending shares to this owner. */
  claimSharesForEmail(ownerId: string, email: string): number {
    if (!ownerId.startsWith('user-')) return 0;
    return this.db
      .prepare(
        `UPDATE agent_shares SET to_owner = ?
         WHERE (to_owner IS NULL OR to_owner NOT LIKE 'user-%')
           AND status = 'pending' AND to_email = ? COLLATE NOCASE`,
      )
      .run(ownerId, email.trim()).changes;
  }

  /** Hand the password-mode installation to its first account. Returns the number of rows re-keyed. */
  adoptLocalOwnerData(newOwnerId: string, localOwner = 'dev-owner', opts: { pinned?: boolean } = {}): number {
    if (newOwnerId === localOwner) return 0;
    const adopt = this.db.transaction((owner: string) => {
      // Anything owned by someone else means it was adopted already. Except
      // while this account's pinned hand-over is unfinished
      // (firstAccountAdoption): it may have made things of its own while a
      // failed try waited, and what is left under the old owner is still its
      // to take. Once done, this guard holds again: what the old owner gets
      // later (a leftover dev-owner CLI token's agent) goes to nobody.
      const unfinished = !!opts.pinned && !!this.db
        .prepare(`SELECT 1 FROM first_account WHERE id = 1 AND owner_id = ? AND done_at IS NULL`).get(owner);
      if (!unfinished && this.#adoptedAlready(localOwner)) return 0;
      this.#settleOwnerClashes(owner, localOwner);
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
          rows += this.db.prepare(`${verb} ${table} SET ${column} = ? WHERE ${column} = ?${keep}`).run(...args).changes;
          // What is left of the old owner's clashed with the account's own day.
          if (how === 'keep-new-drop') this.db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(localOwner);
        } catch (err) {
          // telegram_pool is created lazily by the pool module; a store that
          // never leased a bot has no such table yet.
          if (!/no such table/.test(String(err))) throw err;
        }
      }
      // The account-level Telegram link: onto the new row if it has none, or
      // the row itself moves; the old id keeps no link (else "That's me" on
      // the owner's own Telegram reads as somebody else's).
      this.db
        .prepare(`UPDATE accounts SET telegram_user_id = (SELECT a2.telegram_user_id FROM accounts a2 WHERE a2.owner_id = ?)
                   WHERE owner_id = ? AND telegram_user_id IS NULL`)
        .run(localOwner, owner);
      rows += this.db.prepare(`UPDATE OR IGNORE accounts SET owner_id = ? WHERE owner_id = ?`).run(owner, localOwner).changes;
      this.db.prepare(`UPDATE accounts SET telegram_user_id = NULL WHERE owner_id = ?`).run(localOwner);
      // Handed over whole: done, and the guard above holds from now on. An
      // agent that stayed behind keeps the pin open, for a try after a restart.
      if (unfinished && !this.localOwnerHasData(localOwner)) {
        this.db.prepare(`UPDATE first_account SET done_at = ? WHERE id = 1`).run(new Date().toISOString());
      }
      return rows;
    });
    return adopt(newOwnerId);
  }

  /**
   * Before pins, a prior recipient could own an agent, a source or a host.
   * Ignore the requester, local members and deleted identity-owned agents
   * kept for usage history when looking for evidence of that hand-over.
   */
  #adoptedAlready(localOwner: string, except?: string): boolean {
    return !!this.db.prepare(
      `SELECT 1 FROM (SELECT owner_id FROM agents WHERE state <> 'DELETED' OR owner_id NOT GLOB 'user-*'
                     UNION ALL SELECT owner_id FROM ai_profiles
                     UNION ALL SELECT owner_id FROM hosts) o
       WHERE o.owner_id NOT IN (?, ?)
         AND o.owner_id NOT IN (SELECT id FROM local_accounts WHERE host_owner = 0) LIMIT 1`,
    ).get(localOwner, except ?? localOwner);
  }


  /**
   * What is unique per owner, settled before the old owner's rows move to
   * `owner` (see OWNER_COLUMNS):
   *  - a deleted agent's slug makes way (as releaseDeletedSlug does);
   *  - the account's own management source wins;
   *  - a class named like one of the account's is renamed "Name (2)"; its id,
   *    and so its agents, stay as they are;
   *  - a Google connection to the same account: the account's own row stays,
   *    as it is the newer consent, and the old row's agents are attached to
   *    it; the old row and its stored token go.
   */
  #settleOwnerClashes(owner: string, localOwner: string): void {
    const deleted = this.db.prepare(
      `SELECT d.owner_id AS ownerId, d.slug FROM agents d
       JOIN agents o ON o.slug = d.slug AND o.owner_id = (CASE d.owner_id WHEN ? THEN ? ELSE ? END)
       WHERE d.state = 'DELETED' AND d.owner_id IN (?, ?)`,
    ).all(owner, localOwner, owner, owner, localOwner) as Array<{ ownerId: string; slug: string }>;
    for (const d of deleted) this.releaseDeletedSlug(d.ownerId, d.slug);
    this.db.prepare(
      `UPDATE ai_profiles SET mgmt_llm = 0
       WHERE owner_id = ? AND mgmt_llm = 1 AND EXISTS (SELECT 1 FROM ai_profiles p WHERE p.owner_id = ? AND p.mgmt_llm = 1)`,
    ).run(localOwner, owner);
    const classes = this.db.prepare(`SELECT id, name, owner_id FROM agent_classes WHERE owner_id IN (?, ?)`).all(owner, localOwner) as Array<{ id: string; name: string; owner_id: string }>;
    const taken = new Set(classes.map((c) => c.name));
    const mine = new Set(classes.filter((c) => c.owner_id === owner).map((c) => c.name));
    for (const c of classes) {
      if (c.owner_id !== localOwner || !mine.has(c.name)) continue;
      let n = 2;
      while (taken.has(`${c.name} (${n})`)) n++;
      const name = `${c.name} (${n})`;
      taken.add(name);
      this.db.prepare(`UPDATE agent_classes SET name = ? WHERE id = ?`).run(name, c.id);
    }
    const clashes = this.db.prepare(
      `SELECT o.id AS old, o.secret_ref AS ref, n.id AS keep FROM connections o
       JOIN connections n ON n.owner_id = ? AND n.kind = o.kind AND n.email = o.email
       WHERE o.owner_id = ?`,
    ).all(owner, localOwner) as Array<{ old: string; ref: string; keep: string }>;
    // The agents that will stay behind: a live slug the account has too
    // (deleted ones made way above). They keep the old connection, which
    // then stays with the old owner; the agents that move go to the account's.
    const movers = `agent_id NOT IN (SELECT a.id FROM agents a JOIN agents b ON b.owner_id = ? AND b.slug = a.slug WHERE a.owner_id = ?)`;
    for (const c of clashes) {
      // The agents moved still hold the old connection's token: their pull
      // time goes before the account's consent, so the health view says to
      // attach them again (stale), as after a reconnect. One never delivered
      // (NULL) stays so: it is not given a time it was never pulled at.
      const consent = (this.db.prepare(`SELECT created_at FROM connections WHERE id = ?`).get(c.keep) as { created_at: string }).created_at;
      const before = Number.isFinite(Date.parse(consent)) ? new Date(Date.parse(consent) - 1000).toISOString() : '1970-01-01T00:00:00.000Z';
      this.db.prepare(
        `INSERT OR IGNORE INTO agent_connections (agent_id, connection_id, gmail_no_send, attached_at, materialized_at)
         SELECT agent_id, ?, gmail_no_send, attached_at, CASE WHEN materialized_at IS NULL THEN NULL WHEN materialized_at < ? THEN materialized_at ELSE ? END
         FROM agent_connections WHERE connection_id = ? AND ${movers}`,
      ).run(c.keep, consent, before, c.old, owner, localOwner);
      this.db.prepare(`DELETE FROM agent_connections WHERE connection_id = ? AND ${movers}`).run(c.old, owner, localOwner);
      if (this.db.prepare(`SELECT 1 FROM agent_connections WHERE connection_id = ?`).get(c.old)) continue;
      this.db.prepare(`DELETE FROM connections WHERE id = ?`).run(c.old);
      try { this.db.prepare(`DELETE FROM secrets WHERE ref = ?`).run(c.ref); }
      catch (err) { if (!/no such table/.test(String(err))) throw err; /* another secret store */ }
    }
  }

  /**
   * Does the old owner still own anything the first account's hand-over
   * moves (adoptLocalOwnerData: every table OWNER_COLUMNS moves, a live
   * agent's row only)? With its agents deleted, or "This machine" remade
   * for an account, its Google connections, spare pool bots, peers, CLI
   * tokens and settings are still the account's to take. Asked before a
   * hand-over; what stayed behind after one is localOwnerHasData.
   */
  localOwnerHasAnything(localOwner = 'dev-owner'): boolean {
    for (const { table, column, how } of OWNER_COLUMNS) {
      if (how === 'stays' || how === 'own-step') continue;
      try {
        if (this.db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?${table === 'agents' ? ` AND state != 'DELETED'` : ''} LIMIT 1`).get(localOwner)) return true;
      } catch (err) {
        // telegram_pool is made by the pool module when it first starts.
        if (!/no such table/.test(String(err))) throw err;
      }
    }
    return false;
  }

  /**
   * Did the old owner keep what decides whether a hand-over is whole: an
   * agent, a source or a host (an agent that stayed behind keeps what only
   * it uses)? A row that can never move (one the account has its own of)
   * does not hold the hand-over open.
   */
  localOwnerHasData(localOwner = 'dev-owner'): boolean {
    return !!this.db.prepare(
      `SELECT 1 FROM agents WHERE owner_id = ? AND state != 'DELETED'
       UNION ALL SELECT 1 FROM ai_profiles WHERE owner_id = ?
       UNION ALL SELECT 1 FROM hosts WHERE owner_id = ? LIMIT 1`,
    ).get(localOwner, localOwner, localOwner);
  }

  /** Is there still such an account (one that has signed in, or a local one)? */
  accountExists(ownerId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM accounts WHERE owner_id = ? UNION ALL SELECT 1 FROM local_accounts WHERE id = ? LIMIT 1`).get(ownerId, ownerId);
  }

  /**
   * May this account take over the old owner's data? In accounts mode only
   * the host owner (account #1): a member who signs in first is not it. An
   * identity-mode account has no local_accounts row; firstAccountAdoption
   * additionally checks it against the designated identity owner.
   */
  mayTakeOverInstall(ownerId: string): boolean {
    const r = this.db.prepare(`SELECT host_owner FROM local_accounts WHERE id = ?`).get(ownerId) as { host_owner: number } | undefined;
    return !r || r.host_owner === 1;
  }

  /**
   * The account the hand-over above is for: the first to ask, recorded on its
   * own before the hand-over runs, so a later account cannot win it after a
   * failed try, nor after a restart. Returns the recorded pin, or undefined
   * when there is none to make: the data went to an account already (before
   * pins existed, or in the step that made account #1). Only another
   * account's rows show that: the asker's own (made while a save of its pin
   * failed, even across a restart, or a "This machine" host remade at boot
   * for it, installOwner) do not, or its hand-over was lost for good; nor a
   * member's (#adoptedAlready). A designated identity owner can finish a
   * legacy hand-over even when another legitimate identity owns data.
   */
  pinFirstAccount(ownerId: string, localOwner = 'dev-owner', opts: { designated?: boolean } = {}): { ownerId: string; done: boolean } | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT owner_id, done_at FROM first_account WHERE id = 1`).get() as { owner_id: string; done_at: string | null } | undefined;
      if (row) return { ownerId: row.owner_id, done: !!row.done_at };
      if (!opts.designated && this.#adoptedAlready(localOwner, ownerId)) return undefined;
      this.db.prepare(`INSERT INTO first_account (id, owner_id, at) VALUES (1, ?, ?)`).run(ownerId, new Date().toISOString());
      return { ownerId, done: false };
    })();
  }

  /** A recorded owner takes precedence; a new identity install names its
   * owner by verified email. A member's earlier assets prove no ownership. */
  identityInstallOwner(ownerEmail?: string): string | undefined {
    const pin = this.db.prepare(`SELECT owner_id FROM first_account WHERE id = 1`).get() as { owner_id: string } | undefined;
    if (pin) return pin.owner_id;
    const hostOwner = this.localHostOwnerId();
    if (hostOwner && hostOwner !== 'dev-owner') return hostOwner;
    return ownerEmail?.trim() ? this.identityOwnerForEmail(ownerEmail) : undefined;
  }

  /** Whom a re-created local host belongs to, without guessing from assets. */
  installOwner(mode: string, localOwner = 'dev-owner', ownerEmail?: string): string {
    if (mode === 'accounts') {
      const r = this.db.prepare(`SELECT id FROM local_accounts WHERE host_owner = 1 ORDER BY created_at LIMIT 1`).get() as { id: string } | undefined;
      return r?.id ?? localOwner;
    }
    if (mode === 'password') return localOwner;
    return this.db.transaction(() => {
      const pin = this.db.prepare(`SELECT owner_id, done_at FROM first_account WHERE id = 1`).get() as { owner_id: string; done_at: string | null } | undefined;
      if (pin) return pin.done_at ? pin.owner_id : localOwner;
      const owner = this.identityInstallOwner(ownerEmail);
      if (!owner) return localOwner;
      // Recorded as done only when the old owner has nothing left: a done pin
      // ends the hand-over, and what dev-owner still has (a connection, a
      // spare pool bot) is that account's to take at its next sign-in.
      if (!this.localOwnerHasAnything(localOwner)) {
        const at = new Date().toISOString();
        this.db.prepare(`INSERT INTO first_account (id, owner_id, at, done_at) VALUES (1, ?, ?, ?)`).run(owner, at, at);
      }
      return owner;
    })();
  }

  // ---- Events --------------------------------------------------------------

  /** Keep the newest `keep` events per agent; older ones are pruned on write. */
  /** The app an agent runs (docs/apps-in-agents.md), or undefined. */
  getAgentApp(agentId: string): AgentApp | undefined {
    const r = this.db.prepare(`SELECT * FROM agent_apps WHERE agent_id = ?`).get(agentId) as Record<string, any> | undefined;
    if (!r) return undefined;
    return {
      agentId: r.agent_id, app: r.app, source: r.source, ref: r.ref, sha: r.sha, manifest: JSON.parse(r.manifest),
      previousSha: r.previous_sha ?? undefined, previousManifest: r.previous_manifest ? JSON.parse(r.previous_manifest) : undefined,
      installedAt: r.installed_at, testOk: r.test_ok === null ? undefined : r.test_ok === 1,
    };
  }

  setAgentApp(a: AgentApp): void {
    this.db.prepare(
      `INSERT INTO agent_apps (agent_id, app, source, ref, sha, manifest, previous_sha, previous_manifest, installed_at, test_ok)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET app=excluded.app, source=excluded.source, ref=excluded.ref, sha=excluded.sha,
         manifest=excluded.manifest, previous_sha=excluded.previous_sha, previous_manifest=excluded.previous_manifest,
         installed_at=excluded.installed_at, test_ok=excluded.test_ok`,
    ).run(a.agentId, a.app, a.source, a.ref, a.sha, JSON.stringify(a.manifest), a.previousSha ?? null,
      a.previousManifest ? JSON.stringify(a.previousManifest) : null, a.installedAt, a.testOk === undefined ? null : a.testOk ? 1 : 0);
  }

  // ---- An app install waiting for its agent: AppPendingStore's (appPendingStore.ts) ----
  getAppPending(...args: Parameters<AppPendingStore['getAppPending']>) {
    return this.appPending.getAppPending(...args);
  }
  setAppPending(...args: Parameters<AppPendingStore['setAppPending']>) {
    return this.appPending.setAppPending(...args);
  }
  listAppPendingRows(...args: Parameters<AppPendingStore['listAppPendingRows']>) {
    return this.appPending.listAppPendingRows(...args);
  }
  replaceAppPendingValues(...args: Parameters<AppPendingStore['replaceAppPendingValues']>) {
    return this.appPending.replaceAppPendingValues(...args);
  }
  setAppPendingError(...args: Parameters<AppPendingStore['setAppPendingError']>) {
    return this.appPending.setAppPendingError(...args);
  }
  deleteAppPending(...args: Parameters<AppPendingStore['deleteAppPending']>) {
    return this.appPending.deleteAppPending(...args);
  }

  /** Agents with an app waiting to go in that has not failed (the boot sweep runs them; bootRecovery.ts). */
  listAppPendingAgents(): string[] {
    return (this.db.prepare(`SELECT agent_id FROM agent_app_pending WHERE error IS NULL`).all() as Array<{ agent_id: string }>).map((r) => r.agent_id);
  }

  /** A one-time migration that runs outside the store (async): has it finished? */
  storeMigrationDone(name: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM store_migrations WHERE name = ?`).get(name);
  }

  recordStoreMigration(name: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO store_migrations (name, at) VALUES (?, ?)`).run(name, new Date().toISOString());
  }

  deleteAgentApp(agentId: string): void {
    this.db.prepare(`DELETE FROM agent_apps WHERE agent_id = ?`).run(agentId);
  }

  /**
   * When the agent last had anything recorded on its timeline (built, rebuilt,
   * put to sleep, woken, a setting changed…), for the home screen's Activity
   * order, which counted a conversation alone. A console only being opened or
   * closed is looking at it, not the agent doing something: left out.
   */
  lastEventAt(agentId: string): string | undefined {
    return (this.db
      .prepare(`SELECT at FROM agent_events WHERE agent_id = ? AND event NOT LIKE 'console.%' ORDER BY id DESC LIMIT 1`)
      .get(agentId) as { at: string } | undefined)?.at;
  }

  recordEvent(agentId: string, event: string, detail?: Record<string, unknown>, keep = 200): void {
    // A timer firing after deletion (claim windows, notifiers) must not write
    // onto a tombstone — the residue class the v0.90 scrub cleaned up
    // (audit 2026-09-04 #7). Unknown agents are refused for the same reason.
    const state = (this.db.prepare(`SELECT state FROM agents WHERE id = ?`).get(agentId) as any)?.state;
    if (!state || state === 'DELETED') return;
    // Never let a log line become a way to store secrets or unbounded data.
    // Truncation must stay valid JSON: one raw .slice() mid-string made every
    // listEvents() call throw until the row aged out — the activity feed
    // bricking itself exactly when a long docker error was worth reading.
    let safe = detail ? JSON.stringify(detail) : null;
    if (safe && safe.length > 2000) {
      // Slice conservatively: wrapping the sliced JSON as a string value
      // re-escapes it (quotes/backslashes ~double), so 900 raw chars keeps
      // the STORED value under the 2000 bound rather than overshooting it.
      safe = JSON.stringify({ truncated: true, detail: safe.slice(0, 900) });
    }
    this.db
      .prepare(`INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)`)
      .run(agentId, new Date().toISOString(), event.slice(0, 64), safe);
    this.db
      .prepare(
        `DELETE FROM agent_events WHERE agent_id = ? AND id NOT IN (
           SELECT id FROM agent_events WHERE agent_id = ? ORDER BY id DESC LIMIT ?
         )`,
      )
      .run(agentId, agentId, keep);
  }

  /** The agent's latest `runtime.self_restarted`: when, and the exit code caught then.
   *  Docker resets its own exit code once the container runs again, so this is the
   *  only place the code of the run that quit survives. */
  lastSelfRestart(agentId: string): { at: string; exitCode?: number } | undefined {
    const r = this.db
      .prepare(`SELECT at, detail FROM agent_events WHERE agent_id = ? AND event = 'runtime.self_restarted' ORDER BY id DESC LIMIT 1`)
      .get(agentId) as { at: string; detail: string | null } | undefined;
    if (!r) return undefined;
    const code = (r.detail ? safeParse(r.detail) : undefined)?.exitCode;
    return { at: r.at, exitCode: typeof code === 'number' ? code : undefined };
  }

  /**
   * When provisioning carried on without Telegram because no bot was free
   * (provisioning/setup.ts, `telegram.skipped` with auto) — unless a Telegram bot was
   * attached or detached since, which settles it. Undefined otherwise.
   */
  telegramSkippedForNoBot(agentId: string): string | undefined {
    const r = this.#lastTelegramChoice(agentId);
    return r?.event === 'telegram.skipped' && r.detail?.auto === true ? r.at : undefined;
  }

  /**
   * Whether its owner answered the bot-token step "go on without a bot" (the
   * channel-token route, `telegram.skipped` with no auto), with no Telegram
   * bot attached or detached since. An agent made web-only never was asked.
   */
  telegramSkippedByOwner(agentId: string): boolean {
    const r = this.#lastTelegramChoice(agentId);
    return r?.event === 'telegram.skipped' && r.detail?.auto !== true;
  }

  /** The agent's newest Telegram line that settles whether it has a bot: skipped, attached or detached. */
  #lastTelegramChoice(agentId: string): { at: string; event: string; detail?: Record<string, unknown> } | undefined {
    const rows = this.db
      .prepare(`SELECT at, event, detail FROM agent_events WHERE agent_id = ? AND event IN ('telegram.skipped', 'channel.attached', 'channel.detached') ORDER BY id DESC LIMIT 20`)
      .all(agentId) as Array<{ at: string; event: string; detail: string | null }>;
    for (const r of rows) {
      const d = r.detail ? safeParse(r.detail) : undefined;
      // Discord and Slack name their kind; a Telegram attach/detach does not.
      if (r.event !== 'telegram.skipped' && d?.kind && d.kind !== 'telegram') continue;
      return { at: r.at, event: r.event, ...(d ? { detail: d } : {}) };
    }
    return undefined;
  }

  /**
   * Newest first, across every agent this owner can see. `withoutOps`: leave
   * out an operation's own lines (op.started, op.step… — operations.ts), which
   * the Activity list shows as one row per operation instead.
   */
  listEvents(agentIds: string[], limit = 60, opts: { withoutOps?: boolean; eventLike?: readonly string[] } = {}): Array<{
    agentId: string;
    at: string;
    event: string;
    detail?: Record<string, unknown>;
  }> {
    if (agentIds.length === 0) return [];
    const marks = agentIds.map(() => '?').join(',');
    // Only events whose name is LIKE one of these, chosen before the limit
    // (a report's failures were the failures among the newest 400 of
    // anything, so routine lines crowded them out; HB-1100).
    const like = opts.eventLike ?? [];
    const likeSql = like.length ? ` AND (${like.map(() => 'event LIKE ?').join(' OR ')})` : '';
    return (
      this.db
        .prepare(
          `SELECT agent_id, at, event, detail FROM agent_events
           WHERE agent_id IN (${marks})${opts.withoutOps ? ` AND event NOT LIKE 'op.%'` : ''}${likeSql} ORDER BY id DESC LIMIT ?`,
        )
        .all(...agentIds, ...like, limit) as any[]
    ).map((r) => ({
      agentId: r.agent_id,
      at: r.at,
      event: r.event,
      // Rows written before truncation kept JSON valid may still be torn —
      // one bad row must not take the whole timeline down with it.
      detail: r.detail ? safeParse(r.detail) : undefined,
    }));
  }

  /** One operation's own timeline lines (detail.op), oldest first: its steps, for the Activity row that opens. */
  eventsForOperation(agentId: string, opId: string, limit = 60): Array<{ at: string; event: string; detail?: Record<string, unknown> }> {
    return (
      this.db
        .prepare(
          `SELECT at, event, detail FROM agent_events
           WHERE agent_id = ? AND event LIKE 'op.%'
             AND (CASE WHEN json_valid(detail) THEN json_extract(detail, '$.op') END) = ? ORDER BY id LIMIT ?`,
        )
        .all(agentId, opId, limit) as any[]
    ).map((r) => ({ at: r.at, event: r.event, detail: r.detail ? safeParse(r.detail) : undefined }));
  }

  /** The agent's newest timeline line, if any. */
  lastEventFor(agentId: string): { at: string; event: string } | undefined {
    return this.db
      .prepare(`SELECT at, event FROM agent_events WHERE agent_id = ? ORDER BY id DESC LIMIT 1`)
      .get(agentId) as { at: string; event: string } | undefined;
  }

  deleteEventsFor(agentId: string): void {
    this.db.prepare(`DELETE FROM agent_events WHERE agent_id = ?`).run(agentId);
  }

  // ---- Operations (orchestrator/coordination/operations.ts) ----------------------------

  insertOperation(op: OperationRow): void {
    this.db
      .prepare(
        `INSERT INTO operations (id, agent_id, host_id, kind, requested_by, requested_at, params, step, step_at,
           status, outcome, recovery, boot_id, updated_at, finished_at)
         VALUES (@id, @agentId, @hostId, @kind, @requestedBy, @requestedAt, @params, @step, @stepAt,
           @status, @outcome, @recovery, @bootId, @updatedAt, @finishedAt)`,
      )
      .run({
        ...op,
        agentId: op.agentId ?? null, hostId: op.hostId ?? null, requestedBy: op.requestedBy ?? null,
        params: JSON.stringify(op.params ?? {}), step: op.step ?? null, stepAt: op.stepAt ?? null,
        outcome: op.outcome ?? null, recovery: op.recovery ? JSON.stringify(op.recovery) : null,
        finishedAt: op.finishedAt ?? null,
      });
    this.pruneOperations(op.agentId ?? null);
  }

  /** Change some columns of an operation; `updated_at` follows. */
  updateOperation(
    id: string,
    patch: Partial<Pick<OperationRow, 'step' | 'stepAt' | 'status' | 'outcome' | 'recovery' | 'params' | 'bootId' | 'finishedAt'>>,
  ): OperationRow | undefined {
    const cols: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => { cols.push(`${col} = ?`); vals.push(v); };
    if ('step' in patch) set('step', patch.step ?? null);
    if ('stepAt' in patch) set('step_at', patch.stepAt ?? null);
    if ('status' in patch) set('status', patch.status);
    if ('outcome' in patch) set('outcome', patch.outcome ?? null);
    if ('recovery' in patch) set('recovery', patch.recovery ? JSON.stringify(patch.recovery) : null);
    if ('params' in patch) set('params', JSON.stringify(patch.params ?? {}));
    if ('bootId' in patch) set('boot_id', patch.bootId);
    if ('finishedAt' in patch) set('finished_at', patch.finishedAt ?? null);
    set('updated_at', new Date().toISOString());
    this.db.prepare(`UPDATE operations SET ${cols.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getOperation(id);
  }

  getOperation(id: string): OperationRow | undefined {
    const r = this.db.prepare(`SELECT * FROM operations WHERE id = ?`).get(id);
    return r ? operationFromRow(r) : undefined;
  }

  /**
   * Newest first: one agent's, or those of these agents. `exceptKinds` are
   * left out before the limit, not after: Activity dropping its background
   * kinds from the newest 20 left none when 20 rebuilds were newer than a
   * move (HB-1012).
   */
  listOperations(agentIds: string[], limit = 50, opts: { exceptKinds?: readonly string[] } = {}): OperationRow[] {
    if (!agentIds.length) return [];
    const marks = agentIds.map(() => '?').join(',');
    const except = opts.exceptKinds ?? [];
    const notKind = except.length ? ` AND kind NOT IN (${except.map(() => '?').join(',')})` : '';
    return (
      this.db
        .prepare(`SELECT * FROM operations WHERE agent_id IN (${marks})${notKind} ORDER BY requested_at DESC, rowid DESC LIMIT ?`)
        .all(...agentIds, ...except, limit) as unknown[]
    ).map(operationFromRow);
  }

  /** Operations whose record says a start is owed after them (operations.ts oweStart), oldest first. */
  operationsOwingStart(): OperationRow[] {
    return (
      this.db.prepare(`SELECT * FROM operations WHERE json_valid(params) AND json_extract(params, '$.startOwed') IS NOT NULL ORDER BY requested_at, rowid`).all() as unknown[]
    ).map(operationFromRow);
  }

  /** Rows in these statuses, oldest first. */
  operationsWithStatus(statuses: OperationRow['status'][]): OperationRow[] {
    if (!statuses.length) return [];
    const marks = statuses.map(() => '?').join(',');
    return (
      this.db.prepare(`SELECT * FROM operations WHERE status IN (${marks}) ORDER BY requested_at, rowid`).all(...statuses) as unknown[]
    ).map(operationFromRow);
  }

  /**
   * The agent's operation that is not over (queued, running, interrupted or
   * held), if any: what keeps it from being started. A rebuild or a setup
   * running in this process, or a queued rebuild, is guarded in memory
   * (the rebuild queue, the busy flag). A queued provision or one a restart
   * cut off (interrupted) counts here (operations.ts, BACKGROUND_KINDS).
   */
  activeOperationFor(agentId: string): OperationRow | undefined {
    const r = this.db
      .prepare(`SELECT * FROM operations WHERE agent_id = ? AND (status IN ('interrupted', 'held')
          OR (status = 'queued' AND kind = 'provision') OR (status IN ('queued', 'running') AND kind NOT IN ('rebuild', 'provision')))
        ORDER BY requested_at DESC, rowid DESC LIMIT 1`)
      .get(agentId);
    return r ? operationFromRow(r) : undefined;
  }

  /** A machine's own operations (no agent: an image copy, a backup run), newest first. */
  listMachineOperations(hostIds: string[], limit = 50): OperationRow[] {
    if (!hostIds.length) return [];
    const marks = hostIds.map(() => '?').join(',');
    return (
      this.db
        .prepare(`SELECT * FROM operations WHERE agent_id IS NULL AND host_id IN (${marks}) ORDER BY requested_at DESC, rowid DESC LIMIT ?`)
        .all(...hostIds, limit) as unknown[]
    ).map(operationFromRow);
  }

  /**
   * Kept 90 days, and at least the last 50 per agent. Rows that are not over
   * are never pruned: they are what keeps the agent from being started.
   */
  pruneOperations(agentId: string | null, now = Date.now()): void {
    const cutoff = new Date(now - 90 * 86_400_000).toISOString();
    const over = `status NOT IN ('queued', 'running', 'interrupted', 'held')`;
    if (agentId === null) {
      this.db.prepare(`DELETE FROM operations WHERE agent_id IS NULL AND ${over} AND requested_at < ? AND id NOT IN (
        SELECT id FROM operations WHERE agent_id IS NULL ORDER BY requested_at DESC LIMIT 50)`).run(cutoff);
      return;
    }
    this.db.prepare(`DELETE FROM operations WHERE agent_id = ? AND ${over} AND requested_at < ? AND id NOT IN (
      SELECT id FROM operations WHERE agent_id = ? ORDER BY requested_at DESC LIMIT 50)`).run(agentId, cutoff, agentId);
  }

  // ---- Moves another Hatchabot announced (migrate.ts receiveMove) ---------

  /** The first moment of a restore that carried a move id; kept 90 days. A repeat keeps the first: false when the id was taken. */
  insertMoveReceipt(r: { id: string; ownerId: string; bootId: string }, now = Date.now()): boolean {
    const at = new Date(now).toISOString();
    this.db.prepare(`DELETE FROM move_receipts WHERE created_at < ?`).run(new Date(now - 90 * 86_400_000).toISOString());
    return this.db
      .prepare(`INSERT OR IGNORE INTO move_receipts (id, owner_id, op_id, outcome, boot_id, created_at, updated_at) VALUES (?, ?, NULL, NULL, ?, ?, ?)`)
      .run(r.id, r.ownerId, r.bootId, at, at).changes === 1;
  }

  updateMoveReceipt(id: string, patch: { opId?: string; outcome?: 'landed' | 'failed' }): void {
    if (patch.opId !== undefined) this.db.prepare(`UPDATE move_receipts SET op_id = ?, updated_at = ? WHERE id = ?`).run(patch.opId, new Date().toISOString(), id);
    if (patch.outcome !== undefined) this.db.prepare(`UPDATE move_receipts SET outcome = ?, updated_at = ? WHERE id = ?`).run(patch.outcome, new Date().toISOString(), id);
  }

  getMoveReceipt(id: string): { id: string; ownerId: string; opId: string | null; outcome: 'landed' | 'failed' | null; bootId: string } | undefined {
    const r = this.db.prepare(`SELECT * FROM move_receipts WHERE id = ?`).get(id) as
      | { id: string; owner_id: string; op_id: string | null; outcome: 'landed' | 'failed' | null; boot_id: string }
      | undefined;
    return r ? { id: r.id, ownerId: r.owner_id, opId: r.op_id, outcome: r.outcome, bootId: r.boot_id } : undefined;
  }

  // ---- Peers (other Hatchabot servers) ------------------------------------

  insertPeer(p: {
    id: string;
    ownerId: string;
    name: string;
    url: string;
    secretRef: string;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO peers (id, owner_id, name, url, secret_ref, created_at)
         VALUES (@id, @ownerId, @name, @url, @secretRef, @createdAt)`,
      )
      .run(p);
  }

  listPeers(ownerId: string): Array<{ id: string; name: string; url: string; secretRef: string }> {
    return (
      this.db
        .prepare(`SELECT id, name, url, secret_ref FROM peers WHERE owner_id = ? ORDER BY created_at`)
        .all(ownerId) as any[]
    ).map((r) => ({ id: r.id, name: r.name, url: r.url, secretRef: r.secret_ref }));
  }

  getPeer(ownerId: string, id: string):
    | { id: string; name: string; url: string; secretRef: string }
    | undefined {
    const r = this.db
      .prepare(`SELECT id, name, url, secret_ref FROM peers WHERE id = ? AND owner_id = ?`)
      .get(id, ownerId) as any;
    return r ? { id: r.id, name: r.name, url: r.url, secretRef: r.secret_ref } : undefined;
  }

  deletePeer(ownerId: string, id: string): boolean {
    return (
      this.db.prepare(`DELETE FROM peers WHERE id = ? AND owner_id = ?`).run(id, ownerId).changes === 1
    );
  }

  // ---- CLI tokens --------------------------------------------------------

  /** Returns the token exactly once; only its hash is persisted. */
  createCliToken(
    ownerId: string,
    label: string,
    ttlDays = 90,
    /** 'rehost': only what a peer server needs to move an agent here. */
    scope?: 'rehost',
  ): { id: string; token: string; expiresAt: string } {
    const raw = randomBytes(32).toString('base64url');
    const token = `hatchabot_${raw}`;
    const id = randomUUID();
    // Bounded lifetime: an eternal bearer token outlives a disabled account,
    // since a cliBearer request never re-consults the identity provider.
    const expiresAt = new Date(Date.now() + ttlDays * 86_400_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO cli_tokens (id, owner_id, token_hash, label, created_at, expires_at, scope)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        hashToken(token),
        label.trim().slice(0, 64) || 'CLI',
        new Date().toISOString(),
        expiresAt,
        scope ?? null,
      );
    return { id, token, expiresAt };
  }

  // ---- embed keys: one per agent, for the embedding service's door ----------
  /**
   * A new key for the agent (minted on every build). The old one stays valid
   * beside it until commitEmbedToken — through as many failed builds as it
   * takes (the previous hash is the last ACCEPTED key, never a failed build's;
   * two failed rebuilds in a row used to lock the running container out, 30th
   * audit): the container still running keeps its
   * recall through the build, and keeps it if the build fails (27th audit).
   */
  setEmbedToken(agentId: string, tokenHash: string, hostId: string | null = null): void {
    this.db
      .prepare(`INSERT INTO embed_tokens (agent_id, token_hash, created_at, prev_token_hash, host_id) VALUES (?, ?, ?, NULL, ?)
                ON CONFLICT(agent_id) DO UPDATE SET prev_token_hash = COALESCE(embed_tokens.prev_token_hash, embed_tokens.token_hash), token_hash = excluded.token_hash, created_at = excluded.created_at, host_id = excluded.host_id`)
      .run(agentId, tokenHash, new Date().toISOString(), hostId);
  }
  /** The machine the agent's key was last minted for: undefined when it has none, null for this machine before keys named one. */
  embedTokenHost(agentId: string): string | null | undefined {
    const r = this.db.prepare(`SELECT host_id AS hostId FROM embed_tokens WHERE agent_id = ?`).get(agentId) as { hostId: string | null } | undefined;
    return r ? r.hostId : undefined;
  }
  /** The agent's key row as it stands, for a move to put back if it rolls back. */
  embedTokenRow(agentId: string): { tokenHash: string; prevTokenHash: string | null; hostId: string | null; createdAt: string } | undefined {
    return this.db
      .prepare(`SELECT token_hash AS tokenHash, prev_token_hash AS prevTokenHash, host_id AS hostId, created_at AS createdAt FROM embed_tokens WHERE agent_id = ?`)
      .get(agentId) as { tokenHash: string; prevTokenHash: string | null; hostId: string | null; createdAt: string } | undefined;
  }
  /**
   * Put a key row back as embedTokenRow read it (none: no key). A move that
   * rolls back minted keys for the other machine; the container restarted on
   * the source still holds its old key, which only this makes valid again.
   */
  restoreEmbedToken(agentId: string, row: ReturnType<Store['embedTokenRow']>): void {
    if (!row) { this.deleteEmbedToken(agentId); return; }
    this.db
      .prepare(`INSERT INTO embed_tokens (agent_id, token_hash, created_at, prev_token_hash, host_id) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(agent_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, prev_token_hash = excluded.prev_token_hash, host_id = excluded.host_id`)
      .run(agentId, row.tokenHash, row.createdAt, row.prevTokenHash, row.hostId);
  }
  /** The build was accepted: only the new key from here. */
  commitEmbedToken(agentId: string): void {
    this.db.prepare(`UPDATE embed_tokens SET prev_token_hash = NULL WHERE agent_id = ?`).run(agentId);
  }
  onEmbedKeyRetired?: (hostId: string | null) => void;
  readonly embedKeyListeners = new Set<(hostId: string | null) => void>();
  deleteEmbedToken(agentId: string): void {
    this.db.prepare(`DELETE FROM embed_tokens WHERE agent_id = ?`).run(agentId);
  }
  /** Every valid key (a build's previous one included) with its agent's state, for the door's file. */
  listEmbedTokens(): Array<{ agentId: string; tokenHash: string; state: string; hostId: string | null }> {
    const rows = this.db
      .prepare(`SELECT e.agent_id AS agentId, e.token_hash AS tokenHash, e.prev_token_hash AS prev, a.state AS state, e.host_id AS hostId
                FROM embed_tokens e JOIN agents a ON a.id = e.agent_id`)
      .all() as Array<{ agentId: string; tokenHash: string; prev: string | null; state: string; hostId: string | null }>;
    return rows.flatMap((r) => [{ agentId: r.agentId, tokenHash: r.tokenHash, state: r.state, hostId: r.hostId },
      ...(r.prev ? [{ agentId: r.agentId, tokenHash: r.prev, state: r.state, hostId: r.hostId }] : [])]);
  }

  /** A token's scope (see createCliToken), or undefined for a full token. */
  cliTokenScope(token: string): string | undefined {
    const row = this.db.prepare(`SELECT scope FROM cli_tokens WHERE token_hash = ?`).get(hashToken(token)) as { scope: string | null } | undefined;
    return row?.scope ?? undefined;
  }

  ownerForCliToken(token: string): string | undefined {
    const row = this.db
      .prepare(
        // agent_id IS NULL: an agent-scoped A2A call token must NOT authenticate
        // as a full owner bearer — it only works on the A2A /message endpoint.
        `SELECT id, owner_id FROM cli_tokens
         WHERE token_hash = ? AND agent_id IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(hashToken(token), new Date().toISOString()) as
      | { id: string; owner_id: string }
      | undefined;
    if (!row) return undefined;
    this.db
      .prepare(`UPDATE cli_tokens SET last_used_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), row.id);
    return row.owner_id;
  }

  listCliTokens(
    ownerId: string,
  ): Array<{ id: string; label: string; createdAt: string; lastUsedAt?: string; expiresAt?: string; scope?: string }> {
    return (
      this.db
        // agent_id IS NULL: the agent-scoped A2A call tokens are infrastructure,
        // not user CLI tokens — listing/revoking them here bricked consults.
        .prepare(`SELECT id, label, created_at, last_used_at, expires_at, scope FROM cli_tokens WHERE owner_id = ? AND agent_id IS NULL ORDER BY created_at DESC`)
        .all(ownerId) as any[]
    ).map((r) => ({
      id: r.id,
      label: r.label,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at ?? undefined,
      expiresAt: r.expires_at ?? undefined,
      scope: r.scope ?? undefined,
    }));
  }

  revokePersonalCliTokens(...args: Parameters<AccountStore['revokePersonalCliTokens']>) {
    return this.accounts.revokePersonalCliTokens(...args);
  }

  revokeCliToken(ownerId: string, id: string): boolean {
    return (
      this.db.prepare(`DELETE FROM cli_tokens WHERE id = ? AND owner_id = ? AND agent_id IS NULL`).run(id, ownerId).changes === 1
    );
  }

  /** Record that an agent's chat was reset (and how much went with it). */
  setContextReset(agentId: string, r: { resetAt: string; lostMessages: number }): void {
    this.db
      .prepare(
        `INSERT INTO agent_context_reset (agent_id, reset_at, lost_messages, found_at, dismissed_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(agent_id) DO UPDATE SET reset_at = excluded.reset_at,
           lost_messages = excluded.lost_messages, found_at = excluded.found_at,
           -- A NEWER reset is news again, even if the last one was dismissed.
           dismissed_at = CASE WHEN excluded.reset_at > agent_context_reset.reset_at THEN NULL ELSE agent_context_reset.dismissed_at END`,
      )
      .run(agentId, r.resetAt, r.lostMessages, new Date().toISOString());
  }

  /** The unresolved reset for this agent, if any. */
  getContextReset(agentId: string): { resetAt: string; lostMessages: number; foundAt: string } | undefined {
    const row = this.db
      .prepare(`SELECT reset_at, lost_messages, found_at FROM agent_context_reset WHERE agent_id = ? AND dismissed_at IS NULL`)
      .get(agentId) as { reset_at: string; lost_messages: number; found_at: string } | undefined;
    return row ? { resetAt: row.reset_at, lostMessages: row.lost_messages, foundAt: row.found_at } : undefined;
  }

  /** The owner has recovered or dismissed it. */
  clearContextReset(agentId: string): void {
    this.db.prepare(`UPDATE agent_context_reset SET dismissed_at = ? WHERE agent_id = ?`).run(new Date().toISOString(), agentId);
  }

  // ---- Snapshots ---------------------------------------------------------

  insertSnapshot(s: {
    id: string;
    agentId: string;
    label: string;
    reason: string;
    files: Record<string, string>;
    createdAt: string;
    /** The setup-values layer then; null = it had none, undefined = not recorded. */
    params?: SnapshotParams | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (id, agent_id, label, reason, files, created_at, params)
         VALUES (@id, @agentId, @label, @reason, @files, @createdAt, @params)`,
      )
      .run({ ...s, files: JSON.stringify(s.files), params: s.params === undefined ? null : JSON.stringify(s.params) });
  }

  listSnapshots(agentId: string): Array<{
    id: string;
    label: string;
    reason: string;
    createdAt: string;
    bytes: number;
    files: string[];
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, label, reason, files, created_at FROM snapshots
         WHERE agent_id = ? ORDER BY created_at DESC`,
      )
      .all(agentId) as any[];
    return rows.map((r) => {
      const files = safeJson<Record<string, string>>(r.files, {});
      return {
        id: r.id,
        label: r.label,
        reason: r.reason,
        createdAt: r.created_at,
        bytes: Object.values(files).reduce((n, v) => n + v.length, 0),
        files: Object.keys(files),
      };
    });
  }

  /** The newest snapshot of any kind, files included (the dedupe in captureSnapshot). */
  latestSnapshot(agentId: string): StoredSnapshot | undefined {
    const r = this.db
      .prepare(`SELECT id FROM snapshots WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(agentId) as { id: string } | undefined;
    return r ? this.getSnapshot(agentId, r.id) : undefined;
  }

  getSnapshot(agentId: string, id: string): StoredSnapshot | undefined {
    const r = this.db
      .prepare(`SELECT * FROM snapshots WHERE id = ? AND agent_id = ?`)
      .get(id, agentId) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      label: r.label,
      reason: r.reason,
      createdAt: r.created_at,
      files: safeJson(r.files, {}),
      ...(r.params != null ? { params: safeJson<SnapshotParams | null>(r.params, null) } : {}),
    };
  }

  deleteSnapshot(agentId: string, id: string): boolean {
    return (
      this.db.prepare(`DELETE FROM snapshots WHERE id = ? AND agent_id = ?`).run(id, agentId)
        .changes === 1
    );
  }

  /** Keep the newest `keep` automatic snapshots; named ones are never pruned. */
  /** `spare`: ids an operation still needs (a restore's target), never pruned. */
  pruneAutoSnapshots(agentId: string, keep: number, spare: string[] = []): number {
    const marks = spare.map(() => '?').join(',');
    return this.db
      .prepare(
        `DELETE FROM snapshots WHERE agent_id = ? AND reason != 'manual' AND id NOT IN (
           SELECT id FROM snapshots WHERE agent_id = ? AND reason != 'manual'
           ORDER BY created_at DESC LIMIT ?
         )${spare.length ? ` AND id NOT IN (${marks})` : ''}`,
      )
      .run(agentId, agentId, keep, ...spare).changes;
  }

  deleteSnapshotsFor(agentId: string): void {
    this.db.prepare(`DELETE FROM snapshots WHERE agent_id = ?`).run(agentId);
  }

  // ---- Invites -----------------------------------------------------------

  insertInvite(...args: Parameters<MemberStore['insertInvite']>) {
    return this.members.insertInvite(...args);
  }

  getInviteByCode(...args: Parameters<MemberStore['getInviteByCode']>) {
    return this.members.getInviteByCode(...args);
  }

  markInviteRedeemed(...args: Parameters<MemberStore['markInviteRedeemed']>) {
    return this.members.markInviteRedeemed(...args);
  }

  inviteIdsRedeemedBy(...args: Parameters<MemberStore['inviteIdsRedeemedBy']>) {
    return this.members.inviteIdsRedeemedBy(...args);
  }

  /** Burn every outstanding invite for an agent (used on delete). */
  /** `by` records WHY the link died — delete and archive both kill invites,
   *  and "agent-deleted" on an agent that is merely archived reads as a lie. */
  expireInvitesFor(agentId: string, by = 'agent-deleted'): void {
    this.db
      .prepare(
        `UPDATE invites SET redeemed_at = ?, redeemed_by = ?
         WHERE agent_id = ? AND redeemed_at IS NULL`,
      )
      .run(new Date().toISOString(), by, agentId);
  }

  listMemberships(agentId: string): Array<{
    userId: string;
    role: string;
    displayName?: string;
    channelUserId?: string;
    status: string;
    joinedAt?: string;
    webChat: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT user_id, role, display_name, channel_user_id, status, joined_at, web_chat
         FROM memberships WHERE agent_id = ? ORDER BY joined_at`,
      )
      .all(agentId) as any[];
    return rows.map((r) => ({
      userId: r.user_id,
      role: r.role,
      displayName: r.display_name ?? undefined,
      joinedAt: r.joined_at ?? undefined,
      channelUserId: r.channel_user_id ?? undefined,
      status: r.status,
      webChat: r.web_chat === 1,
    }));
  }

  getMembership(agentId: string, userId: string):
    | { userId: string; role: string; channelUserId?: string; status: string; displayName?: string; webChat: boolean }
    | undefined {
    const r = this.db
      .prepare(
        `SELECT user_id, role, channel_user_id, status, display_name, web_chat FROM memberships
         WHERE agent_id = ? AND user_id = ?`,
      )
      .get(agentId, userId) as any;
    if (!r) return undefined;
    return {
      userId: r.user_id,
      role: r.role,
      channelUserId: r.channel_user_id ?? undefined,
      status: r.status,
      displayName: r.display_name ?? undefined,
      webChat: r.web_chat === 1,
    };
  }

  /**
   * May this person chat with the agent from the web app? Its owner, or an
   * ACTIVE member the owner gave web chat. Removal (status 'revoked') ends it
   * without touching the flag (2026-09-29).
   */
  webChatAllowed(agentId: string, userId: string): boolean {
    const agent = this.getAgent(agentId);
    if (!agent || agent.state === 'DELETED') return false;
    if (agent.ownerId === userId) return true;
    const m = this.getMembership(agentId, userId);
    return !!m && m.status === 'active' && m.webChat;
  }

  /**
   * A CHAT-ONLY GUEST (docs/public-access.md): someone whose whole standing
   * here is "may chat with somebody else's agent from the web app".
   * All of:
   *   1. an active member, with web chat on, of at least one agent that is
   *      not deleted, is not the management agent and belongs to someone else;
   *   2. owns no agent (in any state but DELETED), so has no console of
   *      their own: an owner's console is a shell in the agent's container;
   *   3. owns no AI source and no host or runner.
   * Owner rights over the machine are judged by the caller (adminAccounts):
   * someone with them is never a guest. Read fresh on every request: the
   * moment any line stops being true, so does this.
   */
  /** Lines 2 and 3 of the chat-only guest: no agent, AI source, host or runner of their own. */
  ownsNothing(userId: string): boolean {
    const one = (sql: string, ...args: unknown[]): boolean => !!this.db.prepare(sql).get(...args);
    if (one(`SELECT 1 FROM agents WHERE owner_id = ? AND state != 'DELETED' LIMIT 1`, userId)) return false;
    if (one(`SELECT 1 FROM ai_profiles WHERE owner_id = ? LIMIT 1`, userId)) return false;
    if (one(`SELECT 1 FROM hosts WHERE owner_id = ? LIMIT 1`, userId)) return false;
    return true;
  }

  /**
   * A local account nobody has ever used: no sign-in since it was made (each
   * signed-in request moves accounts.last_seen), and nothing hangs off it. What
   * a crash half way through turning on family accounts leaves (HB-0423).
   */
  localAccountNeverUsed(id: string): boolean {
    const a = this.localAccount(id);
    if (!a || !this.ownsNothing(id)) return false;
    const seen = this.db.prepare(`SELECT last_seen FROM accounts WHERE owner_id = ?`).get(id) as { last_seen: string | null } | undefined;
    if (seen?.last_seen && Date.parse(seen.last_seen) - Date.parse(a.createdAt) > 10_000) return false;
    if (this.db.prepare(`SELECT 1 FROM memberships WHERE user_id = ? LIMIT 1`).get(id)) return false;
    for (const table of ['cli_tokens', 'second_factors', 'known_devices'] as const) if (this.db.prepare(`SELECT 1 FROM ${table} WHERE owner_id = ? LIMIT 1`).get(id)) return false;
    return true;
  }
  isChatOnlyGuest(userId: string): boolean {
    const one = (sql: string, ...args: unknown[]): boolean => !!this.db.prepare(sql).get(...args);
    if (!this.ownsNothing(userId)) return false;
    return one(
      `SELECT 1 FROM memberships m JOIN agents a ON a.id = m.agent_id
        WHERE m.user_id = ? AND m.status = 'active' AND m.web_chat = 1
          AND a.state != 'DELETED' AND a.owner_id != ? AND COALESCE(a.ops, 0) = 0 LIMIT 1`, userId, userId);
  }

  setMembershipWebChat(...args: Parameters<MemberStore['setMembershipWebChat']>) {
    return this.members.setMembershipWebChat(...args);
  }

  /**
   * DELETED rows are kept as history but still hold UNIQUE(owner_id, slug).
   * Rename theirs out of the way so a new agent (e.g. an import of the same
   * agent after a delete) can take the slug back.
   */
  releaseDeletedSlug(ownerId: string, slug: string): void {
    // Also how the first account's adoption makes way (#settleOwnerClashes).
    this.db
      .prepare(
        `UPDATE agents SET slug = slug || '-deleted-' || substr(id, 1, 8)
         WHERE owner_id = ? AND slug = ? AND state = 'DELETED'`,
      )
      .run(ownerId, slug);
  }

  setAgentName(id: string, name: string): void {
    this.db
      .prepare(`UPDATE agents SET name = ?, updated_at = ? WHERE id = ?`)
      .run(name, new Date().toISOString(), id);
  }

  /** The one-line description shown on the agent's card (its stored persona
   *  summary). Cosmetic — does not touch the running SOUL.md. */
  setAgentPersona(id: string, persona: string): void {
    this.db
      .prepare(`UPDATE agents SET persona = ?, updated_at = ? WHERE id = ?`)
      .run(persona, new Date().toISOString(), id);
  }

  /**
   * Record what the runtime was last actually configured with. The agent row
   * carries the *desired* profile; this is the *applied* one, and the gap
   * between them is what "Rebuild to apply" means.
   */
  /**
   * Record that this agent now lives on another server. Starting it again
   * would put two runtimes on one bot token — so this is a tombstone that
   * lifecycle routes refuse to act on until it is explicitly cleared.
   */
  /** Host folders this agent may read. Applied on its next rebuild. */
  setAgentSharedPaths(id: string, paths: string[]): void {
    this.db
      .prepare(`UPDATE agents SET shared_paths = ?, updated_at = ? WHERE id = ?`)
      .run(paths.length ? JSON.stringify(paths) : null, new Date().toISOString(), id);
  }

  // ---- data sources (richer than the legacy shared_paths folders) ----

  listDataSources(agentId: string): DataSource[] {
    return (
      this.db
        .prepare(`SELECT * FROM data_sources WHERE agent_id = ? ORDER BY created_at`)
        .all(agentId) as any[]
    ).map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      kind: r.kind,
      access: r.access,
      mountName: r.mount_name,
      hostPath: r.host_path ?? undefined,
      mountAtHostPath: !!r.mount_at_host_path,
      setupBinding: r.setup_binding == null ? undefined : !!r.setup_binding,
      repoUrl: r.repo_url ?? undefined,
      secretRef: r.secret_ref ?? undefined,
      pubKey: r.pub_key ?? undefined,
      syncError: r.sync_error ?? undefined,
      syncedAt: r.synced_at ?? undefined,
      createdAt: r.created_at,
    }));
  }

  getDataSource(agentId: string, id: string): DataSource | undefined {
    return this.listDataSources(agentId).find((d) => d.id === id);
  }

  insertDataSource(d: DataSource): void {
    this.db
      .prepare(
        `INSERT INTO data_sources (id, agent_id, kind, access, mount_name, host_path, mount_at_host_path, setup_binding, repo_url, secret_ref, pub_key, created_at)
         VALUES (@id, @agentId, @kind, @access, @mountName, @hostPath, @mountAtHostPath, @setupBinding, @repoUrl, @secretRef, @pubKey, @createdAt)`,
      )
      .run({
        hostPath: null,
        repoUrl: null,
        secretRef: null,
        pubKey: null,
        ...d,
        mountAtHostPath: d.mountAtHostPath ? 1 : 0,
        setupBinding: d.setupBinding ? 1 : 0,
      });
  }

  /** Record the outcome of a git clone/refresh. `error` undefined = success,
   *  which also clears any previous failure. */
  setDataSourceSync(agentId: string, id: string, error?: string): void {
    this.db
      .prepare(`UPDATE data_sources SET sync_error = ?, synced_at = ? WHERE agent_id = ? AND id = ?`)
      .run(error ?? null, new Date().toISOString(), agentId, id);
  }

  /** Flip a source between read-only and writable. Applies on the next rebuild
   *  (a folder's bind mount is fixed for the life of the container). */
  setDataSourceAccess(agentId: string, id: string, access: 'ro' | 'rw'): boolean {
    return (
      this.db
        .prepare(`UPDATE data_sources SET access = ? WHERE agent_id = ? AND id = ?`)
        .run(access, agentId, id).changes > 0
    );
  }

  /** Record what removing a repo source must still scrub, BEFORE its row goes. */
  addDataSourceRemoval(r: { id: string; agentId: string; mountName?: string | null; secretRef?: string | null; repoUrl?: string | null }): void {
    if (!r.mountName && !r.secretRef) return;
    this.db
      .prepare(`INSERT OR REPLACE INTO data_source_removals (id, agent_id, mount_name, secret_ref, repo_url, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.agentId, r.mountName ?? null, r.secretRef ?? null, r.repoUrl ?? null, new Date().toISOString());
  }

  dataSourceRemovals(agentId: string): Array<{ id: string; mountName: string | null; secretRef: string | null; repoUrl: string | null; since: string }> {
    return (this.db.prepare(`SELECT * FROM data_source_removals WHERE agent_id = ? ORDER BY created_at`).all(agentId) as any[])
      .map((r) => ({ id: r.id, mountName: r.mount_name ?? null, secretRef: r.secret_ref ?? null, repoUrl: r.repo_url ?? null, since: r.created_at }));
  }

  /** One half confirmed gone; the record goes when both are. */
  settleDataSourceRemoval(id: string, done: { volume?: boolean; secret?: boolean }): void {
    if (done.volume) this.db.prepare(`UPDATE data_source_removals SET mount_name = NULL WHERE id = ?`).run(id);
    if (done.secret) this.db.prepare(`UPDATE data_source_removals SET secret_ref = NULL WHERE id = ?`).run(id);
    this.db.prepare(`DELETE FROM data_source_removals WHERE id = ? AND mount_name IS NULL AND secret_ref IS NULL`).run(id);
  }

  deleteDataSource(agentId: string, id: string): boolean {
    return (
      this.db.prepare(`DELETE FROM data_sources WHERE agent_id = ? AND id = ?`).run(agentId, id)
        .changes > 0
    );
  }

  // ---- Per-agent environment variables (values live in the SecretStore) ---

  listAgentEnv(agentId: string): AgentEnvVar[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_env WHERE agent_id = ? ORDER BY name`)
        .all(agentId) as any[]
    ).map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      name: r.name,
      secretRef: r.secret_ref,
      createdAt: r.created_at,
    }));
  }

  getAgentEnv(agentId: string, id: string): AgentEnvVar | undefined {
    return this.listAgentEnv(agentId).find((e) => e.id === id);
  }

  insertAgentEnv(e: AgentEnvVar): void {
    this.db
      .prepare(
        `INSERT INTO agent_env (id, agent_id, name, secret_ref, created_at)
         VALUES (@id, @agentId, @name, @secretRef, @createdAt)`,
      )
      .run(e);
  }

  deleteAgentEnv(agentId: string, id: string): boolean {
    return (
      this.db.prepare(`DELETE FROM agent_env WHERE agent_id = ? AND id = ?`).run(agentId, id)
        .changes > 0
    );
  }

  // ---- a child's proposals to its master (memory/proposals.ts) -------------
  insertProposal(...args: Parameters<MemoryProposalStore['insertProposal']>) {
    return this.memoryProposals.insertProposal(...args);
  }
  listProposals(...args: Parameters<MemoryProposalStore['listProposals']>) {
    return this.memoryProposals.listProposals(...args);
  }
  resolveProposal(...args: Parameters<MemoryProposalStore['resolveProposal']>) {
    return this.memoryProposals.resolveProposal(...args);
  }
  finishProposalMerge(...args: Parameters<MemoryProposalStore['finishProposalMerge']>) {
    return this.memoryProposals.finishProposalMerge(...args);
  }
  reopenProposal(...args: Parameters<MemoryProposalStore['reopenProposal']>) {
    return this.memoryProposals.reopenProposal(...args);
  }
  reopenInterruptedMerges(...args: Parameters<MemoryProposalStore['reopenInterruptedMerges']>) {
    return this.memoryProposals.reopenInterruptedMerges(...args);
  }

  // Existing callers enter through Store. UsageStore owns these operations and their signatures.
  upsertUsageSnapshot(...args: Parameters<UsageStore['upsertUsageSnapshot']>) {
    return this.usage.upsertUsageSnapshot(...args);
  }
  addUsageSnapshotIfMissing(...args: Parameters<UsageStore['addUsageSnapshotIfMissing']>) {
    return this.usage.addUsageSnapshotIfMissing(...args);
  }
  setUsageUsed(...args: Parameters<UsageStore['setUsageUsed']>) {
    return this.usage.setUsageUsed(...args);
  }
  setUsageCost(...args: Parameters<UsageStore['setUsageCost']>) {
    return this.usage.setUsageCost(...args);
  }
  listUsageSnapshots(...args: Parameters<UsageStore['listUsageSnapshots']>) {
    return this.usage.listUsageSnapshots(...args);
  }

  usageCursor(...args: Parameters<UsageStore['usageCursor']>) {
    return this.usage.usageCursor(...args);
  }
  lastOkOn(...args: Parameters<UsageStore['lastOkOn']>) {
    return this.usage.lastOkOn(...args);
  }
  setUsageCursor(...args: Parameters<UsageStore['setUsageCursor']>) {
    return this.usage.setUsageCursor(...args);
  }
  setModelCallOk(...args: Parameters<UsageStore['setModelCallOk']>) {
    return this.usage.setModelCallOk(...args);
  }
  callsThrough(...args: Parameters<UsageStore['callsThrough']>) {
    return this.usage.callsThrough(...args);
  }
  noteUsageOk(...args: Parameters<UsageStore['noteUsageOk']>) {
    return this.usage.noteUsageOk(...args);
  }
  addModelCallHours(...args: Parameters<UsageStore['addModelCallHours']>) {
    return this.usage.addModelCallHours(...args);
  }
  addModelCallSlots(...args: Parameters<UsageStore['addModelCallSlots']>) {
    return this.usage.addModelCallSlots(...args);
  }
  modelCallSlotsFor(...args: Parameters<UsageStore['modelCallSlotsFor']>) {
    return this.usage.modelCallSlotsFor(...args);
  }
  modelCallSlotsForAgents(...args: Parameters<UsageStore['modelCallSlotsForAgents']>) {
    return this.usage.modelCallSlotsForAgents(...args);
  }
  modelCallHoursForAgents(...args: Parameters<UsageStore['modelCallHoursForAgents']>) {
    return this.usage.modelCallHoursForAgents(...args);
  }
  modelCallHoursFor(...args: Parameters<UsageStore['modelCallHoursFor']>) {
    return this.usage.modelCallHoursFor(...args);
  }
  limitHitsForAgent(...args: Parameters<UsageStore['limitHitsForAgent']>) {
    return this.usage.limitHitsForAgent(...args);
  }
  failedSlotsForAgent(...args: Parameters<UsageStore['failedSlotsForAgent']>) {
    return this.usage.failedSlotsForAgent(...args);
  }
  addLimitHit(...args: Parameters<UsageStore['addLimitHit']>) {
    return this.usage.addLimitHit(...args);
  }
  limitHitsFor(...args: Parameters<UsageStore['limitHitsFor']>) {
    return this.usage.limitHitsFor(...args);
  }

  addTokenSample(...args: Parameters<UsageStore['addTokenSample']>) {
    return this.usage.addTokenSample(...args);
  }
  firstTokenSample(...args: Parameters<UsageStore['firstTokenSample']>) {
    return this.usage.firstTokenSample(...args);
  }
  firstTokenSampleAt(...args: Parameters<UsageStore['firstTokenSampleAt']>) {
    return this.usage.firstTokenSampleAt(...args);
  }
  latestTokenTotalBefore(...args: Parameters<UsageStore['latestTokenTotalBefore']>) {
    return this.usage.latestTokenTotalBefore(...args);
  }
  latestTokenTotal(...args: Parameters<UsageStore['latestTokenTotal']>) {
    return this.usage.latestTokenTotal(...args);
  }
  tokenDeltas(...args: Parameters<UsageStore['tokenDeltas']>) {
    return this.usage.tokenDeltas(...args);
  }
  tokenIncreasesByAgent(...args: Parameters<UsageStore['tokenIncreasesByAgent']>) {
    return this.usage.tokenIncreasesByAgent(...args);
  }
  tokenIncreases(...args: Parameters<UsageStore['tokenIncreases']>) {
    return this.usage.tokenIncreases(...args);
  }
  setAgentTokenRate(...args: Parameters<UsageStore['setAgentTokenRate']>) {
    return this.usage.setAgentTokenRate(...args);
  }
  agentTokenRate(...args: Parameters<UsageStore['agentTokenRate']>) {
    return this.usage.agentTokenRate(...args);
  }
  pruneSourceUsage(...args: Parameters<UsageStore['pruneSourceUsage']>) {
    return this.usage.pruneSourceUsage(...args);
  }

  setCostDays(...args: Parameters<UsageStore['setCostDays']>) {
    return this.usage.setCostDays(...args);
  }
  unpricedBetween(...args: Parameters<UsageStore['unpricedBetween']>) {
    return this.usage.unpricedBetween(...args);
  }
  costBetween(...args: Parameters<UsageStore['costBetween']>) {
    return this.usage.costBetween(...args);
  }
  pruneCostDays(...args: Parameters<UsageStore['pruneCostDays']>) {
    return this.usage.pruneCostDays(...args);
  }
  addPracticeUsage(...args: Parameters<UsageStore['addPracticeUsage']>) {
    return this.usage.addPracticeUsage(...args);
  }
  practiceUsageFor(...args: Parameters<UsageStore['practiceUsageFor']>) {
    return this.usage.practiceUsageFor(...args);
  }

  openTokenIncident(...args: Parameters<UsageStore['openTokenIncident']>) {
    return this.usage.openTokenIncident(...args);
  }
  updateTokenIncident(...args: Parameters<UsageStore['updateTokenIncident']>) {
    return this.usage.updateTokenIncident(...args);
  }
  clearTokenIncident(...args: Parameters<UsageStore['clearTokenIncident']>) {
    return this.usage.clearTokenIncident(...args);
  }
  reopenTokenIncident(...args: Parameters<UsageStore['reopenTokenIncident']>) {
    return this.usage.reopenTokenIncident(...args);
  }
  markTokenIncidentTold(...args: Parameters<UsageStore['markTokenIncidentTold']>) {
    return this.usage.markTokenIncidentTold(...args);
  }
  listTokenIncidents(...args: Parameters<UsageStore['listTokenIncidents']>) {
    return this.usage.listTokenIncidents(...args);
  }
  getTokenIncident(...args: Parameters<UsageStore['getTokenIncident']>) {
    return this.usage.getTokenIncident(...args);
  }
  tokenIncidentsToldSince(...args: Parameters<UsageStore['tokenIncidentsToldSince']>) {
    return this.usage.tokenIncidentsToldSince(...args);
  }
  pruneTokenIncidents(...args: Parameters<UsageStore['pruneTokenIncidents']>) {
    return this.usage.pruneTokenIncidents(...args);
  }
  addUsageAlert(...args: Parameters<UsageStore['addUsageAlert']>) {
    return this.usage.addUsageAlert(...args);
  }
  markUsageAlertTold(...args: Parameters<UsageStore['markUsageAlertTold']>) {
    return this.usage.markUsageAlertTold(...args);
  }
  usageAlertsSince(...args: Parameters<UsageStore['usageAlertsSince']>) {
    return this.usage.usageAlertsSince(...args);
  }
  dismissUsageAlerts(...args: Parameters<UsageStore['dismissUsageAlerts']>) {
    return this.usage.dismissUsageAlerts(...args);
  }

  setModelProfile(agentId: string, profile: unknown, at: string): void {
    this.db.prepare(`INSERT INTO agent_model_profiles (agent_id, profile, at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET profile = excluded.profile, at = excluded.at`).run(agentId, JSON.stringify(profile), at);
  }
  /** The last stored 30-day profile per agent, with when it was read. */
  modelProfiles(agentIds: string[]): Map<string, { profile: unknown; at: string }> {
    const out = new Map<string, { profile: unknown; at: string }>();
    if (!agentIds.length) return out;
    const rows = this.db.prepare(`SELECT agent_id, profile, at FROM agent_model_profiles WHERE agent_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(agentIds)) as Array<{ agent_id: string; profile: string; at: string }>;
    for (const r of rows) { try { out.set(r.agent_id, { profile: JSON.parse(r.profile), at: r.at }); } catch { /* a bad row reads as none */ } }
    return out;
  }
  // ---- the model-change ledger (modelLedger.ts) ---------------------------
  addModelChange(...args: Parameters<ModelLedgerStore['addModelChange']>) {
    return this.modelLedger.addModelChange(...args);
  }
  listModelChanges(...args: Parameters<ModelLedgerStore['listModelChanges']>) {
    return this.modelLedger.listModelChanges(...args);
  }
  getModelChange(...args: Parameters<ModelLedgerStore['getModelChange']>) {
    return this.modelLedger.getModelChange(...args);
  }
  nextModelChange(...args: Parameters<ModelLedgerStore['nextModelChange']>) {
    return this.modelLedger.nextModelChange(...args);
  }
  modelChangeForProposal(...args: Parameters<ModelLedgerStore['modelChangeForProposal']>) {
    return this.modelLedger.modelChangeForProposal(...args);
  }
  setModelChangeOutcome(...args: Parameters<ModelLedgerStore['setModelChangeOutcome']>) {
    return this.modelLedger.setModelChangeOutcome(...args);
  }
  setModelChangeBefore(...args: Parameters<ModelLedgerStore['setModelChangeBefore']>) {
    return this.modelLedger.setModelChangeBefore(...args);
  }
  claimModelChangeGuard(...args: Parameters<ModelLedgerStore['claimModelChangeGuard']>) {
    return this.modelLedger.claimModelChangeGuard(...args);
  }
  pruneModelChanges(...args: Parameters<ModelLedgerStore['pruneModelChanges']>) {
    return this.modelLedger.pruneModelChanges(...args);
  }
  /**
   * The guard's card for this change filed again (File it again, HB-1053): the ledger names the new card. True when it moved.
   * The management cards' (orchestrator/ops/mgmtCards.ts), so it stays here while the rest of the ledger is ModelLedgerStore's.
   */
  moveModelChangeGuard(id: string, from: string, to: string): boolean {
    return this.db.prepare(`UPDATE model_changes SET guard_proposal_id = ? WHERE id = ? AND guard_proposal_id = ?`).run(to, id, from).changes === 1;
  }
  /** Confirmed set_model cards, for the start-up backfill (a week is all the table keeps); the cards' table, so not ModelLedgerStore's. */
  confirmedModelProposals(): Array<{ id: string; ownerId: string; record: unknown; outcome?: string; resolvedAtMs?: number }> {
    const rows = this.db.prepare(`SELECT id, owner_id, record, outcome, resolved_at_ms FROM mgmt_proposals WHERE status = 'confirmed' ORDER BY resolved_at_ms`)
      .all() as Array<{ id: string; owner_id: string; record: string; outcome: string | null; resolved_at_ms: number | null }>;
    return rows.flatMap((r) => {
      const record = safeJson<{ tool?: string } | undefined>(r.record, undefined);
      return record?.tool === 'set_model' ? [{ id: r.id, ownerId: r.owner_id, record, outcome: r.outcome ?? undefined, resolvedAtMs: r.resolved_at_ms ?? undefined }] : [];
    });
  }

  /** `afterCopy`: recorded after the copy its volume was last replaced by, and not looked for since (matchManagedCronsToCopy). */
  managedCron(agentId: string, name: string): { jobId?: string; at: string; messageHash?: string; afterCopy?: true } | undefined {
    const r = this.db.prepare(`SELECT job_id, at, message_hash, after_copy FROM managed_crons WHERE agent_id = ? AND name = ?`).get(agentId, name) as { job_id: string | null; at: string; message_hash: string | null; after_copy: number } | undefined;
    return r ? { jobId: r.job_id ?? undefined, at: r.at, ...(r.message_hash ? { messageHash: r.message_hash } : {}), ...(r.after_copy ? { afterCopy: true as const } : {}) } : undefined;
  }
  setManagedCron(agentId: string, name: string, jobId: string | undefined, at: string, messageHash?: string): void {
    this.db.prepare(`INSERT INTO managed_crons (agent_id, name, job_id, at, message_hash, after_copy) VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT(agent_id, name) DO UPDATE SET job_id = excluded.job_id, at = excluded.at, message_hash = excluded.message_hash, after_copy = 0`).run(agentId, name, jobId ?? null, at, messageHash ?? null);
  }
  /**
   * Its volume was replaced by a copy made at `copiedAt` (ms): its tasks are
   * the copy's now. One recorded after the copy was made may not be in it,
   * so its record is marked (after_copy) and the next build looks for the
   * task by its id, then by its name, and makes it again only when neither
   * is there (modelReview.ts syncModelReviewCron). Its record was dropped
   * before, and one recorded after the copy that the copy held all the same
   * (recorded when a build found it by its name), renamed by hand since,
   * got a second one (HB-1317). One recorded before keeps its record, so
   * one the owner deleted by hand before the copy stays deleted, but not
   * its wording mark: the copy's may be older, and the next build writes it
   * again. Before HB-1123 the records stayed as they were and the next
   * build kept a task the restore had taken away, or its old wording, for
   * good.
   */
  matchManagedCronsToCopy(agentId: string, copiedAt: number): { unsure: string[]; rewritten: string[] } {
    const rows = this.db.prepare(`SELECT name, at FROM managed_crons WHERE agent_id = ?`).all(agentId) as Array<{ name: string; at: string }>;
    const after = (at: string) => { const t = Date.parse(at); return !Number.isFinite(t) || t > copiedAt; };
    const unsure = rows.filter((r) => after(r.at)).map((r) => r.name);
    const rewritten = rows.filter((r) => !after(r.at)).map((r) => r.name);
    this.db.transaction(() => {
      // Each by this copy: one marked by an older copy's restore, recorded before this one, is in it or was deleted by hand.
      const mark = this.db.prepare(`UPDATE managed_crons SET message_hash = NULL, after_copy = ? WHERE agent_id = ? AND name = ?`);
      for (const name of unsure) mark.run(1, agentId, name);
      for (const name of rewritten) mark.run(0, agentId, name);
    })();
    return { unsure, rewritten };
  }

  /** An adopt to re-point once its agent is running; the newest adopt replaces an older one. */
  setAdoptPending(agentId: string, path: string, at: string): void {
    this.db.prepare(`INSERT INTO adopt_pending (agent_id, path, at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET path = excluded.path, at = excluded.at`).run(agentId, path, at);
  }
  /** A newer adopt with nothing to re-point: an older one waiting must not run over it. */
  dropAdoptPending(agentId: string): void {
    this.db.prepare(`DELETE FROM adopt_pending WHERE agent_id = ?`).run(agentId);
  }
  /** Done: only for that path, so a newer adopt made meanwhile stays. */
  clearAdoptPending(agentId: string, path: string): void {
    this.db.prepare(`DELETE FROM adopt_pending WHERE agent_id = ? AND path = ?`).run(agentId, path);
  }
  listAdoptPending(): Array<{ agentId: string; path: string; at: string }> {
    return (this.db.prepare(`SELECT agent_id, path, at FROM adopt_pending ORDER BY at`).all() as Array<{ agent_id: string; path: string; at: string }>)
      .map((r) => ({ agentId: r.agent_id, path: r.path, at: r.at }));
  }

  // ---- a schedule's quiet marks and phone notes: CronMarkStore's (cronMarkStore.ts) ----
  quietedCrons(...args: Parameters<CronMarkStore['quietedCrons']>) {
    return this.cronMarks.quietedCrons(...args);
  }
  addQuietedCron(...args: Parameters<CronMarkStore['addQuietedCron']>) {
    return this.cronMarks.addQuietedCron(...args);
  }
  setQuietedCrons(...args: Parameters<CronMarkStore['setQuietedCrons']>) {
    return this.cronMarks.setQuietedCrons(...args);
  }
  cronNotes(...args: Parameters<CronMarkStore['cronNotes']>) {
    return this.cronMarks.cronNotes(...args);
  }
  agentsWithCronNotes(...args: Parameters<CronMarkStore['agentsWithCronNotes']>) {
    return this.cronMarks.agentsWithCronNotes(...args);
  }
  setCronNote(...args: Parameters<CronMarkStore['setCronNote']>) {
    return this.cronMarks.setCronNote(...args);
  }
  markCronNoted(...args: Parameters<CronMarkStore['markCronNoted']>) {
    return this.cronMarks.markCronNoted(...args);
  }

  // ---- token health, loops and the token ledger (tokenHealth.ts, tokenWatch.ts, compaction.ts) ----
  setTokenHealth(agentId: string, health: unknown, at: string): void {
    this.db.prepare(`INSERT INTO agent_token_health (agent_id, health, at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET health = excluded.health, at = excluded.at`).run(agentId, JSON.stringify(health), at);
  }
  /** The last stored token health per agent, with when it was read. */
  tokenHealths(agentIds: string[]): Map<string, { health: unknown; at: string }> {
    const out = new Map<string, { health: unknown; at: string }>();
    if (!agentIds.length) return out;
    const rows = this.db.prepare(`SELECT agent_id, health, at FROM agent_token_health WHERE agent_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(agentIds)) as Array<{ agent_id: string; health: string; at: string }>;
    for (const r of rows) { try { out.set(r.agent_id, { health: JSON.parse(r.health), at: r.at }); } catch { /* a bad row reads as none */ } }
    return out;
  }
  /** Loop lines from a log read; the same line read twice is kept once. Returns how many were new. */
  addLoopMarks(agentId: string, marks: Array<{ kind: string; key: string; at: string; ms?: number; channel?: string }>): number {
    const ins = this.db.prepare(`INSERT OR IGNORE INTO agent_loop_marks (agent_id, kind, key, at, ms, channel) VALUES (?, ?, ?, ?, ?, ?)`);
    let n = 0;
    this.db.transaction(() => { for (const m of marks) n += ins.run(agentId, m.kind, m.key, m.at, m.ms ?? null, m.channel ?? null).changes; })();
    return n;
  }
  loopMarks(agentIds: string[], sinceIso: string): Array<{ agentId: string; kind: string; key: string; at: string; ms?: number; channel?: string }> {
    if (!agentIds.length) return [];
    return (this.db.prepare(`SELECT agent_id, kind, key, at, ms, channel FROM agent_loop_marks WHERE agent_id IN (SELECT value FROM json_each(?)) AND at >= ? ORDER BY at`)
      .all(JSON.stringify(agentIds), sinceIso) as Array<{ agent_id: string; kind: string; key: string; at: string; ms: number | null; channel: string | null }>)
      .map((r) => ({ agentId: r.agent_id, kind: r.kind, key: r.key, at: r.at, ...(r.ms != null ? { ms: r.ms } : {}), ...(r.channel ? { channel: r.channel } : {}) }));
  }
  pruneLoopMarks(beforeIso: string): number {
    return this.db.prepare(`DELETE FROM agent_loop_marks WHERE at < ?`).run(beforeIso).changes;
  }
  /** Consults between agents (Hatchabot brokers them and records each on the target's timeline). */
  consultEvents(agentIds: string[], sinceIso: string): Array<{ to: string; from: string; at: string }> {
    if (!agentIds.length) return [];
    const rows = this.db.prepare(`SELECT agent_id, at, detail FROM agent_events WHERE event = 'a2a.consult' AND at >= ? AND agent_id IN (SELECT value FROM json_each(?)) ORDER BY at`)
      .all(sinceIso, JSON.stringify(agentIds)) as Array<{ agent_id: string; at: string; detail: string | null }>;
    const out: Array<{ to: string; from: string; at: string }> = [];
    for (const r of rows) {
      const d = r.detail ? safeParse(r.detail) as { from?: unknown } | undefined : undefined;
      if (d && typeof d.from === 'string') out.push({ to: r.agent_id, from: d.from, at: r.at });
    }
    return out;
  }
  getContextCap(agentId: string): { tokens?: number; appliedModel?: string; appliedAt?: string; setAt: string } | undefined {
    const r = this.db.prepare(`SELECT tokens, applied_model, applied_at, set_at FROM agent_context_caps WHERE agent_id = ?`).get(agentId) as
      { tokens: number | null; applied_model: string | null; applied_at: string | null; set_at: string } | undefined;
    return r ? { ...(r.tokens != null ? { tokens: r.tokens } : {}), ...(r.applied_model ? { appliedModel: r.applied_model } : {}), ...(r.applied_at ? { appliedAt: r.applied_at } : {}), setAt: r.set_at } : undefined;
  }
  /** The owner's choice: a cap in tokens, or null for none (the row stays while a written cap is still to be taken away). */
  setContextCap(agentId: string, tokens: number | null, at: string): void {
    this.db.prepare(`INSERT INTO agent_context_caps (agent_id, tokens, set_at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET tokens = excluded.tokens, set_at = excluded.set_at`).run(agentId, tokens, at);
    this.db.prepare(`DELETE FROM agent_context_caps WHERE agent_id = ? AND tokens IS NULL AND applied_model IS NULL`).run(agentId);
  }
  /**
   * What Hatchabot last wrote into the agent's config: the model the cap is on, or null when it has none there.
   * A cap written after its row went (removed meanwhile) gets a row again, with no cap asked for, so the next
   * sync takes it out (HB-0312).
   */
  markContextCapApplied(agentId: string, model: string | null, at: string): void {
    this.db.prepare(`UPDATE agent_context_caps SET applied_model = ?, applied_at = ? WHERE agent_id = ?`).run(model, at, agentId);
    if (model) {
      this.db.prepare(`INSERT OR IGNORE INTO agent_context_caps (agent_id, tokens, applied_model, applied_at, set_at)
        SELECT ?, NULL, ?, ?, ? WHERE EXISTS (SELECT 1 FROM agents WHERE id = ? AND state != 'DELETED')`).run(agentId, model, at, at, agentId);
    }
    this.db.prepare(`DELETE FROM agent_context_caps WHERE agent_id = ? AND tokens IS NULL AND applied_model IS NULL`).run(agentId);
  }
  addTokenAction(a: TokenActionRow): void {
    this.db.prepare(`INSERT INTO token_actions (id, agent_id, owner_id, kind, at, by, via, why, proposal_id, detail, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.agentId, a.ownerId, a.kind, a.at, a.by, a.via, a.why ?? null, a.proposalId ?? null, JSON.stringify(a.detail ?? {}), a.outcome);
  }
  updateTokenAction(id: string, p: { detail: Record<string, unknown>; outcome: string }): void {
    this.db.prepare(`UPDATE token_actions SET detail = ?, outcome = ? WHERE id = ?`).run(JSON.stringify(p.detail), p.outcome, id);
  }
  // ---- budgets (budgets.ts) ----
  listBudgets(): BudgetRow[] {
    return (this.db.prepare(`SELECT * FROM budgets`).all() as any[]).map(budgetRow);
  }
  /** One row, by its key: a budget pass reads it before each action (HB-0574). */
  getBudget(scope: string): BudgetRow | undefined {
    const r = this.db.prepare(`SELECT * FROM budgets WHERE scope = ?`).get(scope) as any;
    return r ? budgetRow(r) : undefined;
  }
  /** usd null removes it. */
  setBudget(scope: string, ownerId: string, usd: number | null, atLimit: 'warn' | 'pause' | 'cheaper', at: string, by?: string): void {
    if (usd === null) { this.db.prepare(`DELETE FROM budgets WHERE scope = ?`).run(scope); return; }
    this.db.prepare(`INSERT INTO budgets (scope, owner_id, usd, at_limit, set_at, set_by) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET owner_id = excluded.owner_id, usd = excluded.usd, at_limit = excluded.at_limit, set_at = excluded.set_at, set_by = excluded.set_by`)
      .run(scope, ownerId, usd, atLimit, at, by ?? null);
  }
  addBudgetMark(...args: Parameters<BudgetStore['addBudgetMark']>) {
    return this.budgets.addBudgetMark(...args);
  }
  markBudgetTold(...args: Parameters<BudgetStore['markBudgetTold']>) {
    return this.budgets.markBudgetTold(...args);
  }
  budgetMark(...args: Parameters<BudgetStore['budgetMark']>) {
    return this.budgets.budgetMark(...args);
  }
  pruneBudgetMarks(...args: Parameters<BudgetStore['pruneBudgetMarks']>) {
    return this.budgets.pruneBudgetMarks(...args);
  }
  listBudgetPauses(opts: { open?: boolean; month?: string } = {}): BudgetPauseRow[] {
    const where: string[] = []; const args: unknown[] = [];
    if (opts.open) where.push('resumed_at IS NULL');
    if (opts.month) { where.push('month = ?'); args.push(opts.month); }
    return (this.db.prepare(`SELECT * FROM budget_pauses ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY paused_at`).all(...args) as any[])
      .map(rowToBudgetPause);
  }
  getBudgetPause(agentId: string, month: string): BudgetPauseRow | undefined {
    return this.listBudgetPauses({ month }).find((p) => p.agentId === agentId);
  }
  /** Its open pauses and switches, of any month, oldest first: one stays open until a pass (or Start) ends it (HB-1011). */
  openBudgetPauses(agentId: string): BudgetPauseRow[] {
    return (this.db.prepare(`SELECT * FROM budget_pauses WHERE agent_id = ? AND resumed_at IS NULL ORDER BY month, paused_at`).all(agentId) as any[])
      .map(rowToBudgetPause);
  }
  addBudgetPause(...args: Parameters<BudgetStore['addBudgetPause']>) {
    return this.budgets.addBudgetPause(...args);
  }
  listSpendAlerts(): SpendAlertRow[] {
    return (this.db.prepare(`SELECT * FROM spend_alerts`).all() as any[]).map((r) => ({ scope: r.scope, ownerId: r.owner_id, stepUsd: r.step_usd, setAt: r.set_at, ...(r.set_by ? { setBy: r.set_by } : {}) }));
  }
  // ---- "Report a problem" drafts: ProblemReportStore's (problemReportStore.ts) ----
  addProblemReport(...args: Parameters<ProblemReportStore['addProblemReport']>) {
    return this.problemReports.addProblemReport(...args);
  }
  listProblemReports(...args: Parameters<ProblemReportStore['listProblemReports']>) {
    return this.problemReports.listProblemReports(...args);
  }
  getProblemReport(...args: Parameters<ProblemReportStore['getProblemReport']>) {
    return this.problemReports.getProblemReport(...args);
  }
  updateProblemReport(...args: Parameters<ProblemReportStore['updateProblemReport']>) {
    return this.problemReports.updateProblemReport(...args);
  }
  deleteProblemReport(...args: Parameters<ProblemReportStore['deleteProblemReport']>) {
    return this.problemReports.deleteProblemReport(...args);
  }
  getSpendAlert(scope: string): SpendAlertRow | undefined {
    return this.listSpendAlerts().find((a) => a.scope === scope);
  }
  /** step null removes it. */
  setSpendAlert(scope: string, ownerId: string, step: number | null, at: string, by?: string): void {
    if (step === null) { this.db.prepare(`DELETE FROM spend_alerts WHERE scope = ?`).run(scope); this.db.prepare(`DELETE FROM spend_alert_state WHERE scope = ?`).run(scope); return; }
    this.db.prepare(`INSERT INTO spend_alerts (scope, owner_id, step_usd, set_at, set_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET owner_id = excluded.owner_id, step_usd = excluded.step_usd, set_at = excluded.set_at, set_by = excluded.set_by`).run(scope, ownerId, step, at, by ?? null);
  }
  spendAlertState(...args: Parameters<BudgetStore['spendAlertState']>) {
    return this.budgets.spendAlertState(...args);
  }
  setSpendAlertState(...args: Parameters<BudgetStore['setSpendAlertState']>) {
    return this.budgets.setSpendAlertState(...args);
  }
  pruneSpendAlertState(...args: Parameters<BudgetStore['pruneSpendAlertState']>) {
    return this.budgets.pruneSpendAlertState(...args);
  }
  setBudgetPauseReplies(...args: Parameters<BudgetStore['setBudgetPauseReplies']>) {
    return this.budgets.setBudgetPauseReplies(...args);
  }
  disownBudgetPause(...args: Parameters<BudgetStore['disownBudgetPause']>) {
    return this.budgets.disownBudgetPause(...args);
  }
  dropCheaperPause(...args: Parameters<BudgetStore['dropCheaperPause']>) {
    return this.budgets.dropCheaperPause(...args);
  }
  /** Its open switch to a cheaper model, if any (any month: one stays open until a pass ends it). */
  openCheaperPause(agentId: string): BudgetPauseRow | undefined {
    const r = this.db.prepare(`SELECT * FROM budget_pauses WHERE agent_id = ? AND kind = 'cheaper' AND resumed_at IS NULL ORDER BY paused_at DESC LIMIT 1`).get(agentId);
    return r ? rowToBudgetPause(r) : undefined;
  }
  /**
   * The model an open switch to a cheaper model puts back when it ends
   * (its `fromModel`), for an agent still on that cheaper model: a class
   * change made meanwhile is what it gets back. True when there was one.
   */
  setCheaperPauseFrom(agentId: string, onModel: string, fromModel: string | null): boolean {
    return this.db.prepare(`UPDATE budget_pauses SET from_model = ? WHERE agent_id = ? AND kind = 'cheaper' AND resumed_at IS NULL AND to_model = ?`).run(fromModel, agentId, onModel).changes > 0;
  }
  /**
   * A month's row already closed for one reason, put down to another
   * (budgets.ts ownModelOverClass: a class's ending taken over by its
   * owner). True when there was one.
   */
  retagBudgetPause(agentId: string, month: string, from: string, to: string): boolean {
    return this.db.prepare(`UPDATE budget_pauses SET resumed_by = ? WHERE agent_id = ? AND month = ? AND resumed_at IS NOT NULL AND resumed_by = ?`).run(to, agentId, month, from).changes > 0;
  }
  resumeBudgetPause(agentId: string, month: string, at: string, by: string): void {
    this.db.prepare(`UPDATE budget_pauses SET resumed_at = ?, resumed_by = ? WHERE agent_id = ? AND month = ? AND resumed_at IS NULL`).run(at, by, agentId, month);
  }
  listTokenActions(opts: { ownerId?: string; agentId?: string; limit?: number } = {}): TokenActionRow[] {
    const where: string[] = []; const args: unknown[] = [];
    if (opts.ownerId) { where.push('owner_id = ?'); args.push(opts.ownerId); }
    if (opts.agentId) { where.push('agent_id = ?'); args.push(opts.agentId); }
    const rows = this.db.prepare(`SELECT * FROM token_actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC LIMIT ?`)
      .all(...args, Math.min(Math.max(1, opts.limit ?? 50), 1000)) as any[];
    return rows.map((r) => ({
      id: r.id, agentId: r.agent_id, ownerId: r.owner_id, kind: r.kind, at: r.at, by: r.by, via: r.via,
      ...(r.why ? { why: r.why } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}),
      detail: ((r.detail ? safeParse(r.detail) : undefined) ?? {}) as Record<string, unknown>, outcome: r.outcome,
    }));
  }
  /** The compactions the ledger has as running (at the start, those a restart cut off: compaction.ts). */
  runningCompactions(): TokenActionRow[] {
    const rows = this.db.prepare(`SELECT * FROM token_actions WHERE kind = 'compaction' AND outcome = 'running' ORDER BY at`).all() as any[];
    return rows.map((r) => ({
      id: r.id, agentId: r.agent_id, ownerId: r.owner_id, kind: r.kind, at: r.at, by: r.by, via: r.via,
      ...(r.why ? { why: r.why } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}),
      detail: ((r.detail ? safeParse(r.detail) : undefined) ?? {}) as Record<string, unknown>, outcome: r.outcome,
    }));
  }
  /** Each agent's latest compaction of its main conversation (the ledger's newest row), for the health view. */
  lastMainCompactions(agentIds: string[]): Map<string, TokenActionRow> {
    const out = new Map<string, TokenActionRow>();
    if (!agentIds.length) return out;
    const rows = this.db.prepare(`SELECT * FROM token_actions WHERE kind = 'compaction' AND agent_id IN (${agentIds.map(() => '?').join(',')}) ORDER BY at DESC`).all(...agentIds) as any[];
    for (const r of rows) {
      if (out.has(r.agent_id)) continue;
      const detail = ((r.detail ? safeParse(r.detail) : undefined) ?? {}) as Record<string, unknown>;
      if (detail.session !== 'main') continue;
      out.set(r.agent_id, { id: r.id, agentId: r.agent_id, ownerId: r.owner_id, kind: r.kind, at: r.at, by: r.by, via: r.via,
        ...(r.why ? { why: r.why } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}), detail, outcome: r.outcome });
    }
    return out;
  }
  deleteManagedCron(agentId: string, name: string): void {
    this.db.prepare(`DELETE FROM managed_crons WHERE agent_id = ? AND name = ?`).run(agentId, name);
  }
  /** Recommended's "Not now": the item's cause, as it was when put away (recommendations.ts). */
  dismissRecommendation(ownerId: string, itemId: string, fingerprint: string, at: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO recommendation_dismissals (owner_id, item_id, fingerprint, at) VALUES (?, ?, ?, ?)`).run(ownerId, itemId, fingerprint, at);
  }
  recommendationDismissals(ownerId: string): Map<string, string> {
    const rows = this.db.prepare(`SELECT item_id, fingerprint FROM recommendation_dismissals WHERE owner_id = ?`).all(ownerId) as Array<{ item_id: string; fingerprint: string }>;
    return new Map(rows.map((r) => [r.item_id, r.fingerprint]));
  }
  /** Dismissals older than `beforeIso` whose item is gone are forgotten. */
  pruneRecommendationDismissals(ownerId: string, keepIds: Set<string>, beforeIso: string): void {
    for (const [id] of this.recommendationDismissals(ownerId)) {
      if (!keepIds.has(id)) this.db.prepare(`DELETE FROM recommendation_dismissals WHERE owner_id = ? AND item_id = ? AND at < ?`).run(ownerId, id, beforeIso);
    }
  }

  /**
   * An agent's searches as its transcripts tell them, from `sinceHour` on:
   * those hours are replaced whole (a re-read counts nothing twice), and the
   * hours before stay as the last read left them.
   */
  setSearchHours(agentId: string, sinceHour: string, hours: Record<string, Record<string, number>>): void {
    const up = this.db.prepare(`INSERT INTO search_hours (agent_id, hour, provider, n) VALUES (?, ?, ?, ?)`);
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM search_hours WHERE agent_id = ? AND hour >= ?`).run(agentId, sinceHour);
      for (const [hour, by] of Object.entries(hours)) {
        if (hour < sinceHour) continue;
        for (const [provider, n] of Object.entries(by)) if (n > 0) up.run(agentId, hour, provider, Math.round(n));
      }
    })();
  }
  /** One search made by Hatchabot itself (the Hatchabot agent's, a check), added to its hour. */
  addSearch(agentId: string, provider: string, at: string, n = 1): void {
    this.db.prepare(`INSERT INTO search_hours (agent_id, hour, provider, n) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, hour, provider) DO UPDATE SET n = n + excluded.n`).run(agentId, at.slice(0, 13), provider, n);
  }
  /**
   * Searches per agent, hour and provider, from `fromHour` up to (not
   * including) `toHour`. `agentId`: that agent's rows only, by the table's
   * key (HB-0578 review).
   */
  searchHours(fromHour: string, toHour: string, agentId?: string): Array<{ agentId: string; hour: string; provider: string; n: number }> {
    const rows = agentId === undefined
      ? this.db.prepare(`SELECT agent_id, hour, provider, n FROM search_hours WHERE hour >= ? AND hour < ?`).all(fromHour, toHour)
      : this.db.prepare(`SELECT agent_id, hour, provider, n FROM search_hours WHERE agent_id = ? AND hour >= ? AND hour < ?`).all(agentId, fromHour, toHour);
    return (rows as Array<{ agent_id: string; hour: string; provider: string; n: number }>).map((r) => ({ agentId: r.agent_id, hour: r.hour, provider: r.provider, n: r.n }));
  }
  pruneSearchHours(beforeIso: string): void {
    this.db.prepare(`DELETE FROM search_hours WHERE hour < ?`).run(beforeIso.slice(0, 13));
  }

  /** Secret refs by LIKE pattern — names only, never values (bot inventory).
   *  The table belongs to SqliteSecretStore; a harness with a memory store
   *  has none, and that just means no orphaned tokens to report. */
  /** Upsert today's posture risk-key set for an owner. */
  upsertPostureSnapshot(ownerId: string, day: string, riskKeys: string[]): void {
    this.db
      .prepare(
        `INSERT INTO posture_snapshots (owner_id, day, risk_keys, captured_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_id, day) DO UPDATE SET risk_keys = excluded.risk_keys, captured_at = excluded.captured_at`,
      )
      .run(ownerId, day, JSON.stringify(riskKeys), new Date().toISOString());
  }

  /** The most recent posture risk-key set strictly before `day` (for diffing). */
  latestPostureSnapshotBefore(ownerId: string, day: string): string[] | undefined {
    const r = this.db
      .prepare(`SELECT risk_keys FROM posture_snapshots WHERE owner_id = ? AND day < ? ORDER BY day DESC LIMIT 1`)
      .get(ownerId, day) as { risk_keys: string } | undefined;
    return r ? (JSON.parse(r.risk_keys) as string[]) : undefined;
  }

  /** Distinct owners that currently have a non-deleted agent — the daily job
   *  iterates these to snapshot each owner's posture. */
  ownersWithAgents(): string[] {
    return (this.db.prepare(`SELECT DISTINCT owner_id FROM agents WHERE state != 'DELETED'`).all() as any[]).map((r) => r.owner_id);
  }

  /** The row for this machine, whoever set it up. */
  localHostId(): string | undefined {
    const r = this.db.prepare(`SELECT id FROM hosts WHERE kind = 'local' LIMIT 1`).get() as { id: string } | undefined;
    return r?.id;
  }
  /** Whom that row belongs to: what the hand-over reads and moves. Who owns the machine is `machineOwners`. */
  localHostOwnerId(): string | undefined {
    const r = this.db.prepare(`SELECT owner_id FROM hosts WHERE kind = 'local' LIMIT 1`).get() as { owner_id: string } | undefined;
    return r?.owner_id;
  }

  listSecretRefs(likePattern: string): string[] {
    try {
      return (this.db.prepare(`SELECT ref FROM secrets WHERE ref LIKE ?`).all(likePattern) as any[]).map((r) => r.ref);
    } catch {
      return [];
    }
  }

  // ---- Google connection management and shared connection reads ------------
  insertConnection(...args: Parameters<ConnectionStore['insertConnection']>) {
    return this.connections.insertConnection(...args);
  }
  getConnection(...args: Parameters<ConnectionStore['getConnection']>) {
    return this.connections.getConnection(...args);
  }
  adoptConnectionClient(...args: Parameters<ConnectionStore['adoptConnectionClient']>) {
    return this.connections.adoptConnectionClient(...args);
  }
  markClientSecretChanged(...args: Parameters<ConnectionStore['markClientSecretChanged']>) {
    return this.connections.markClientSecretChanged(...args);
  }
  connectionsOwedClientSecret(...args: Parameters<ConnectionStore['connectionsOwedClientSecret']>) {
    return this.connections.connectionsOwedClientSecret(...args);
  }
  connectionOwedClientSecret(...args: Parameters<ConnectionStore['connectionOwedClientSecret']>) {
    return this.connections.connectionOwedClientSecret(...args);
  }
  countConnectionsFromOtherClient(...args: Parameters<ConnectionStore['countConnectionsFromOtherClient']>) {
    return this.connections.countConnectionsFromOtherClient(...args);
  }
  findConnection(...args: Parameters<ConnectionStore['findConnection']>) {
    return this.connections.findConnection(...args);
  }
  connectionClientsOf(...args: Parameters<ConnectionStore['connectionClientsOf']>) {
    return this.connections.connectionClientsOf(...args);
  }
  addConnectionRemoval(...args: Parameters<ConnectionStore['addConnectionRemoval']>) {
    return this.connections.addConnectionRemoval(...args);
  }
  allConnectionRemovals(...args: Parameters<ConnectionStore['allConnectionRemovals']>) {
    return this.connections.allConnectionRemovals(...args);
  }
  recordAccessCheck(...args: Parameters<ConnectionStore['recordAccessCheck']>) {
    return this.connections.recordAccessCheck(...args);
  }
  presentAccessChecks(...args: Parameters<ConnectionStore['presentAccessChecks']>) {
    return this.connections.presentAccessChecks(...args);
  }
  forgetAccessCheck(...args: Parameters<ConnectionStore['forgetAccessCheck']>) {
    return this.connections.forgetAccessCheck(...args);
  }
  clearConnectionRemoval(...args: Parameters<ConnectionStore['clearConnectionRemoval']>) {
    return this.connections.clearConnectionRemoval(...args);
  }
  noteConnectionRemoved(...args: Parameters<ConnectionStore['noteConnectionRemoved']>) {
    return this.connections.noteConnectionRemoved(...args);
  }
  connectionsRemovedFrom(...args: Parameters<ConnectionStore['connectionsRemovedFrom']>) {
    return this.connections.connectionsRemovedFrom(...args);
  }
  deleteConnection(...args: Parameters<ConnectionStore['deleteConnection']>) {
    return this.connections.deleteConnection(...args);
  }
  retireConnection(...args: Parameters<ConnectionStore['retireConnection']>) {
    return this.connections.retireConnection(...args);
  }
  recordConnectionCleanup(...args: Parameters<ConnectionStore['recordConnectionCleanup']>) {
    return this.connections.recordConnectionCleanup(...args);
  }
  connectionCleanup(...args: Parameters<ConnectionStore['connectionCleanup']>) {
    return this.connections.connectionCleanup(...args);
  }
  connectionCleanups(...args: Parameters<ConnectionStore['connectionCleanups']>) {
    return this.connections.connectionCleanups(...args);
  }
  connectionCleanupsOf(...args: Parameters<ConnectionStore['connectionCleanupsOf']>) {
    return this.connections.connectionCleanupsOf(...args);
  }
  giveUpConnectionCleanup(...args: Parameters<ConnectionStore['giveUpConnectionCleanup']>) {
    return this.connections.giveUpConnectionCleanup(...args);
  }
  dismissGivenUpCleanup(...args: Parameters<ConnectionStore['dismissGivenUpCleanup']>) {
    return this.connections.dismissGivenUpCleanup(...args);
  }
  connectionCleanupFailed(...args: Parameters<ConnectionStore['connectionCleanupFailed']>) {
    return this.connections.connectionCleanupFailed(...args);
  }
  settleConnectionCleanup(...args: Parameters<ConnectionStore['settleConnectionCleanup']>) {
    return this.connections.settleConnectionCleanup(...args);
  }
  attachConnection(...args: Parameters<ConnectionStore['attachConnection']>) {
    return this.connections.attachConnection(...args);
  }
  markConnectionMaterialized(...args: Parameters<ConnectionStore['markConnectionMaterialized']>) {
    return this.connections.markConnectionMaterialized(...args);
  }
  detachConnection(...args: Parameters<ConnectionStore['detachConnection']>) {
    return this.connections.detachConnection(...args);
  }
  listAgentsForConnection(...args: Parameters<ConnectionStore['listAgentsForConnection']>) {
    return this.connections.listAgentsForConnection(...args);
  }

  listConnections(ownerId: string): Array<{ id: string; kind: string; email: string; services: string[]; createdAt: string; clientId: string | null; clientSecretAt: string | null }> {
    return (this.db.prepare(`SELECT * FROM connections WHERE owner_id = ? ORDER BY email`).all(ownerId) as any[]).map((r) => ({
      id: r.id, kind: r.kind, email: r.email, services: JSON.parse(r.services ?? '[]'), createdAt: r.created_at,
      clientId: r.client_id ?? null, clientSecretAt: r.client_secret_at ?? null,
    }));
  }

  /** Pending removals with when each was first recorded (null: recorded before v2.157.0). */
  connectionRemovalsSince(agentId: string): Array<{ email: string; since: string | null }> {
    return (this.db.prepare(`SELECT email, created_at FROM connection_removals WHERE agent_id = ? ORDER BY email`).all(agentId) as Array<{ email: string; created_at: string | null }>)
      .map((r) => ({ email: r.email, since: r.created_at }));
  }

  listAccessChecks(agentId: string): Array<{ kind: string; subject: string; present: boolean | null; detail: string | null; checkedAt: string }> {
    return (this.db.prepare(`SELECT * FROM access_checks WHERE agent_id = ? ORDER BY kind, subject`).all(agentId) as any[])
      .map((r) => ({ kind: r.kind, subject: r.subject, present: r.present === null ? null : r.present === 1, detail: r.detail ?? null, checkedAt: r.checked_at }));
  }

  connectionRemovals(agentId: string): string[] {
    return (this.db.prepare(`SELECT email FROM connection_removals WHERE agent_id = ?`).all(agentId) as Array<{ email: string }>).map((r) => r.email);
  }

  listAgentConnections(agentId: string): Array<{ connectionId: string; gmailNoSend: boolean; attachedAt: string | null; materializedAt: string | null }> {
    return (this.db.prepare(`SELECT * FROM agent_connections WHERE agent_id = ?`).all(agentId) as any[]).map((r) => ({
      connectionId: r.connection_id, gmailNoSend: !!r.gmail_no_send,
      attachedAt: r.attached_at ?? null, materializedAt: r.materialized_at ?? null,
    }));
  }

  // ---- agent-to-agent grants and call tokens (consult/peers.ts, consults.ts) --
  // Existing callers enter through Store. AgentCallStore owns these operations and their signatures.
  setAgentPeers(...args: Parameters<AgentCallStore['setAgentPeers']>) {
    return this.agentCalls.setAgentPeers(...args);
  }
  setAgentPeerLink(...args: Parameters<AgentCallStore['setAgentPeerLink']>) {
    return this.agentCalls.setAgentPeerLink(...args);
  }
  removeAgentPeerLink(...args: Parameters<AgentCallStore['removeAgentPeerLink']>) {
    return this.agentCalls.removeAgentPeerLink(...args);
  }
  peerMayRequestActions(...args: Parameters<AgentCallStore['peerMayRequestActions']>) {
    return this.agentCalls.peerMayRequestActions(...args);
  }
  agentMayCall(...args: Parameters<AgentCallStore['agentMayCall']>) {
    return this.agentCalls.agentMayCall(...args);
  }
  createAgentCallToken(...args: Parameters<AgentCallStore['createAgentCallToken']>) {
    return this.agentCalls.createAgentCallToken(...args);
  }
  agentCallTokenIs(...args: Parameters<AgentCallStore['agentCallTokenIs']>) {
    return this.agentCalls.agentCallTokenIs(...args);
  }
  agentForCallToken(...args: Parameters<AgentCallStore['agentForCallToken']>) {
    return this.agentCalls.agentForCallToken(...args);
  }
  hasAgentCallToken(...args: Parameters<AgentCallStore['hasAgentCallToken']>) {
    return this.agentCalls.hasAgentCallToken(...args);
  }

  // What other features read of the grants stays here, for a later split.
  /** Peers this agent may ask to ACT, not merely to answer. */
  listAgentActionPeers(agentId: string): string[] {
    return (this.db.prepare(`SELECT peer_id FROM agent_peers WHERE agent_id = ? AND allow_actions = 1`).all(agentId) as any[]).map((r) => r.peer_id);
  }

  /** The agents that may consult this one, and whether each may ask it to act. */
  listAgentCallers(agentId: string): Array<{ agentId: string; actions: boolean }> {
    return (this.db.prepare(`SELECT agent_id, allow_actions FROM agent_peers WHERE peer_id = ?`).all(agentId) as any[]).map((r) => ({ agentId: r.agent_id, actions: r.allow_actions === 1 }));
  }

  listAgentPeers(agentId: string): string[] {
    return (this.db.prepare(`SELECT peer_id FROM agent_peers WHERE agent_id = ?`).all(agentId) as any[]).map((r) => r.peer_id);
  }

  /** Per-agent attach/materialize provenance for one connection (health view). */
  listConnectionAttachments(connectionId: string): Array<{ agentId: string; attachedAt: string | null; materializedAt: string | null }> {
    return (this.db.prepare(`SELECT * FROM agent_connections WHERE connection_id = ?`).all(connectionId) as any[]).map((r) => ({
      agentId: r.agent_id, attachedAt: r.attached_at ?? null, materializedAt: r.materialized_at ?? null,
    }));
  }

  setPendingSchedules(id: string, schedules: unknown[] | null): void {
    this.db
      .prepare(`UPDATE agents SET pending_schedules = ? WHERE id = ?`)
      .run(schedules ? JSON.stringify(schedules) : null, id);
  }

  /**
   * Template tasks not yet added to the agent; `why` is the last attempt's reason (none before the first);
   * `sentQuiet`, that attempt was sent quiet and cut off (HB-1660); `beside`, the tasks of its name
   * the same import already added (templateTasks.ts applyPendingSchedules, HB-0962).
   */
  getPendingSchedules(id: string): Array<{ name: string; message: string; cron?: string; everyMs?: number; tz?: string; announce?: boolean; why?: string; sentQuiet?: true; beside?: Array<{ message: string; cron?: string; everyMs?: number; tz?: string }> }> {
    const r = this.db.prepare(`SELECT pending_schedules FROM agents WHERE id = ?`).get(id) as any;
    return r?.pending_schedules ? (safeJson(r.pending_schedules, []) as any[]) : [];
  }

  setAgentParent(id: string, parentAgentId: string | null): void {
    this.db
      .prepare(`UPDATE agents SET parent_agent_id = ? WHERE id = ?`)
      .run(parentAgentId, id);
  }

  /** Live children derived from this master (same installation). */
  listChildren(parentAgentId: string): Agent[] {
    return (
      this.db
        .prepare(`SELECT * FROM agents WHERE parent_agent_id = ? AND state != 'DELETED'`)
        .all(parentAgentId) as any[]
    ).map(rowToAgent);
  }

  // ---- when each person last had an agent's console open (the unread mark) --
  /** The Hatchabot version this agent's runtime was built against. */
  setAppliedAppVersion(agentId: string, version: string): void {
    this.db.prepare(`UPDATE agents SET applied_app_version = ? WHERE id = ?`).run(version, agentId);
  }
  appliedAppVersion(agentId: string): string | undefined {
    const r = this.db.prepare(`SELECT applied_app_version FROM agents WHERE id = ?`).get(agentId) as { applied_app_version: string | null } | undefined;
    return r?.applied_app_version ?? undefined;
  }

  getAgentSeen(ownerId: string, agentId: string): number | undefined {
    const r = this.db.prepare(`SELECT seen_at FROM agent_seen WHERE owner_id = ? AND agent_id = ?`).get(ownerId, agentId) as { seen_at: number } | undefined;
    return r?.seen_at;
  }
  setAgentSeen(ownerId: string, agentId: string, at: number): void {
    this.db.prepare(
      `INSERT INTO agent_seen (owner_id, agent_id, seen_at) VALUES (?, ?, ?)
       ON CONFLICT(owner_id, agent_id) DO UPDATE SET seen_at = excluded.seen_at`,
    ).run(ownerId, agentId, at);
  }

  /** The Recent list's capture for one agent (orchestrator/conversation/recent.ts RecentRecord), or undefined. */
  getAgentRecent(agentId: string): unknown {
    const r = this.db.prepare(`SELECT json FROM agent_recent WHERE agent_id = ?`).get(agentId) as { json: string } | undefined;
    if (!r) return undefined;
    try { return JSON.parse(r.json); } catch { return undefined; }
  }
  setAgentRecent(agentId: string, value: unknown): void {
    this.db.prepare(
      `INSERT INTO agent_recent (agent_id, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    ).run(agentId, JSON.stringify(value), new Date().toISOString());
  }

  // ---- the management agent and its key -----------------------------------
  getOpsAgent(ownerId: string): Agent | undefined {
    const r = this.db.prepare(`SELECT * FROM agents WHERE owner_id = ? AND ops = 1 AND state != 'DELETED' LIMIT 1`).get(ownerId) as any;
    return r ? rowToAgent(r) : undefined;
  }
  listOpsAgents(): Agent[] {
    return (this.db.prepare(`SELECT * FROM agents WHERE ops = 1 AND state != 'DELETED'`).all() as any[]).map(rowToAgent);
  }
  setOpsToken(agentId: string, ownerId: string, token: string, doormanKey?: string): void {
    this.db.prepare(
      `INSERT INTO ops_tokens (agent_id, owner_id, token_hash, created_at, doorman_key) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, doorman_key = excluded.doorman_key`,
    ).run(agentId, ownerId, hashToken(token), new Date().toISOString(), doormanKey ?? null);
  }
  /** Every live doorman's key (the door's preamble check, opsServer.ts). */
  listDoormanKeys(): string[] {
    return (this.db.prepare(`SELECT doorman_key FROM ops_tokens WHERE doorman_key IS NOT NULL`).all() as Array<{ doorman_key: string }>).map((r) => r.doorman_key);
  }
  deleteOpsToken(agentId: string): void {
    this.db.prepare(`DELETE FROM ops_tokens WHERE agent_id = ?`).run(agentId);
  }
  /** Which key the management agent holds now (its hash), or undefined: what a lockdown check saw (opsDrift.ts). */
  opsTokenHash(agentId: string): string | undefined {
    return (this.db.prepare(`SELECT token_hash FROM ops_tokens WHERE agent_id = ?`).get(agentId) as { token_hash: string } | undefined)?.token_hash;
  }
  /** Revoke the management agent's key only if it is still the one `tokenHash` names: never one a rebuild minted since (HB-0915). */
  deleteOpsTokenIf(agentId: string, tokenHash: string): boolean {
    return this.db.prepare(`DELETE FROM ops_tokens WHERE agent_id = ? AND token_hash = ?`).run(agentId, tokenHash).changes === 1;
  }
  /** The live management agent this key belongs to, or undefined. A key whose
   *  agent is archived, deleted or not running is dead. */
  opsAgentForToken(token: string): Agent | undefined {
    if (!token) return undefined;
    const r = this.db.prepare(`SELECT agent_id FROM ops_tokens WHERE token_hash = ?`).get(hashToken(token)) as { agent_id: string } | undefined;
    const a = r && this.getAgent(r.agent_id);
    return a && a.ops && ['RUNNING', 'PROVISIONING', 'REBUILDING'].includes(a.state) ? a : undefined;
  }

  // ---- management proposals ------------------------------------------------
  putMgmtProposal(rec: { id: string; ownerId: string; status: string; createdAtMs: number; expiresAtMs: number }): void {
    this.db.prepare(
      `INSERT INTO mgmt_proposals (id, owner_id, record, status, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET record = excluded.record`,
    ).run(rec.id, rec.ownerId, JSON.stringify(rec), rec.status, rec.createdAtMs, rec.expiresAtMs);
  }
  getMgmtProposal<T>(id: string): (T & { status: string; outcome?: string }) | undefined {
    const r = this.db.prepare(`SELECT owner_id, record, status, outcome FROM mgmt_proposals WHERE id = ?`).get(id) as { owner_id: string; record: string; status: string; outcome: string | null } | undefined;
    if (!r) return undefined;
    const rec = safeJson<T | undefined>(r.record, undefined);
    // Ownership can move during first-account adoption. The SQL owner is
    // authoritative, including for records written before that migration.
    return rec ? { ...rec, ownerId: r.owner_id, status: r.status, outcome: r.outcome ?? undefined } : undefined;
  }
  /** pending → status, once. False when someone else already resolved it. */
  resolveMgmtProposal(id: string, status: string, nowMs: number): boolean {
    return this.db.prepare(`UPDATE mgmt_proposals SET status = ?, resolved_at_ms = ? WHERE id = ? AND status = 'pending'`).run(status, nowMs, id).changes === 1;
  }
  setMgmtProposalOutcome(id: string, outcome: string): void {
    this.db.prepare(`UPDATE mgmt_proposals SET outcome = ? WHERE id = ?`).run(outcome.slice(0, 2000), id);
  }
  /**
   * Confirmed cards with no outcome get the one given (a confirm a restart cut
   * off, HB-1053), are marked `interrupted` in their record, and count as
   * resolved now, so the home screen shows each for its hour from this start,
   * however long Hatchabot was down. The cards marked.
   */
  markInterruptedMgmtProposals(outcomeOf: (rec: { summary?: string; tool?: string }) => string, nowMs = Date.now()): Array<{ id: string; ownerId: string; summary: string; tool?: string }> {
    return this.transact(() => {
      const rows = this.db.prepare(`SELECT id, owner_id, record FROM mgmt_proposals WHERE status = 'confirmed' AND outcome IS NULL ORDER BY created_at_ms`).all() as Array<{ id: string; owner_id: string; record: string }>;
      const set = this.db.prepare(`UPDATE mgmt_proposals SET outcome = ?, record = ?, resolved_at_ms = ? WHERE id = ? AND outcome IS NULL`);
      return rows.map((r) => {
        const rec = safeJson<Record<string, unknown>>(r.record, {});
        const card = { summary: typeof rec.summary === 'string' ? rec.summary : undefined, tool: typeof rec.tool === 'string' ? rec.tool : undefined };
        set.run(outcomeOf(card).slice(0, 2000), JSON.stringify({ ...rec, interrupted: true }), nowMs, r.id);
        return { id: r.id, ownerId: r.owner_id, summary: card.summary ?? card.tool ?? 'a change', ...(card.tool ? { tool: card.tool } : {}) };
      });
    });
  }
  /** An interrupted card filed again as `newId` (HB-1053): once. False when it was already, or is gone. */
  setMgmtProposalRefiled(id: string, newId: string): boolean {
    return this.transact(() => {
      const r = this.db.prepare(`SELECT record FROM mgmt_proposals WHERE id = ?`).get(id) as { record: string } | undefined;
      const rec = r && safeJson<Record<string, unknown> | undefined>(r.record, undefined);
      if (!rec || rec.refiledAs) return false;
      this.db.prepare(`UPDATE mgmt_proposals SET record = ? WHERE id = ?`).run(JSON.stringify({ ...rec, refiledAs: newId }), id);
      return true;
    });
  }
  /**
   * Every card still waiting (unexpired), and the last day's resolved ones —
   * at most 50 of those, newest first. One limit over both let a busy day's
   * resolved cards push a waiting one out, and with it its confirm and cancel
   * and its place in the open-card count (audit #080).
   */
  listMgmtProposals<T>(ownerId: string, nowMs: number): Array<T & { status: string; outcome?: string; resolvedAtMs?: number }> {
    type Row = { record: string; status: string; outcome: string | null; resolved_at_ms: number | null; created_at_ms: number };
    const pending = this.db.prepare(
      `SELECT record, status, outcome, resolved_at_ms, created_at_ms FROM mgmt_proposals
       WHERE owner_id = ? AND status = 'pending' AND expires_at_ms > ?
       ORDER BY created_at_ms DESC LIMIT 500`,
    ).all(ownerId, nowMs) as Row[];
    const resolved = this.db.prepare(
      `SELECT record, status, outcome, resolved_at_ms, created_at_ms FROM mgmt_proposals
       WHERE owner_id = ? AND status != 'pending' AND resolved_at_ms > ?
       ORDER BY created_at_ms DESC LIMIT 50`,
    ).all(ownerId, nowMs - 24 * 3600_000) as Row[];
    const rows = [...pending, ...resolved].sort((a, b) => b.created_at_ms - a.created_at_ms);
    return rows.flatMap((r) => {
      const rec = safeJson<T | undefined>(r.record, undefined);
      return rec ? [{ ...rec, ownerId, status: r.status, outcome: r.outcome ?? undefined, resolvedAtMs: r.resolved_at_ms ?? undefined }] : [];
    });
  }
  /** Expire overdue ones; forget anything resolved more than a week ago. */
  sweepMgmtProposals(nowMs: number): number {
    this.db.prepare(`UPDATE mgmt_proposals SET status = 'expired', resolved_at_ms = ? WHERE status = 'pending' AND expires_at_ms <= ?`).run(nowMs, nowMs);
    return this.db.prepare(`DELETE FROM mgmt_proposals WHERE status != 'pending' AND resolved_at_ms < ?`).run(nowMs - 7 * 24 * 3600_000).changes;
  }

  setAgentOps(id: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET ops = ?, updated_at = ? WHERE id = ?`).run(on ? 1 : 0, new Date().toISOString(), id);
  }

  setAgentWebOnly(id: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET web_only = ?, updated_at = ? WHERE id = ?`).run(on ? 1 : 0, new Date().toISOString(), id);
  }

  /** Home-screen icon. `undefined` leaves that half alone; `null` clears it. */
  setAgentAttentionAck(id: string, ack: string | null): void {
    this.db.prepare(`UPDATE agents SET attention_ack = ? WHERE id = ?`).run(ack, id);
  }
  /**
   * What was flagged has ended, or happened again: its keys leave the owner's
   * Clear from Alerts. These keys name a kind of thing, not an occurrence, so a
   * Clear left in place would hide the next one for good (HB-0409). A key ending
   * in `:` is a prefix. The rest of the Clear stands.
   */
  dropAttentionAckKeys(id: string, keys: readonly string[]): void {
    const row = this.db.prepare(`SELECT attention_ack FROM agents WHERE id = ?`).get(id) as { attention_ack: string | null } | undefined;
    if (!row?.attention_ack) return;
    const had = row.attention_ack.split('\n');
    const kept = had.filter((k) => !keys.some((d) => (d.endsWith(':') ? k.startsWith(d) : k === d)));
    if (kept.length !== had.length) this.setAgentAttentionAck(id, kept.join('\n') || null);
  }
  setAgentIcon(id: string, icon: string | null | undefined, color: string | null | undefined): void {
    const now = new Date().toISOString();
    if (icon !== undefined) this.db.prepare(`UPDATE agents SET icon = ?, updated_at = ? WHERE id = ?`).run(icon, now, id);
    if (color !== undefined) this.db.prepare(`UPDATE agents SET icon_color = ?, updated_at = ? WHERE id = ?`).run(color, now, id);
  }

  setAgentGroupAccess(id: string, ga: GroupAccess | null): void {
    this.db
      .prepare(`UPDATE agents SET group_access = ?, updated_at = ? WHERE id = ?`)
      .run(ga ? JSON.stringify(ga) : null, new Date().toISOString(), id);
  }

  /** null = back to the managed default (rich ON). */
  setAgentEmbedMode(id: string, mode: 'baked' | 'shared'): void {
    this.db.prepare(`UPDATE agents SET embed_mode = ?, updated_at = ? WHERE id = ?`).run(mode === 'shared' ? 'shared' : null, new Date().toISOString(), id);
  }
  /** What a build actually used — recorded only once the provider accepted the spec. */
  setAgentEmbedApplied(id: string, mode: 'baked' | 'shared'): void {
    this.db.prepare(`UPDATE agents SET applied_embed_mode = ? WHERE id = ?`).run(mode, id);
  }
  setAgentCuratedSkills(id: string, ids: readonly string[]): void {
    this.db.prepare(`UPDATE agents SET curated_skills = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(ids), new Date().toISOString(), id);
  }

  /** Invalidate displayed skill inspections after an explicit file change. */
  touchAgentSkills(id: string): void {
    this.db.prepare('UPDATE agents SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }
  /** Stamp the rendered selection only after the provider accepted its configuration. */
  setAgentCuratedSkillsApplied(id: string, ids: readonly string[] | undefined): void {
    this.db.prepare(`UPDATE agents SET applied_curated_skills = ? WHERE id = ?`).run(ids === undefined ? null : JSON.stringify(ids), id);
  }
  setAgentEmbedIndex(id: string, indexedAt: string | null, error: string | null): void {
    this.db.prepare(`UPDATE agents SET embed_indexed_at = ?, embed_index_error = ? WHERE id = ?`).run(indexedAt, error, id);
  }
  /** Switched off, it keeps no logins either: on again, it starts with none. */
  setAgentBrowser(id: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET browser = ?, browser_logins = CASE WHEN ? THEN browser_logins END, browser_sites = CASE WHEN ? THEN browser_sites END, updated_at = ? WHERE id = ?`)
      .run(on ? 1 : 0, on ? 1 : 0, on ? 1 : 0, new Date().toISOString(), id);
  }
  /** Keep its logins (browser.ts): the profile it keeps, or null for none. A new one starts with no sites. */
  setAgentBrowserLogins(id: string, logins: string | null): void {
    this.db.prepare(`UPDATE agents SET browser_logins = ?, browser_sites = NULL, updated_at = ? WHERE id = ?`).run(logins, new Date().toISOString(), id);
  }
  /**
   * A site its sign-in panel opened, newest first, one line a site, at most
   * 30. Only while it keeps the profile `logins`: a panel still open on one
   * just forgotten writes nothing.
   */
  noteAgentBrowserSite(id: string, logins: string, site: string): void {
    this.transact(() => {
      const r = this.db.prepare(`SELECT browser_logins, browser_sites FROM agents WHERE id = ?`).get(id) as { browser_logins: string | null; browser_sites: string | null } | undefined;
      if (!r || r.browser_logins !== logins) return;
      const had = (safeJson(r.browser_sites ?? '[]', []) as Array<{ site?: unknown; at?: unknown }>)
        .filter((x): x is { site: string; at: string } => typeof x?.site === 'string' && typeof x?.at === 'string' && x.site !== site);
      const sites = [{ site, at: new Date().toISOString() }, ...had].slice(0, 30);
      this.db.prepare(`UPDATE agents SET browser_sites = ? WHERE id = ?`).run(JSON.stringify(sites), id);
    });
  }
  setAgentCronTriggers(id: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET cron_triggers = ?, updated_at = ? WHERE id = ?`).run(on ? 1 : 0, new Date().toISOString(), id);
  }

  setAgentFilesMaxMb(id: string, mb: number | null): void {
    this.db.prepare(`UPDATE agents SET files_max_mb = ?, updated_at = ? WHERE id = ?`).run(mb, new Date().toISOString(), id);
  }
  setAgentRichMessages(id: string, on: boolean | null): void {
    this.db
      .prepare(`UPDATE agents SET rich_messages = ?, updated_at = ? WHERE id = ?`)
      .run(on === null ? null : on ? 1 : 0, new Date().toISOString(), id);
  }

  setAgentParamState(
    id: string,
    values: Record<string, string> | null,
    files?: (NonNullable<Agent['paramFiles']> & { originalHashes?: Agent['templateFileHashes'] }) | null,
    // The native agent's own layer on first Apply, before substitution.
    originalDescription?: string,
  ): void {
    // Freeze the native author's layer on first Apply. No later write, including
    // a reset or a restore with no files, can certify a rendered or edited layer.
    this.db.prepare(`UPDATE agents SET param_values = @values,
      param_files = CASE
        WHEN NOT @setFiles THEN param_files
        WHEN @files IS NULL OR json_type(@files, '$.originalHashes') IS NOT NULL THEN @files
        WHEN json_type(param_files, '$.originalHashes') = 'object'
          THEN json_set(@files, '$.originalHashes', json_extract(param_files, '$.originalHashes'))
        ELSE @files END,
      member_persona = CASE
        WHEN @original IS NOT NULL AND json_extract(member_persona, '$.authoring') = 1 THEN json_object('template', @original)
        ELSE COALESCE(json_remove(member_persona, '$.authoring'), 'null') END,
      updated_at = @at WHERE id = @id`).run({
      id, values: values && JSON.stringify(values), setFiles: files !== undefined ? 1 : 0,
      files: files ? JSON.stringify(files) : null, original: originalDescription ?? null, at: new Date().toISOString(),
    });
  }

  /**
   * One file of the agent's setup layer (param_files), in one statement, the
   * rest as it is now. Callers that wrote back the whole layer as they read it
   * before an await put back a file another request had changed meanwhile
   * (HB-0567). A layer that is not there yet is begun; `undefined` takes the
   * file out of one that is.
   */
  setAgentParamFile(id: string, key: 'soul' | 'agents' | 'persona', text: string | undefined): void {
    const at = new Date().toISOString();
    if (text === undefined) {
      this.db.prepare(`UPDATE agents SET param_files = json_remove(param_files, ?), updated_at = ? WHERE id = ? AND param_files IS NOT NULL`).run(`$.${key}`, at, id);
    } else {
      this.db.prepare(`UPDATE agents SET param_files = json_set(COALESCE(param_files, '{}'), ?, ?), updated_at = ? WHERE id = ?`).run(`$.${key}`, text, at, id);
    }
  }

  /** Declare (or clear, with null) the agent's template setup fields. */
  setAgentParameters(id: string, params: TemplateParam[] | null, description: {
    authored?: string; carried?: { template: string; layer: string } | null;
  } = {}): void {
    // An ordinary agent's first declaration precedes its answers. Older configured
    // rows have no trusted source. Remember that even when clearing their last field.
    this.db.prepare(`UPDATE agents SET params = @params,
      member_persona = COALESCE(@carried, member_persona, CASE
        WHEN params IS NOT NULL OR param_values IS NOT NULL OR param_files IS NOT NULL THEN 'null'
        WHEN @params IS NOT NULL THEN json_object('template', COALESCE(@authored, persona), 'authoring', 1) END),
      updated_at = @at WHERE id = @id`).run({
      id, params: params?.length ? JSON.stringify(params) : null, at: new Date().toISOString(),
      authored: description.authored ?? null, carried: JSON.stringify(description.carried) ?? null,
    });
  }

  /** Pin (or clear, with null) the agent's runtime image. Takes effect on rebuild. */
  /** The agent's own memory cap (null = back to its class's / the fleet default); the baseline is the cap hits at that moment. */
  setAgentMemoryCap(id: string, cap: string | null, baseline?: number, baselineStartedAt?: string): void {
    this.db
      .prepare(`UPDATE agents SET memory_cap = ?, memory_cap_baseline = ?, memory_cap_baseline_started = ?, updated_at = ? WHERE id = ?`)
      .run(cap, baseline ?? null, baseline === undefined ? null : baselineStartedAt ?? null, new Date().toISOString(), id);
  }
  /** The agent's own swap allowance ("2g" or "off"; null = back to its class's / the fleet setting). */
  setAgentSwapAllowance(id: string, swap: string | null): void {
    this.db
      .prepare(`UPDATE agents SET swap_allowance = ?, updated_at = ? WHERE id = ?`)
      .run(swap, new Date().toISOString(), id);
  }
  setAgentImage(id: string, image: string | null): void {
    this.db
      .prepare(`UPDATE agents SET image = ?, updated_at = ? WHERE id = ?`)
      .run(image, new Date().toISOString(), id);
  }

  setAgentMigratedTo(id: string, note: string | null): void {
    this.db.prepare(`UPDATE agents SET migrated_to = ? WHERE id = ?`).run(note, id);
  }

  // --- Derived runtime images (docs/embedding-and-images.md → derived images) ---

  #mapDerivedImage = (r: any): DerivedImage => ({
    name: r.name,
    tag: r.tag,
    base: r.base,
    basePackages: String(r.base_packages ?? '').split(' ').filter(Boolean),
    dockerfile: r.dockerfile,
    status: r.status as DerivedImageStatus,
    error: r.error ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    builtAt: r.built_at ?? null,
  });

  /**
   * Create or replace a derived image record, resetting it to BUILDING. Same
   * name = same tag, so a re-derive under an existing name rebuilds in place
   * (and the agents pinned to that tag pick up the new build on next rebuild).
   * `basePackages` left out: a new record has none, a replaced one keeps its own.
   */
  upsertDerivedImage(rec: {
    name: string;
    tag: string;
    base: string;
    basePackages?: string[];
    dockerfile: string;
    createdBy: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO derived_images (name, tag, base, base_packages, dockerfile, status, error, created_by, created_at, built_at)
         VALUES (@name, @tag, @base, COALESCE(@basePackages, ''), @dockerfile, 'BUILDING', NULL, @createdBy, @now, NULL)
         ON CONFLICT(name) DO UPDATE SET
           tag = excluded.tag, base = excluded.base, dockerfile = excluded.dockerfile,
           base_packages = COALESCE(@basePackages, derived_images.base_packages),
           status = 'BUILDING', error = NULL`,
      )
      .run({ ...rec, basePackages: rec.basePackages ? rec.basePackages.join(' ') : null, now: new Date().toISOString() });
  }

  /** The image a derived image was built on here, and the packages laid on it before its lines (an import's build, HB-0986). */
  setDerivedImageBase(name: string, base: string, basePackages: readonly string[]): void {
    this.db.prepare(`UPDATE derived_images SET base = ?, base_packages = ? WHERE name = ?`).run(base, basePackages.join(' '), name);
  }

  getDerivedImage(name: string): DerivedImage | undefined {
    const r = this.db.prepare(`SELECT * FROM derived_images WHERE name = ?`).get(name);
    return r ? this.#mapDerivedImage(r) : undefined;
  }

  /** At service start: a build that was running when the process ended never finishes. */
  failInterruptedImageBuilds(): number {
    return this.db.prepare(`UPDATE derived_images SET status = 'FAILED', error = 'interrupted by a restart — press Rebuild' WHERE status = 'BUILDING'`).run().changes;
  }

  listDerivedImages(): DerivedImage[] {
    return this.db
      .prepare(`SELECT * FROM derived_images ORDER BY name`)
      .all()
      .map(this.#mapDerivedImage);
  }

  /** Mark a build's outcome. On READY, stamp built_at; on FAILED, keep the error. */
  setDerivedImageStatus(name: string, status: DerivedImageStatus, error?: string | null): void {
    this.db
      .prepare(
        `UPDATE derived_images SET status = ?, error = ?, built_at = CASE WHEN ? = 'READY' THEN ? ELSE built_at END WHERE name = ?`,
      )
      .run(status, error ?? null, status, new Date().toISOString(), name);
  }

  deleteDerivedImage(name: string): boolean {
    return this.db.prepare(`DELETE FROM derived_images WHERE name = ?`).run(name).changes > 0;
  }

  /** Agents currently pinned to this image tag — used to refuse a delete. */
  agentsPinnedToImage(tag: string): Agent[] {
    return (
      this.db
        .prepare(`SELECT * FROM agents WHERE image = ? AND state != 'DELETED'`)
        .all(tag) as any[]
    ).map(rowToAgent);
  }

  setAgentApplied(id: string, aiProfileId: string, model: string, at = new Date().toISOString()): void {
    // A change of source also records when, and from which: the usage sampler
    // files calls before that instant under the old source, so the transcript
    // rewrite of the last hour doesn't count it under both. Every change is
    // kept (applied_source_changes): two within that hour filed the oldest
    // source's calls under the middle one as well (audit #056).
    this.db.transaction(() => {
      const was = (this.db.prepare(`SELECT applied_profile_id AS p FROM agents WHERE id = ?`).get(id) as { p: string | null } | undefined)?.p;
      this.db
        .prepare(`UPDATE agents SET
           applied_profile_prev = CASE WHEN applied_profile_id IS NOT NULL AND applied_profile_id != @p THEN applied_profile_id ELSE applied_profile_prev END,
           applied_profile_at = CASE WHEN applied_profile_id IS NOT NULL AND applied_profile_id != @p THEN @at ELSE applied_profile_at END,
           applied_profile_id = @p, applied_model = @m WHERE id = @id`)
        .run({ p: aiProfileId, m: model, at, id });
      if (was && was !== aiProfileId) {
        this.db.prepare(`INSERT OR REPLACE INTO applied_source_changes (agent_id, at, from_profile, to_profile) VALUES (?, ?, ?, ?)`).run(id, at, was, aiProfileId);
      }
    })();
  }

  /**
   * An imported agent ran on another AI source before it came here (the other
   * machine's, or an earlier one there), and its transcripts came with it: its
   * lifetime totals include that time, so it is marked as one whose container
   * ran on an earlier source is (usageReadings' ranOnAnEarlierSource, HB-1551).
   * Only a record that has run on no source here: what is kept from then on is
   * this machine's, as setAgentApplied keeps it.
   */
  markRanOnAnotherSource(id: string, sourceId: string): void {
    this.db.prepare(`UPDATE agents SET applied_profile_prev = ? WHERE id = ? AND applied_profile_id IS NULL`).run(sourceId, id);
  }

  /** The agent's changes of applied source the usage history still covers, oldest first. */
  appliedSourceChanges(agentId: string): Array<{ at: string; from: string; to: string }> {
    return (this.db.prepare(`SELECT at, from_profile, to_profile FROM applied_source_changes WHERE agent_id = ? ORDER BY at`).all(agentId) as Array<{ at: string; from_profile: string; to_profile: string }>)
      .map((r) => ({ at: r.at, from: r.from_profile, to: r.to_profile }));
  }

  /**
   * What the runtime ran, exactly as it was recorded: a move put back to the
   * runtime it left (moveHost.ts). A rebuild owed since then stays owed: that
   * runtime does not have the change either.
   */
  restoreAgentApplied(id: string, a: { profileId?: string; model?: string; prevId?: string; at?: string; embedMode?: 'baked' | 'shared'; rebuildOnStart?: string; curatedSkills?: string[] }): void {
    this.db
      .prepare(`UPDATE agents SET applied_profile_id = @p, applied_model = @m, applied_profile_prev = @prev,
         applied_profile_at = @at, applied_embed_mode = @embed, applied_curated_skills = @skills,
         rebuild_on_start = COALESCE(@owed, rebuild_on_start) WHERE id = @id`)
      .run({ p: a.profileId ?? null, m: a.model ?? null, prev: a.prevId ?? null, at: a.at ?? null, embed: a.embedMode ?? null,
        skills: a.curatedSkills === undefined ? null : JSON.stringify(a.curatedSkills), owed: a.rebuildOnStart ?? null, id });
  }

  /** Record the current peer grant as installed. ONLY a provision/rebuild may
   *  call this — that's what writes the call-agent tool; a live model change
   *  calling it would clear "rebuild needed" without installing anything. */
  recordAppliedPeers(id: string): void {
    this.db.prepare(`UPDATE agents SET applied_peers = ? WHERE id = ?`).run(peersCsv(this.listAgentPeers(id)), id);
  }

  /** Whose Brave key the container was built with. ONLY a provision/rebuild records it: that is what puts the key in. */
  recordAppliedSearchKey(id: string, which: 'own' | 'fleet' | 'none'): void {
    this.db.prepare(`UPDATE agents SET applied_search_key = ? WHERE id = ?`).run(which, id);
  }
  /** See recordAppliedSearchKey; undefined for a container built before it was recorded. */
  appliedSearchKey(id: string): 'own' | 'fleet' | 'none' | undefined {
    const v = (this.db.prepare(`SELECT applied_search_key AS k FROM agents WHERE id = ?`).get(id) as { k: string | null } | undefined)?.k;
    return v === 'own' || v === 'fleet' || v === 'none' ? v : undefined;
  }

  /** Owner-wide: which agents have a peer grant that differs from what was
   *  installed at their last rebuild. One query pair instead of two per agent. */
  agentsWithPeersPending(ownerId: string): Set<string> {
    const applied = new Map<string, string>();
    for (const r of this.db.prepare(`SELECT id, applied_peers FROM agents WHERE owner_id = ? AND state != 'DELETED'`).all(ownerId) as any[]) {
      applied.set(r.id, r.applied_peers ?? '');
    }
    const cur = new Map<string, string[]>();
    for (const r of this.db.prepare(`SELECT p.agent_id, p.peer_id FROM agent_peers p JOIN agents a ON a.id = p.agent_id WHERE a.owner_id = ?`).all(ownerId) as any[]) {
      (cur.get(r.agent_id) ?? cur.set(r.agent_id, []).get(r.agent_id)!).push(r.peer_id);
    }
    const out = new Set<string>();
    for (const [id, csv] of applied) {
      if (peersCsv(cur.get(id) ?? []) !== csv) out.add(id);
    }
    return out;
  }

  /** A class of this owner by (case-insensitive) name, for uniqueness checks. */
  agentClassByName(ownerId: string, name: string): AgentClass | undefined {
    const r = this.db.prepare(`SELECT * FROM agent_classes WHERE owner_id = ? AND name = ? COLLATE NOCASE`).get(ownerId, name) as any;
    return r ? this.#rowToClass(r) : undefined;
  }

  /** The peer csv that was live at last provision/rebuild (for the "peers
   *  changed — rebuild" signal). '' when none; undefined only pre-backfill. */
  appliedPeersCsv(id: string): string {
    const r = this.db.prepare(`SELECT applied_peers FROM agents WHERE id = ?`).get(id) as { applied_peers: string | null } | undefined;
    return r?.applied_peers ?? '';
  }

  /**
   * 'ok', or why it did not take: the agent is gone (no row, deleted or being
   * deleted), or the source is (deleted meanwhile, HB-0570).
   */
  setAgentAIProfile(id: string, aiProfileId: string): 'ok' | 'no-agent' | 'no-source' {
    const took = this.db
      .prepare(`UPDATE agents SET ai_profile_id = ?, updated_at = ? WHERE id = ? AND state NOT IN ('DELETED', 'DELETING') AND EXISTS (SELECT 1 FROM ai_profiles WHERE id = ?)`)
      .run(aiProfileId, new Date().toISOString(), id, aiProfileId).changes > 0;
    if (took) return 'ok';
    const row = this.db.prepare(`SELECT state FROM agents WHERE id = ?`).get(id) as { state: string } | undefined;
    return !row || row.state === 'DELETED' || row.state === 'DELETING' ? 'no-agent' : 'no-source';
  }

  /**
   * Per-agent model override; null clears it (agent follows the profile
   * default). `hatchabot`: a write Hatchabot makes on its own, not one asked
   * of it for this agent (the budget's switch down and its restore, the
   * default-model sweep's hold of what it runs): it leaves the model
   * revision as it was (modelGeneration); any other write advances it.
   * `apply`: its runtime is to be told now (the caller goes on to
   * applyModelToRuntime). The ask is stored with the model, in this write
   * (agent_holds, 'model-apply'), so a restart between the two leaves it for
   * the next process to tell (lifecycle/modelRuntime.ts, HB-0809). Without
   * it, a write that changes the model ends an earlier ask: that ask was for
   * another model, and this one waits for a rebuild as it always did. A
   * string is the ask's own value (unique), so its maker can tell its ask
   * from another's when the next process reports it refused (a budget's
   * switch to a cheaper model: usage/monthlyBudgets.ts, HB-1404).
   */
  setAgentModel(id: string, model: string | null, opts: { hatchabot?: boolean; apply?: boolean | string } = {}): void {
    // The model and its ask together, whether or not the caller is in a transaction of its own.
    this.transact(() => {
      const was = opts.apply ? undefined : (this.db.prepare(`SELECT model FROM agents WHERE id = ?`).get(id) as { model: string | null } | undefined);
      this.db
        .prepare(`UPDATE agents SET model = ?, updated_at = ?, model_revision = model_revision + ? WHERE id = ?`)
        .run(model, new Date().toISOString(), opts.hatchabot ? 0 : 1, id);
      if (opts.apply) this.setAgentHold(id, 'model-apply', typeof opts.apply === 'string' ? opts.apply : randomUUID());
      else if (was && (was.model ?? null) !== model) this.clearAgentHold(id, 'model-apply');
    });
  }

  // ---- the tasks an adopt carried (adopt_carried_tasks, HB-0985) ----------

  /**
   * Every source task an adopt gave this agent, the copy each became
   * (undefined: not known), and `fingerprint`, what the source task held
   * then (cronImport.ts carriedFingerprint; undefined: carried before it was
   * kept, HB-1200).
   */
  carriedTasks(agentId: string): Array<{ sourceAgent: string; sourceId: string; copyId?: string; fingerprint?: string }> {
    return (this.db.prepare(`SELECT source_agent, source_id, copy_id, fingerprint FROM adopt_carried_tasks WHERE agent_id = ? AND source_agent NOT IN ('*', '+')`)
      .all(agentId) as Array<{ source_agent: string; source_id: string; copy_id: string | null; fingerprint: string | null }>)
      .map((r) => ({ sourceAgent: r.source_agent, sourceId: r.source_id, ...(r.copy_id ? { copyId: r.copy_id } : {}), ...(r.fingerprint ? { fingerprint: r.fingerprint } : {}) }));
  }

  /**
   * An adopt gave this agent that source task, as `copyId` (undefined: the
   * gateway did not say), holding what `fingerprint` says. The newest copy
   * replaces an older one, its fingerprint with it.
   */
  recordCarriedTask(agentId: string, sourceAgent: string, sourceId: string, copyId: string | undefined, fingerprint?: string): void {
    this.db.prepare(`INSERT INTO adopt_carried_tasks (agent_id, source_agent, source_id, copy_id, at, fingerprint) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, source_agent, source_id) DO UPDATE SET copy_id = excluded.copy_id, at = excluded.at, fingerprint = excluded.fingerprint`)
      .run(agentId, sourceAgent, sourceId, copyId ?? null, new Date().toISOString(), fingerprint ?? null);
  }

  /** An adopt's copies may be on this agent unrecorded: an older release made it, or an adopt carried tasks that had no ids. */
  mayHoldUnrecordedCarriedTasks(agentId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM adopt_carried_tasks WHERE agent_id = ? AND source_agent = '*' AND source_id = '*'`).get(agentId);
  }

  /** An adopt gave this agent a task it could not record (its store gives tasks no ids). */
  markUnrecordedCarriedTasks(agentId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO adopt_carried_tasks (agent_id, source_agent, source_id, copy_id, at) VALUES (?, '*', '*', NULL, ?)`)
      .run(agentId, new Date().toISOString());
  }

  // ---- what a restart may not lose (agent_holds, HB-0809) -------------------
  /**
   * Holds this process does not serve: of these kinds, kept before this time.
   * Set when a rollback's note could not be taken at the start (the database
   * refused the drop, src/store/rollbackMark.ts): the note stays for the next
   * start, and until then the holds it would have let go of read as not there,
   * here and only here, where every reader reads them (review of HB-0840).
   * A hold kept since, of any kind, reads as ever.
   */
  #holdsHidden: { before: string; kinds: readonly string[] } | undefined;
  hideAgentHoldsBefore(beforeIso: string, kinds: readonly AgentHoldKind[]): void {
    this.#holdsHidden = kinds.length ? { before: beforeIso, kinds: [...kinds] } : undefined;
  }
  #hidden(kind: string, at: string): boolean {
    const h = this.#holdsHidden;
    return !!h && at < h.before && h.kinds.includes(kind);
  }
  /** Keep `value` for this agent under `kind`, in place of what was kept. */
  setAgentHold(agentId: string, kind: AgentHoldKind, value: string): void {
    this.db.prepare(`INSERT INTO agent_holds (agent_id, kind, value, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, kind) DO UPDATE SET value = excluded.value, at = excluded.at`).run(agentId, kind, value, new Date().toISOString());
  }
  /** What is kept for this agent under `kind`, or undefined. */
  agentHold(agentId: string, kind: AgentHoldKind): string | undefined {
    const row = this.db.prepare(`SELECT value, at FROM agent_holds WHERE agent_id = ? AND kind = ?`).get(agentId, kind) as { value: string; at: string } | undefined;
    return row && !this.#hidden(kind, row.at) ? row.value : undefined;
  }
  /**
   * Keep `to` in place of `from`, only while `from` is what is kept: true
   * when it was. A read, a change and this, so that two processes at once
   * (a deploy's overlap) never both take the same thing out of one list
   * (HB-1520): the second finds it changed, and reads it again.
   */
  replaceAgentHold(agentId: string, kind: AgentHoldKind, from: string, to: string): boolean {
    return this.db.prepare(`UPDATE agent_holds SET value = ?, at = ? WHERE agent_id = ? AND kind = ? AND value = ?`)
      .run(to, new Date().toISOString(), agentId, kind, from).changes > 0;
  }
  /** Let it go. `onlyIf`: only while it is still this value (one kept since is another's). True when a row went. */
  clearAgentHold(agentId: string, kind: AgentHoldKind, onlyIf?: string): boolean {
    return (onlyIf === undefined
      ? this.db.prepare(`DELETE FROM agent_holds WHERE agent_id = ? AND kind = ?`).run(agentId, kind)
      : this.db.prepare(`DELETE FROM agent_holds WHERE agent_id = ? AND kind = ? AND value = ?`).run(agentId, kind, onlyIf)).changes > 0;
  }
  /**
   * Let go of the holds of these kinds kept before `beforeIso` (an ISO time,
   * as `at` is written): a rollback came since, and the kinds are the ones
   * that would change an agent if served late (src/store/rollbackMark.ts,
   * `HOLDS_AFTER_ROLLBACK`; HB-0840). What went, oldest first.
   */
  dropAgentHoldsBefore(beforeIso: string, kinds: readonly AgentHoldKind[]): Array<{ agentId: string; kind: AgentHoldKind; at: string }> {
    if (!kinds.length) return [];
    const of = `kind IN (${kinds.map(() => '?').join(', ')})`;
    return this.transact(() => {
      const rows = this.db.prepare(`SELECT agent_id, kind, at FROM agent_holds WHERE at < ? AND ${of} ORDER BY at, agent_id, kind`).all(beforeIso, ...kinds) as Array<{ agent_id: string; kind: AgentHoldKind; at: string }>;
      this.db.prepare(`DELETE FROM agent_holds WHERE at < ? AND ${of}`).run(beforeIso, ...kinds);
      return rows.map((r) => ({ agentId: r.agent_id, kind: r.kind, at: r.at }));
    });
  }
  /**
   * The kinds of hold kept before `beforeIso` that are not in `known`: kinds
   * a later release keeps, which this one neither serves nor lets go of
   * (src/store/rollbackMark.ts, HB-0840). Sorted.
   */
  agentHoldKindsBefore(beforeIso: string, known: readonly string[]): string[] {
    const not = known.length ? ` AND kind NOT IN (${known.map(() => '?').join(', ')})` : '';
    return (this.db.prepare(`SELECT DISTINCT kind FROM agent_holds WHERE at < ?${not} ORDER BY kind`).all(beforeIso, ...known) as Array<{ kind: string }>).map((r) => r.kind);
  }
  /** Every agent with something kept under `kind`, oldest first. */
  agentHolds(kind: AgentHoldKind): Array<{ agentId: string; value: string; at: string }> {
    return (this.db.prepare(`SELECT agent_id, value, at FROM agent_holds WHERE kind = ? ORDER BY at, agent_id`).all(kind) as Array<{ agent_id: string; value: string; at: string }>)
      .filter((r) => !this.#hidden(kind, r.at))
      .map((r) => ({ agentId: r.agent_id, value: r.value, at: r.at }));
  }

  /**
   * The agent's model revision (agents.model_revision, HB-1709): how many
   * times its model has been written, the same value again included, by a
   * change asked for it (its owner's, its class's), not one Hatchabot made
   * on its own (setAgentModel's `hatchabot`). It is written with the model,
   * so every connection reads it and a rolled-back write takes it back: a
   * writer that must undo only its own write (the budget's switch down and
   * reapply, HB-0581) can tell whether one came after it, from this process
   * or another, and a class change whether the agent changed its model itself.
   */
  modelGeneration(id: string): number { return (this.db.prepare(`SELECT model_revision FROM agents WHERE id = ?`).pluck().get(id) as number | undefined) ?? 0; }

  /** One past the current max order in an owner's section (1 if empty), so a
   *  new or freshly-regrouped agent sorts strictly last there. */
  /** END of a section — where a DELIBERATELY MOVED agent belongs (setAgentGroup). */
  private nextSortOrder(ownerId: string, group: string | null): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM agents
         WHERE owner_id = ? AND state != 'DELETED'
           AND ((group_name IS NULL AND ? IS NULL) OR group_name = ?)`,
      )
      .get(ownerId, group, group) as { n: number };
    return row.n;
  }

  /**
   * TOP of a section — where a NEW agent belongs.
   *
   * You watch the thing you just made: it provisions, it may want a bot token,
   * it may fail. Appending it meant scrolling past the whole fleet to find it.
   * Order ascends, so "first" is one below the current minimum; negatives are
   * fine since only relative order matters. This is deliberately NOT what
   * setAgentGroup uses — moving an agent into a section is a considered act and
   * still lands it at the end.
   */
  private firstSortOrder(ownerId: string, group: string | null): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MIN(sort_order), 0) - 1 AS n FROM agents
         WHERE owner_id = ? AND state != 'DELETED'
           AND ((group_name IS NULL AND ? IS NULL) OR group_name = ?)`,
      )
      .get(ownerId, group, group) as { n: number };
    return row.n;
  }

  /** Set (or clear, with null) the agent's group label. Moving to a different
   *  section also drops the agent at the END of that section — otherwise its
   *  stale order value would land it at an arbitrary spot among strangers. */
  setAgentGroup(id: string, group: string | null): void {
    const agent = this.getAgent(id);
    if (!agent) return;
    if ((agent.group ?? null) === group) return; // no change — leave order alone
    this.db
      .prepare(`UPDATE agents SET group_name = ?, sort_order = ?, updated_at = ? WHERE id = ?`)
      .run(group, this.nextSortOrder(agent.ownerId, group), new Date().toISOString(), id);
  }

  /** Ids of one owner's section (a group, or ungrouped when null), in display order. */
  private sectionOrder(ownerId: string, group: string | null): string[] {
    return (this.db
      .prepare(
        `SELECT id FROM agents WHERE owner_id = ? AND state != 'DELETED'
           AND ((group_name IS NULL AND ? IS NULL) OR group_name = ?)
         ORDER BY sort_order, created_at`,
      )
      .all(ownerId, group, group) as Array<{ id: string }>).map((r) => r.id);
  }

  /** Renumber a section 1..n in exactly this order (no ties, no gaps left behind). */
  private writeSectionOrder(ids: string[]): void {
    const now = new Date().toISOString();
    const upd = this.db.prepare(`UPDATE agents SET sort_order = ?, updated_at = ? WHERE id = ?`);
    ids.forEach((id, i) => upd.run(i + 1, now, id));
  }

  /**
   * Put an agent just before `beforeId`, or at the END of `group` when beforeId
   * is null (group omitted = its own section). Dropping it onto an agent in
   * another section moves it into that section — the drag-and-drop gesture.
   * False when either agent is missing, belongs to another owner, or is itself.
   */
  moveAgentBefore(id: string, beforeId: string | null, group?: string | null): boolean {
    const agent = this.getAgent(id);
    if (!agent) return false;
    let target: string | null;
    if (beforeId) {
      const b = this.getAgent(beforeId);
      if (!b || b.ownerId !== agent.ownerId || b.id === id || b.state === 'DELETED') return false;
      target = b.group ?? null;
    } else {
      target = group === undefined ? (agent.group ?? null) : group;
    }
    this.db.transaction(() => {
      if ((agent.group ?? null) !== target) {
        this.db.prepare(`UPDATE agents SET group_name = ? WHERE id = ?`).run(target, id);
      }
      const ids = this.sectionOrder(agent.ownerId, target).filter((x) => x !== id);
      const at = beforeId ? ids.indexOf(beforeId) : -1;
      ids.splice(at < 0 ? ids.length : at, 0, id);
      this.writeSectionOrder(ids);
    })();
    return true;
  }

  /** Jump an agent to the top or bottom of its own section. */
  moveAgentToEdge(id: string, edge: 'top' | 'bottom'): boolean {
    const agent = this.getAgent(id);
    if (!agent) return false;
    const others = this.sectionOrder(agent.ownerId, agent.group ?? null).filter((x) => x !== id);
    return this.moveAgentBefore(id, edge === 'top' ? (others[0] ?? null) : null);
  }

  /**
   * Sort one section. **name** is A→Z, case-insensitive, "Agent 2" before
   * "Agent 10"; **time** is earliest→latest. `desc` reverses either — the
   * second press of the same button, the way a table column behaves.
   */
  /**
   * `activity` ranks by when each agent last did something — not a column,
   * so the caller passes the times (ISO); agents with none sort last.
   */
  sortSection(ownerId: string, group: string | null, mode: SectionSort = 'name', desc = false, activity?: Map<string, string | undefined>): number {
    const rows = this.db
      .prepare(
        `SELECT id, name, created_at FROM agents WHERE owner_id = ? AND state != 'DELETED'
           AND ((group_name IS NULL AND ? IS NULL) OR group_name = ?)`,
      )
      .all(ownerId, group, group) as Array<{ id: string; name: string; created_at: string }>;
    const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    // Ascending is A→Z by name and earliest→latest by age; `desc` is the
    // second press of the same button, which reverses it. The id is the
    // tie-break either way, so the result never depends on row order.
    const act = (r: { id: string }) => activity?.get(r.id) ?? '';
    rows.sort((a, b) => {
      let by: number;
      if (mode === 'time') by = a.created_at.localeCompare(b.created_at);
      else if (mode === 'activity') {
        // Never-active agents stay last whichever way the button is pressed.
        if (!act(a) !== !act(b)) return act(a) ? -1 : 1;
        by = act(a).localeCompare(act(b));
      } else by = byName.compare(a.name, b.name);
      return (desc ? -by : by) || a.id.localeCompare(b.id);
    });
    this.db.transaction(() => this.writeSectionOrder(rows.map((r) => r.id)))();
    return rows.length;
  }

  /** Every section an owner has (null = ungrouped). */
  sectionsOf(ownerId: string): Array<string | null> {
    return (this.db
      .prepare(`SELECT DISTINCT group_name AS g FROM agents WHERE owner_id = ? AND state != 'DELETED'`)
      .all(ownerId) as Array<{ g: string | null }>).map((r) => r.g);
  }

  /**
   * Move an agent one place up or down WITHIN its group section, by swapping
   * sort_order with the adjacent sibling. Returns false at the section boundary
   * (or if the agent is gone). Group membership never changes here.
   */
  moveAgent(id: string, dir: 'up' | 'down'): boolean {
    const agent = this.getAgent(id);
    if (!agent) return false;
    const g = agent.group ?? null;
    const siblings = this.db
      .prepare(
        `SELECT id, sort_order FROM agents
         WHERE owner_id = ? AND state != 'DELETED'
           AND ((group_name IS NULL AND ? IS NULL) OR group_name = ?)
         ORDER BY sort_order, created_at`,
      )
      .all(agent.ownerId, g, g) as Array<{ id: string; sort_order: number }>;
    const i = siblings.findIndex((s) => s.id === id);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= siblings.length) return false;
    const a = siblings[i]!;
    const b = siblings[j]!;
    const now = new Date().toISOString();
    this.db.transaction(() => {
      const upd = this.db.prepare(`UPDATE agents SET sort_order = ?, updated_at = ? WHERE id = ?`);
      upd.run(b.sort_order, now, a.id);
      upd.run(a.sort_order, now, b.id);
    })();
    return true;
  }

  /**
   * Drop any per-agent model pin on `profileId` that is no longer on the given
   * menu — called when a source's model list is edited, so a pin the source can
   * no longer serve doesn't linger in stored state (and misreport in the UI).
   * `effectiveModel` already refuses to run a stale pin; this keeps the row
   * honest too. Returns how many agents were cleared.
   */
  /** `ownerId` scopes the sweep to one account's agents — required on a SHARED
   *  profile, where another owner's valid pin is not ours to clear. */
  clearStaleAgentModels(profileId: string, validModels: string[], ownerId?: string): number {
    // NULL out where model IS NOT NULL and NOT in the valid set. Build the IN
    // list with placeholders — validModels is a small, owner-controlled menu.
    const placeholders = validModels.map(() => '?').join(',');
    const notInMenu = validModels.length ? `AND model NOT IN (${placeholders})` : '';
    const cleared = this.db
      .prepare(
        `UPDATE agents SET model = NULL, updated_at = ?, model_revision = model_revision + 1
         WHERE ai_profile_id = ? ${ownerId ? 'AND owner_id = ?' : ''}
           AND model IS NOT NULL ${notInMenu}
         RETURNING id`,
      )
      .all(
        new Date().toISOString(),
        profileId,
        ...(ownerId ? [ownerId] : []),
        ...validModels,
      ) as Array<{ id: string }>;
    return cleared.length;
  }

  setAgentSharedMemory(id: string, shared: boolean): void {
    this.db
      .prepare(`UPDATE agents SET shared_memory = ?, updated_at = ? WHERE id = ?`)
      .run(shared ? 1 : 0, new Date().toISOString(), id);
  }

  /** Active membership already bound to this channel identity, if any. */
  getActiveMembershipByChannelUser(
    agentId: string,
    channelUserId: string,
  ): { userId: string; role: string; displayName?: string } | undefined {
    const r = this.db
      .prepare(
        `SELECT user_id, role, display_name FROM memberships
         WHERE agent_id = ? AND channel_user_id = ? AND status = 'active'`,
      )
      .get(agentId, channelUserId) as any;
    if (!r) return undefined;
    return { userId: r.user_id, role: r.role, displayName: r.display_name ?? undefined };
  }

  knownPeopleFor(...args: Parameters<MemberStore['knownPeopleFor']>) {
    return this.members.knownPeopleFor(...args);
  }

  /** Put another bot on the same channel: the row changes, the people bound there stay (a swap, not a removal). */
  replaceChannelRow(agentId: string, kind: ChannelKind, next: Channel): void {
    // One transaction: a spare taken by another agent between the check and
    // the insert used to leave the agent with NO row (30th audit).
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM channels WHERE agent_id = ? AND kind = ?`).run(agentId, kind);
      this.insertChannel(next);
    })();
  }

  setInviteRedeemedVia(...args: Parameters<MemberStore['setInviteRedeemedVia']>) {
    return this.members.setInviteRedeemedVia(...args);
  }

  inviteJoinFor(...args: Parameters<MemberStore['inviteJoinFor']>) {
    return this.members.inviteJoinFor(...args);
  }

  /** Anyone who finds the bot may knock, instead of invitees and people the
   *  owner already knows. Off by default, per agent. */
  /** Asleep since `at` with the update that was waiting then; `null` = awake (the wake time is recorded). */
  /** A copy of the agent was downloaded (or moved by file) at `at`; null once it runs here again. */
  setAgentExportedAt(agentId: string, at: string | null): void {
    this.db.prepare(`UPDATE agents SET exported_at = ? WHERE id = ?`).run(at, agentId);
  }
  /** Its container is new and its rebuild hook has not run in it yet (since `at`); null once it has. */
  setRebuildHookDue(agentId: string, at: string | null): void {
    this.db.prepare(`UPDATE agents SET rebuild_hook_due = ? WHERE id = ?`).run(at, agentId);
  }

  /** A change only a new container picks up is waiting (since `at`): its next start or wake is a rebuild. Null once a new container has it. */
  setRebuildOnStart(agentId: string, at: string | null): void {
    this.db.prepare(`UPDATE agents SET rebuild_on_start = ? WHERE id = ?`).run(at, agentId);
  }

  /** With no bot free, its setup goes on web-only rather than wait for a token: kept for a Retry (HB-0415). */
  setAgentWebOnlyIfNoBot(agentId: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET web_only_if_no_bot = ? WHERE id = ?`).run(on ? 1 : null, agentId);
  }

  setHibernated(agentId: string, at: string | null, mark?: number): void {
    if (at) this.db.prepare(`UPDATE agents SET hibernated_at = ?, hibernate_mark = ? WHERE id = ?`).run(at, mark ?? null, agentId);
    else this.db.prepare(`UPDATE agents SET hibernated_at = NULL, hibernate_mark = NULL, woken_at = ? WHERE id = ?`).run(new Date().toISOString(), agentId);
  }
  setHibernatePolicy(agentId: string, policy: 'never' | null): void {
    this.db.prepare(`UPDATE agents SET hibernate = ? WHERE id = ?`).run(policy, agentId);
  }
  setAllowKnocks(agentId: string, on: boolean): void {
    this.db.prepare(`UPDATE agents SET allow_knocks = ? WHERE id = ?`).run(on ? 1 : 0, agentId);
  }

  static pairingSeat(kind: string | undefined, openedFor: string | undefined): string {
    return pairingSeat(kind, openedFor);
  }

  openPairingWindow(...args: Parameters<MemberStore['openPairingWindow']>) {
    return this.members.openPairingWindow(...args);
  }

  /** Every window still open on this agent. */
  pairingWindows(agentId: string, now = new Date()): Array<{ seat: string; until: string; openedFor?: string; expect?: string; generation?: string; excludeIds?: string[] }> {
    const rows = this.db
      .prepare(`SELECT seat, until, opened_for, expect, generation, exclude_ids FROM pairing_windows WHERE agent_id = ? ORDER BY until DESC`)
      .all(agentId) as Array<{ seat: string; until: string; opened_for: string | null; expect: string | null; generation: string | null; exclude_ids: string | null }>;
    /** The ids written for this generation of the window; none for another's (openPairingWindow). */
    const ids = (raw: string | null, generation: string | null): string[] | undefined => {
      if (!raw || !generation) return undefined;
      // Unreadable names nobody here, and every knock is judged as before.
      try {
        const v = JSON.parse(raw) as { generation?: unknown; ids?: unknown } | null;
        return v?.generation === generation && Array.isArray(v.ids) ? v.ids.filter((x): x is string => typeof x === 'string') : undefined;
      } catch { return undefined; }
    };
    return rows
      .filter((r) => Date.parse(r.until) > now.getTime())
      .map((r) => {
        const excludeIds = ids(r.exclude_ids, r.generation);
        return { seat: r.seat, until: r.until, openedFor: r.opened_for ?? undefined, expect: expectedHandle(r.expect), generation: r.generation ?? undefined, ...(excludeIds?.length ? { excludeIds } : {}) };
      });
  }

  /** The longest-open window's terms, or undefined when the door is shut. */
  pairingWindow(agentId: string, now = new Date()):
    | { until: string; openedFor?: string; expect?: string }
    | undefined {
    return this.pairingWindows(agentId, now)[0];
  }

  /** Close one seat's window, or every window on the agent when no seat is named. */
  closePairingWindow(agentId: string, seat?: string): void {
    if (seat) this.db.prepare(`DELETE FROM pairing_windows WHERE agent_id = ? AND seat = ?`).run(agentId, seat);
    else this.db.prepare(`DELETE FROM pairing_windows WHERE agent_id = ?`).run(agentId);
  }

  pairingWindowOpen(agentId: string, now = new Date()): boolean {
    return this.pairingWindows(agentId, now).length > 0;
  }


  /**
   * Is this channel identity somebody the owner already knows — their own
   * linked Telegram, or an active member of any agent they own? A person you
   * have already let into one agent is not a stranger at the next one.
   */
  isKnownChannelUser(ownerId: string, kind: string, channelUserId: string): boolean {
    if (kind === 'telegram') {
      if (this.knownChannelUserId(ownerId) === channelUserId) return true;
      const r = this.db
        .prepare(
          `SELECT 1 FROM memberships m JOIN agents a ON a.id = m.agent_id
            WHERE a.owner_id = ? AND m.channel_user_id = ? AND m.status = 'active' LIMIT 1`,
        )
        .get(ownerId, channelUserId);
      return !!r;
    }
    const r = this.db
      .prepare(
        // Only people still let in: a removed member's identity row stays,
        // and it made their knocks "known" (night review, 2026-09-27).
        `SELECT 1 FROM member_identities i JOIN agents a ON a.id = i.agent_id
           JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.user_id AND m.status = 'active'
          WHERE a.owner_id = ? AND i.kind = ? AND i.channel_user_id = ? LIMIT 1`,
      )
      .get(ownerId, kind, channelUserId);
    return !!r;
  }

  /** Hard delete — used by import rollback, not by revoke (which tombstones). */
  deleteMemberships(agentId: string): void {
    this.db.prepare(`DELETE FROM memberships WHERE agent_id = ?`).run(agentId);
    this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ?`).run(agentId);
  }

  revokeMembership(...args: Parameters<MemberStore['revokeMembership']>) {
    return this.members.revokeMembership(...args);
  }

  reactivateMembership(...args: Parameters<MemberStore['reactivateMembership']>) {
    return this.members.reactivateMembership(...args);
  }

  /**
   * Bind the telegram identity a first-contact claim approved (§12.4).
   * Conditional and reported: refuses to overwrite a membership that is
   * already bound, and refuses to bind an id that already belongs to ANOTHER
   * active membership on this agent. Concurrent claim windows (owner's 10-min
   * + an invitee's 30-min) otherwise raced to bind requests[0] and could swap
   * two people's identities across memberships. Returns true only if this call
   * actually made the binding.
   */
  bindMembershipChannelUser(agentId: string, userId: string, channelUserId: string): boolean {
    const holder = this.getActiveMembershipByChannelUser(agentId, channelUserId);
    if (holder && holder.userId !== userId) return false; // belongs to someone else
    const res = this.db
      .prepare(
        `UPDATE memberships SET channel_user_id = ?, joined_at = COALESCE(joined_at, ?)
         WHERE agent_id = ? AND user_id = ? AND status = 'active'
           AND (channel_user_id IS NULL OR channel_user_id = ?)`,
      )
      .run(channelUserId, new Date().toISOString(), agentId, userId, channelUserId);
    return res.changes > 0;
  }

  /**
   * The Telegram identity this user is already known by, from any of their
   * agents. Once one first-contact claim has bound it, every LATER agent can
   * trust the same person from birth — creating agent #5 should not make the
   * owner pair with their own bot a fifth time.
   */
  knownChannelUserId(userId: string): string | undefined {
    // The explicit account-level link wins; the membership scan remains as the
    // fallback for accounts that bound an agent before linking existed.
    const linked = (
      this.db.prepare(`SELECT telegram_user_id FROM accounts WHERE owner_id = ?`).get(userId) as
        | { telegram_user_id: string | null }
        | undefined
    )?.telegram_user_id;
    if (linked) return linked;
    // An id the owner unlinked is never inferred back: their existing owner
    // seats keep it (existing agents keep working), but new agents and cron
    // targets must not pick it up again (A069).
    const r = this.db
      .prepare(
        `SELECT channel_user_id FROM memberships
         WHERE user_id = ? AND channel_user_id IS NOT NULL AND status = 'active'
           AND channel_user_id NOT IN (SELECT channel_user_id FROM telegram_unlinks WHERE owner_id = ?)
         ORDER BY joined_at DESC LIMIT 1`,
      )
      .get(userId, userId) as { channel_user_id: string } | undefined;
    return r?.channel_user_id;
  }

  /**
   * Link (or with null, unlink) the account's Telegram identity. Upserts: a
   * password-mode owner has no sign-in-created accounts row, and linking must
   * still work there. Unlinking records every id it lets go — the linked one
   * and any the membership fallback would infer next — so the fallback cannot
   * bring one straight back; linking an id again lifts its record. An id
   * bound to a seat AFTER the unlink is inferred as before.
   */
  setAccountTelegram(ownerId: string, channelUserId: string | null): void {
    this.db.transaction(() => {
      const now = new Date().toISOString();
      if (channelUserId === null) {
        const record = this.db.prepare(
          `INSERT OR REPLACE INTO telegram_unlinks (owner_id, channel_user_id, unlinked_at) VALUES (?, ?, ?)`,
        );
        const linked = this.accountTelegram(ownerId);
        if (linked) record.run(ownerId, linked, now);
        const seats = this.db
          .prepare(`SELECT DISTINCT channel_user_id FROM memberships WHERE user_id = ? AND channel_user_id IS NOT NULL AND status = 'active'`)
          .all(ownerId) as Array<{ channel_user_id: string }>;
        for (const r of seats) record.run(ownerId, r.channel_user_id, now);
      } else {
        this.db.prepare(`DELETE FROM telegram_unlinks WHERE owner_id = ? AND channel_user_id = ?`).run(ownerId, channelUserId);
      }
      this.db
        .prepare(
          `INSERT INTO accounts (owner_id, telegram_user_id, last_seen) VALUES (?, ?, ?)
           ON CONFLICT(owner_id) DO UPDATE SET telegram_user_id = excluded.telegram_user_id`,
        )
        .run(ownerId, channelUserId, now);
    })();
  }

  /** A person's own preference (owner_prefs), or undefined when never set. */
  getOwnerPref(ownerId: string, key: OwnerPrefKey): string | undefined {
    const r = this.db.prepare(`SELECT value FROM owner_prefs WHERE owner_id = ? AND key = ?`).get(ownerId, key) as { value: string } | undefined;
    return r?.value;
  }
  /** Set (or, with null, clear) one of a person's preferences. */
  setOwnerPref(ownerId: string, key: OwnerPrefKey, value: string | null): void {
    if (value === null) { this.db.prepare(`DELETE FROM owner_prefs WHERE owner_id = ? AND key = ?`).run(ownerId, key); return; }
    this.db.prepare(`INSERT INTO owner_prefs (owner_id, key, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(ownerId, key, value, new Date().toISOString());
  }
  /** Every preference of a person, as the app's typed shape (defaults filled in). */
  ownerPrefs(ownerId: string): OwnerPrefs {
    return { ownBotsOnly: this.getOwnerPref(ownerId, 'ownBotsOnly') === '1' };
  }

  /** Internal manager-network approval, never part of public preferences.
   * The current owner scopes storage; the helper validates the full context. */
  getVoiceNetworkGrant(agentId: string): string | undefined {
    const agent = this.getAgent(agentId);
    if (!agent || agent.state === 'DELETED') return undefined;
    const row = this.db.prepare(`SELECT value FROM owner_prefs WHERE owner_id = ? AND key = ?`)
      .get(agent.ownerId, `voice-network:${agentId}`) as { value: string } | undefined;
    return row?.value;
  }
  setVoiceNetworkGrant(agentId: string, raw: string | null): void {
    const key = `voice-network:${agentId}`;
    if (raw === null) { this.db.prepare(`DELETE FROM owner_prefs WHERE key = ?`).run(key); return; }
    const agent = this.getAgent(agentId);
    if (!agent?.ops || agent.state !== 'RUNNING') return;
    this.db.prepare(`INSERT INTO owner_prefs (owner_id, key, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(agent.ownerId, key, raw, new Date().toISOString());
  }

  /** The account's linked Telegram id, if the explicit link has been made. */
  accountTelegram(ownerId: string): string | undefined {
    const r = this.db
      .prepare(`SELECT telegram_user_id FROM accounts WHERE owner_id = ?`)
      .get(ownerId) as { telegram_user_id: string | null } | undefined;
    return r?.telegram_user_id ?? undefined;
  }

  absorbOwnerTelegram(...args: Parameters<MemberStore['absorbOwnerTelegram']>) {
    return this.members.absorbOwnerTelegram(...args);
  }

  canBindMemberIdentity(...args: Parameters<MemberStore['canBindMemberIdentity']>) {
    return this.members.canBindMemberIdentity(...args);
  }

  /**
   * Bind a member's Slack or Discord identity, with the same rules as the
   * Telegram binding: never overwrite a different identity already bound to
   * this member, never take one that belongs to another active member.
   */
  bindMemberIdentity(agentId: string, userId: string, kind: Exclude<ChannelKind, 'telegram'>, channelUserId: string): boolean {
    const holder = this.getMemberByIdentity(agentId, kind, channelUserId);
    if (holder && holder.userId !== userId) return false;
    const active = this.db
      .prepare(`SELECT 1 FROM memberships WHERE agent_id = ? AND user_id = ? AND status = 'active'`)
      .get(agentId, userId);
    if (!active) return false;
    const res = this.db
      .prepare(
        `INSERT INTO member_identities (agent_id, user_id, kind, channel_user_id, bound_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, user_id, kind) DO UPDATE SET bound_at = bound_at
         WHERE member_identities.channel_user_id = excluded.channel_user_id`,
      )
      .run(agentId, userId, kind, channelUserId, new Date().toISOString());
    return res.changes > 0;
  }

  telegramBoundOutside(...args: Parameters<MemberStore['telegramBoundOutside']>) {
    return this.members.telegramBoundOutside(...args);
  }
  channelUserBoundAnywhere(...args: Parameters<MemberStore['channelUserBoundAnywhere']>) {
    return this.members.channelUserBoundAnywhere(...args);
  }

  /**
   * This user's identity on a channel, from ANY agent they are bound on (their
   * own or one they were admitted to) — the newest binding. The seed for a
   * new attachment, so a person known here never faces a first-knock claim.
   */
  identityOfUserAnywhere(userId: string, kind: Exclude<ChannelKind, 'telegram'>): string | undefined {
    const r = this.db
      .prepare(`SELECT channel_user_id FROM member_identities WHERE user_id = ? AND kind = ? ORDER BY bound_at DESC LIMIT 1`)
      .get(userId, kind) as { channel_user_id: string } | undefined;
    return r?.channel_user_id;
  }

  agentsWithIdentity(...args: Parameters<MemberStore['agentsWithIdentity']>) {
    return this.members.agentsWithIdentity(...args);
  }

  unbindMemberIdentity(...args: Parameters<MemberStore['unbindMemberIdentity']>) {
    return this.members.unbindMemberIdentity(...args);
  }

  getMemberByIdentity(...args: Parameters<MemberStore['getMemberByIdentity']>) {
    return this.members.getMemberByIdentity(...args);
  }

  /** A member's identities on every channel, Telegram included, keyed by kind. */
  memberIdentities(agentId: string, userId: string): Partial<Record<ChannelKind, string>> {
    const out: Partial<Record<ChannelKind, string>> = {};
    const tg = this.db
      .prepare(`SELECT channel_user_id FROM memberships WHERE agent_id = ? AND user_id = ?`)
      .get(agentId, userId) as { channel_user_id: string | null } | undefined;
    if (tg?.channel_user_id) out.telegram = tg.channel_user_id;
    for (const r of this.db
      .prepare(`SELECT kind, channel_user_id FROM member_identities WHERE agent_id = ? AND user_id = ?`)
      .all(agentId, userId) as { kind: ChannelKind; channel_user_id: string }[]) out[r.kind] = r.channel_user_id;
    return out;
  }

  clearMemberIdentities(...args: Parameters<MemberStore['clearMemberIdentities']>) {
    return this.members.clearMemberIdentities(...args);
  }

  /** Active members' channel ids — this is what becomes the bot allowlist. */
  listAllowedChannelUserIds(agentId: string, kind: ChannelKind = 'telegram'): string[] {
    if (kind !== 'telegram') {
      return (this.db
        .prepare(
          `SELECT i.channel_user_id FROM member_identities i
             JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.user_id AND m.status = 'active'
           WHERE i.agent_id = ? AND i.kind = ?`,
        )
        .all(agentId, kind) as { channel_user_id: string }[]).map((r) => r.channel_user_id);
    }
    const rows = this.db
      .prepare(
        `SELECT channel_user_id FROM memberships
         WHERE agent_id = ? AND status = 'active' AND channel_user_id IS NOT NULL`,
      )
      .all(agentId) as { channel_user_id: string }[];
    return rows.map((r) => r.channel_user_id);
  }
}

function rowToChannel(r: any): Channel {
  let settings: Record<string, unknown> | undefined;
  try { settings = r.settings ? JSON.parse(r.settings) : undefined; } catch { settings = undefined; }
  return {
    id: r.id,
    agentId: r.agent_id,
    kind: r.kind,
    accountId: r.account_id,
    secretRef: r.secret_ref,
    deepLink: r.deep_link,
    createdAt: r.created_at,
    ...(settings ? { settings } : {}),
  };
}

/**
 * A configured copy's setup values and the raw SOUL/AGENTS layer they render
 * into, as a snapshot keeps them, with the setup fields the layer was written
 * for (its file fields; absent in a snapshot taken before they were kept).
 */
export interface SnapshotParams { values: Record<string, string>; soul?: string; agents?: string; fields?: TemplateParam[] }

/** One snapshot, files included. `params`: null = no setup-values layer then; absent = taken before it was recorded. */
export interface StoredSnapshot {
  id: string; label: string; reason: string; createdAt: string;
  files: Record<string, string>;
  params?: SnapshotParams | null;
}

/** One row of `operations` (orchestrator/coordination/operations.ts has the meaning of each field). */
export interface OperationRow {
  id: string;
  agentId: string | null;
  hostId?: string | null;
  kind: string;
  requestedBy?: string | null;
  requestedAt: string;
  params: Record<string, unknown>;
  step?: string | null;
  stepAt?: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'rolled_back' | 'interrupted' | 'held';
  outcome?: string | null;
  recovery?: { actions: Array<{ action: string; label: string }>; recommended?: string } | null;
  bootId: string;
  updatedAt: string;
  finishedAt?: string | null;
}

function operationFromRow(r: any): OperationRow {
  const parse = (t: string | null) => {
    if (!t) return undefined;
    try { return JSON.parse(t); } catch { return undefined; }
  };
  return {
    id: r.id, agentId: r.agent_id ?? null, hostId: r.host_id ?? null, kind: r.kind,
    requestedBy: r.requested_by ?? null, requestedAt: r.requested_at,
    params: parse(r.params) ?? {}, step: r.step ?? null, stepAt: r.step_at ?? null,
    status: r.status, outcome: r.outcome ?? null, recovery: parse(r.recovery) ?? null,
    bootId: r.boot_id, updatedAt: r.updated_at, finishedAt: r.finished_at ?? null,
  };
}

function safeParse(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return { unparseable: text };
  }
}

/**
 * JSON.parse that survives a torn/corrupt value. These run inside the row
 * mappers under listAgents/listVisibleAgents — before this guard, ONE invalid
 * JSON value in one row threw and took down every fleet endpoint at once. Same
 * lesson agent_events.detail already learned (see the safeParse there).
 */
function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** A module function, not a private method: tests wrap a store with Object.create(store), where a private method throws (HB-1274, as rowToIncident since HB-1004). */
function rowToBudgetPause(r: any): BudgetPauseRow {
  return { agentId: r.agent_id, month: r.month, scope: r.scope, pausedAt: r.paused_at, kind: r.kind === 'cheaper' ? 'cheaper' as const : 'pause' as const,
    ...(r.already_stopped ? { alreadyStopped: true } : {}),
    ...(r.kind === 'cheaper' ? { fromModel: r.from_model ?? null } : {}), ...(r.to_model ? { toModel: r.to_model } : {}),
    ...(r.replies ? { replies: safeParse(r.replies) as Record<string, { u: number; at: number }> } : {}),
    ...(r.resumed_at ? { resumedAt: r.resumed_at } : {}), ...(r.resumed_by ? { resumedBy: r.resumed_by } : {}) };
}

function budgetRow(r: any): BudgetRow {
  return {
    scope: r.scope, ownerId: r.owner_id, usd: r.usd, atLimit: r.at_limit === 'pause' || r.at_limit === 'cheaper' ? r.at_limit : 'warn', setAt: r.set_at, ...(r.set_by ? { setBy: r.set_by } : {}),
  };
}

/** A monthly budget (budgets.ts): scope is an agent's id, or 'machine'. */
export interface BudgetRow {
  scope: string;
  ownerId: string;
  usd: number;
  atLimit: 'warn' | 'pause' | 'cheaper';
  setAt: string;
  setBy?: string;
}
/** "Tell me every $X" (budgets.ts): scope is an agent's id, or 'machine'. */
export interface SpendAlertRow {
  scope: string;
  ownerId: string;
  stepUsd: number;
  setAt: string;
  setBy?: string;
}

/** A compaction or a context cap, recorded like a model change (compaction.ts). */
export interface TokenActionRow {
  id: string;
  agentId: string;
  ownerId: string;
  kind: 'compaction' | 'context-cap' | 'budget';
  at: string;
  by: 'owner' | 'agent' | 'hatchabot';
  via: 'app' | 'api' | 'proposal' | 'guard' | 'backfill' | 'budget' | 'recommendation';
  why?: string;
  proposalId?: string;
  /** compaction: mode, lines, session, before/after context; context-cap: from, to, model, before figures. */
  detail: Record<string, unknown>;
  /** running | ok | failed | aborted | interrupted (a restart cut it off) | applied | pending-rebuild | not-applied */
  outcome: string;
}

/** Copies can carry a rendered layer beside the verified template. A later edit
 * invalidates that match; it never becomes a new source for a shared reply. */
type StoredPreview = { template: string; layer?: string; authoring?: number };
function storedMemberTemplate(r: any, layer: string, preview: StoredPreview | null): string | null | undefined {
  if (r.member_persona == null) return r.params || r.param_files || r.param_values ? null : undefined;
  return typeof preview?.template === 'string' && (preview.layer ?? preview.template) === layer ? preview.template : null;
}

function rowToAgent(r: any): Agent {
  const stored = safeJson<(NonNullable<Agent['paramFiles']> & { originalHashes?: Agent['templateFileHashes'] }) | null>(r.param_files, null);
  const { originalHashes, ...files } = stored ?? {};
  const paramFiles = stored ? files : undefined;
  const preview = safeJson<StoredPreview | null>(r.member_persona, null);
  const beforeSetup = !r.param_files && !r.param_values && (preview?.authoring === 1 || (r.member_persona == null && !r.params));
  return {
    id: r.id,
    ownerId: r.owner_id,
    name: r.name,
    slug: r.slug,
    state: r.state,
    stateReason: r.state_reason ?? undefined,
    aiProfileId: r.ai_profile_id,
    hostId: r.host_id,
    runtimeRef: r.runtime_ref ?? undefined,
    persona: r.persona,
    memberPersona: storedMemberTemplate(r, paramFiles?.persona ?? r.persona, preview),
    templateFileHashes: beforeSetup ? undefined : originalHashes ?? {},
    sharedMemory: !!r.shared_memory,
    allowKnocks: !!r.allow_knocks,
    model: r.model ?? undefined,
    pendingAction: r.pending_action ? safeJson(r.pending_action, undefined) : undefined,
    migratedTo: r.migrated_to ?? undefined,
    image: r.image ?? undefined,
    sharedPaths: r.shared_paths ? safeJson(r.shared_paths, undefined) : undefined,
    appliedProfileId: r.applied_profile_id ?? undefined,
    appliedModel: r.applied_model ?? undefined,
    appliedProfilePrevId: r.applied_profile_prev ?? undefined,
    appliedProfileAt: r.applied_profile_at ?? undefined,
    gatewayPort: r.gateway_port ?? undefined,
    gatewayToken: r.gateway_token ?? undefined,
    group: r.group_name ?? undefined,
    classId: r.class_id ?? undefined,
    icon: r.icon ?? undefined,
    iconColor: r.icon_color ?? undefined,
    attentionAck: r.attention_ack ?? undefined,
    webOnly: !!r.web_only,
    ops: !!r.ops,
    sortOrder: r.sort_order ?? undefined,
    parameters: r.params ? safeJson(r.params, undefined) : undefined,
    paramValues: r.param_values ? safeJson(r.param_values, undefined) : undefined,
    paramFiles,
    groupAccess: r.group_access ? safeJson(r.group_access, undefined) : undefined,
    richMessages: r.rich_messages === null || r.rich_messages === undefined ? undefined : !!r.rich_messages,
    filesMaxMb: r.files_max_mb ?? undefined,
    cronTriggers: !!r.cron_triggers,
    curatedSkills: r.curated_skills ? safeJson(r.curated_skills, undefined) : undefined,
    appliedCuratedSkills: r.applied_curated_skills ? safeJson(r.applied_curated_skills, undefined) : undefined,
    browser: !!r.browser,
    browserLogins: r.browser && r.browser_logins ? r.browser_logins : undefined,
    browserSites: r.browser && r.browser_logins && r.browser_sites ? safeJson(r.browser_sites, undefined) : undefined,
    memoryCap: r.memory_cap ?? undefined,
    memoryCapBaseline: r.memory_cap_baseline ?? undefined,
    memoryCapBaselineStartedAt: r.memory_cap_baseline_started ?? undefined,
    swapAllowance: r.swap_allowance ?? undefined,
    memoryPeakSince: r.memory_peak_since ?? undefined,
    memoryPeakClearedAt: r.memory_peak_cleared_at ?? undefined,
    hibernatedAt: r.hibernated_at ?? undefined,
    exportedAt: r.exported_at ?? undefined,
    rebuildHookDue: r.rebuild_hook_due ?? undefined,
    rebuildOnStart: r.rebuild_on_start ?? undefined,
    webOnlyIfNoBot: r.web_only_if_no_bot ? true : undefined,
    hibernate: r.hibernate === 'never' ? 'never' : undefined,
    wokenAt: r.woken_at ?? undefined,
    hibernateMark: typeof r.hibernate_mark === 'number' ? r.hibernate_mark : undefined,
    embedMode: r.embed_mode === 'shared' ? 'shared' : undefined,
    appliedEmbedMode: r.applied_embed_mode === 'shared' ? 'shared' : r.applied_embed_mode === 'baked' ? 'baked' : undefined,
    embedIndexedAt: r.embed_indexed_at ?? undefined,
    embedIndexError: r.embed_index_error ?? undefined,
    parentAgentId: r.parent_agent_id ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToAIProfile(r: any): AIProfile {
  return {
    id: r.id,
    ownerId: r.owner_id,
    name: r.name,
    vendor: r.vendor,
    kind: r.kind,
    model: r.model,
    models: r.models ? safeJson(r.models, undefined) : undefined,
    baseUrl: r.base_url ?? undefined,
    secretRef: r.secret_ref ?? undefined,
    shared: !!r.shared,
    mgmtLlm: !!r.mgmt_llm,
    defaultSource: !!r.default_source,
    createdAt: r.created_at,
  };
}
