/**
 * §7.4: the Provider interface is non-negotiable even though only one provider
 * is wired at launch. Everything the control plane knows about a runtime goes
 * through here — no provider-specific types leak into the orchestrator.
 */
import { createHash } from 'node:crypto';
import type { GroupAccess } from '../domain/types.js';

import { ProviderError, type ContainerStats } from '../domain/runtimeHost.js';
import type { EmbedderHost, EmbedKeyFiles } from '../domain/embedding.js';

export { ProviderError, type ContainerStats } from '../domain/runtimeHost.js';
export { EmbedderUntouchedError, type ContainerState, type EmbedderHost, type EmbedderSpec, type EmbedderStatus, type EmbedKeyFiles } from '../domain/embedding.js';

export interface RuntimeSpec {
  /** Revision stamped on this replacement when the provider creates it. */
  buildRevision?: string;
  /** Values from the previous configuration to mask in seed diagnostics. Never sent to the seed. */
  seedRedactions?: string[];
  /** The saved credential could not be matched. Keep raw seed output private. */
  omitSeedOutput?: boolean;
  /** Confirm the renewal destination immediately around the seed writer's Docker call. */
  checkSeedDaemon?: () => Promise<void>;
  /** Container the rebuild is authorized to remove at previousRef. */
  predecessorRef?: string | null; // null when the tracked rebuild observed no predecessor
  /** Stable id of the agent this runtime serves. */
  agentId: string;
  /** OpenClaw agent id / workspace directory name. */
  slug: string;
  /**
   * Rendered OpenClaw config fragment plus workspace seed files. The provider
   * is responsible for getting these onto the runtime's persistent volume.
   */
  workspace: WorkspaceSeed;
  /** An optional setup step failed. The provider supplies a fixed step name, never arguments or command output. */
  onSetupWarning?: (step: string) => void;
  /** Environment injected at boot — resolved secrets live here, briefly. */
  env: Record<string, string>;
  /** Container hostname (`<agent>.<host>`), so "where am I running?" asked of
   *  the agent has a true, always-current answer. Optional: providers without
   *  a hostname concept ignore it. */
  hostname?: string;
  /**
   * Image override for THIS runtime — an agent pinned to a candidate build or
   * a derived image with extra packages. Absent = the provider's default,
   * which is what fleet-wide promote moves.
   */
  image?: string;
  /** Destination CPU ceiling decided before stopping a predecessor. Null means unlimited. */
  cpuLimit?: number | null;
  /** Memory cap for the container ("4g"); absent = the provider's default. */
  memory?: string;
  /**
   * Swap the container may use ON TOP of `memory` ("2g"); absent = none. A
   * provider gives it only where its host compresses swap (zswap or zram,
   * see domain/swap.ts) and otherwise runs the container without swap.
   */
  memorySwap?: string;
  /**
   * Set when this spec re-provisions an existing runtime (rebuild, retry).
   * The provider MUST keep using the same underlying storage so the agent's
   * memory survives; the returned ref stays equal to this one.
   */
  previousRef?: string;
  /**
   * Ports to publish host→container (e.g. the agent's Control UI). Providers
   * that cannot publish (mock) ignore these.
   */
  ports?: Array<{ host: number; container: number }>;
  /**
   * Host directories to expose inside the runtime. Used for subscription auth:
   * the owner's ~/.claude is mounted so every agent on the box shares the one
   * OAuth credential in place (same file, same host — refresh stays coherent).
   * Providers that cannot mount (mock, future remote clouds) ignore these.
   */
  hostMounts?: HostMount[];
  /**
   * Run with no route to anywhere but this host: no internet, no DNS, no other
   * containers, and no published ports (the management agent's jail).
   */
  isolated?: boolean;
}

export interface HostMount {
  source: string;
  target: string;
  readonly?: boolean;
}

/** A spec ready to provision. Render from its final patch when the provider stages the seed. */
export interface ProvisionSpec extends RuntimeSpec {
  renderSeedScript(workspace: WorkspaceSeed, seedBase: string): {
    script: string;
    /** Indexed by the command number in the seed's stderr marker. */
    optionalWarnings: Array<string | undefined>;
    /** Exact ERR trap labels emitted for this workspace. */
    failureSteps?: readonly string[];
  };
}

export interface WorkspaceSeed {
  /** Relative path -> file contents, written into the agent's workspace. */
  files: Record<string, string>;
  /**
   * Files (keys of `files`) that replace what OpenClaw's `agents add`
   * scaffolded when the workspace is created in this build — a template's,
   * a clone's or the manager's own SOUL.md/AGENTS.md/USER.md. On every later
   * build they are guarded like the rest: never overwritten.
   */
  replaceScaffold?: string[];
  /**
   * Surgical patch applied to the runtime's openclaw.json. We deliberately
   * do not template the whole file — see src/openclaw/configWriter.ts.
   */
  configPatch: OpenClawConfigPatch;
}

