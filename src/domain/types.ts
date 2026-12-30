/**
 * Core domain types. These mirror §4 and §11.4 of the spec.
 *
 * Naming note: the *workspace* (agent files + memory) is decoupled from the
 * *runtime* (the container that runs OpenClaw). Everything here treats runtimes
 * as disposable and workspaces as durable — that decoupling is what makes
 * re-hosting (§5.4) and, later, hibernation (§8) cheap.
 */

export type AgentState =
  | 'PROVISIONING'
  | 'RUNNING'
  | 'REBUILDING'
  | 'STOPPED'
  | 'ARCHIVED'
  | 'DELETING'
  | 'DELETED'
  | 'FAILED';

/** Where a runtime lives. Cloud is the default; Local is a user's own box. */
export type HostKind = 'cloud' | 'local';

/**
 * How the agent's model access is authenticated.
 *
 * `api_key`   — an Anthropic (or Google) API key. Fully supported.
 * `subscription` — a Claude Pro/Max OAuth session. Supported for an agent
 *   running on the *owner's own* machine only; see docs/ai-profiles.md for why
 *   we do not copy these into managed cloud runtimes.
 */
export type AIProfileKind = 'api_key' | 'subscription';

/**
 * `local` is a model server you run yourself (Ollama today). It is the only
 * vendor with no credential at all — nothing to store, nothing to inject, and
 * nothing leaves the machine.
 */
export type AIVendor = 'anthropic' | 'google' | 'openai' | 'local';

/**
 * An owner-defined agent class: a reusable tier that carries a model and/or an
 * AI source. Assigning a class to an agent writes those onto the agent (via its
 * normal aiProfileId/model fields); editing a class re-applies to its members.
 * Either field may be blank (a model-only class leaves the source per-agent).
 */
export interface AgentClass {
  id: string;
  ownerId: string;
  name: string;
  model?: string;
  aiProfileId?: string;
  /** Runtime image tag members run on (applied on rebuild); unset = fleet default. */
  image?: string;
  /** Memory cap members' containers get ("4g") unless they carry their own; unset = fleet default. */
  memoryCap?: string;
  /** Swap members may use on top of their cap ("2g", or "off") unless they carry their own; unset = fleet setting (swap.ts). */
  swapAllowance?: string;
  createdAt: string;
}

export interface AIProfile {
  id: string;
  ownerId: string;
  name: string;
  vendor: AIVendor;
  kind: AIProfileKind;
  /** Model id to hand OpenClaw, e.g. "claude-opus-5". */
  model: string;
  /**
   * Further models of the same vendor the agent may switch to in chat
   * (OpenClaw's /model picker). `model` stays the default; order is the
   * picker's order.
   */
  models?: string[];
  /**
   * Where a `local` vendor's model server listens, as the AGENT sees it —
   * containers can't reach the host's loopback, so this is typically the
   * docker bridge (http://172.17.0.1:11434).
   */
  baseUrl?: string;
  /**
   * Reference into the SecretStore — never the secret itself. Absent for
   * subscription profiles: the OAuth credential stays on the host machine
   * (~/.claude) and is mounted, never copied into Hatchabot's store.
   */
  secretRef?: string;
  /**
   * Owner's pick: the management chat's LLM rides THIS source, via the control
   * plane's server-side proxy (the credential never reaches the bot process).
   * Single-select per owner; needs a portable anthropic credential (api key or
   * setup-token) — machine-login and local sources can't back a raw API call.
   */
  mgmtLlm?: boolean;
  /** Installation-wide default source for NEW agents (single-select). */
  defaultSource?: boolean;
  /**
   * Owner opted in to every account on this installation using this source
   * for THEIR agents — deliberately sharing a Max subscription (or a key)
   * with the family. Off by default: sharing spend is an explicit act.
   */
  shared?: boolean;
  createdAt: string;
}