export interface OpenClawConfigPatch {
  agentId: string;
  /** The agent's own file ceiling in MB, when it differs from the machine's (each app still caps it at its limit). */
  filesMaxMb?: number;
  /** The agent's Hatchabot name. OpenClaw otherwise shows the slug, so the
   *  console named every agent something the owner never called it. */
  displayName?: string;
  /** Bare model id, e.g. "claude-opus-4-8". Prefixing is the writer's job. */
  model?: string;
  /**
   * OpenClaw's command owners (commands.ownerAllowFrom), as "telegram:<id>",
   * "discord:<id>", "slack:<id>": the Hatchabot owner's own ids. Left empty,
   * OpenClaw made the FIRST sender approved by pairing the owner — a member,
   * on three live agents — with the cron/gateway tools and /restart, /update
   * (promise review, 2026-09-29). Undefined = leave the key alone.
   */
  commandOwners?: string[];
  /**
   * Every model the agent may use, primary first, bare ids. Drives the
   * runtime's model allowlist and the /model picker in chat.
   */
  models?: string[];
  /**
   * How the runtime authenticates to the model vendor.
   * `oauth-claude-cli` — OpenClaw drives the Claude Code CLI, which reads the
   *   subscription credential from the mounted ~/.claude.
   * `api-key` — key arrives via env (ANTHROPIC_API_KEY / GEMINI_API_KEY).
   */
  authMode: 'oauth-claude-cli' | 'api-key';
  /**
   * `anthropic` (default) or `ollama` — a model server the owner runs. The
   * writer prefixes model refs with this and, for ollama, emits the provider
   * block pointing at `baseUrl`.
   */
  provider?: 'anthropic' | 'google' | 'openai' | 'ollama';
  /** Where the local model server listens, as the container sees it. */
  baseUrl?: string;
  /**
   * `claude setup-token` value for subscription auth without a mountable
   * ~/.claude (macOS hosts). Registered into OpenClaw's auth store at seed
   * time; models then ride the native anthropic provider.
   */
  setupToken?: string;
  /**
   * When set, the container gateway binds 0.0.0.0 behind token auth so the
   * provider can publish its port — the per-agent Control UI debug door.
   */
  gatewayToken?: string;
  /**
   * The console with identities (openclaw/consoleIdentity.ts): with a
   * gatewayToken, the gateway trusts Hatchabot's console proxy to name the
   * person (owner or web-chat guest) instead of taking a shared token, and
   * the token becomes the loopback-only password. Absent = token auth, as before.
   */
  console?: { trustedProxies: string[]; ownerIdentity: string; guestIdentities: string[] };
  /** cron.triggers.enabled — see Agent.cronTriggers. Written convergently. */
  cronTriggers?: boolean;
  /** Explicit library selection; absent leaves upstream skill enablement untouched. */
  curatedSkills?: string[];
  /** Its own browser: OpenClaw attaches to it (browser.ts). Unset or false: the browser tool is off. Written convergently. */
  browser?: boolean;
  /** OpenClaw's agents.defaults.userTimezone (IANA): timestamps, schedules and "now" in the prompt. Undefined = leave it. */
  userTimezone?: string;
  /**
   * Semantic memory search through the machine's embedding service instead of
   * the engine baked into the image (src/embedder). Absent = baked, as today.
   */
  embed?: { baseUrl: string; token: string; model: string };
  /** The image's OpenClaw version: which config keys memory search lives under. */
  openclawVersion?: string;
  /** The management agent: lock its tools down to Hatchabot's tool server
   *  (an HTTP MCP server reached with its propose-only key) plus its memory. */
  ops?: { mcpUrl: string; token: string };
  telegram?: {
    accountId: string;
    botToken: string;
    /**
     * 'pairing'  — fresh agent: first contact triggers a pairing request the
     *              control plane approves (the §12.4 claim flow).
     * 'allowlist' — members already known; enforce allowFrom.
     */
    dmPolicy: 'pairing' | 'allowlist';
    allowFrom?: string[];
    /** Group-chat access. Absent converges to members-only on rebuild. */
    groupAccess?: GroupAccess;
    /** Rich Telegram formatting; written unconditionally (true unless the
     *  owner turned it off), so the fleet converges on rebuild. */
    richMessages?: boolean;
    /** Reach Telegram through this HTTP proxy (the management agent's jail). */
    proxy?: string;
  };
  /**
   * Messaging plugins the image carries (label org.hatchabot.channels). Slack
   * and Discord config is written only for these — agents on an image without
   * them get exactly the commands they always did.
   */
  channelPlugins?: string[];
  /** Other plugins the image bakes (label org.hatchabot.plugins), linked at seed
   *  time: `duckduckgo` on OpenClaw 2026.8+, where web search is no longer bundled. */
  bakedPlugins?: string[];
  /** Web search named for this agent; unset names none, so a Brave key in its container wins (webSearch.ts). */
  searchProvider?: 'duckduckgo';
  /** See RuntimeInfo.pluginInstall. Absent = link. */
  pluginInstall?: 'link' | 'npm';
  /**
   * The agent has a Brave key in its environment (the fleet's or its own): the
   * Brave plugin is installed from the image's cache when its volume has none
   * (HB-1597). Only that it has one; the key never reaches the seed.
   */
  needsBrave?: boolean;
  slack?: {
    botToken: string;
    appToken: string;
    /** As for Telegram: `allowlist` once somebody is admitted (strangers are dropped in silence), `pairing` only while nobody is or the owner allows knocks. Absent = pairing. */
    dmPolicy?: 'pairing' | 'allowlist';
    allowFrom: string[];
    rooms: ChannelRooms;
    /** The channels the app is in (ids, from the last check): the rooms of `members` mode. */
    servers?: string[];
  };
  discord?: {
    token: string;
    applicationId: string;
    dmPolicy?: 'pairing' | 'allowlist';
    allowFrom: string[];
    rooms: ChannelRooms;
    /** The servers the bot is in (ids, from the last check): the rooms of `members` mode. */
    servers?: string[];
    /** Reach Discord through this HTTP proxy (the management agent's jail). */
    proxy?: string;
  };
}

/** Where a Slack or Discord agent answers besides DMs: nowhere, or one room (members only, @mention). */
/** Where a Slack/Discord bot answers besides DMs: nowhere, one room by id, or
 *  (Discord) every server it is in — admitted people only, @mention-gated, the
 *  same three answers Telegram's group setting has. */
export type ChannelRooms = { mode: 'off' } | { mode: 'members' } | { mode: 'room'; roomId: string };

/** A Rebuild replacing an inherited credential checks the gateway on its identified container. */
export interface GatewayHealthCredential {
  instanceRef: string;
  mode: 'token' | 'password';
  value: string;
}

export type RuntimeStatus =
  /** The runtime host itself could not be reached — say nothing about the agent. */
  | { phase: 'unknown' }
  | { phase: 'absent' }
  /** Its process quit and Docker starts it again, over and over while it keeps quitting: between two tries. */
  | { phase: 'starting'; buildRevision?: string; instanceRef?: string }
  | { phase: 'running'; healthy: boolean; gatewayAuthenticated?: true; buildRevision?: string; instanceRef?: string }
  | { phase: 'stopped'; buildRevision?: string; instanceRef?: string }
  /** Paused, dead or being removed. */
  | { phase: 'error'; message: string; buildRevision?: string; instanceRef?: string };

/**
 * The container an answer that was asked to identify it names, whatever it
 * is doing: none where there is none, or where its machine did not answer.
 */
export function containerIn(status: RuntimeStatus): string | undefined {
  return status.phase === 'unknown' || status.phase === 'absent' ? undefined : status.instanceRef;
}

/** The provider positively knows it never dispatched the command. */
export class CommandNotStartedError extends ProviderError {}

export interface ExecResult {
  /** The client lost part of the output. Its captured text may end inside a credential. */
  incomplete?: boolean;
  code: number;
  stdout: string;
  stderr: string;
  /** The command was killed for taking too long — a hung daemon, not a
   *  command that ran and failed. Callers must not read "gone" into it. */
  timedOut?: boolean;
  /** Not run at all: the remote machine did not answer a quick connect
   *  (asleep or offline). Shaped like a timeout, so it never reads as "gone". */
  unreachable?: boolean;
  /** Not run: the volume is not there. Mounting it would have made it, empty,
   *  and answered as if the agent had no files or the write had worked
   *  (HB-0332, HB-0373). */
  volumeMissing?: boolean;
  /** The client was ended by a signal it was not sent for a timeout: its one-shot may run on. */
  signalled?: boolean;
}

export interface ImagesInUse {
  containers: { name: string; imageId: string; state: string }[];
  tags: { tag: string; imageId: string }[];
}

export interface PortableStateInspection {
  bytes: number;
  omittedEnv: string[];
  telegramEnv?: boolean;
  /** Of the agent's own, though no chat app's token: variables in its settings and key files, and key files left out whole (HB-2133). */
  leftOut?: { names: string[]; files: string[]; apps?: string[] };
  image?: string;
}

export const WORKSPACE_DIR_TEMPLATE = '/home/node/.openclaw/agents/{slug}/agent';

export interface PortableCopyConfig {
  slug: string;
  purpose: 'keep' | 'run-elsewhere';
  /** Recreate only the agent registration when its shared Telegram bot cannot travel. */
  registrationOnly: boolean;
  telegram?: string;
  telegramDigest?: string;
  selector?: string;
  allowedEnv?: string[];
  /** SHA-256 of the tokens of its chat apps that are not in the copy: the line of a key file that holds one stays too. */
  appDigests?: string[];
  /** Image successfully used by the read-only preflight. */
  image?: string;
}

/**
 * What a runtime provider does. The members are what every provider does
 * (MockProvider too); what only some can do is a named capability below,
 * which a provider has whole or not at all (HB-1629): a caller asks once
 * (`provider.images`) and uses its methods, never probing each one. A
 * caller keeps its own words for a capability that is missing.
 */
export interface RuntimeProvider {
  readonly key: string;
  /** The default image (`<repository>:<tag>`); its repository is this fleet's, the one its runtime images are named in. */
  readonly image: string;

  /**
   * Create the runtime and its persistent volume, seed the workspace, and
   * leave it stopped. Must be idempotent: calling twice with the same spec
   * returns the same ref without creating a second runtime.
   */
  provision(spec: ProvisionSpec): Promise<{ runtimeRef: string; instanceRef?: string }>;

  /** The ref provision() would answer for this agent, before it has run: so a
   *  provision that failed after making the volume can still be torn down. */
  runtimeRefFor(spec: { agentId: string; slug: string }): string;

  start(runtimeRef: string): Promise<void>;
  stop(runtimeRef: string): Promise<void>;

  /** Tear down the runtime. The workspace volume survives unless purge=true. */
  destroy(runtimeRef: string, opts?: { purge?: boolean }): Promise<void>;

  status(runtimeRef: string, identify?: boolean, credential?: GatewayHealthCredential): Promise<RuntimeStatus>;

  /**
   * Which of these runtimes' volumes are on this provider's Docker now, from
   * one listing of its volumes: none made, no container asked. Throws when
   * Docker does not answer: none read is not none there. Reconcile asks it
   * before it takes this machine's every agent for gone (HB-1733), and a
   * setup or a rebuild before it makes an agent's volume again (HB-1739).
   */
  volumesThere(runtimeRefs: string[]): Promise<Set<string>>;

  /**
   * The containers on this provider's Docker that can still write into this
   * runtime's volume and are not Hatchabot's own (the agent's own container,
   * or a one-shot this install labelled): running, paused, restarting, or
   * made and not started (`docker cp` writes into its mounts), with the
   * volume mounted read-write; an exited one, or a read-only mount, cannot
   * (S14 review 1 #2). A copy into the volume made by hand, which may not
   * have finished (HB-1743): a held agent is not let go while one is there,
   * as its volume is there from the copy's first byte. One `docker ps`, and
   * one inspect of those it lists; throws when Docker does not answer.
   */
  othersOnVolume(runtimeRef: string): Promise<string[]>;

  /**
   * The docker context this provider's calls go to, named in what a person
   * is told when an agent's volume is not there (HB-1739); undefined for a
   * runner's, or with none set (DOCKER_HOST instead, or no pin).
   */
  dockerContext(): string | undefined;
  /**
   * The docker volume an agent's data is in on this provider (its runtime
   * ref's, by the install's prefix: `dockerNames`), named in the copy an
   * agent held by itself is told of (HB-1739 review 1 #3).
   */
  volumeName(runtimeRef: string): string;

  /**
   * Run an `openclaw` subcommand inside the runtime. This is how the control
   * plane talks to a live agent (pairing list/approve, config nudges) without
   * caring where the runtime physically lives.
   */
  /** Run an `openclaw …` command in the agent's container. `timeoutMs` overrides
   *  the provider's default for long turns (a memory checkpoint, a consult). */
  exec(runtimeRef: string, openclawArgv: string[], opts?: { timeoutMs?: number }): Promise<ExecResult>;

  /**
   * Run a shell script inside the runtime. Escape hatch for the few state
   * surgeries OpenClaw's CLI has no verb for (e.g. removing a revoked member
   * from the pairing allowlist file). Prefer exec() whenever a CLI verb exists.
   * `timeoutMs` overrides the provider's default (a web chat turn waits for the model).
   * `secret`: the script carries a secret, so it is sent over stdin (`bash -s`)
   * and never appears on a command line — argv is readable by every local
   * user through /proc (2026-09-30).
   */
  execShell(runtimeRef: string, script: string, opts?: { timeoutMs?: number; secret?: boolean; imageShell?: boolean }): Promise<ExecResult>;

  /**
   * Run a shell script against the agent's VOLUME in a one-shot container,
   * independent of the agent's own container — works while it is stopped,
   * and while it runs (durable state is all on the volume; writers must be
   * safe against concurrent reads). The volume is mounted at the same path
   * the agent sees it, so scripts use the same file paths either way. A volume
   * that is gone is reported (volumeMissing), never made.
   */
  execShellOnVolume(runtimeRef: string, script: string, opts?: { readOnly?: boolean; image?: string; gatewayConfig?: boolean }): Promise<ExecResult>;

  /** What this runtime is actually running (image identity, OpenClaw version). */
  info(runtimeRef: string): Promise<RuntimeInfo>;
  /**
   * The OpenClaw version each of these runtimes runs (its container's
   * org.agentclaw.openclaw-version label), from one listing of the
   * machine's running containers instead of an inspect each. One it does
   * not see is left out. A listing that failed rejects, so the caller asks
   * info() instead.
   */
  openclawVersions(runtimeRefs: string[]): Promise<Map<string, string>>;