/**
 * A local sign-in account (HATCHABOT_AUTH=accounts): username + scrypt-hashed
 * password, no cloud identity provider. `id` is the owner id every other table
 * scopes by — an account owns agents exactly as an identity subject does.
 */
export interface LocalAccount {
  id: string;
  username: string;
  displayName?: string;
  pwHash: string;
  pwSalt: string;
  /** Account #1: may create, reset and remove the others. */
  hostOwner: boolean;
  disabled: boolean;
  createdAt: string;
  /** Set while the account is waiting for its person to choose a password. */
  claimCode?: string;
  claimExpires?: string;
  /** scrypt of the account's recovery code; the code itself is never stored.
   *  One use: spent (and replaced) when it resets the password. */
  recoveryHash?: string;
  recoverySalt?: string;
  recoveryCreatedAt?: string;
}

export interface Agent {
  /** The password-mode owner once owned this agent and needs a separate member transcript. */
  transferredLocalOwner?: boolean;
  id: string;
  ownerId: string;
  name: string;
  /** Slug used for the OpenClaw agent id and workspace directory. */
  slug: string;
  state: AgentState;
  /** Plain-English reason, set when state is FAILED. Shown in the app. */
  stateReason?: string;
  aiProfileId: string;
  hostId: string;
  /** Opaque handle the RuntimeProvider uses to address this runtime. */
  runtimeRef?: string;
  /** Persona seed used at provision time. */
  persona: string;
  /** Original description verified against the current layer. Null withholds it; absent on an ordinary agent. */
  memberPersona?: string | null;
  /** One-to-many agents share MEMORY.md across members (§12.5). */
  sharedMemory: boolean;
  /** Anyone who finds the bot may knock and wait for approval. Off by
   *  default: only invitees and people the owner already knows get through. */
  allowKnocks?: boolean;
  /** Asleep since (hibernate.ts): stopped by the idle sweep, started again on a message, a console, an ask. */
  hibernatedAt?: string;
  /** Identifies this sleep across delayed Telegram reads, even when the clock repeats. */
  hibernateSleepId?: string;
  /** A copy may run elsewhere (including downloads from before the purpose choice); its bot is not parked on delete (transfer.ts). Cleared when it runs again. */
  exportedAt?: string;
  /** Moved while stopped, so its new container has not run its rebuild hook yet: run at its next start (moveHost.ts). */
  rebuildHookDue?: string;
  /** A change only a new container picks up was made while it stood stopped or asleep (since this time): its next start or wake is a rebuild (HB-0411). */
  rebuildOnStart?: string;
  /** A restore, clone, child or import: with no bot free its setup goes on web-only, not on a token prompt, at a Retry too. Cleared once it runs. */
  webOnlyIfNoBot?: boolean;
  /** `never`: this agent stays awake whatever the machine's idle rule says. */
  hibernate?: 'never';
  /** When it was last woken: the idle clock restarts here, so a woken agent is not put straight back. */
  wokenAt?: string;
  /** The Telegram update that was already waiting when it went to sleep; only a newer one is mail. */
  hibernateMark?: number;
  /**
   * Optional per-agent model override, chosen from the profile's model menu.
   * Absent = follow the profile's default. Ignored for local profiles (only
   * one local model fits in memory), so it never applies there.
   */
  model?: string;
  /**
   * Legacy read-only host folders. Superseded by DataSource (kind 'folder',
   * access 'ro') but kept working untouched: existing agents' mounts must not
   * churn. New folders — including writable ones — are DataSources.
   */
  sharedPaths?: string[];
  /**
   * Set once this agent has been moved to another server. Its runtime here is
   * a stale copy: starting it would make two pollers fight over one bot token.
   */
  migratedTo?: string;
  /**
   * Pin this agent to a specific runtime image (e.g. a candidate build under
   * test, or a derived image with extra system packages). Absent = the host's
   * default (:latest), which is what fleet-wide promote moves. Applied on the
   * next rebuild, like a model change.
   */
  image?: string;
  /** Memory cap on its container ("4g"); unset = its class's, else the fleet default. Applied live and kept across rebuilds. */
  memoryCap?: string;
  /** Swap on top of the cap ("2g", or "off"); unset = its class's, else HATCHABOT_AGENT_SWAP.
   *  Given only where the host compresses swap (swap.ts). Applied live and kept across rebuilds. */
  swapAllowance?: string;
  /** Cap hits the container had recorded when the cap was last set — hits before that are old news. */
  memoryCapBaseline?: number;
  /** When the container the baseline was read from started (docker State.StartedAt): another
   *  start counts its cap hits from zero, whatever their number (HB-0234). */
  memoryCapBaselineStartedAt?: string;
  /** The high-water mark kept since the owner last cleared the peaks (Resources), and when. */
  memoryPeakSince?: number;
  memoryPeakClearedAt?: string;
  /** The AI profile the runtime was last configured with (vs the desired one). */
  appliedProfileId?: string;
  /** The model that configuration actually used. */
  appliedModel?: string;
  /** The applied source before its last change, and when that change was applied. */
  appliedProfilePrevId?: string;
  appliedProfileAt?: string;
  /** Owner-defined organization: an optional group label, and a manual order
   *  (ascending) used within the group. Absent group = "ungrouped". */
  group?: string;
  /** The agent class (model/source tier) this agent belongs to, if any. */
  classId?: string;
  /** Its picture on the home screen: one emoji, and a #rrggbb tint behind it.
   *  Absent until chosen (by the owner, or picked from the name). Cosmetic. */
  icon?: string;
  iconColor?: string;
  /** What was being flagged when the owner cleared it from Alerts (a fingerprint the app computes); unset = nothing cleared. */
  attentionAck?: string;
  /** No Telegram bot: talked to only through Hatchabot (the OpenClaw console).
   *  Provisioning skips the bot step; one can be added (or removed) later. */
  webOnly?: boolean;
  /** This account's management agent (docs/ops-agent-design.md): jailed
   *  network, locked-down tools, a propose-only key. One per owner. */
  ops?: boolean;
  sortOrder?: number;
  /** Setup fields this agent's shares/templates ask the importer to fill. */
  parameters?: TemplateParam[];
  /** The values currently applied (imported agents) — editable, re-rendered. */
  paramValues?: Record<string, string>;
  /** The raw placeholder-bearing layer the values render into: template
   *  SOUL/AGENTS text + persona, kept so values can be changed LATER without
   *  a re-import. Absent on agents that aren't configured template copies. */
  paramFiles?: { soul?: string; agents?: string; persona?: string };
  /** Absent before setup. Afterwards only matching originals can travel between accounts.
   *  `checked` (HB-1948): the hash of each original known not to have come
   *  through a link (captured since v2.209.0, imported from a file, or looked
   *  at by its owner). One saved before has none: a Download or Send leaves it
   *  out until its owner looks. Bound to the text: it counts only while it
   *  equals the original's hash. */
  templateFileHashes?: { soul?: string; agents?: string; checked?: { soul?: string; agents?: string } };
  /** Telegram group-chat access; absent = OpenClaw's default (members-only). */
  groupAccess?: GroupAccess;
  /** Telegram rich-message formatting. Absent = Hatchabot's managed default
   *  (ON — OpenClaw's own unset default is off); false = plain text. */
  richMessages?: boolean;
  /** Biggest file it may send on any app, in MB; unset = the machine's default per app. */
  filesMaxMb?: number;
  /** Allow OpenClaw cron TRIGGER SCRIPTS (cron.triggers.enabled): a headless,
   *  zero-token condition script decides whether a scheduled task fires — the
   *  way an inbox poll wakes only when mail exists. Runs inside the agent's own
   *  container with its tool policy; off by default. */
  cronTriggers?: boolean;
  /** Selected Hatchabot library skills. Unset keeps the legacy gog seed and upstream flags. */
  curatedSkills?: string[];
  /** Explicit selection last accepted by the runtime; unset means not yet known. */
  appliedCuratedSkills?: string[];
  /** Its own browser for OpenClaw's browser tool (src/orchestrator/console/browser.ts). Off by default. */
  browser?: boolean;
  /** Keep its logins (HB-0680): the id of the browser profile it keeps on disk; unset, its browser keeps nothing past a restart. */
  browserLogins?: string;
  /** The sites its sign-in panel opened while it keeps that profile, newest first. */
  browserSites?: Array<{ site: string; at: string }>;
  /** Which engine does its semantic memory search: the one baked into the
   *  image (default), or the machine's shared service. Applies on rebuild. */
  embedMode?: 'baked' | 'shared';
  /** What the running container was actually built with. */
  appliedEmbedMode?: 'baked' | 'shared';
  /** When its memory index was last rebuilt for the engine it runs on, and
   *  why the last attempt failed, if it did. */
  embedIndexedAt?: string;
  embedIndexError?: string;
  /** Lineage: the same-installation master this agent was derived from. */
  parentAgentId?: string;
  /** Host port publishing the agent's own OpenClaw Control UI (debug). */
  gatewayPort?: number;
  /** Gateway auth token for that Control UI. */
  gatewayToken?: string;
  gatewayHandover?: 'check' | 'historical-check' | 'owed' | 'possibly-owed' | 'verifying';
  /**
   * Set while provisioning is parked on a human step (e.g. the user must
   * paste a bot token). The app renders this as an actionable card; resuming
   * provisioning clears it.
   */
  pendingAction?: PendingAction;
  createdAt: string;
  updatedAt: string;
}

export interface PendingAction {
  type: 'bot_token';
  instructions: string;
  /**
   * A token was pasted and is held (on disk) for setup to take: the agent is
   * not waiting on its owner. Setup clears the step when it takes the token,
   * or asks again (without this) when it cannot.
   */
  received?: boolean;
}

/**
 * One thing an agent can access, unified across kinds so "what data does this
 * agent have?" has a single answer. The agent sees it at `/data/<mountName>`.
 *
 * - `folder` — a host directory bind-mounted (`hostPath`). `ro` is kernel-safe;
 *   `rw` lets the agent write to your disk and is gated + warned.
 * - `git` — a repo cloned into the agent's volume (`repoUrl`), edited/committed
 *   there. One ed25519 deploy key is generated either way (private half in the
 *   SecretStore `secretRef`, public half shown via `pubKey`). `access` records
 *   intent and drives the setup hint; whether the clone can actually push is
 *   decided by the "Allow write access" box when the key is registered on the
 *   host — Hatchabot does not itself block a push.
 */
export interface DataSource {
  id: string;
  agentId: string;
  kind: 'folder' | 'git';
  access: 'ro' | 'rw';
  /** Where the agent sees it: `/data/<mountName>`. Unique per agent. */
  mountName: string;
  hostPath?: string;
  /** Bind at the ORIGINAL host path inside the container instead of
   *  `/data/<mountName>`. Set when adopting an OpenClaw agent, so its existing
   *  references to absolute paths (in prompts, memory, and crons) still resolve. */
  mountAtHostPath?: boolean;
  /** A git repository supplied by a setup answer. Older rows have no origin recorded. */
  setupBinding?: boolean;
  repoUrl?: string;
  secretRef?: string;
  pubKey?: string;
  /** git only: why the last clone/refresh failed (usually the deploy key isn't
   *  on the repo host yet). Cleared on the next successful sync. */
  syncError?: string;
  /** A repo's: since when it has been whole on the agent. Undefined: it is not yet. */
  onAgentSince?: string;
  /** git only: when the last clone/refresh was attempted. */
  syncedAt?: string;
  createdAt: string;
}