  /**
   * What a runtime provisioned right now would run. Comparing this against
   * info() is how "update available" is detected — by image id, never by tag
   * (tags like :latest are reassigned in place).
   */
  /** The default image, or the named one (an agent's pinned image). */
  daemonPlatform(): Promise<string | undefined>;
  currentImageInfo(image?: string): Promise<RuntimeInfo>;

  /** Every tag of the runtime image repo on this daemon (candidates, versions, derived). Throws when Docker cannot be asked: none read is not none there (HB-0973). */
  listImageTags(): Promise<ImageTagInfo[]>;

  /** Point `to` at the image `from` names (e.g. promote a candidate to :latest). */
  tagImage(from: string, to: string): Promise<void>;

  /** Build steps baked into an image (what's inside), newest layer first. */
  imageHistory(ref: string): Promise<{ step: string; size: string }[]>;

  /** Remove a tag. Throws a ProviderError when a container still uses the image. */
  removeImageTag(ref: string): Promise<void>;

  /**
   * What decides whether Docker will remove a tag: every container (stopped
   * ones too) with the exact image id it was made from, and every tag of any
   * repository with its image id. Throws when Docker cannot be asked.
   */
  imagesInUse(): Promise<ImagesInUse>;

  /** Stable identity of the DAEMON this provider talks to. Two providers with
   *  equal daemonId() point at the same Docker daemon even if their endpoint
   *  strings differ (ssh://h vs ssh://h:22, IP vs hostname, local vs a runner
   *  aliasing localhost). Move uses this to never purge a volume it just
   *  moved onto the same daemon. Throws if the daemon can't be reached — the
   *  caller must treat "can't verify" as "don't do the destructive thing".
   *  Asked of the daemon each time: what an address reaches can change (HB-0977). */
  daemonId(): Promise<string>;
  /** The configured endpoint of this provider, including the service's Docker host or context for local calls. */
  dockerEndpoint(): string | Promise<string>;

  /** Recent runtime output for the observability card. */
  logs(runtimeRef: string, lines: number): Promise<string>;

  /** Only the model-call lines ("[model-fetch] response …") logged since `sinceIso`, each prefixed with its timestamp,
   *  plus the loop lines token health counts (domain/loopLines.ts: retried channel messages, failed compactions). */
  modelCallLog(runtimeRef: string, sinceIso: string): Promise<string>;

  /** Measure the portable archive and identify channel environment references before stopping the source. */
  inspectPortableState(runtimeRef: string, portable: PortableCopyConfig, options?: { skipSize?: boolean; signal?: AbortSignal }): Promise<PortableStateInspection>;
  /**
   * Snapshot the runtime's persistent state (the OpenClaw state dir) as a
   * gzipped tarball. The runtime should be stopped first for a consistent
   * snapshot — the orchestrator owns that dance, not the provider.
   */
  exportState(runtimeRef: string, portable?: PortableCopyConfig): Promise<Buffer>;

  /**
   * The same snapshot streamed to `file` (created owner-only), for a caller
   * that needs no Buffer: nothing is held in memory and no size is refused.
   * `file` appears only once the archive is whole and on the disk; on any
   * failure nothing is left behind (`file.part` meanwhile). The folder is
   * synced after the rename, so the name is on the disk too. A full disk
   * reads as such (isDiskFull); a volume that is gone as VolumeGoneError.
   */
  exportStateToFile(runtimeRef: string, file: string, portable?: PortableCopyConfig, signal?: AbortSignal): Promise<void>;

  /**
   * Restore a snapshot produced by exportState into the runtime's volume,
   * overwriting same-named files. Called between provision() and start() on
   * the import path, so the seeded skeleton is replaced by the real state.
   */
  importState(runtimeRef: string, data: Buffer): Promise<void>;

  /**
   * importState from an archive on disk, read as it goes. `ownCopy`: this
   * install took it from this agent's own volume (a restore's safety copy),
   * so the limit on what an untrusted archive may expand to does not apply.
   * VolumeUntouchedError when it stopped before the volume was emptied.
   */
  importStateFromFile(runtimeRef: string, file: string, opts?: { ownCopy?: boolean }): Promise<void>;

  /**
   * Restore a tarball into ONE agent's workspace directory, leaving the rest
   * of the runtime's state alone. Used to adopt an existing OpenClaw agent's
   * files (SOUL/MEMORY/AGENTS and everything else it has accumulated).
   */
  importWorkspace(runtimeRef: string, slug: string, data: Buffer): Promise<void>;

  /** Files on an agent's volume streamed out and in: downloads, uploads and large writes. */
  readonly files?: VolumeFiles;
  /** The one-shot containers this install starts on volumes: swept when left behind, stopped before a restore. */
  readonly oneShots?: OneShots;
  /** A management agent's jail: its network and doorman (src/providers/doorman.ts). */
  readonly opsJails?: OpsJails;
  /** Where this machine is, as its containers see it: the addresses its services bind and agents reach. */
  readonly hostAddresses?: HostAddresses;
  /** How an agent's container is named and reached from this process. */
  readonly containers?: AgentContainers;
  /** Images made on this machine's daemon: a base pulled, a recipe built, an image looked at or a file copied out. */
  readonly images?: ImageBuilds;
  /** Containers' CPU and memory measured, and their memory limits changed in place. */
  readonly resources?: ContainerResources;
  /** The machine's embedding service (src/embedder). */
  readonly embedding?: EmbedderHost;
  /** Each agent's own browser (src/orchestrator/console/browser.ts) and its kept logins. */
  readonly agentBrowsers?: AgentBrowsers;
  /** A provider that drives another machine (a runner): whether it answers, and what it holds for this process. Absent: this machine, always reachable. */
  readonly runner?: RunnerMachine;
}

/** RuntimeProvider['files']: files on an agent's volume, as streams. A provider without it cannot serve files. */
export interface VolumeFiles {
  /**
   * Stream a command's stdout from a read-only one-shot on the agent's
   * VOLUME (a file's bytes, a folder as tar) — for downloads of any size
   * without buffering. A volume that is gone fails the stream
   * (VolumeGoneError), never made.
   */
  streamFromVolume(runtimeRef: string, argv: string[]): import('node:stream').Readable;
  /** The write-side twin: a one-shot on the VOLUME (writable) fed `input` on stdin — an upload. */
  writeToVolume(runtimeRef: string, argv: string[], input: Buffer): Promise<ExecResult>;
}

/** RuntimeProvider['oneShots']: the one-shot containers this install starts on agents' volumes. */
export interface OneShots {
  /** Remove volume one-shots left behind: finished (exited or dead) but not
   *  removed, and with `created` (the default, for boot) those that never
   *  started. A running one is never removed, whichever process made it.
   *  With `notThisProcess` (at boot and every 10 minutes) each goes only
   *  5 minutes (ONESHOT_STALE_MS) after it finished, or, never run, after it
   *  was made, whichever process made it: the maker may still be reading
   *  what it left. A running nightly backup's are its own. Returns how
   *  many. */
  sweepOneShots(opts?: { created?: boolean; notThisProcess?: boolean; orThrow?: boolean }): Promise<number>;
  /**
   * Stop whatever of this install's may still be writing the runtime's volume
   * besides the runtime itself: a copy into it that a failed restore could not
   * remove (HB-0385). Undefined once nothing is; otherwise why not, naming it.
   * A gateway renewal supplies checkDaemon to validate each listing before removing its writers by ID.
   * Asked before a restore copies or replaces the volume. A provider without
   * one-shots has nothing to stop.
   */
  stopVolumeWriters(runtimeRef: string, checkDaemon?: () => Promise<void>): Promise<string | undefined>;
  /**
   * Forget what this process keeps about the writers of the runtime's volume,
   * for an agent archived (destroy with purge forgets its own). It only ever
   * saves a look: forgotten, the next write there looks once.
   */
  forgetVolumeWriters(runtimeRef: string): void;
}

/** RuntimeProvider['opsJails']: management agents' jails. */
export interface OpsJails {
  /**
   * Put a management agent's jail in place and return how it is reached
   * (src/providers/doorman.ts). One jailed network per management agent, with a
   * doorman container as its only neighbour: that works the same on Linux and
   * on Docker Desktop, where the host cannot listen on a Docker address.
   */
  ensureOpsJail(opts: {
    agentId: string;
    /** The agent's slug (and ref, once it has one): the doorman forwards the console to it. */
    slug: string;
    runtimeRef?: string;
    /** The port Hatchabot's door listens on (reached at Docker's host alias). */
    opsPort: number;
    /** Host port the console is published on (the agent's usual gateway port). */
    consolePort: number; embedPort?: number;
    /** What the doorman says first on every connection to the door (opsServer.ts): minted per build, kept in the store. */
    doormanKey?: string;
  }): Promise<{ network: string; doorHost: string; doorPort: number }>;
  /** Take a management agent's jail down: the doorman and the network. */
  removeOpsJail(agentId: string): Promise<void>;
  /** The addresses this agent's doorman holds — the only peers the door may
   *  accept. Empty when there is no doorman (or it is not running); throws
   *  when it could not be read (Docker or its machine not answering). */
  doormanAddresses(agentId: string): Promise<string[]>;
}

/** RuntimeProvider['hostAddresses']: this machine's addresses as its containers see them. */
export interface HostAddresses {
  /** The address a container reaches this machine on, if the host can bind it
   *  (Linux: the docker bridge's gateway; Docker Desktop, rootless: nothing
   *  bindable, undefined). Throws when Docker did not answer: that says
   *  nothing of what is bindable, and is never read as "nothing" (HB-1718). */
  hostGatewayAddress(): Promise<string | undefined>;
  /** Docker Desktop (macOS, Windows): no bridge address can be bound on that machine, so a door binds loopback. */
  desktop(): Promise<boolean>;
  /** Whether this machine's containers reach its loopback, and how: as
   *  HATCHABOT_DOCKER_ROOTLESS and HATCHABOT_DOCKER_DESKTOP say, else as the
   *  daemon answers. Throws when Docker did not answer and a setting does
   *  not say: that is never read as "neither" (HB-1720). */
  loopbackPeers(): Promise<LoopbackPeers>;
  /** The address a container uses to reach services on this machine's
   *  loopback — the bridge gateway, or under rootless Docker the slirp4netns
   *  host address. Undefined when there is none (Docker Desktop). Throws
   *  where hostGatewayAddress does. */
  hostAddressForAgents(): Promise<string | undefined>;
  /** The address an agent's gateway sees this machine's connections come from (its network's gateway). */
  agentProxySource(): Promise<string | undefined>;
}

/** HostAddresses['loopbackPeers']: what reaches this machine's loopback from its containers. */
export interface LoopbackPeers {
  /** A rootless daemon: its containers reach 127.0.0.1 through slirp4netns or pasta. */
  readonly rootless: boolean;
  /** Docker Desktop: its containers reach 127.0.0.1 through its VM's forwarder. */
  readonly desktop: boolean;
}

/** RuntimeProvider['containers']: an agent's container, by name and address. */
export interface AgentContainers {
  /** The container a runtime ref names on this provider (a legacy ref's is not its bare fragment). */
  containerName(runtimeRef: string): string;
  /** A running container's address on its network, for host→container calls
   *  where no port is published (isolated runtimes). */
  containerIp(runtimeRef: string): Promise<string | undefined>;
  /**
   * Where THIS machine can reach a port an agent published on its host's
   * loopback. Local: that port. A runner over SSH: a tunnel to it, which is
   * the agent's (`runtimeRef`): it ends when that runtime is destroyed.
   * Undefined when there is no way through (a tcp:// runner).
   */
  gatewayEndpoint(port: number, runtimeRef?: string): Promise<{ host: string; port: number } | undefined>;
}

/** RuntimeProvider['images']: images made and read on this machine's daemon (a runner's, over its connection). */
export interface ImageBuilds {
  /**
   * Make sure a plain base runtime image (`<repo>:<openclaw version>`) is on
   * this host's daemon, pulling the published multi-arch one if it is not.
   * True when it is there afterwards.
   */
  ensureBaseImage(tag: string): Promise<boolean>;
  /**
   * Pull the image an agent is to run (the default, or the named one) when
   * this daemon does not have it; `onPull` is told just before. `problem`:
   * it is not there, and the pull failed; `unanswered`: as its daemon stopped
   * answering meanwhile. A daemon that did not answer at first, and an image
   * already there, pull nothing.
   */
  pullIfMissing(image?: string, onPull?: (image: string) => void): Promise<{ image: string; pulled: boolean; problem?: string; unanswered?: boolean }>;
  /** Build `tag` from a Dockerfile on THIS host's daemon (a runner's, over its connection). */
  buildImage(tag: string, dockerfile: string, labels: Record<string, string>): Promise<{ ok: boolean; error?: string }>;
  /** What an image runs as and its layers, by any name (a build's check, HB-1032). Throws when Docker cannot say. */
  inspectImage(ref: string): Promise<ImageFacts>;
  /** Refuse a cache that an existing local agent container can write into. */
  checkConsoleMounts?(runtimeRefs: string[], database: string, cacheDir: string): Promise<void>;
  /** Copy the console directory to a new host path and return its independent size and SHA-256 inventory. */
  copyControlUi?(imageId: string, dest: string): Promise<string>;
  /** Copy one file out of an image (docker create + cp). False when the image or path is missing. */
  copyFromImage(image: string, srcPath: string, destPath: string): Promise<boolean>;
}