/**
 * A per-agent environment variable, injected into the runtime at provision time
 * — an API key or config the agent's own tools need (e.g. a market-data key).
 * The value is treated as a secret: it lives in the SecretStore (`secretRef`),
 * is never returned by the API, and is write-only from the app (only the name is
 * shown). Applies on the next rebuild. Managed AI credentials always win over a
 * same-named var, and a small reserved set is refused at the API.
 */
export interface AgentEnvVar {
  id: string;
  agentId: string;
  name: string;
  secretRef: string;
  createdAt: string;
}

export interface Host {
  id: string;
  ownerId: string;
  kind: HostKind;
  /** Provider key, e.g. "mock", "local-docker", "gce". */
  provider: string;
  name: string;
  /** Provider-specific settings (project id, zone, docker socket, ...). */
  settings: Record<string, unknown>;
  createdAt: string;
}

/**
 * A setup field a template's author declares on their agent (sharing Phase 2a):
 * the importer fills it and the value replaces `{{key}}` placeholders in the
 * seeded SOUL.md/AGENTS.md (and persona). Definitions and defaults only —
 * never the author's own filled values.
 */
export interface TemplateParam {
  key: string;
  label: string;
  help?: string;
  required: boolean;
  type: 'text' | 'longtext' | 'choice' | 'multichoice' | 'boolean';
  default?: string;
  options?: string[];
  /** soul/agents: {{key}} file substitution. env: write-only env var named
   *  KEY-uppercased. datasource: a git repo URL that becomes the imported
   *  copy's own git data source. */
  target: 'soul' | 'agents' | 'env' | 'datasource';
}