/** RuntimeProvider['resources']: containers' CPU and memory, measured and limited. */
export interface ContainerResources {
  /** Resolve the CPU ceiling on this host before replacing an agent. Null means unlimited. */
  agentCpuLimit(agentId: string, runtimeRef: string): Promise<number | null>;
  /** Live CPU and memory of every Hatchabot container on this daemon (docker stats). */
  stats(): Promise<ContainerStats[]>;
  /**
   * Change a container's memory cap and swap allowance in place — running or
   * stopped, no restart (docker update). `swap` is the allowance on top of the
   * cap (undefined = none); like provision(), it is given only where the host
   * compresses swap. Always pass both: a call without the allowance takes it away.
   */
  updateMemory(runtimeRef: string, cap: string, swap: string | undefined): Promise<void>;
  /**
   * What each container's limits really are now: docker's record AND the
   * cgroup's own memory.max / memory.swap.max (running containers). They can
   * disagree: with docker's systemd cgroup driver a zero swap limit is not in
   * systemd's record of the scope, so any `systemctl daemon-reload` puts
   * memory.swap.max back to "max" while docker still says no swap (Spark,
   * 2026-10-02). Keyed by runtimeRef; a container that is not there is absent.
   * With `missing`, the refs whose container docker said is not there are
   * added to it, and a read that failed as a whole (docker not answering, the
   * time limit) throws instead of coming back empty: absent and not missing
   * means not read (HB-1106).
   */
  memoryLimitsLive(runtimeRefs: string[], opts?: { missing?: Set<string> }): Promise<Map<string, LiveMemoryLimits>>;
  /** Whether this provider's host compresses swap (zswap or zram), read through the host's own probe; cached briefly. */
  compressedSwap(opts?: { fresh?: boolean }): Promise<import('../domain/swap.js').CompressedSwap>;
}

/** RuntimeProvider['agentBrowsers']: each agent's own browser. */
export interface AgentBrowsers {
  /** An agent's own browser (src/orchestrator/console/browser.ts): start it, or keep the one sharing the agent's current network. */
  ensureBrowser(spec: import('./browserContainer.js').BrowserSpec): Promise<'running' | 'started'>;
  /** Remove it; one that keeps logins is closed first, so it writes its profile. */
  stopBrowser(agentContainer: string): Promise<void>;
  /** `logins`: the kept profile it runs on, if any. */
  listBrowsers(): Promise<Array<{ name: string; agentContainer: string; running: boolean; logins?: string }>>;
  /** This install's kept browser profiles (Keep its logins), from their labels. */
  listBrowserLogins(): Promise<Array<{ name: string; agentContainer: string; agentId?: string; logins?: string }>>;
  /** Remove one; false when Docker refuses (a browser still holds it) or it is not one. */
  removeBrowserLogins(volume: string): Promise<boolean>;
  /** How big an agent's running browser's profile is, in bytes. */
  browserProfileBytes(agentContainer: string): Promise<number | undefined>;
  /** The Chromium an agent's running browser is ("154.0.8037.92"), or undefined when it cannot be asked. */
  browserVersion(agentContainer: string): Promise<string | undefined>;
  /** "Sign in to a site" (src/orchestrator/console/browserPanel.ts): a relay in the agent's container, on a tab of its own in its browser. */
  openBrowserPanel(agentContainer: string): import('./browserPanelRelay.js').BrowserPanelChannel;
}

/** RuntimeProvider['runner']: a provider that drives another machine. */
export interface RunnerMachine {
  /**
   * Whether it answers a quick connect now (cached for a few seconds). Calls
   * to a machine that does not answer fail at once. `fresh`: asked now,
   * whatever is remembered, for a decision that cannot be taken back.
   */
  reachable(opts?: { fresh?: boolean }): Promise<boolean>;
  /**
   * Whether something at its address takes a connection, asked now; undefined
   * when that cannot be told from here (reached through another machine, or an
   * address that is not read), which `reachable` counts as yes.
   */
  takesConnections(): Promise<boolean | undefined>;
  /** Its host is removed: let go of what it holds for the process (its console tunnels). */
  dispose(): void;
  /** Its copy of the memory search key files, after they changed here. */
  pushEmbedKeys(files: EmbedKeyFiles): Promise<void>;
}

export interface LiveMemoryLimits {
  running: boolean;
  /** docker's HostConfig.Memory and .MemorySwap, bytes (MemorySwap -1 = unlimited, 0 = unset). */
  dockerMemory: number;
  dockerMemorySwap: number;
  /** The cgroup's own limits (null = "max"), when they could be read: this machine
   *  directly, a runner through `docker exec` (its own cgroup namespace). */
  cgroup?: { memoryMax: number | null; swapMax: number | null };
}

/** cgroup v2 memory.events + memory.peak (+ memory.swap.current) text → the ContainerStats memory fields. */
export function parseCgroupMemory(events: string | undefined, peak: string | undefined, swapCurrent?: string): Pick<ContainerStats, 'memPeakBytes' | 'memCapHits' | 'memOomKills' | 'swapBytes'> {
  const out: Pick<ContainerStats, 'memPeakBytes' | 'memCapHits' | 'memOomKills' | 'swapBytes'> = {};
  const sw = Number((swapCurrent ?? '').trim());
  if (swapCurrent !== undefined && swapCurrent.trim() !== '' && Number.isFinite(sw) && sw >= 0) out.swapBytes = sw;
  const n = (k: string) => { const m = new RegExp(`^${k} (\\d+)$`, 'm').exec(events ?? ''); return m ? Number(m[1]) : undefined; };
  const max = n('max'), oom = n('oom_kill');
  if (max !== undefined) out.memCapHits = max;
  if (oom !== undefined) out.memOomKills = oom;
  const pk = Number((peak ?? '').trim());
  if (peak !== undefined && Number.isFinite(pk) && pk >= 0) out.memPeakBytes = pk;
  return out;
}

/** "629.1MiB", "1GiB", "2.5GB", "512kB" → bytes. */
export function parseByteSize(s: string): number {
  const m = /^\s*([\d.]+)\s*([kKMGT]?i?B?)\s*$/.exec(s);
  if (!m) return 0;
  const n = Number(m[1]);
  const u = m[2]!.toLowerCase();
  const scale: Record<string, number> = { b: 1, kb: 1e3, kib: 1024, mb: 1e6, mib: 1024 ** 2, gb: 1e9, gib: 1024 ** 3, tb: 1e12, tib: 1024 ** 4 };
  return Math.round(n * (scale[u] ?? (u === '' ? 1 : 0)));
}

export interface RuntimeInfo {
  /** Nothing below was read: the machine's Docker could not be reached (it is not running, say). */
  dockerDown?: boolean;
  /** Nothing below was read: the way to the runner failed (its key refused, no route to it), which says nothing of its Docker. */
  runnerAway?: boolean;
  platform?: string;
  /** The inspected image’s org.hatchabot.build-inputs label, when present. */
  buildInputs?: string;
  imageId?: string;
  openclawVersion?: string;
  /** Messaging plugins baked into the image (label org.hatchabot.channels), e.g. ['slack', 'discord']. */
  channels?: string[];
  /** System packages this image carries beyond the standard list. */
  extraPackages?: string[];
  /** The image's memory search engine (label org.hatchabot.embed-engine): `none` =
   *  no engine of its own, its agents use the shared service; absent = baked. */
  embedEngine?: EmbedEngine;
  /** Other plugins baked into the image by id (label org.hatchabot.plugins),
   *  e.g. ['duckduckgo'] on OpenClaw 2026.8+; linked into each agent at seed time. */
  plugins?: string[];
  /** How channel plugins reach an agent (label org.hatchabot.plugin-install): `link` to the
   *  image's copy (2026.7), or `npm` — installed into the volume from the image's npm cache
   *  (2026.8+, whose trust model refuses linked plugins anything keyed). Absent = link. */
  pluginInstall?: 'link' | 'npm';
  /** A container's: the setup generation it was made at (label hatchabot.gen; absent = 0). */
  containerGen?: number;
  /** A container's: its clock's zone (its TZ, as it was built), which its tasks with no zone of their own run by. `UTC` for one given none (built before 2.143.0); absent when it was not read. */
  timeZone?: string;
  /** A container's: when it was created (ISO) — i.e. the last rebuild. */
  containerCreatedAt?: string;
  /** A container's: on the isolated agents network (false = still on a shared one;
   *  absent = not applicable — the Hatchabot agent's own network, or isolation turned off). */
  onAgentNetwork?: boolean;
  /** A container's: how many times Docker's restart policy started it again after its
   *  process quit on its own (never Hatchabot's doing: a rebuild makes a new container,
   *  a Restart does not count). */
  restartCount?: number;
  /** A container's: when its process last started (ISO). */
  startedAt?: string;
  /** A container's: the exit code of its last quit (0 = clean; 137 = killed for memory). */
  lastExitCode?: number;
  /** A container's: its memory cap in bytes (docker's HostConfig.Memory; 0 = none). */
  memoryLimitBytes?: number;
  /** A container's: memory + swap it may use (docker's HostConfig.MemorySwap; equal to the cap = no swap, -1 = unlimited). */
  memorySwapLimitBytes?: number;
  /** A container's: cgroup memory.peak, memory.events max / oom_kill, memory.swap.current, when readable (see stats()). */
  memPeakBytes?: number;
  memCapHits?: number;
  memOomKills?: number;
  swapBytes?: number;
}

/** What a build's check asks of an image it made (HB-1032): its id, the user it runs as, its layers, its labels (HB-0986 review). */
export interface ImageFacts {
  id: string;
  user: string;
  layers: string[];
  /** Every label it has; none is `{}`. */
  labels: Record<string, string>;
}
/** `docker image inspect --format` for ImageFacts: one JSON array, so no user name or label can break it. */
export const IMAGE_FACTS_FORMAT = '[{{json .Id}},{{json .Config.User}},{{json .RootFS.Layers}},{{json .Config.Labels}}]';
/** The answer to IMAGE_FACTS_FORMAT; undefined when it is not one (then nothing about the image is known). */
export function parseImageFacts(out: string): ImageFacts | undefined {
  let v: unknown;
  try { v = JSON.parse(out.trim()); } catch { return undefined; }
  if (!Array.isArray(v) || v.length !== 4) return undefined;
  const [id, user, layers, labels] = v as unknown[];
  if (typeof id !== 'string' || typeof user !== 'string' || !Array.isArray(layers) || !layers.length) return undefined;
  if (!layers.every((l) => typeof l === 'string' && /^sha256:[a-f0-9]{64}$/.test(l))) return undefined;
  // Docker says null for an image with no labels.
  if (labels !== null && (typeof labels !== 'object' || Array.isArray(labels) || !Object.values(labels).every((x) => typeof x === 'string'))) return undefined;
  return { id, user, layers: layers as string[], labels: { ...(labels as Record<string, string> | null) } };
}

/** One tag of the runtime image repository on a daemon, and what its labels say (listImageTags). */
export interface ImageTagInfo {
  /** Immutable ID from inspect, including its digest prefix (imageId is the short display ID). */
  fullImageId?: string;
  tag: string;
  imageId: string;
  createdAt?: string;
  size?: string;
  openclawVersion?: string;
  channels?: string[];
  extraPackages?: string[];
  embedEngine?: EmbedEngine;
  plugins?: string[];
  pluginInstall?: 'link' | 'npm';
  /** What it was built from, as its label org.hatchabot.build-inputs says (orchestrator/machines/buildInputs.ts); absent on an image built before the label (HB-0986). */
  buildInputs?: string;
  /** A derived image's name, by its label org.hatchabot.derived: never a base. */
  derived?: string;
  /** On a derived image, the stamp of the base and lines it was built from (org.hatchabot.recipe, derivedImage.ts recipeStamp). */
  recipe?: string;
  /** Its layers (RootFS diff IDs), lowest first: the same list is the same files, however it is named. */
  layers?: string[];
  /** How it runs, as one id (runConfigId): its user, entrypoint, command, environment, volumes, working folder and the rest of its config docker runs by. Absent when its listing did not say (HB-1330). */
  config?: string;
}