/**
 * How an agent treats Telegram GROUP chats. DM pairing stays the core access
 * model; groups layer on top of it:
 *  - 'off'     — the agent ignores groups entirely.
 *  - 'members' — (OpenClaw's own default) only already-admitted members are
 *                answered in groups; an accidental addee is ignored.
 *  - 'room'    — ONE bound group id is open: being in that room is the
 *                invite (mention-gated). Never channel-wide — the accident
 *                blast radius is exactly one room the owner chose.
 */
export interface GroupAccess {
  mode: 'off' | 'members' | 'room';
  /** Telegram chat id of the bound room (mode 'room'), e.g. "-1001234…". */
  roomId?: string;
}

export type DerivedImageStatus = 'BUILDING' | 'READY' | 'FAILED';

/**
 * A runtime image an owner built `FROM hatchabot-runtime:<base>` plus their own
 * Dockerfile lines — for system packages a volume install can't provide (apt,
 * root-level setup). The Dockerfile snippet is kept so the image can be rebuilt
 * against a newer base after a fleet promote. Host-owner scoped: building runs
 * a Dockerfile on this box, a privilege the local-host owner already has.
 */
export interface DerivedImage {
  /** kebab name, unique on this host; the tag is `hatchabot-runtime:derived-<name>`. */
  name: string;
  /** The full image tag docker built (what an agent pins to). */
  tag: string;
  /** Base tag it was built FROM (e.g. "hatchabot-runtime:latest"). */
  base: string;
  /**
   * System packages laid on the base before the owner's lines: an imported
   * image's base had them and the one here does not (HB-0986). Not part of
   * the lines, so their cap (8000) is the owner's alone. Absent or empty: none.
   */
  basePackages?: string[];
  /** The owner's Dockerfile lines, appended verbatim after the FROM. */
  dockerfile: string;
  buildId?: string;
  status: DerivedImageStatus;
  /** Last build error (FAILED), else null. */
  error: string | null;
  /** Owner who created it (audit; the feature is host-owner gated). */
  createdBy: string;
  createdAt: string;
  /** Last successful build, or null if never built. */
  builtAt: string | null;
  /**
   * The machine of the record's own build, whose image `base` names
   * (HB-1572): DERIVED_HERE for this machine, a runner's host id, or null
   * when it is not known (a record from before v2.211.0, one an older
   * release has written since, or one of a runner since removed). Absent
   * reads as null.
   */
  machine?: string | null;
}

/** This machine, as a derived image's record names the machine of its own build (never the local host row's id). */
export const DERIVED_HERE = 'here';

/** What a derived image's build cut off by a restart says, where a Rebuild here is what repairs it (failInterruptedDerivedRows, and a Rebuild here of a record built elsewhere, HB-1572). */
export const INTERRUPTED_REBUILD = 'interrupted by a restart — press Rebuild';

export type ChannelKind = 'telegram' | 'slack' | 'discord';

export interface CapabilitySettings {
  slug: string;
  search?: 'brave' | 'duckduckgo';
  needsBrave?: boolean;
  searchPolicy?: { own: string[]; fleetOn: boolean; fleetKey?: string; awaitingFleetKey?: boolean };
  plugins: string[];
  memory: 'local' | 'openai-compatible';
  channels: Array<{ kind: ChannelKind; accountId: string; identity?: string }>;
  tools: string[];
}

export interface AgentHealth {
  reachable: boolean;
  status: 'healthy' | 'degraded' | 'unreachable';
  ok?: boolean;
  eventLoop?: { degraded: boolean; reasons: string[] };
  telegram?: {
    connected: boolean;
    running: boolean;
    lastError: string | null;
    reconnectAttempts: number;
    lastEventAt?: number;
    lastInboundAt?: number;
    lastOutboundAt?: number;
  };
  pluginErrors?: string[];
  /** Discord or Slack reporting itself not connected (Telegram has its own block above). */
  disconnected?: Array<'discord' | 'slack'>;
  checkedAt?: number;
}


export interface Channel {
  id: string;
  agentId: string;
  kind: ChannelKind;
  /** OpenClaw account id — for Telegram this is the bot username. */
  accountId: string;
  /** Reference into the SecretStore holding the bot token. */
  secretRef: string;
  /** Deep link handed to the user once the agent is live. */
  deepLink: string;
  createdAt: string;
  /** Per-channel settings (room access, team/server name). Slack and Discord only so far. */
  settings?: Record<string, unknown>;
}

export type MemberRole = 'owner' | 'admin' | 'user';

export interface Membership {
  id: string;
  agentId: string;
  userId: string;
  role: MemberRole;
  /** Human-readable name, shown in the app's member list. */
  displayName?: string;
  /** Telegram user id, once linked. Drives the bot allowlist (§12.4). */
  channelUserId?: string;
  status: 'active' | 'revoked';
  invitedBy?: string;
  joinedAt?: string;
  /** May talk to the agent from the web app (as its owner — see docs/features.md). */
  webChat?: boolean;
}

/** A Discord or Slack bot parked in the pool for reuse (orchestrator/channels/discordPool.ts), as the store keeps it. */
export interface DiscordBotRow {
  applicationId: string;
  botUserId?: string;
  botName?: string;
  secretRef: string;
  /** null = shared with everyone on this machine. */
  ownerId: string | null;
  servers: Array<{ id: string; name: string }>;
  warnings: string[];
  addToServerUrl?: string;
  checkedAt?: string;
  addedAt: string;
  /** Whom the bot wrote to for its previous agent — told "this bot is now X" on reuse. */
  priorChatIds?: string[];
  /** The archived agent this bot is kept for: restore takes it back unless someone else did. */
  archivedFor?: string;
  /** Which app the bot is for. Discord when absent (the pool began as Discord's). */
  kind?: 'discord' | 'slack';
}

export type OpKind =
  | 'move-host'
  | 'migrate'
  | 'import'
  | 'restore-backup'
  | 'restore-snapshot'
  | 'provision'
  | 'rebuild'
  | 'archive'
  | 'unarchive'
  | 'app-install'
  | 'app-update'
  | 'app-rollback'
  | 'install-image'
  | 'base-build'
  | 'backup-run'
  | 'restore-drill'
  | 'adopt-workspace';