/** The version of runConfigId's ids this release makes and compares. */
export const RUN_CONFIG_VERSION = 'v1';
/**
 * One id for how image config `c` (docker's `.Config`) runs a container
 * (HB-1330): its User, Entrypoint, Cmd and Env (in any order), its Volumes
 * (in any order), WorkingDir, OnBuild, Shell and StopSignal. An image built
 * FROM another that adds no layer (only a USER, ENV, ENTRYPOINT, VOLUME,
 * ONBUILD…) has that one's layers and labels, and this alone tells it
 * apart: a VOLUME at ~/.openclaw shadows an agent's workspace, and an ONBUILD
 * runs inside a recipe's build on it. The same id is the same settings, on
 * any machine, by any builder (none said, as podman leaves one out, is
 * none; no working folder is `/`, where a container then runs). The Node
 * image's own version stamps (NODE_VERSION, YARN_VERSION) are left out of
 * Env: a Node patch may differ between images that stand for one another
 * (its name and major version are compared, inputsDiffer), and a published
 * image on another patch would stand for nothing.
 *
 * It is `v1:` and a digest: the id files carry from 2.193.0 on (a recipe's
 * `config`). A release that reads more of the config makes another
 * version, and one that does not know an id's version compares nothing
 * by it (configIdKnown). A change to the runtime Dockerfile's USER, ENV,
 * ENTRYPOINT or CMD (or a WORKDIR, VOLUME, SHELL, STOPSIGNAL or ONBUILD
 * added) changes every stock image's id: images built before it and after
 * would stand for each other no more, refused in words that blame a hand-made
 * image. test/buildInputs.test.ts holds those lines as they are, and says
 * what to do. Undefined when `c` is not a config docker gives.
 */
export function runConfigId(c: unknown): string | undefined {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return undefined;
  const o = c as Record<string, unknown>;
  const none = (v: unknown) => v === undefined || v === null;
  const list = (v: unknown): string[] | undefined => (none(v) ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v as string[] : undefined);
  const text = (v: unknown): string | undefined => (none(v) ? '' : typeof v === 'string' ? v : undefined);
  // Docker's Volumes are a map of paths to {}: the paths are what it mounts.
  const volumes = none(o.Volumes) ? [] : o.Volumes && typeof o.Volumes === 'object' && !Array.isArray(o.Volumes) ? Object.keys(o.Volumes).sort() : undefined;
  const user = text(o.User), entrypoint = list(o.Entrypoint), cmd = list(o.Cmd), env = list(o.Env);
  const wd = text(o.WorkingDir), onbuild = list(o.OnBuild), shell = list(o.Shell), stop = text(o.StopSignal);
  const workdir = wd === '' ? '/' : wd;
  if ([user, entrypoint, cmd, env, volumes, workdir, onbuild, shell, stop].some((x) => x === undefined)) return undefined;
  const own = env!.filter((e) => !/^(NODE_VERSION|YARN_VERSION)=/.test(e)).sort();
  return `${RUN_CONFIG_VERSION}:sha256:${createHash('sha256').update(JSON.stringify([user, entrypoint, cmd, own, volumes, workdir, onbuild, shell, stop])).digest('hex')}`;
}
/** An id runConfigId of this release makes: one of another version (a later release's) is compared by nothing here. */
export function configIdKnown(id: string): boolean {
  return new RegExp(`^${RUN_CONFIG_VERSION}:sha256:[a-f0-9]{64}$`).test(id);
}
/** The form any release's run-settings id has: a version, then what that version makes (a file's is held to it). */
export const CONFIG_ID_FORM = /^v[1-9][0-9]{0,3}:[A-Za-z0-9:._-]{1,74}$/;

export type EmbedEngine = 'baked' | 'none';
/** Parse the org.hatchabot.embed-engine label: only an explicit `none` means none (older images have no label). */
export function parseEmbedEngineLabel(v: string | undefined): EmbedEngine {
  return (v ?? '').trim() === 'none' ? 'none' : 'baked';
}

export function parsePluginInstallLabel(v: string | undefined): 'link' | 'npm' {
  return (v ?? '').trim() === 'npm' ? 'npm' : 'link';
}

/** Parse the org.hatchabot.plugins label (`id=package` pairs, comma-separated) into plugin ids. */
export function parsePluginsLabel(v: string | undefined): string[] {
  return (v ?? '').split(',').map((x) => x.trim().split('=')[0]!.trim()).filter((x) => /^[a-z][a-z0-9-]*$/.test(x));
}

/** Parse the org.hatchabot.channels label: a comma list, empty when absent. */
export function parseChannelsLabel(v: string | undefined): string[] {
  return (v ?? '').split(',').map((x) => x.trim()).filter((x) => /^[a-z]+$/.test(x));
}

/** What an owner hears when an agent's volume is not on its machine. */
export const VOLUME_GONE = "This agent's stored files are not on its machine: its volume is gone.";

export const DISK_FULL_COPY = "This machine's disk is full, so the agent's state could not be copied. Free some space, then try again.";

/** A disk (or quota) that ran out, as an errno on the error or in a tool's words. */
export function isDiskFull(err: unknown): boolean {
  for (let e = err, depth = 0; e !== undefined && e !== null && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (code === 'ENOSPC' || code === 'EDQUOT') return true;
    if (/ENOSPC|EDQUOT|no space left|quota exceeded/i.test(e instanceof Error ? e.message : String(e))) return true;
  }
  return false;
}

/**
 * An import that stopped before it touched the volume: staging the archive or
 * checking it failed, and the step that empties the volume never ran. There is
 * nothing to put back, and trying to could only fail for the same reason.
 */
/**
 * The ssh client on the machine Hatchabot runs on cannot forward to a socket
 * (OpenSSH before 6.7, which knows neither a socket's `-L` nor
 * StreamLocalBindMask): a runner agent's console cannot be opened from here.
 * The runner's own ssh server needs nothing new. Said as it is, not as the
 * runner being away (HB-0525 review).
 */
export class SshClientTooOldError extends ProviderError {
  constructor(said: string) {
    super(`ssh cannot forward a runner console to a socket: ${said.trim().slice(-300)}`,
      "Its console can't be opened from here: the ssh client on the machine Hatchabot runs on is too old to forward it (OpenSSH 6.7 or later is needed). Update ssh there, then open the console again.");
    this.name = 'SshClientTooOldError';
  }
}

export class VolumeUntouchedError extends ProviderError {
  constructor(message: string, userMessage: string) {
    super(message, userMessage);
    this.name = 'VolumeUntouchedError';
  }
}

/**
 * A one-shot that writes an agent's volume failed, and it could not then be
 * confirmed gone: removing it failed and Docker never said it was not there
 * (HB-0385). It may still be writing, so nothing else may write that volume:
 * a rollback that extracted alongside it could leave a mix of the two.
 */
export class OneShotNotGoneError extends ProviderError {
  constructor(message: string, userMessage: string, readonly oneShot: string, options?: { cause?: unknown }) {
    super(message, userMessage, options);
    this.name = 'OneShotNotGoneError';
  }
}

/** The agent's volume is not on its machine. Nothing was made in its place (HB-0373). */
export class VolumeGoneError extends ProviderError {
  constructor(message: string, userMessage: string = VOLUME_GONE) {
    super(message, userMessage);
    this.name = 'VolumeGoneError';
  }
}
