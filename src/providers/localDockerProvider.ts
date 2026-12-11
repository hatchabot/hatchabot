import { readSetting, serviceEnvironment } from '../config/liveSettings.js';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough, pipeline, type Readable } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { type FileHandle, mkdtemp, open, readFile, rename, rm, writeFile, mkdir } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentBrowsers,
  AgentContainers,
  ContainerResources,
  EmbedderHost,
  ExecResult,
  HostAddresses,
  ImageBuilds,
  LiveMemoryLimits,
  LoopbackPeers,
  OneShots,
  OpsJails,
  ProvisionSpec,
  RunnerMachine,
  RuntimeInfo,
  RuntimeProvider,
  RuntimeSpec,
  RuntimeStatus,
  VolumeFiles,
} from './provider.js';
import { DAEMON_KIND_FORMAT, daemonKind, readPinned, type DaemonKind, type PinAsk } from './daemonKind.js';
import { contextUnansweredWords } from './dockerContext.js';
import { EmbedderUntouchedError, IMAGE_FACTS_FORMAT, type ImageFacts, type ImagesInUse, type ImageTagInfo, isDiskFull, parseImageFacts, OneShotNotGoneError, ProviderError, VOLUME_GONE, VolumeGoneError, VolumeUntouchedError, parseByteSize, parseCgroupMemory, parseChannelsLabel, parseEmbedEngineLabel, parsePluginInstallLabel, parsePluginsLabel, runConfigId, type ContainerStats, type EmbedEngine } from './provider.js';
import { SEED_OPTIONAL_MARK, SEED_STEP_MARK } from '../domain/seedOutput.js';
import { CONTAINER_GEN } from '../domain/rebuildPolicy.js';
import { LOOP_LINE } from '../domain/loopLines.js';
import { keptFromClient } from '../domain/envPolicy.js';
import { CALL_RE, logKey, stampKey } from '../domain/modelCallLines.js';
import { dockerMemorySwap, parseCgroupLimit, parseSwapProbe, procCgroupPath, SWAP_PROBE_SCRIPT, type CompressedSwap } from '../domain/swap.js';

/** How much an imported archive may expand to on the volume (default 8 GiB). */
const IMPORT_MAX_BYTES = Math.floor((Number(process.env.HATCHABOT_IMPORT_MAX_GB) || 8) * 2 ** 30);
import { DOORMAN_ALIAS, DOORMAN_CONSOLE_PORT, DOORMAN_DOOR_PORT, doormanRoutes, doormanScript, HOST_ALIAS } from './doorman.js';
import { publishedRuntimeImage, type PublishedImage } from './releaseManifest.js';
import { BROWSER_CHROMIUM_ARGV, BROWSER_CLOSE_SOURCE, BROWSER_FENCE_VERSION, BROWSER_LOGINS_RE, BROWSER_LOGINS_ROLE, BROWSER_PROFILE_PREP, BROWSER_PROFILE_UNLOCK, BROWSER_READY_FILE, BROWSER_START_SCRIPT, BROWSER_UID, browserLoginsVolume } from './browserContainer.js';
import { channelFromChild, PANEL_RELAY_SOURCE, type BrowserPanelChannel } from './browserPanelRelay.js';

export { SEED_OPTIONAL_MARK, SEED_STEP_MARK, seedStepLabel } from '../domain/seedOutput.js';

const execFileP = promisify(execFile);

type VolumeOwner = { runtimeRef: string; agentId?: string };
export type VolumeEventSink = (event: string, detail: VolumeOwner & Record<string, unknown>) => void;

export interface LocalDockerOptions {
  /** Send a warning about a volume to the install that owns this provider. */
  volumeEvent: VolumeEventSink;
  env?: NodeJS.ProcessEnv;
  /**
   * The start's pin of the docker CLI's context, asked around each read of
   * what this daemon is (`docker info`) while it has not answered, when the
   * start could not name one (HB-1728; `readPinned`, daemonKind.ts): the read
   * kept is made on the context then pinned, in `env` (`PinState`). This
   * machine's only.
   */
  pinContext?: PinAsk;
  /** A remote machine's quick connect test (tests); default a TCP connect to its tcp port, or to where its ssh connects (sshReachProbe). */
  reachProbe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  /** The ssh client the default connect test asks where a runner's ssh connects (`ssh -G`; tests); default `ssh`. */
  ssh?: string;
  /** The HTTP client the health probe uses (tests). */
  fetchImpl?: typeof fetch;
  /** Image built by scripts/build-runtime-image.sh. */
  image?: string;
  /** Container name prefix. */
  prefix?: string;
  docker?: string;
  /**
   * A remote Docker endpoint (a `DOCKER_HOST` value — `ssh://user@vm` is the
   * simplest secure transport, or `tcp://ip:2376`, always spoken to over
   * verified TLS with this machine's client certificate: runnerEndpoint.ts).
   * When set, every docker command targets that daemon via `-H`, the workspace
   * seed is streamed in over stdin instead of bind-mounted (the seed dir is on
   * THIS box, not the remote), and host-path bind mounts are skipped (they name
   * the control plane's filesystem, which the remote daemon can't see). This is
   * what turns the local provider into a fleet runner.
   */
  host?: string;
  /** Reads the host's swap state (the output of SWAP_PROBE_SCRIPT); tests stub it. */
  swapProbe?: () => Promise<string | undefined>;
  /** Where /proc and /sys are read from for cgroup limits ('' = this machine); tests point it at a fake tree. */
  hostRoot?: string;
  /** The published runtime image of an OpenClaw version this release vouches for (tests); default from the release manifest. */
  publishedImage?: (openclawVersion: string) => Promise<PublishedImage>;
  /** The wait between tries at removing a failed one-shot (tests); default REAP_RETRY_MS. */
  reapRetryMs?: number;
  /** How long everyday writes to a volume go ahead unlooked after its listing failed (tests); default LIST_RETRY_MS. */
  listRetryMs?: number;
  /** The operating system this machine runs (tests); default process.platform. */
  platform?: NodeJS.Platform;
}

/** How often, and how far apart, a failed one-shot's removal is tried before it is called not gone (HB-0385). */
const REAP_TRIES = 3;
const REAP_RETRY_MS = 3_000;
/** After a volume's listing failed, everyday writes there go ahead without one for this long, then ask once more (HB-0509 review). */
const LIST_RETRY_MS = 5 * 60_000;
/** Docker's words for a container that is not there, from `rm -f` or `container inspect`. */
const NO_SUCH_CONTAINER = /no such (container|object)/i;
/** Docker's and Podman's words for a network that is not there, from `create`, `run` or `network inspect`. */
const NO_SUCH_NETWORK = /network \S+ not found|no such network|network not found/i;

/**
 * §5.2 made concrete on a single always-on box: one container per agent, one
 * named volume per agent. The volume holds the entire OpenClaw state dir
 * (config + workspace + memory + sessions), so the container is cattle — kill
 * and recreate it and the agent comes back intact. Re-hosting later is "move
 * the volume, keep the ref format".
 *
 * provision() goes all the way to `docker create`, baking env and mounts into
 * the container, so start/stop survive control-plane restarts with no state
 * held in this process. Changing env/mounts = re-provision (cattle).
 *
 * Shells out to the docker CLI rather than a client library: fewer deps, and
 * every operation here is coarse enough that process spawn cost is noise.
 */
import { DEFAULT_PREFIX, dockerNames, LEGACY_PREFIXES } from '../domain/dockerNames.js';
import { overlapsConsoleStorage } from '../domain/sharePaths.js';
import { CONTROL_UI_INVENTORY_SCRIPT, IMAGE_CONTROL_UI } from './controlUiInventory.js';
import { dockerConnArgs } from './runnerEndpoint.js';
import { STATE_CACHE_EXCLUDES } from './volumeCopy.js';
import { processAlive } from '../domain/processAlive.js';
import { imageRepository } from '../domain/imageRepository.js';
import { cachedReads, coalescer, underWay } from '../util/queues.js';
export { DEFAULT_PREFIX, LEGACY_PREFIXES };
/** Docker image reference: repo[:tag] — no leading dash, so it can't parse as a flag. */
/** basename() for a model path — the container sees the file under /models. */
const EMBED_MODEL_BASENAME = (p: string): string => p.split('/').pop() ?? p;
// A registry's host and port may begin it (`registry.example:5000/runtime:x`):
// refused, a fleet whose default is in such a registry could run no agent (HB-1357).
const IMAGE_REF_RE = /^(?:[a-z0-9][a-z0-9.-]*:[0-9]{1,5}\/)?[a-z0-9][a-z0-9._\/-]*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/;
/** The port the gateway listens on inside every agent container (published per agent on the host). */
const GATEWAY_PORT = 18789;
/**
 * Rootless Docker (a tenant on a shared host, docs/architecture.md §5 of the
 * cloud): the daemon and its containers live in the user's own network
 * namespace. Two things differ from root Docker, both proven in an LXD VM on
 * 2026-09-25:
 *  - the host cannot reach a container's address (172.17.0.x is inside the
 *    namespace), so agents are reached only through their published loopback
 *    ports — the health probe below uses the port instead of the address;
 *  - `host.docker.internal:host-gateway` points at the namespace's own bridge
 *    (nothing of Hatchabot's listens there). Containers reach the host's
 *    loopback at slirp4netns's address instead — once the daemon runs with
 *    DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=false — so the doorman
 *    is pointed there, and the door and the memory-search door bind loopback.
 * A socket-owner firewall rule per tenant port keeps other tenants (and their
 * containers, whose connections arrive as their user) out.
 */
const ROOTLESS_HOST_ADDRESS = '10.0.2.2';
/** Bound for volume import/export and seeding (large tarballs, slow runners). */
const IO_TIMEOUT_MS = Number(process.env.HATCHABOT_DOCKER_IO_TIMEOUT_MS ?? 15 * 60_000);
/** A download from a volume that sends nothing for this long has stalled (#217). */
const STREAM_STALL_MS = Math.min(IO_TIMEOUT_MS, 2 * 60_000);
/** See #importVolume: a copy of the agent's own volume, past every other limit, goes back. */
const OWN_COPY_IMPORT_TIMEOUT_MS = IO_TIMEOUT_MS * 4;
const EXPORT_FAILED = "Couldn't snapshot the agent's state.";
const EXPORT_VOLUME_GONE = "This agent's data isn't on that machine, so nothing was copied.";
const DISK_FULL_COPY = "This machine's disk is full, so the agent's state could not be copied. Free some space, then try again.";

/** The one-shot that tars a volume to stdout: read-only, no network, no caches. */
function exportArgs(volume: string, flags: string[]): string[] {
  return ['run', '--rm', ...flags, '--network', 'none', '-v', `${volume}:/vol:ro`, 'alpine', 'tar', 'cz', ...STATE_CACHE_EXCLUDES, '-C', '/vol', '.'];
}
/** What Docker said of a one-shot (see #inspectOneShot); `found` undefined when it did not answer. */
interface OneShotSeen { found?: boolean; status?: string; neverRan?: boolean }
/** How a volume one-shot's client ended (#oneShotExit). `error`: it timed out, or could not be run. */
interface OneShotEnd {
  code: number; stderr: string; signalled: boolean; error?: unknown;
  /** After a failure: whether it is known not to be writing, and what Docker last said of it before it was removed. */
  settled?: { notWriting: boolean; last: OneShotSeen };
}
/** Statuses in which a container writes nothing more. */
const NOT_WRITING = new Set(['created', 'exited', 'dead']);

/**
 * Writer one-shots this process started whose docker client may still be
 * running, or whose end is still being seen to (HB-0509): an everyday write's
 * look for writers leaves them alone, so a write under way here is never
 * taken for a stale one by the next write to the same volume. Readers are not
 * listed: their mount is read-only, and the look leaves those alone.
 *
 * Only #runOneShot, #runStdin and #oneShotExit add and remove entries
 * (#track): one is added once nothing more can stop its start, and removed
 * only after its removal or a look at how it ended is done, and any give-up
 * is noted (HB-0509, fourth and fifth reviews).
 */
const IN_FLIGHT = underWay();

/**
 * The containers this process's model copies are reading from (copyFromImage,
 * HB-1027). One is made and never started, so it stays 'created' for the
 * whole copy, and a runner's copy of the model over its link can take past
 * ONESHOT_STALE_MS: the sweep would take it from under the copy.
 */
const COPYING = underWay();

/**
 * Each volume's lock in this process, by #volumeKey (HB-0509, sixth review).
 * An everyday write (a config write, a Files edit, execShellOnVolume,
 * writeToVolume, a workspace copy) holds it shared from its look for writers
 * until its one-shot's end is settled; a restore or import holds it
 * exclusive. While a restore waits for it or holds it, a new everyday write
 * is refused (RESTORE_RUNNING), never queued behind it; the restore waits for
 * the writes already holding it. No expiry: a hold lasts as long as the
 * operation that took it. Shared by every provider of the process.
 */
interface VolumeLock { shared: number; restores: number; held: boolean; wake: Array<() => void> }
const VOLUME_LOCKS = new Map<string, VolumeLock>();
function volumeLock(key: string): VolumeLock {
  let l = VOLUME_LOCKS.get(key);
  if (!l) VOLUME_LOCKS.set(key, (l = { shared: 0, restores: 0, held: false, wake: [] }));
  return l;
}
/** Wakes whoever waits; the entry goes once nobody holds or waits for it. */
function letGoOf(key: string, l: VolumeLock): void {
  for (const w of l.wake.splice(0)) w();
  if (!l.shared && !l.restores && VOLUME_LOCKS.get(key) === l) VOLUME_LOCKS.delete(key);
}
/** The volume shared, for an everyday write; undefined while a restore waits for it or holds it. */
function shareVolume(key: string): (() => void) | undefined {
  if (VOLUME_LOCKS.get(key)?.restores) return undefined;
  const l = volumeLock(key);
  l.shared++;
  let done = false;
  return () => { if (done) return; done = true; l.shared--; letGoOf(key, l); };
}
/** The volume to itself, for a restore: once the everyday writes holding it, and any restore before it, are done. */
async function holdVolume(key: string): Promise<() => void> {
  const l = volumeLock(key);
  l.restores++;
  while (l.shared || l.held) await new Promise<void>((r) => l.wake.push(r));
  l.held = true;
  let done = false;
  return () => { if (done) return; done = true; l.held = false; l.restores--; letGoOf(key, l); };
}
/** Tests: how many one-shots are listed as this process's own, under way. */
export function inFlightCountForTests(): number {
  return IN_FLIGHT.size;
}
/** Tests: how many entries this process keeps for one volume (by name), or for all: GIVEN_UP, LOOKED, UNLISTED and VOLUME_LOCKS. */
export function volumeEntriesForTests(volume?: string): number {
  const counts = (k: string) => volume === undefined || k.endsWith(`|${volume}`);
  return [GIVEN_UP, LOOKED, UNLISTED, VOLUME_LOCKS].reduce((n, m) => n + [...m.keys()].filter(counts).length, 0);
}
/** Tests: whether a restore or import has taken its place for this volume (by name) and waits there, not yet holding it. */
export function restoreWaitsForTests(volume: string): boolean {
  return [...VOLUME_LOCKS].some(([k, l]) => k.endsWith(`|${volume}`) && l.restores > 0 && !l.held);
}
/** Tests: forget what this process knows of every volume's writers, as a new process would. */
export function resetVolumeWritersForTests(): void {
  IN_FLIGHT.clear();
  VOLUME_LOCKS.clear();
  GIVEN_UP.clear();
  LOOKED.clear();
  UNLISTED.clear();
}
/** A client cut off, not a script that ended: Docker's own failure (125), a dropped SSH link (255), a signal. */
const cutOff = (r: { code: number | null; signalled?: boolean }): boolean => r.code === null || r.code === 125 || r.code === 255 || !!r.signalled;
/** What an everyday write answers while this process restores or imports into the same volume (VOLUME_LOCKS). */
const RESTORE_RUNNING = 'a restore is running on this agent\'s files; try again when it ends';
/**
 * Whether an everyday write need look for writers on a volume (HB-0509
 * review). It looks once per volume after this process starts (one a
 * previous process left), and again only after a one-shot writing there was
 * given up (timed out, or its client was killed): one of those may still be
 * writing. Otherwise the listing, a docker round trip (seconds over SSH to a
 * runner), would come before every config write. Keyed by install, daemon and
 * volume: GIVEN_UP counts the given-up writers, LOOKED is that count at the
 * last look that left none writing.
 */
const GIVEN_UP = new Map<string, number>();
const LOOKED = new Map<string, number>();
/** When a volume's listing last failed: everyday writes go ahead unlooked for a while (LIST_RETRY_MS), then ask again. */
const UNLISTED = new Map<string, { at: number; givenUp: number }>();
/** What a write answers when an earlier one-shot is still writing the volume and could not be removed. */
const STALE_WRITER = 'an earlier copy is still writing to the agent\'s files';
/** What an everyday write answers when a one-shot on the volume would not say whether it writes there (HB-0509, sixth review). */
const UNSURE_WRITER = "couldn't check what else is writing to its files; try again";
/** One-shots that only read an agent's volume, by the kind in their name (#oneShot; the nightly backup's are `bk`). */
const READER_KINDS = new Set(['ex', 'fs', 'ro', 'bk']);

/** A failure whose one-shot could not be shown to have stopped writing (HB-0385). */
function notGoneError(err: unknown, name: string): OneShotNotGoneError {
  const e = err as { message?: string; userMessage?: string };
  return new OneShotNotGoneError(
    `${String(e.message ?? err)}; and its one-shot ${name} could not be confirmed gone`,
    e.userMessage ?? "Couldn't restore the agent's state.", name, { cause: err },
  );
}

/**
 * Where `docker run --cidfile` writes a one-shot's id (HB-0384), in a new
 * private folder with a mark beside it. A missing id is taken to mean docker
 * made nothing only while the mark is still there: something that cleared the
 * folder (logind empties /dev/shm at a user's last logout) took the id too.
 */
interface IdFile {
  dir: string; id: string;
  /** 'none': no id and the mark still there; 'empty': begun, never filled; 'present'; 'unknown': the folder was cleared. */
  read(): Promise<'none' | 'empty' | 'present' | 'unknown'>;
}

/**
 * An IdFile, or undefined when none can be made. Memory-backed where there is
 * one, so a full disk is not what decides it.
 */
async function idFileFor(): Promise<IdFile | undefined> {
  try {
    const dir = await mkdtemp(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(), 'hatchabot-cid-'));
    const mark = join(dir, 'mark');
    const id = join(dir, 'id');
    try { await writeFile(mark, '', { mode: 0o600 }); } catch { await rm(dir, { recursive: true, force: true }).catch(() => {}); return undefined; }
    return {
      dir, id,
      async read() {
        if (!existsSync(mark)) return 'unknown';
        const got = await readFile(id, 'utf8').catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : undefined));
        if (got === undefined) return 'unknown';
        if (got === null) return 'none';
        return got.trim() === '' ? 'empty' : 'present';
      },
    };
  } catch { return undefined; }
}

/** How many times a start looks at the running memory search engine's key and limit, and how long apart, before it fails (HB-1402 review). */
const EMBED_LOOK_TRIES = 3;
const EMBED_LOOK_GAP_MS = 1000;

/** The label on every volume one-shot; its value is the install's prefix. */
export const ONESHOT_LABEL = 'hatchabot.oneshot';
/**
 * The second label on every one-shot: which process of the app made it. The
 * boot sweep goes by this, not by the time it was made: a runner's clock is
 * not the app's, and one running behind made a one-shot this process had just
 * made look older than its start, so the sweep removed it (HB-0511).
 */
export const ONESHOT_PROCESS_LABEL = 'hatchabot.oneshot.process';
export const THIS_PROCESS = randomBytes(8).toString('hex');
/**
 * How long a one-shot must have been idle (finished, or made and never run)
 * before the sweep takes it: whichever process made it (this one, a CLI
 * command, another instance on a shared runner) may be making it right now,
 * or still reading what it left. Timed by the Docker daemon's own clock.
 */
export const ONESHOT_STALE_MS = 5 * 60_000;

/**
 * A folder's entries on the disk, not just in its cache. A filesystem that
 * cannot sync a folder (some network mounts) says so, and has nothing more to
 * give; anything else is a failure of the disk.
 */
async function syncFolder(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes(String((err as NodeJS.ErrnoException).code))) throw err;
  } finally { await handle.close(); }
}

/**
 * The end of one `image inspect` line in listImageTags: `|<layers as JSON>|<config
 * as JSON>`, its labels in the config. JSON keeps a label's own new lines out
 * of the listing; a line whose end is not that (a label with a `|` of its own
 * before it, a daemon that printed something else) says nothing, so its image
 * is matched by nothing. How it runs, from the config (HB-1330): runConfigId.
 */
function builtFrom(line: string): { buildInputs?: string; derived?: string; recipe?: string; layers?: string[]; config?: string } {
  const m = /\|(\[[^\]|]*\]|null)\|(\{.*\}|null)$/.exec(line);
  if (!m) return {};
  try {
    const layers: unknown = JSON.parse(m[1]!);
    const config: unknown = JSON.parse(m[2]!);
    const labels: unknown = config && typeof config === 'object' ? (config as Record<string, unknown>).Labels : undefined;
    const runs = runConfigId(config);
    const label = (k: string) => {
      const v = labels && typeof labels === 'object' ? (labels as Record<string, unknown>)[k] : undefined;
      return typeof v === 'string' && v ? v : undefined;
    };
    return {
      buildInputs: label('org.hatchabot.build-inputs'),
      derived: label('org.hatchabot.derived'),
      recipe: label('org.hatchabot.recipe'),
      layers: Array.isArray(layers) && layers.length && layers.every((x) => typeof x === 'string' && /^sha256:[a-f0-9]{64}$/.test(x)) ? layers as string[] : undefined,
      ...(runs ? { config: runs } : {}),
    };
  } catch {
    return {};
  }
}

export class LocalDockerProvider implements RuntimeProvider {
  readonly key: string;
  readonly image: string;
  readonly prefix: string;
  readonly docker: string;
  /** True when pointed at a remote daemon (opts.host set). */
  readonly remote: boolean;
  /** Connection args prepended to every docker invocation (`-H <host>` or none). */
  readonly #env: NodeJS.ProcessEnv;
  readonly #pinContext?: PinAsk;
  readonly #conn: string[];
  readonly #fetch: typeof fetch;
  readonly #swapProbe?: () => Promise<string | undefined>;
  readonly #hostRoot: string;
  readonly #publishedImage: (openclawVersion: string) => Promise<PublishedImage>;
  readonly #reapRetryMs: number;
  readonly #listRetryMs: number;
  readonly #platform: NodeJS.Platform;

  readonly #volumeEvent: VolumeEventSink;

  constructor(opts: LocalDockerOptions) {
    this.#volumeEvent = opts.volumeEvent;
    this.#env = opts.env ?? process.env;
    this.#pinContext = opts.pinContext;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#reapRetryMs = opts.reapRetryMs ?? REAP_RETRY_MS;
    this.#listRetryMs = opts.listRetryMs ?? LIST_RETRY_MS;
    this.#platform = opts.platform ?? process.platform;
    this.#publishedImage = opts.publishedImage ?? ((v) => publishedRuntimeImage(v));
    this.#swapProbe = opts.swapProbe;
    this.#hostRoot = opts.hostRoot ?? '';
    this.image = opts.image ?? 'hatchabot-runtime:latest';
    this.prefix = opts.prefix ?? DEFAULT_PREFIX;
    this.docker = opts.docker ?? 'docker';
    this.remote = !!opts.host;
    this.#conn = opts.host ? dockerConnArgs(opts.host) : [];
    this.#target = opts.host ? remoteTarget(opts.host) : undefined;
    this.#reachProbe = opts.reachProbe ?? (opts.host && sshTarget(opts.host) ? sshReachProbe(opts.host, opts.ssh) : tcpReachable);
    this.key = this.remote ? 'remote-docker' : 'local-docker';
  }

  // Its capabilities (provider.ts, HB-1629): every one, its own methods; a
  // runner's only when it drives another machine.
  get files(): VolumeFiles { return this; }
  get oneShots(): OneShots { return this; }
  get opsJails(): OpsJails { return this; }
  get hostAddresses(): HostAddresses { return this; }
  get containers(): AgentContainers { return this; }
  get images(): ImageBuilds { return this; }
  get resources(): ContainerResources { return this; }
  get embedding(): EmbedderHost { return this; }
  get agentBrowsers(): AgentBrowsers { return this; }
  get runner(): RunnerMachine | undefined { return this.remote ? this : undefined; }

  /** Full argv for a docker call: connection args first, then the command. */
  #argv(args: string[]): string[] {
    return [...this.#conn, ...args];
  }

  /**
   * A remote machine that is asleep or offline (a laptop runner) used to hold
   * every call to it for ssh's connect timeout — a minute or two — so pages
   * like Resources hung (Chris, 2026-10-05). Before any docker call to another
   * machine, a quick TCP connect to its ssh/tcp port says whether it is there:
   * remembered REACH_OK_MS when it is, REACH_DOWN_MS when it is not (calls
   * then fail at once, shaped like a timeout so nothing reads "gone").
   * One probe at a time; this machine is never probed.
   */
  #reach: { at: number; ok: boolean } | undefined;
  /** The probe under way, which every ask meanwhile shares (key ''). */
  readonly #reachPending = coalescer<boolean>();
  readonly #reachProbe: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly #target: { host: string; port: number } | undefined;
  async reachable(): Promise<boolean> {
    if (!this.#target) return true;
    const now = Date.now(), r = this.#reach;
    if (r && now - r.at < (r.ok ? REACH_OK_MS : REACH_DOWN_MS)) return r.ok;
    const t = this.#target;
    return this.#reachPending.run('', () => this.#reachProbe(t.host, t.port, REACH_PROBE_MS).catch(() => false)
      .then((ok) => { this.#reach = { at: Date.now(), ok }; return ok; }));
  }
  /** Known down right now (no probe): for the few calls that cannot wait on one. */
  #knownDown(): boolean {
    const r = this.#reach;
    return !!this.#target && !!r && !r.ok && Date.now() - r.at < REACH_DOWN_MS;
  }
  #unreachableError(): ProviderError {
    return new ProviderError('remote docker host unreachable', "Its machine isn't answering — it may be asleep or offline.");
  }

  /**
   * See GIVEN_UP and VOLUME_LOCKS: by install, daemon and volume. A runner's
   * daemon is its machine and port, and for ssh the user it is reached as:
   * two users on one machine each have their own rootless Docker, and one
   * volume name on both is two volumes. Keyed by machine and port only, a
   * restore on one refused writes on the other, and one's look for writers
   * spared the other's first look, so a writer left there was missed
   * (HB-1058). The user is the one the address names; one that names none
   * is keyed without one, as before.
   */
  #volumeKey(volume: string): string {
    const t = this.#target;
    const user = t ? /^ssh:\/\/([^@/\s]+)@/i.exec((this.#conn[1] ?? '').trim())?.[1] : undefined;
    return `${this.prefix}|${t ? `${user ? `${user}@` : ''}${t.host}:${t.port}` : 'local'}|${volume}`;
  }
  /**
   * What this process knows of a volume's writers, forgotten: its volume
   * removed (destroy), or its agent archived. Each map only ever saves a look:
   * forgotten, the next write there looks once. Its lock goes only when
   * nobody holds it (seventh review).
   */
  #forgetVolume(volume: string): void {
    const k = this.#volumeKey(volume);
    GIVEN_UP.delete(k);
    LOOKED.delete(k);
    UNLISTED.delete(k);
    const l = VOLUME_LOCKS.get(k);
    if (l && !l.shared && !l.restores) VOLUME_LOCKS.delete(k);
  }
  /** See RuntimeProvider.forgetVolumeWriters. */
  forgetVolumeWriters(runtimeRef: string): void {
    this.#forgetVolume(this.#names(runtimeRef).volume);
  }
  /** A one-shot writing `volume` was given up: the next everyday write there looks for it. */
  #gaveUpOn(volume: string | undefined): void {
    if (!volume) return;
    const k = this.#volumeKey(volume);
    GIVEN_UP.set(k, (GIVEN_UP.get(k) ?? 0) + 1);
  }
  /**
   * A writer one-shot whose client was cut off (cutOff: a dropped SSH link to
   * a runner exits 255) with the container perhaps writing on. Given up,
   * unless Docker shows it gone or finished (HB-0509 review). A script's own
   * failing exit is not asked about: an attached one-shot that said it has
   * ended. Never rejects.
   */
  async #endedBadly(name: string, volume: string): Promise<void> {
    const seen = await this.#inspectOneShot(name).catch((): OneShotSeen => ({}));
    if (seen.found === false) return;
    if (seen.found && (seen.status === 'exited' || seen.status === 'dead' || seen.status === 'removing')) return;
    this.#gaveUpOn(volume);
  }

  /**
   * Every one-shot on an agent's volume gets a name and this install's label.
   * An unnamed `run --rm` whose client was killed (a timeout, a control-plane
   * restart before the daemon started it) stayed behind as a 'created'
   * container nothing could find, and `volume rm` refuses a volume one of
   * those references — three of them blocked deleting their agents (review,
   * 2026-09-29). Named, a timeout removes it; labelled, the boot sweep and
   * destroy() find the rest.
   */
  #oneShot(kind: 'vx' | 'io' | 'ex' | 'fs' | 'ro' | 'cp' = 'vx'): { name: string; flags: string[] } {
    const name = `${this.prefix}-${kind}-${randomBytes(6).toString('hex')}`;
    return { name, flags: ['--name', name, '--label', `${ONESHOT_PROCESS_LABEL}=${THIS_PROCESS}`, '--label', `${ONESHOT_LABEL}=${this.prefix}`] };
  }

  /** Whether a one-shot's name says it only reads (READER_KINDS). */
  #reads(name: string): boolean {
    return name.startsWith(`${this.prefix}-`) && READER_KINDS.has(name.slice(this.prefix.length + 1).split('-')[0] ?? '');
  }

  /** A writer one-shot about to start, listed as this process's own (see IN_FLIGHT); the caller lets go of it with what this gives. */
  #track(name: string): () => void {
    return IN_FLIGHT.enter(name);
  }

  /**
   * A one-shot run through #docker, with all its bookkeeping in one place. A
   * writer (`volume`, not `readOnly`) is listed as this process's own until
   * all after its end is done: reaped when it timed out, looked at when its
   * client was cut off, and noted for the next write's look when it may write
   * on (HB-0509 reviews). A machine that did not answer started nothing:
   * nothing to reap or note.
   */
  async #runOneShot(args: (flags: string[]) => string[], o: { volume?: string; readOnly?: boolean; timeoutMs?: number } = {}): Promise<ExecResult> {
    const one = this.#oneShot(o.readOnly && o.volume ? 'ro' : 'vx');
    const writes = o.readOnly ? undefined : o.volume;
    const tracked = writes ? this.#track(one.name) : undefined;
    try {
      const res = await this.#docker(args(one.flags), o.timeoutMs);
      if (res.unreachable) return res;
      // Given up only when its removal did not show it gone.
      if (res.timedOut) { if (!(await this.#reapOneShot(one.name))) this.#gaveUpOn(writes); }
      else if (writes && cutOff(res)) await this.#endedBadly(one.name, writes);
      // One that writes nothing (a read-only shell, a probe) whose client was
      // cut off (a dropped link to its runner: 255) may run on there, holding
      // the volume, as a download's did (HB-1114): removed by name, as it is,
      // without waiting (HB-1399).
      else if (cutOff(res)) void this.#reapOneShot(one.name);
      return res;
    } finally { tracked?.(); }
  }

  /**
   * An everyday write on an agent's volume (HB-0509 and its reviews): `run`
   * with the volume shared (VOLUME_LOCKS) from its look for writers until its
   * one-shot's end is settled, or `refused` with why it may not go ahead.
   */
  async #everydayWrite<T>(volume: string, owner: VolumeOwner, refused: (why: string) => T, run: () => Promise<T>): Promise<T> {
    const letGo = shareVolume(this.#volumeKey(volume));
    if (!letGo) return refused(RESTORE_RUNNING);
    try {
      const busy = await this.#clearVolumeWriters(volume, owner);
      return busy ? refused(busy) : await run();
    } finally { letGo(); }
  }

  /** What `container inspect` says of a one-shot: there or not (undefined: Docker did not say), its status, and whether it never started. */
  async #inspectOneShot(name: string): Promise<OneShotSeen> {
    const res = await this.#docker(['container', 'inspect', '--format', '{{.State.Status}}|{{.State.StartedAt}}', name], 30_000);
    if (res.code === 0) {
      const [status = '', started = ''] = res.stdout.trim().split('|');
      // Docker sets StartedAt only once the process is running: a zero time is
      // a container that was made and never ran (HB-0384).
      return { found: true, status, neverRan: /^0001-01-01/.test(started) };
    }
    return NO_SUCH_CONTAINER.test(res.stderr) ? { found: false } : {};
  }

  /**
   * A one-shot that failed or was given up: remove it, and know it is no
   * longer writing (HB-0385). Not writing once removed, once Docker says it is
   * not there, or once it is seen finished (exited, dead: a removal that
   * fails then only leaves it for the sweep). A try that
   * cannot show that is repeated a little later, each time with a fresh look
   * at whether a runner answers: the "down" it remembers for 30 seconds would
   * otherwise make every try the same one. `last` is what Docker last said of
   * it before it was removed (one seen "created" may have started since an
   * earlier look). Never rejects. At most about 2 minutes on a hung daemon.
   */
  async #settleOneShot(name: string): Promise<{ notWriting: boolean; last: OneShotSeen }> {
    let last: OneShotSeen = {};
    for (let i = 0; i < REAP_TRIES; i++) {
      if (i) {
        await new Promise((r) => setTimeout(r, this.#reapRetryMs));
        this.#reach = undefined;
      }
      try {
        const seen = await this.#inspectOneShot(name);
        if (seen.found !== undefined) last = seen;
        // What this try saw, and only that: an answer from an earlier try may
        // be older than a start that came since.
        if (seen.found === false) return { notWriting: true, last: seen };
        const rm = await this.#docker(['rm', '-f', name], 30_000);
        if (rm.code === 0 || NO_SUCH_CONTAINER.test(rm.stderr)) return { notWriting: true, last: seen };
        // Not removed, but finished: it writes nothing more. One still 'created'
        // may yet be started by a start already on its way: looked at again.
        if (seen.found && (seen.status === 'exited' || seen.status === 'dead')) return { notWriting: true, last: seen };
      } catch { /* docker not there at all: not known */ }
    }
    return { notWriting: false, last };
  }

  /** A one-shot whose client gave up: removed, so it stops writing and pins nothing. True once it is known not to be writing. */
  async #reapOneShot(name: string): Promise<boolean> {
    return (await this.#settleOneShot(name)).notWriting;
  }

  /**
   * This install's one-shots on a volume that are, or may be, still writing
   * it: each is removed and confirmed gone, all at once. One a failed copy
   * left (its removal failed while a runner slept, then the runner woke and
   * its tar went on) must not unpack alongside the next one, or under the
   * safety copy a restore takes first. Readers are left alone: a one-shot
   * whose mount of this volume is read-only (the nightly backup's, a
   * Download's, a copy's) writes nothing, and removing it failed that night's
   * set. Finished and never-started ones are removed too, without waiting:
   * they pin the volume, and an import's may hold the archive. Undefined when
   * none is left writing; otherwise why not, naming it (HB-0385).
   *
   * `ordinary`: before an everyday write (a Files edit, a config write, an
   * adopt), which must not cut off this process's own (IN_FLIGHT): only a
   * writer whose client is gone (it timed out, or a restart cut it off) is
   * removed, finished ones are left to the sweep (HB-0509), and why not is
   * the write's whole answer.
   */
  async #clearVolumeWriters(volume: string, ordinary: false | VolumeOwner = false): Promise<string | undefined> {
    const key = this.#volumeKey(volume);
    const givenUp = GIVEN_UP.get(key) ?? 0;
    if (ordinary && LOOKED.get(key) === givenUp) return undefined;
    // Its listing failed lately: not asked again yet, but never off for good,
    // and asked at once when a write there was given up since.
    const unlisted = UNLISTED.get(key);
    if (ordinary && unlisted && unlisted.givenUp === givenUp && Date.now() - unlisted.at < this.#listRetryMs) return undefined;
    // Asked again a little later, with a fresh look at whether a runner
    // answers, as #settleOneShot does: one dropped answer must not refuse a
    // rollback that could go ahead. An everyday write asks once: it goes
    // ahead either way, and each try made it wait.
    let res: { code: number; stdout: string; stderr: string } = { code: 1, stdout: '', stderr: '' };
    for (let i = 0; i < (ordinary ? 1 : REAP_TRIES); i++) {
      if (i) {
        await new Promise((r) => setTimeout(r, this.#reapRetryMs));
        this.#reach = undefined;
      }
      res = await this.#docker(['ps', '-a', '--filter', `volume=${volume}`, '--filter', `label=${ONESHOT_LABEL}=${this.prefix}`, '--format', '{{.Names}}|{{.State}}'], 15_000)
        .catch((err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }));
      if (res.code === 0) break;
    }
    if (res.code !== 0) {
      const why = `its containers could not be listed (${res.stderr.trim().slice(0, 160) || 'no answer'})`;
      if (!ordinary) return why;
      // An everyday write goes ahead, as before the look was added: a listing
      // that failed says nothing of a writer. Said on the agent, and asked
      // again only after a while (LIST_RETRY_MS): every write waited on it.
      // Said once until a listing works again, not at each try.
      const first = !UNLISTED.has(key);
      UNLISTED.set(key, { at: Date.now(), givenUp });
      if (first) this.#volumeEvent('volume.writers_unlisted', { ...ordinary, volume, error: why });
      return undefined;
    }
    // Whether the last look failed: said once until a look works again.
    const saidUnlisted = UNLISTED.delete(key);
    const listed = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [name = '', state = ''] = l.split('|');
      return { name, state };
    }).filter((c) => c.name);
    const done = listed.filter((c) => NOT_WRITING.has(c.state)).map((c) => c.name);
    if (done.length && !ordinary) void this.#docker(['rm', '-f', ...done], 30_000).catch(() => {});
    // Being removed, it has finished already.
    const live = listed.filter((c) => !NOT_WRITING.has(c.state) && !(ordinary && (c.state === 'removing' || IN_FLIGHT.has(c.name))));
    if (!live.length) { LOOKED.set(key, givenUp); return undefined; }
    // How each mounts this volume: "true" writes, "false" is read-only.
    const rw = new Map<string, string>();
    const mounts: { code: number; stdout: string; stderr: string; timedOut?: boolean } = await this.#docker(['container', 'inspect', '--format', `{{.Name}}|{{range .Mounts}}{{if eq .Name ${JSON.stringify(volume)}}}{{.RW}}{{end}}{{end}}`, ...live.map((c) => c.name)], 15_000)
      .catch((err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }));
    for (const l of mounts.stdout.split('\n')) {
      const [n = '', mode = ''] = l.trim().split('|');
      if (n) rw.set(n.replace(/^\//, ''), mode);
    }
    // Gone since it was listed (it ended and was removed): Docker said so, by
    // name. Not one it could not answer for (seventh review).
    const gone = new Set([...mounts.stderr.matchAll(/no such (?:container|object):\s*(\S+)/gi)].map((m) => m[1]!.replace(/^\//, '')));
    const here = live.filter((c) => !gone.has(c.name));
    // For a restore, one not answered for is taken as a writer and removed.
    // Before an everyday write only a known writer is: a backup's export whose
    // inspect timed out was removed by a Files edit, and that night's set
    // failed. One not answered for lets the write go ahead when its name says
    // it reads, and otherwise refuses it (HB-0509, sixth review).
    const known = (c: { name: string }) => rw.get(c.name) === 'true' || rw.get(c.name) === 'false';
    const writers = here.filter((c) => (ordinary ? rw.get(c.name) === 'true' : rw.get(c.name) !== 'false'));
    const unsure = ordinary ? here.filter((c) => !known(c) && !this.#reads(c.name)) : [];
    const stuck = (await Promise.all(writers.map(async (c) => ((await this.#reapOneShot(c.name)) ? undefined : c)))).filter((c) => c !== undefined);
    if (stuck.length) {
      const why = stuck.map((c) => `${c!.name} is still ${c!.state || 'there'} and could not be removed`).join('; ');
      return ordinary ? `${STALE_WRITER}: ${why}` : why;
    }
    if (unsure.length) {
      // The look itself failed (no answer, or not in time), not an answer
      // without them: as a listing that failed, the write goes ahead, said
      // once, and the look waits as long (LIST_RETRY_MS) unless a write is
      // given up there meanwhile. Refused, every write waited 15 s for the
      // same failure and was refused all the same (eighth review).
      if (mounts.timedOut || (mounts.code !== 0 && unsure.some((c) => !rw.has(c.name)))) {
        UNLISTED.set(key, { at: Date.now(), givenUp });
        if (!saidUnlisted && ordinary) this.#volumeEvent('volume.writers_unlisted', { ...ordinary, volume, error: `how ${unsure.map((c) => c.name).join(', ')} mount its files could not be read (${mounts.stderr.trim().slice(0, 160) || (mounts.timedOut ? 'no answer in time' : 'no answer')})` });
        return undefined;
      }
      return UNSURE_WRITER;
    }
    LOOKED.set(key, givenUp);
    return undefined;
  }

  /**
   * See #clearVolumeWriters: for a restore, before it copies or replaces the
   * volume. With the volume to itself (VOLUME_LOCKS): this process's everyday
   * writes are waited for, not cut off.
   */
  async stopVolumeWriters(runtimeRef: string): Promise<string | undefined> {
    if (!(await this.reachable())) return "its machine isn't answering";
    const { volume } = this.#names(runtimeRef);
    const letGo = await holdVolume(this.#volumeKey(volume));
    try { return await this.#clearVolumeWriters(volume); } finally { letGo(); }
  }

  /**
   * Remove this install's one-shots that finished and were never removed
   * ('exited' / 'dead': an import's is not --rm, and a killed client's goes
   * on to the end), and at boot also those that never ran ('created'). A
   * running one is left alone. With notThisProcess (at boot and every 10
   * minutes) every one goes only ONESHOT_STALE_MS after it finished (or,
   * never run, was made), whichever process made it: a call (here, or a CLI
   * command, or another instance on a shared runner) may be making one, or
   * still reading what an exited one left, however long it ran. A running
   * nightly backup's are its own. Returns how many went. With orThrow (a
   * runner being removed: there is no next sweep) a docker call that failed
   * throws, so the caller can say what it left; the timer's sweep looks again
   * in 10 minutes instead (a sleeping runner would say so every time).
   */
  async sweepOneShots(opts: { created?: boolean; notThisProcess?: boolean; orThrow?: boolean } = {}): Promise<number> {
    const label = `label=${ONESHOT_LABEL}=${this.prefix}`;
    const byMaker = opts.created !== false && opts.notThisProcess === true;
    const ids: string[] = [];
    if (!byMaker) {
      const res = await this.#docker(['ps', '-aq', '--filter', label, ...(opts.created === false ? [] : ['--filter', 'status=created']), '--filter', 'status=exited', '--filter', 'status=dead']);
      if (res.code === 0) ids.push(...res.stdout.split(/\s+/).filter(Boolean));
      else if (opts.orThrow) throw new Error(`docker ps failed: ${res.stderr.trim().slice(0, 200)}`);
    } else {
      const made = await this.#docker(['ps', '-a', '--filter', label, '--filter', 'status=created', '--filter', 'status=exited', '--filter', 'status=dead',
        '--format', `{{.ID}}|{{.Label "${ONESHOT_PROCESS_LABEL}"}}|{{.Names}}|{{.State}}`]);
      const waitOld: string[] = [];
      for (const l of made.code === 0 ? made.stdout.split('\n') : []) {
        const [id = '', maker = '', name = ''] = l.trim().split('|');
        if (!id) continue;
        // The nightly backup's own (scripts/backup-volumes.sh: <prefix>-bk-<its pid>-…),
        // while that run is still going: it removes its own.
        const backupPid = name.startsWith(`${this.prefix}-bk-`) ? Number(name.slice(this.prefix.length + 4).split('-')[0]) : 0;
        if (!maker && backupPid > 0 && processAlive(backupPid)) continue;
        // A model copy of this process's, still copying: its own finally removes it.
        if (maker === THIS_PROCESS && COPYING.has(name)) continue;
        waitOld.push(id);
      }
      if (waitOld.length) ids.push(...await this.#idleLongAgo(waitOld));
    }
    if (ids.length) {
      const rm = await this.#docker(['rm', '-f', ...ids]);
      // One its own client removed after the list is gone, not left: only another error is said.
      const errors = rm.stderr.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/no such container/i.test(l));
      if (rm.code !== 0 && opts.orThrow && (errors.length || !rm.stderr.trim())) throw new Error(`docker rm failed: ${(errors.join('; ') || `exit ${rm.code}`).slice(0, 200)}`);
    }
    return ids.length;
  }

  /**
   * Of these one-shots, those idle ONESHOT_STALE_MS or more: one that ran,
   * timed from when it finished (an 8-minute import that has just exited is
   * still being read); one that never ran, from when it was made. One that
   * runs by now stays. Both times are the daemon's (its clock now, and its
   * own times for each), so a runner's clock that differs from this
   * machine's does not count (HB-0511). No clock from the daemon: none go,
   * and the next sweep looks again.
   */
  async #idleLongAgo(ids: string[]): Promise<string[]> {
    const [clock, made] = await Promise.all([
      this.#docker(['info', '--format', '{{.SystemTime}}']),
      this.#docker(['container', 'inspect', '--format', '{{.Id}}|{{.Created}}|{{.State.Status}}|{{.State.FinishedAt}}', ...ids]),
    ]);
    const now = clock.code === 0 ? Date.parse(clock.stdout.trim()) : NaN;
    if (!Number.isFinite(now)) return [];
    const old: string[] = [];
    for (const l of made.stdout.split('\n')) {
      const [full = '', at = '', status = '', finished = ''] = l.trim().split('|');
      if (status && !['created', 'exited', 'dead'].includes(status)) continue;
      const madeAt = Date.parse(at);
      // A one-shot that never ran says it finished in year 1: its making counts.
      const doneAt = status === 'created' ? NaN : Date.parse(finished);
      const t = Number.isFinite(doneAt) && doneAt >= madeAt ? doneAt : madeAt;
      const short = ids.find((c) => full && full.startsWith(c));
      if (short && Number.isFinite(t) && now - t >= ONESHOT_STALE_MS) old.push(short);
    }
    return old;
  }

  /**
   * Container names carry the agent slug so `docker ps` reads like an agent
   * list: hatchabot-kitchen-helper-9221b8b8. The runtimeRef embeds the full
   * container name, so nothing needs to be re-derived later.
   */
  runtimeRefFor(spec: { agentId: string; slug: string }): string { return this.#namesFor(spec).runtimeRef; }

  #namesFor(spec: { agentId: string; slug: string }) {
    const slug = spec.slug.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 24);
    const container = `${this.prefix}-${slug}-${spec.agentId.slice(0, 8)}`;
    return { container, volume: `${container}-vol`, runtimeRef: `docker://${container}` };
  }

  /**
   * Resolve a stored ref to docker object names (dockerNames, the one rule the
   * backups share). Legacy refs (pre-slug, a bare uuid fragment) map to the
   * old naming scheme so existing agents keep working without a migration.
   */
  #names(runtimeRef: string) {
    return dockerNames(runtimeRef, this.prefix);
  }

  volumeName(runtimeRef: string): string {
    return this.#names(runtimeRef).volume;
  }

  containerName(runtimeRef: string): string {
    return this.#names(runtimeRef).container;
  }

  /**
   * Pre-rename daemons (this host or a runner loaded by `docker save|load`)
   * hold the image as agentclaw-runtime:<tag>; make the new name exist there
   * by tagging — a pointer, no rebuild. Only for the default repo name.
   */
  async #ensureImage(image: string): Promise<void> {
    if (!image.startsWith('hatchabot-runtime:')) return;
    if ((await this.#docker(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0) return;
    const legacy = image.replace(/^hatchabot-runtime:/, 'agentclaw-runtime:');
    if ((await this.#docker(['image', 'inspect', '--format', '{{.Id}}', legacy])).code !== 0) return; // genuinely missing; docker will say so
    await this.#docker(['tag', legacy, image]);
  }

  async provision(spec: ProvisionSpec): Promise<{ runtimeRef: string }> {
    // Rebuild/retry path: reuse the existing names wholesale (container AND
    // volume) so the agent's memory survives and the stored ref stays valid —
    // including for legacy agents named under the old scheme.
    const { volume, container, runtimeRef } = spec.previousRef
      ? { ...this.#names(spec.previousRef), runtimeRef: spec.previousRef }
      : this.#namesFor(spec);

    // The image's name first: the seed below runs in it, so a pre-rename
    // daemon's alias has to exist before that, not only for the container (HB-0065).
    const image = spec.image ?? this.image;
    if (!IMAGE_REF_RE.test(image)) throw new ProviderError(`bad image ref ${image}`, 'That image name is not valid.');
    await this.#ensureImage(image);

    // `docker volume create` is idempotent by name — a retry reuses the volume.
    await this.#must(['volume', 'create', volume], 'Could not create the agent volume.');

    // Reshape an older volume BEFORE anything writes to it: the seed below
    // mounts it as $HOME and writes .openclaw paths, which would collide with
    // the pre-migration content still sitting at the volume root.
    // Both as an everyday write (HB-0509): a seed a lost link or a restart
    // left running on this volume is removed first, or this one is refused,
    // and a restore of it holds them off. A retry or a rebuild used to seed
    // beside it, and the late old seed could write its config last (HB-1071).
    const refused = (busy: string): never => {
      throw new ProviderError(`provision: ${busy}`, busy === RESTORE_RUNNING
        ? "Couldn't set up the agent: a restore is running on its files. Try again when it ends."
        : busy === UNSURE_WRITER
          ? "Couldn't set up the agent: what else is writing to its files could not be checked. Try again."
          : "Couldn't set up the agent: an earlier setup is still writing to its files. Try again in a few minutes.");
    };
    await this.#everydayWrite(volume, { runtimeRef, agentId: spec.agentId }, refused, async () => {
      await this.#migrateToHomeLayout(volume);
      await this.#seed(volume, spec);
    });

    // Replace any existing container so a re-provision picks up new env/mounts.
    // Safe because all durable state lives on the volume. A browser that keeps
    // logins is closed first, in the network it shares with this container.
    await this.#closeKeptBrowser(container);
    await this.#docker(['rm', '-f', container]);

    const args = [
      'create',
      '--name',
      container,
      '--restart',
      'unless-stopped',
      // PID 1 is a node process (openclaw gateway) and node does not reap
      // orphaned grandchildren — Claude Code spawns bash/git/etc., and any
      // orphan that outlives its parent would sit as a zombie for the whole
      // life of a long-lived agent. tini (docker's --init) reaps them.
      '--init',
      // An agent runs AI-authored code reachable by anyone in its rooms — deny
      // it privilege escalation via setuid binaries. Cheap, safe hardening for
      // the shared multi-account box (family-member hardening 2026-09-08).
      '--security-opt', 'no-new-privileges',
      // One misbehaving agent must not fill the disk or the box. Overridable
      // for hosts that want to run bigger agents.
      '--log-opt', 'max-size=10m',
      '--log-opt', 'max-file=3',
      // Which way of making containers this one came from, so a release that
      // changes it can tell which agents still need a rebuild (rebuildPolicy.ts).
      '--label', `hatchabot.gen=${CONTAINER_GEN}`,
      // The isolated manager publishes nothing itself; its doorman publishes
      // the console on this port, which is how its health is probed from here
      // under rootless or Desktop instead of `openclaw health` in the container
      // every reconcile (30th audit).
      ...(spec.isolated && spec.ports?.[0] ? ['--label', `hatchabot.console-port=${spec.ports[0].host}`] : []),
      // Agents live on their own network with inter-container traffic off. On
      // docker's default bridge every agent could open a connection to every
      // other agent's gateway, bypassing the owner-only proxy (audit
      // 2026-09-18). Host services (Hatchabot at 172.17.0.1:8080, Ollama) stay
      // reachable. HATCHABOT_AGENT_NETWORK=bridge restores the old behaviour.
      ...(spec.isolated ? ['--network', this.#opsNetworkName(spec.agentId)] : await this.#agentNetworkArgs()),
      // This machine, by name, for what the agent reaches on it (the memory
      // search door published on loopback resolves to this). Docker Desktop
      // defines it; Linux does not, and under rootless it must be 10.0.2.2.
      '--add-host', `${HOST_ALIAS}:${await this.hostAliasTarget()}`,
      // A ceiling, not a reservation. Per agent or class from the store
      // (memoryCap.ts); else the fleet default. --memory-swap is the TOTAL:
      // equal to the cap means no swap at all; the cap plus the agent's swap
      // allowance only where this host compresses swap (swap.ts) — never
      // plain disk swap, which is slow and puts the agent's memory on disk.
      // An empty setting is the default, as everywhere else (HB-1401).
      ...(await this.#memoryArgs(spec.memory ?? orDefault(readSetting('HATCHABOT_AGENT_MEMORY'), '3g'), spec.memorySwap)),
      '--pids-limit', process.env.HATCHABOT_AGENT_PIDS ?? '512',
      // `hostname` inside the container answers "<agent>.<host>" — the moving
      // agent's compass (see provisioning/runtimeSpec.ts, which derives it per host).
      ...(spec.hostname ? ['--hostname', spec.hostname] : []),
      '-v',
      // The volume is the agent's HOME, not just ~/.openclaw. /usr is the image
      // (base functionality, replaced by a rebuild); $HOME is the agent's and
      // persists. That one boundary is why a credential written to
      // ~/.config/<tool> — the natural place, and where a chat-configured Jira
      // token landed — now survives a rebuild without per-tool plumbing.
      // Absolute paths are unchanged: the volume contains .openclaw/, so
      // /home/node/.openclaw/... still resolves exactly as before.
      `${volume}:/home/node`,
    ];
    // Host-path bind mounts (shared folders, ~/.claude) name the CONTROL
    // PLANE's filesystem; a remote daemon can't see them, so they're skipped
    // there. Cloud agents use API keys (no ~/.claude) and git/volume data, not
    // local folders — provisioning/runtimeSpec.ts already refuses Max on a non-local host.
    if (!this.remote) {
      for (const m of spec.hostMounts ?? []) {
        args.push('-v', `${m.source}:${m.target}${m.readonly ? ':ro' : ''}`);
      }
    }
    // An isolated network publishes nothing (docker ignores -p there anyway):
    // the control plane reaches the container by its address instead.
    for (const p of spec.isolated ? [] : spec.ports ?? []) {
      // Loopback only: the agent's Control UI is a debug door for whoever is
      // on this box (or tunnelling to it), never for the whole LAN/tailnet.
      args.push('-p', `127.0.0.1:${p.host}:${p.container}`);
    }
    // The environment (AI keys, the setup token, the manager's door and proxy
    // keys) goes in a 0600 file the docker client reads, never on its command
    // line: /proc/<pid>/cmdline is readable by every user on the machine, and
    // on a shared host those are other tenants (night review, 2026-09-28).
    const create = () => this.#withEnvFile(spec.env, (flag, childEnv) => this.#must([...args, ...flag, image, 'openclaw', 'gateway'], 'The agent runtime could not be created.', childEnv),
      { runtimeRef, agentId: spec.agentId });
    try { await create(); }
    catch (err) {
      // The agents network, made once by this process, can be gone since: a
      // `docker network prune` after the last container on it was deleted.
      // Known made, it was never looked for again, and every create failed
      // until a restart (HB-1029). Made again, and the create tried once more.
      if (spec.isolated || !(await this.#agentNetworkGone(err))) throw err;
      await this.#docker(['rm', '-f', container]);
      await create();
    }
    this.#infoCache.forget(container);
    this.#listing.forget('');

    return { runtimeRef };
  }

  /**
   * One-time move of a pre-home-as-volume layout into its new shape.
   *
   * The volume used to be mounted at ~/.openclaw, so its root held `agents/`,
   * `openclaw.json`, `credentials/`… Now the volume IS $HOME, so that content
   * has to sit under `.openclaw/`. Absolute paths inside the container are
   * identical afterwards — only the volume's internal shape changes.
   *
   * Idempotent and self-healing: the marker is written LAST, so a run that dies
   * midway simply moves whatever is left the next time. Runs before the
   * container is created, so it covers provision, rebuild, restore and move.
   */
  async #migrateToHomeLayout(volume: string): Promise<void> {
    // One line, and an explicit `if` rather than `[ … ] && exit 0`: under
    // `set -e` that idiom's exit status is a well-known footgun, and a
    // multi-line script also breaks the argv-logging in tests.
    const script =
      'set -e; ' +
      // Already migrated, or a brand-new empty volume → nothing to do.
      'if [ -f /vol/.openclaw/.agentclaw-home-v2 ]; then exit 0; fi; ' +
      'mkdir -p /vol/.openclaw; ' +
      // This one-shot runs as ROOT, so anything it creates is root-owned — and
      // the agent runs as uid 1000. Without this the gateway can't even open
      // openclaw.json.lock (EACCES) and never comes online. The MOVED content
      // already carries the right ownership; it's the new dir and the volume
      // root (now $HOME) that need it.
      'chown 1000:1000 /vol /vol/.openclaw; ' +
      // Move every root entry except .openclaw itself into it.
      'find /vol -mindepth 1 -maxdepth 1 ! -name .openclaw -exec mv -t /vol/.openclaw {} + ; ' +
      // Marker LAST: a run that dies midway simply finishes next time.
      'touch /vol/.openclaw/.agentclaw-home-v2';
    const res = await this.#runOneShot((flags) => [
      'run', '--rm', ...flags, '--network', 'none', '-v', `${volume}:/vol`, 'alpine', 'sh', '-c', script,
    ], { volume });
    if (res.code !== 0) {
      throw new ProviderError(
        `home-layout migration failed (${res.code}): ${res.stderr.slice(-300)}`,
        "Couldn't prepare the agent's storage.",
      );
    }
  }

  async #seed(volume: string, spec: ProvisionSpec): Promise<void> {
    // Stage the seed: config commands as a shell script, workspace files as a
    // directory, both mounted read-only into a one-shot container. The bot
    // token rides inside seed.sh in a tmpdir (0700) for the duration of one
    // container run, then the whole directory is deleted.
    const seedDir = await mkdtemp(join(tmpdir(), 'hatchabot-seed-'));
    try {
      // Where the one-shot reads its seed payload. Locally it's bind-mounted at
      // /seed (mount point pre-exists). Remotely it's streamed in as a tar and
      // must be extracted somewhere the NON-ROOT runtime user can create — /seed
      // is at the root fs (root-owned), so use a world-writable tmp path.
      // Rootless Docker streams too: the seed dir is this user's private tmp,
      // and the one-shot runs as `node`, which under rootless is a subordinate
      // id on the host — "bash: /seed/seed.sh: Permission denied" (2026-09-25).
      // And whenever this process is not uid 1000 (the image's `node`): the
      // 0700 seed dir is unreadable to the one-shot otherwise — an install as
      // root on a VPS, or as a second account (night review, 2026-09-28).
      const streamSeed = this.remote || (await this.rootless()) || (typeof process.getuid === 'function' && process.getuid() !== 1000);
      const seedBase = streamSeed ? '/tmp/hatchabot-seed' : '/seed';
      const { script, optionalWarnings } = spec.renderSeedScript(spec.workspace, seedBase);
      await writeFile(join(seedDir, 'seed.sh'), script, { mode: 0o700 });
      for (const [name, contents] of Object.entries(spec.workspace.files)) {
        const path = join(seedDir, 'workspace', name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, contents);
      }

      let res: ExecResult;
      // Named: a seed that timed out kept running doctor against the volume,
      // and a Retry could start a second one on it (review, 2026-09-29).
      if (streamSeed) {
        // The seed dir is on THIS box; a remote daemon can't bind-mount it (and
        // a rootless one can't read it), so stream it in as a tar over stdin
        // and extract inside the one-shot.
        const tar = await execFileP('tar', ['cz', '-C', seedDir, '.'], {
          env: serviceEnvironment(),
          encoding: 'buffer',
          maxBuffer: 256 * 1024 * 1024,
        });
        res = await this.#runStdin(
          (flags) => ['run', '--rm', '-i', ...flags, '--network', 'none', '-v', `${volume}:/home/node`, spec.image ?? this.image,
            'bash', '-c', `mkdir -p ${seedBase} && tar xz -C ${seedBase} && bash ${seedBase}/seed.sh`],
          tar.stdout as Buffer,
          volume,
        );
      } else {
        // The long timeout, not the probe default (60 s): on OpenClaw 2026.8+
        // the seed runs doctor's state migrations, which on a big volume take
        // minutes (one agent, 2026-09-24: "docker run timed out"). No
        // network: nothing in the seed needs one — links, config writes,
        // doctor, the token paste are all local — and with it, doctor's npm
        // calls for a stale per-volume plugin stall on DNS retries.
        res = await this.#runOneShot((flags) => [
          'run', '--rm', ...flags, '--network', 'none', '-v', `${volume}:/home/node`, '-v', `${seedDir}:/seed:ro`,
          spec.image ?? this.image, 'bash', '/seed/seed.sh',
        ], { volume, timeoutMs: IO_TIMEOUT_MS });
      }
      for (const line of res.stderr.split('\n')) {
        if (!line.startsWith(SEED_OPTIONAL_MARK)) continue;
        const index = line.slice(SEED_OPTIONAL_MARK.length);
        if (!/^\d+$/.test(index)) continue;
        const name = optionalWarnings[Number(index)];
        if (name !== undefined) spec.onSetupWarning?.(name);
      }
      if (res.code !== 0) {
        // The failure text is recorded as an event every member of the agent
        // can read: whatever the CLI echoed of a rejected value is redacted.
        throw new ProviderError(seedFailure(res, secretValuesOf(spec)), 'Setting up the agent workspace failed.');
      }
    } finally {
      await rm(seedDir, { recursive: true, force: true });
    }
  }

  async start(runtimeRef: string): Promise<void> {
    const { container } = this.#names(runtimeRef);
    try {
      await this.#onSomeNetwork(container);
      const res = await this.#docker(['start', container]);
      if (res.code === 0) return;
      if (!(await this.#rejoinAgentNetwork(container, res.stderr))) {
        throw new ProviderError(`docker start failed: ${res.stderr.slice(-2000)}`, 'The agent could not start. Try again?');
      }
      await this.#must(['start', container], 'The agent could not start. Try again?');
    } finally { this.#infoCache.forget(container); this.#listing.forget(''); }
  }

  /**
   * A stopped agent's container holds the id of the agents network it was
   * made on. Stopped, it holds no endpoint there, so `docker network prune`
   * takes the network once no running container is on it, and its start then
   * fails ("network <id> not found"); the network made again by name has
   * another id, which does not help it (HB-1400). Once, for a container on
   * the agents network whose start named that network or the id it holds:
   * the network is made again (shared with a create that met it gone at
   * once, HB-1029), and the container is taken off the old one and put on it.
   * True when it is, and the start is worth one more try.
   */
  async #rejoinAgentNetwork(container: string, said: string): Promise<boolean> {
    if (!NO_SUCH_NETWORK.test(said)) return false;
    const name = (process.env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
    if (!name || name === 'bridge' || name === 'default') return false;
    const on = await this.#docker(['container', 'inspect', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.NetworkID}} {{end}}', container]);
    if (on.code !== 0) return false;
    const held = on.stdout.trim().split(/\s+/).map((x) => x.split('=')).find(([k]) => k === name)?.[1];
    if (held === undefined || !(said.includes(`network ${name} `) || (held.length >= 12 && said.includes(held)))) return false;
    const made = this.#networkReady || this.#networkRemake.has('')
      ? await this.#agentNetworkGone(said)
      : await this.#agentNetworkArgs().then((a) => a.length > 0, () => false);
    if (!made) return false;
    if ((await this.#docker(['network', 'disconnect', '--force', name, container])).code !== 0) return false;
    const back = await this.#docker(['network', 'connect', name, container]);
    if (back.code !== 0) {
      // Off the old network and not on the new one, a start would give it no network at all.
      throw new ProviderError(
        `docker network connect failed: ${back.stderr.slice(-500)}`,
        "The agent's network was removed (a docker network prune?), and it could not be put on the new one. Rebuild it.",
      );
    }
    return true;
  }

  /**
   * A container on no network at all starts with none: no messaging app, no
   * model, no console (HB-1400 review: a rejoin whose connect failed left it
   * off the old network and on no new one, and the next start ran it so). It
   * is put on the agents network first, made again if it is gone, or the
   * start is refused. A management agent goes back only on its own
   * `--internal` network, the one it was made on (its jail: the agents
   * network reaches the internet), or is refused with Rebuild, which makes
   * the jail again (round-2 review). One that could not be read is left to
   * its start.
   */
  async #onSomeNetwork(container: string): Promise<void> {
    const on = await this.#docker(['container', 'inspect', '--format', '{{len .NetworkSettings.Networks}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "hatchabot.console-port"}}', container]);
    if (on.code !== 0) return;
    const [count, madeOn = '', consolePort = ''] = on.stdout.trim().split('|');
    if (count !== '0') return;
    const jailOf = `${this.prefix}-ops-`;
    const jail = madeOn.startsWith(jailOf) && /^[A-Za-z0-9]{1,12}$/.test(madeOn.slice(jailOf.length));
    if (jail || /^\d+$/.test(consolePort)) {
      const internal = jail ? await this.#docker(['network', 'inspect', '--format', '{{.Internal}}', madeOn]) : undefined;
      const back = internal?.code === 0 && internal.stdout.trim() === 'true' ? await this.#docker(['network', 'connect', madeOn, container]) : undefined;
      if (!back || back.code !== 0) {
        throw new ProviderError(
          `docker network connect failed: ${(back?.stderr || 'its own network is gone, or is not internal').slice(-500)}`,
          'The management agent is on no network (its network was removed, a docker network prune?), and it could not be put back on its own. Rebuild it.',
        );
      }
      return;
    }
    const name = (process.env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
    if (!name || name === 'bridge' || name === 'default') return;
    const connect = () => this.#docker(['network', 'connect', name, container]);
    let back = (await this.#agentNetworkArgs().then((a) => a.length > 0, () => false)) ? await connect() : undefined;
    if (back && back.code !== 0 && (await this.#agentNetworkGone(back.stderr))) back = await connect();
    if (!back || back.code !== 0) {
      throw new ProviderError(
        `docker network connect failed: ${(back?.stderr ?? 'the agents network could not be made').slice(-500)}`,
        'The agent is on no network (its network was removed, a docker network prune?), and it could not be put back on one. Rebuild it.',
      );
    }
  }

  async stop(runtimeRef: string): Promise<void> {
    const { container } = this.#names(runtimeRef);
    // Its console's tunnel goes with its gateway (Stop, archive, sleep): one is opened again on use (HB-1030 review).
    this.#closeTunnels((t) => t.container === container);
    // Its browser first, while the agent's network (where its port is) is still there.
    await this.#closeKeptBrowser(container);
    try { await this.#must(['stop', '-t', '10', container], 'The agent could not be stopped.'); }
    finally { this.#infoCache.forget(container); this.#listing.forget(''); }
  }

  async destroy(runtimeRef: string, opts?: { purge?: boolean }): Promise<void> {
    const { container, volume } = this.#names(runtimeRef);
    this.#infoCache.forget(container);
    this.#listing.forget('');
    // Its console's tunnel goes with it: the ssh held an authenticated
    // connection and a local port until the process ended (HB-1030).
    this.#closeTunnels((t) => t.container === container);
    // #docker turns every non-zero exit (including an unreachable daemon) into
    // a RESULT, so ignoring it made destroy() unable to fail — and callers that
    // branch on failure (moveHost's orphan check, delete's "runtime may have
    // survived" guard) became dead code: a move whose cleanup failed restarted
    // the source while the target still ran, putting two pollers on one bot.
    // Already-gone is still success — delete must stay idempotent.
    const gone = /no such (container|volume)|not found/i;
    const check = (r: { code: number; stderr: string }, what: string) => {
      if (r.code === 0 || gone.test(r.stderr)) return;
      throw new ProviderError(
        `docker ${what} failed (${r.code}): ${r.stderr.slice(-300)}`,
        "Couldn't remove the agent's runtime.",
      );
    };
    if (!opts?.purge) await this.#closeKeptBrowser(container);
    check(await this.#docker(['rm', '-f', container]), 'rm');
    if (opts?.purge) {
      await this.#removeVolumeOneShots(volume, container);
      check(await this.#docker(['volume', 'rm', '-f', volume]), 'volume rm');
      this.#forgetVolume(volume);
      // Its browser and the logins it kept go with it (deleted, moved away):
      // the sweep would, a minute later; a delete should not leave sign-ins behind.
      // Each is tried, and what is left fails the purge: a delete said it was
      // done with the browser and its sign-ins still there (HB-1078). Tried
      // again, the rest is already gone.
      const left: string[] = [];
      const browser = await this.#docker(['rm', '-f', this.#browserName(container)]);
      if (browser.code !== 0 && !gone.test(browser.stderr)) left.push(`its browser (${browser.stderr.trim().slice(-200)})`);
      const kept = await this.#browserLoginsListed();
      if (!kept) left.push('its kept logins (they could not be listed)');
      for (const v of kept ?? []) {
        if (v.agentContainer !== container) continue;
        const r = await this.#removeBrowserProfile(v.name);
        if (r.failed !== undefined) left.push(`${v.name} (${r.failed.trim().slice(-200)})`);
      }
      if (left.length) {
        throw new ProviderError(`docker could not remove ${left.join('; ')}`, "Couldn't remove the agent's browser and the logins it kept. Try again in a moment.");
      }
    }
  }

  /**
   * `volume rm -f` refuses a volume any container references, even one that
   * never started — a leaked one-shot made the agent undeletable (review,
   * 2026-09-29). Remove the one-shots on it first: ours by label, and the
   * unlabelled ones from before (auto-remove, never started or finished).
   * Never a container that is anything else — an agent's main container on
   * another ref keeps the volume, and `volume rm` then says so.
   */
  async #removeVolumeOneShots(volume: string, container: string): Promise<void> {
    const users = await this.#docker(['ps', '-aq', '--filter', `volume=${volume}`]);
    const ids = users.code === 0 ? users.stdout.split(/\s+/).filter(Boolean) : [];
    if (!ids.length) return;
    const ins = await this.#docker(['inspect', '--format', `{{.Id}}|{{.Name}}|{{ index .Config.Labels "${ONESHOT_LABEL}" }}|{{.HostConfig.AutoRemove}}|{{.State.Status}}`, ...ids]);
    const doomed: string[] = [];
    for (const line of ins.stdout.split('\n')) {
      const [id, name, rawLabel, autoRemove, state] = line.trim().split('|');
      const label = rawLabel === '<no value>' ? '' : rawLabel;
      if (!id || name?.replace(/^\//, '') === container) continue;
      const labelled = label === this.prefix;
      const oldUnnamed = !label && autoRemove === 'true' && (state === 'created' || state === 'exited');
      if (labelled || oldUnnamed) doomed.push(id);
    }
    if (doomed.length) await this.#docker(['rm', '-f', ...doomed]);
  }

  async status(runtimeRef: string): Promise<RuntimeStatus> {
    const { container } = this.#names(runtimeRef);
    // State, the container's addresses, and the host port its gateway is
    // published on (empty when nothing is published).
    const res = await this.#docker(['inspect', '-f', `{{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}|{{with index .NetworkSettings.Ports "${GATEWAY_PORT}/tcp"}}{{(index . 0).HostPort}}{{end}}|{{ index .Config.Labels "hatchabot.console-port" }}`, container]);
    if (res.code !== 0) {
      // A daemon that is down is NOT a container that is gone. Conflating them
      // let a boot-order race mark every healthy agent FAILED — and the owner's
      // Retry then risked their memory. Report unknown and let callers wait.
      // A timed-out inspect is the same situation arriving a different way: a
      // stalled daemon (IO load, backup running) says nothing about the
      // container, and its stderr is empty so the regex below can't catch it.
      if (res.timedOut) return { phase: 'unknown' };
      // Any "can't reach/use the daemon" error means the container's fate is
      // unknown, NOT that it is gone. Besides the daemon being down, this
      // covers a permission error (user briefly out of the docker group after
      // a reboot) and TLS/context/connect misconfig — all of which otherwise
      // fell through to `absent` and made reconcile FAIL the whole fleet.
      if (DAEMON_UNREACHED.test(res.stderr)) return { phase: 'unknown' };
      // Absent only when Docker says so ("No such container"/"object"): any
      // other error (Docker Desktop answering 500 while it updates) is a
      // daemon in trouble, and absent made reconcile FAIL the fleet (night review).
      return /no such (container|object)/i.test(res.stderr) ? { phase: 'absent' } : { phase: 'unknown' };
    }
    const [addrs = '', publishedSelf = '', viaDoorman = ''] = res.stdout.trim().split('|');
    const published = publishedSelf.trim() || viaDoorman.trim();
    const [state = '', ip] = addrs.trim().split(/\s+/);
    // Not paused: a paused process is frozen, not stopped — `docker stop`
    // refuses it, and unpaused it polls its bot again. Called stopped, an
    // archive gave that bot back to the pool (audit #084). It falls to the
    // error below, which nothing takes for stopped.
    if (state === 'exited' || state === 'created') {
      return { phase: 'stopped' };
    }
    if (state === 'running') {
      // The gateway's own /health over HTTP, straight from this machine: a
      // millisecond, no process in the container. The CLI (`openclaw health`)
      // boots Node inside the container for about a second of CPU each time,
      // and with the reconcile loop probing every running agent that was a
      // core of churn across a 50-agent fleet (2026-09-25). The CLI remains
      // the fallback: a remote daemon's containers are not on this machine's
      // network, and a container the host cannot reach is judged the old way.
      // Rootless: the address is inside the daemon's namespace; Docker Desktop:
      // inside its VM. The published loopback port is the way in on both.
      const viaPort = !this.remote && ((await this.rootless()) || (await this.desktop()));
      const url = this.remote ? undefined
        : viaPort ? (/^\d+$/.test(published.trim()) ? `http://127.0.0.1:${published.trim()}` : undefined)
        : ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? `http://${ip}:${GATEWAY_PORT}` : undefined;
      if (url) {
        try {
          const r = await this.#fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) });
          return { phase: 'running', healthy: r.ok };
        } catch { /* unreachable from here: ask the CLI */ }
      }
      const health = await this.exec(runtimeRef, ['health']);
      return { phase: 'running', healthy: health.code === 0 };
    }
    if (state === 'restarting') return { phase: 'starting' };
    return { phase: 'error', message: `container state: ${state}` };
  }

  async volumesThere(runtimeRefs: string[]): Promise<Set<string>> {
    const res = await this.#docker(['volume', 'ls', '--format', '{{.Name}}']);
    // An error on stderr is no listing, whatever the exit code: an empty one
    // read as "none of them here" would hold every agent (HB-1733).
    if (res.code !== 0 || res.timedOut || DAEMON_UNREACHED.test(res.stderr)) {
      throw new ProviderError(`volume ls failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its volumes.");
    }
    const there = new Set(res.stdout.split('\n').map((v) => v.trim()).filter(Boolean));
    return new Set(runtimeRefs.filter((ref) => there.has(this.#names(ref).volume)));
  }

  /** The context the start pinned (or DOCKER_CONTEXT's), as a hold names it; none for a runner, or with DOCKER_HOST set (HB-1739). */
  dockerContext(): string | undefined {
    if (this.remote || this.#env.DOCKER_HOST?.trim()) return undefined;
    return this.#env.DOCKER_CONTEXT?.trim() || undefined;
  }

  async exec(runtimeRef: string, openclawArgv: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const { container } = this.#names(runtimeRef);
    return this.#docker(['exec', container, 'openclaw', ...openclawArgv], opts?.timeoutMs);
  }

  async execShell(runtimeRef: string, script: string, opts?: { timeoutMs?: number; secret?: boolean }): Promise<ExecResult> {
    const { container } = this.#names(runtimeRef);
    if (opts?.secret) {
      // Over stdin, not argv: `docker exec … bash -c '<script>'` showed a
      // refresh token or deploy key to anyone running ps, both here and in
      // the container (2026-09-30). One brace group, so bash has read the
      // whole script before anything runs, and nothing in it can read the
      // rest of the script as its own input.
      return this.#execStdin(['exec', '-i', container, 'bash', '-s'], stdinScript(script), opts.timeoutMs);
    }
    return this.#docker(['exec', container, 'bash', '-c', script], opts?.timeoutMs);
  }

  /** A docker command with `input` on its stdin; a timeout answers timedOut, as #docker does. */
  async #execStdin(args: string[], input: string, timeoutMs?: number): Promise<ExecResult> {
    if (!(await this.reachable())) return { code: 1, stdout: '', stderr: `cannot connect: ${UNREACHABLE_WORDS}`, timedOut: true, unreachable: true };
    return new Promise<ExecResult>((resolve) => {
      const child = spawn(this.docker, this.#argv(args), { env: serviceEnvironment() });
      let stdout = '', stderr = '', timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs ?? Number(process.env.HATCHABOT_DOCKER_TIMEOUT_MS ?? 60_000));
      timer.unref();
      // Preserve multibyte characters when Docker splits a UTF-8 sequence
      // between chunks; coercing each Buffer separately loses those bytes.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: 1, stdout, stderr: stderr + String(err) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve(timedOut ? { code: 1, stdout, stderr, timedOut: true } : { code: code ?? 1, stdout, stderr }); });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  async execShellOnVolume(runtimeRef: string, script: string, opts?: { readOnly?: boolean; image?: string }): Promise<ExecResult> {
    const { volume } = this.#names(runtimeRef);
    // The runtime image (has bash + node, runs as uid 1000 like the files on
    // the volume), mounted at the path the agent itself sees. Read-only callers
    // (archive inspection) get a :ro mount so the guarantee is enforced by
    // Docker, not just by which commands the script happens to run.
    const mount = opts?.readOnly ? `${volume}:/home/node:ro` : `${volume}:/home/node`;
    // Asks first, read or write, as exportState does: `-v` CREATES a volume
    // that is not there. Looking inside an archived agent whose volume was
    // gone made an empty one and showed an agent with no files (HB-0332), and
    // a write "worked" on an empty one, so the loss looked like a healthy
    // agent that had forgotten everything (HB-0373).
    const gone = await this.#volumeAbsent(volume);
    if (gone) return gone;
    // The agent's own image when a caller runs its OpenClaw CLI against the
    // volume: the default image's version could refuse, or rewrite, a config
    // written by another (night review, 2026-09-28).
    const image = opts?.image && IMAGE_REF_RE.test(opts.image) ? opts.image : this.image;
    // No network: every caller only touches files on the volume (review,
    // 2026-09-29).
    const run = () => this.#runOneShot((flags) => [
      'run', '--rm', ...flags, '--network', 'none', '-v', mount, image,
      'bash', '-c', script,
    ], { volume, readOnly: !!opts?.readOnly });
    if (opts?.readOnly) return run();
    // A writer an earlier call left (HB-0509): removed first, or nothing is written.
    return this.#everydayWrite(volume, { runtimeRef }, (why): ExecResult => ({ code: 1, stdout: '', stderr: why }), run);
  }

  /**
   * Undefined when the volume is there. Otherwise what to answer instead of
   * mounting it: gone (volumeMissing), or the failed check itself (the daemon
   * did not answer), which must not read as gone.
   */
  async #volumeAbsent(volume: string): Promise<ExecResult | undefined> {
    const has = await this.#docker(['volume', 'inspect', '--format', '{{.Name}}', volume]);
    if (has.code === 0) return undefined;
    return /no such volume/i.test(has.stderr)
      ? { code: 1, stdout: '', stderr: `${VOLUME_GONE} (${volume})`, volumeMissing: true }
      : has;
  }

  /** The same check for a call that throws. `gone` is what the owner hears when it is. */
  async #requireVolume(volume: string, gone: string, failed: string): Promise<void> {
    const absent = await this.#volumeAbsent(volume);
    if (!absent) return;
    if (absent.volumeMissing) throw new VolumeGoneError(`volume ${volume} does not exist on this daemon`, gone);
    throw new ProviderError(`volume check failed: ${absent.stderr.slice(0, 300)}`, failed);
  }

  streamFromVolume(runtimeRef: string, argv: string[]): Readable {
    const { volume } = this.#names(runtimeRef);
    // Read-only mount, no network, the runtime image (GNU tar/find/realpath),
    // as the agent's own uid. stderr is swallowed: a download either streams
    // or the stream errors with the exit code.
    // Named, so a reader that goes away can have the CONTAINER removed:
    // killing the docker client alone leaves the one-shot streaming into the
    // daemon's log until cat/tar finishes (28th audit).
    // A stream cannot wait on a probe: a machine already known to be down fails it at once.
    if (this.#knownDown()) { const dead = new PassThrough(); queueMicrotask(() => dead.destroy(this.#unreachableError())); return dead; }
    // The copy the reader holds exists from here. The one-shot starts only
    // once the volume is known to be there: `-v` would make it, empty, and a
    // download would be an empty archive (HB-0373). A reader gone by then
    // starts nothing.
    const out = new PassThrough();
    void this.#volumeAbsent(volume).then((absent) => {
      if (out.destroyed) return;
      if (absent) out.destroy(absent.volumeMissing ? new VolumeGoneError(absent.stderr, VOLUME_GONE) : new Error(absent.stderr.trim().slice(-300)));
      else this.#streamInto(out, volume, argv);
    }, (err: unknown) => out.destroy(err instanceof Error ? err : new Error(String(err))));
    return out;
  }

  #streamInto(out: PassThrough, volume: string, argv: string[]): void {
    const { name, flags } = this.#oneShot('fs');
    const child = spawn(this.docker, this.#argv([
      'run', '--rm', ...flags, '--network', 'none', '-v', `${volume}:/home/node:ro`, this.image, ...argv,
    ]), { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c: Buffer) => { if (err.length < 2000) err += c.toString('utf8'); });
    // Not child.stdout itself: it ends (and the reader is done) before the
    // exit code is known, so a cat or tar that failed half-way finished as a
    // good, truncated download (#178). The copy ends only on exit 0.
    child.stdout.pipe(out, { end: false });
    child.on('error', (e) => out.destroy(e));
    // Removed by name once, whichever end comes first.
    let reaped = false;
    child.on('close', (code, signal) => {
      clearInterval(stall); // docker has had its say: the reader takes what is left at its own pace
      // A client cut off (a dropped SSH link: 255; docker's own failure: 125;
      // a signal) says nothing of its one-shot: on a runner its cat or tar
      // may read on, holding the volume, and the sweep takes no running one
      // (HB-1114). Removed by name, as a reader gone away has it removed.
      if (!reaped && cutOff({ code, signalled: !!signal })) { reaped = true; void this.#reapOneShot(name); }
      if (out.destroyed) return;
      if (code === 0) out.end();
      else out.destroy(new Error(`exit ${code ?? signal}: ${err.trim().slice(-300)}`));
    });
    // A daemon or runner that stalls (sends nothing, never exits) held the
    // download and its docker client open for as long as the browser waited
    // (#217). No byte for STREAM_STALL_MS fails it, and the close below
    // removes the one-shot. Only docker's silence counts: a reader that is
    // slow (our buffer full) is waiting on itself, and a large transfer that
    // keeps moving is never cut off.
    let lastByte = Date.now();
    child.stdout.on('data', () => { lastByte = Date.now(); });
    out.on('drain', () => { lastByte = Date.now(); });
    const stall = setInterval(() => {
      if (out.writableNeedDrain) { lastByte = Date.now(); return; }
      if (Date.now() - lastByte >= STREAM_STALL_MS) out.destroy(new Error(`stalled: nothing from docker for ${Math.round(STREAM_STALL_MS / 1000)} s`));
    }, Math.max(50, Math.min(STREAM_STALL_MS / 4, 5_000)));
    stall.unref();
    out.on('close', () => {
      clearInterval(stall);
      child.stdout.unpipe(out);
      if (child.exitCode !== null || child.signalCode !== null || reaped) return;
      reaped = true;
      child.kill('SIGKILL');
      void this.#docker(['rm', '-f', name]).catch(() => {});
    });
  }

  async writeToVolume(runtimeRef: string, argv: string[], input: Buffer): Promise<ExecResult> {
    const { volume } = this.#names(runtimeRef);
    const gone = await this.#volumeAbsent(volume);
    if (gone) return gone;
    // Writable mount, no network, as the agent's own uid (the image's user),
    // so what lands is the agent's to read and change.
    return this.#everydayWrite(volume, { runtimeRef }, (why): ExecResult => ({ code: 1, stdout: '', stderr: why }),
      () => this.#runStdin((flags) => ['run', '--rm', '-i', ...flags, '--network', 'none', '-v', `${volume}:/home/node`, this.image, ...argv], input, volume));
  }

  /**
   * The container's inspect answer, kept INFO_CACHE_MS and shared by callers
   * asking at once: the home screen's poll asked for every agent's every 8 s,
   * per open tab, one `docker inspect` process each (HB-0050). Forgotten at
   * this provider's own create, start, stop, update and destroy; the memory
   * readings beside it are read fresh each time.
   */
  // Only an answer is kept (a cachedReads): a failure (gone, daemon away) is
  // asked again next time. A thrown one (no docker binary) is the caller's
  // to see, and the cache's own side of it is handled, or it would be an
  // unhandled rejection that ends the process (HB-0278).
  readonly #infoCache = cachedReads<ExecResult>({ keepMs: INFO_CACHE_MS, keep: (r) => r.code === 0 });

  async info(runtimeRef: string): Promise<RuntimeInfo> {
    const { container } = this.#names(runtimeRef);
    return this.#infoAnswer(await this.#infoCache.get(container, () => this.#inspectInfo(container)));
  }

  /**
   * The machine's running containers and their OpenClaw labels, kept
   * INFO_CACHE_MS and shared by callers asking at once, as info() is: the
   * source menu asks on every open. Forgotten at this provider's own create,
   * start, stop and destroy, and when the listing failed. A kept listing
   * that lacks a container asked for (one started since by another path)
   * is listed again, once; that second listing (`again`) is kept as any
   * other, and a container it lacks is not running: an exited one is not
   * listed again on every ask.
   */
  readonly #listing = cachedReads<{ res: ExecResult; again: boolean }>({ keepMs: INFO_CACHE_MS, keep: (l) => l.res.code === 0 });

  #list(again = false): { listing: Promise<{ res: ExecResult; again: boolean }>; fresh: boolean } {
    let fresh = false;
    const listing = this.#listing.get('', () => {
      fresh = true;
      return this.#docker(['ps', '--format', '{{.Names}}|{{ .Label "org.agentclaw.openclaw-version" }}']).then((res) => ({ res, again }));
    });
    return { listing, fresh };
  }

  async openclawVersions(runtimeRefs: string[]): Promise<Map<string, string>> {
    // Every running container's name, with its label ('' without one).
    const read = async (listing: Promise<{ res: ExecResult; again: boolean }>): Promise<{ byName: Map<string, string>; again: boolean }> => {
      const { res, again } = await listing;
      // Unanswered, not "no versions": the caller inspects each container instead.
      if (res.code !== 0) throw new ProviderError(`docker ps failed: ${res.stderr.trim().slice(0, 200)}`, "Couldn't list the machine's containers.");
      return { again, byName: new Map(res.stdout.split('\n').map((l) => l.trim().split('|')).filter((p) => p[0]).map((p) => [p[0]!, p[1] ?? ''] as const)) };
    };
    const first = this.#list();
    const kept = await read(first.listing);
    let byName = kept.byName;
    if (!first.fresh && !kept.again && runtimeRefs.some((ref) => !byName.has(this.#names(ref).container))) {
      this.#listing.forget('', first.listing);
      byName = (await read(this.#list(true).listing)).byName;
    }
    const out = new Map<string, string>();
    for (const ref of runtimeRefs) { const v = byName.get(this.#names(ref).container); if (v) out.set(ref, v); }
    return out;
  }

  #inspectInfo(container: string): Promise<ExecResult> {
    return this.#docker([
      'inspect',
      '-f',
      `{{.Image}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "hatchabot.gen" }}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}|{{.Created}}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{ index .Config.Labels "org.hatchabot.plugin-install" }}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.ExitCode}}|{{.HostConfig.Memory}}|{{.Id}}|{{.HostConfig.MemorySwap}}`,
      container,
    ]);
  }

  #infoAnswer(res: ExecResult): RuntimeInfo {
    if (res.code !== 0) return {};
    const [imageId, openclawVersion, channels, gen, nets, created, engine, plugins, install, restarts, started, exitCode, memLimit, fullId, swapLimit] = res.stdout.trim().split('|');
    return {
      memoryLimitBytes: /^\d+$/.test(memLimit ?? '') ? Number(memLimit) : undefined,
      memorySwapLimitBytes: /^-?\d+$/.test(swapLimit ?? '') ? Number(swapLimit) : undefined,
      ...this.#cgroupMemory((fullId ?? '').slice(0, 12)),
      restartCount: /^\d+$/.test(restarts ?? '') ? Number(restarts) : undefined,
      startedAt: started && !Number.isNaN(Date.parse(started)) ? new Date(started).toISOString() : undefined,
      lastExitCode: /^-?\d+$/.test(exitCode ?? '') ? Number(exitCode) : undefined,
      imageId,
      openclawVersion: openclawVersion || undefined,
      channels: parseChannelsLabel(channels),
      embedEngine: parseEmbedEngineLabel(engine),
      plugins: parsePluginsLabel(plugins),
      pluginInstall: parsePluginInstallLabel(install),
      containerGen: Number(gen) || 0,
      onAgentNetwork: this.#onAgentNetwork((nets ?? '').split(',').filter(Boolean)),
      containerCreatedAt: created && !Number.isNaN(Date.parse(created)) ? new Date(created).toISOString() : undefined,
    };
  }

  /** See RuntimeInfo.onAgentNetwork. */
  #onAgentNetwork(nets: string[]): boolean | undefined {
    const want = (process.env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
    if (!want || want === 'bridge' || want === 'default') return undefined;
    if (nets.some((n) => n.startsWith(`${this.prefix}-ops-`))) return undefined;
    if (!nets.length) return undefined; // docker told us nothing: don't guess
    return nets.includes(want);
  }

  async daemonId(): Promise<string> {
    // Asked every time, never remembered. A daemon's ID lasts as long as the
    // daemon, but the daemon an address reaches does not: a runner's name
    // pointed at another machine (a VM made again, a new address) kept the
    // old one's ID for the life of the process, and a move or a removal took
    // two rows on one daemon for two and purged what the other used
    // (HB-0977). Every caller is about to do something that cannot be undone,
    // or is asking whether the machine answers at all, and asks seldom.
    const res = await this.#docker(['info', '--format', '{{.ID}}']);
    const id = res.stdout.trim();
    if (res.code !== 0 || !id) {
      throw new ProviderError(
        `docker info failed on ${this.remote ? this.#conn.join(' ') : 'the local daemon'}: ${res.stderr.slice(-200)}`,
        "Couldn't reach that host's Docker daemon.",
      );
    }
    return id;
  }

  async currentImageInfo(image?: string): Promise<RuntimeInfo> {
    const res = await this.#docker([
      'image',
      'inspect',
      '-f',
      `{{.Id}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{ index .Config.Labels "org.hatchabot.plugin-install" }}`,
      image ?? this.image,
    ]);
    if (res.code !== 0) return {};
    const [imageId, openclawVersion, channels, engine, plugins, install] = res.stdout.trim().split('|');
    return { imageId, openclawVersion: openclawVersion || undefined, channels: parseChannelsLabel(channels), embedEngine: parseEmbedEngineLabel(engine), plugins: parsePluginsLabel(plugins), pluginInstall: parsePluginInstallLabel(install) };
  }

  async listImageTags(): Promise<ImageTagInfo[]> {
    // Its repository, a default pinned by digest too (review of HB-1182).
    const repo = imageRepository(this.image);
    const res = await this.#docker(['images', '--format', '{{.Repository}}:{{.Tag}}|{{.ID}}|{{.CreatedAt}}|{{.Size}}', repo]);
    // Unread is not "none" or "nothing extra": a move rebuilt a derived image
    // from a listing that failed without the packages and plugins its base
    // has (HB-0973). Callers that can do without catch this.
    if (res.code !== 0) throw new ProviderError(`images failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
    const tags: ImageTagInfo[] = res.stdout.split('\n').filter(Boolean).map((l) => {
      const [tag, imageId, createdAt, size] = l.split('|');
      return { tag: tag!, imageId: imageId!, createdAt: createdAt?.slice(0, 19), size };
    }).filter((t) => !t.tag.endsWith(':<none>'));
    // What's inside: the OpenClaw version label, one inspect for all distinct ids.
    const ids = [...new Set(tags.map((t) => t.imageId))];
    if (ids.length) {
      // Its layers and its whole config last, as JSON (HB-0986): what it was
      // built from (its labels), whether it is the same image as another by
      // its files, and how it runs (HB-1330).
      const ins = await this.#docker(['image', 'inspect', '--format', '{{.Id}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "org.hatchabot.extra-packages" }}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{json .RootFS.Layers}}|{{json .Config}}', ...ids]);
      // Labels that could not be read are not "no labels" either. One image
      // removed since the listing is only gone: the others still print.
      if (ins.code !== 0 && !/no such image/i.test(ins.stderr)) throw new ProviderError(`image inspect failed: ${ins.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
      const ver = new Map<string, string>();
      const chans = new Map<string, string[]>();
      const extras = new Map<string, string[]>();
      const engines = new Map<string, EmbedEngine>();
      const plugs = new Map<string, string[]>();
      const built = new Map<string, { buildInputs?: string; derived?: string; recipe?: string; layers?: string[]; config?: string }>();
      const printed = new Set<string>();
      for (const l of ins.stdout.split('\n')) {
        const [id, v, c, x, e, pl] = l.split('|');
        if (!id) continue;
        const key = id.replace(/^sha256:/, '').slice(0, 12);
        printed.add(key);
        if (v) ver.set(key, v);
        chans.set(key, parseChannelsLabel(c));
        extras.set(key, String(x ?? '').split(/[\s,]+/).filter((p) => /^[a-z0-9][a-z0-9+.-]*$/.test(p)));
        // No label is not "baked": an image from before it says nothing (HB-1347).
        if (e && e !== '<no value>') engines.set(key, parseEmbedEngineLabel(e));
        plugs.set(key, parsePluginsLabel(pl));
        built.set(key, builtFrom(l));
      }
      for (const t of tags) { t.openclawVersion = ver.get(t.imageId); t.channels = chans.get(t.imageId); t.extraPackages = extras.get(t.imageId); t.embedEngine = engines.get(t.imageId); t.plugins = plugs.get(t.imageId); Object.assign(t, built.get(t.imageId)); }
      // An image removed since the listing is not listed: kept, with nothing
      // read of it, it read as an image with no packages, plugins or engine
      // (HB-1161).
      if (ins.code !== 0) return tags.filter((t) => printed.has(t.imageId));
    }
    return tags;
  }

  async tagImage(from: string, to: string): Promise<void> {
    for (const ref of [from, to]) if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    await this.#must(['tag', from, to], `Couldn't tag ${from} as ${to}.`);
  }

  async inspectImage(ref: string): Promise<ImageFacts> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.#docker(['image', 'inspect', '--format', IMAGE_FACTS_FORMAT, ref]);
    if (res.code !== 0) throw new ProviderError(`image inspect failed: ${res.stderr.slice(0, 300)}`, `Docker could not say what ${ref} is: ${res.stderr.trim().slice(0, 200) || `it exited ${res.code}`}`);
    const facts = parseImageFacts(res.stdout);
    if (!facts) throw new ProviderError(`image inspect answered ${res.stdout.slice(0, 200)}`, `Docker's answer about ${ref} could not be read.`);
    return facts;
  }

  async imageHistory(ref: string): Promise<{ step: string; size: string }[]> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.#docker(['history', '--no-trunc', '--format', '{{.Size}}\t{{.CreatedBy}}', ref]);
    if (res.code !== 0) return [];
    return res.stdout.split('\n').filter(Boolean).map((l) => {
      const i = l.indexOf('\t');
      const size = l.slice(0, i); let step = l.slice(i + 1);
      // Strip the shell/buildkit noise so a step reads like the Dockerfile line it came from.
      step = step.replace(/^\/bin\/sh -c #\(nop\)\s*/, '').replace(/^\/bin\/sh -c /, 'RUN ').replace(/^RUN \|\d+ (?:[A-Z_]+=\S+ )*/, 'RUN ').replace(/\s*# buildkit$/, '').trim();
      return { step, size };
    }).filter((h) => h.step && !/^(LABEL|ARG|ENV|WORKDIR|SHELL|STOPSIGNAL|EXPOSE|VOLUME|MAINTAINER)\b/i.test(h.step) || /openclaw|apt|pip|npm|COPY|ADD/i.test(h.step));
  }

  async removeImageTag(ref: string): Promise<void> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.#docker(['rmi', ref]);
    if (res.code !== 0) {
      const inUse = /conflict|being used|is using/i.test(res.stderr);
      throw new ProviderError(`rmi failed: ${res.stderr.slice(0, 300)}`, inUse ? 'A container (possibly stopped or archived) still runs on that image — it cannot be removed until they are rebuilt or deleted.' : "Couldn't remove that image tag.");
    }
  }

  async imagesInUse(): Promise<ImagesInUse> {
    const shortId = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);
    const images = await this.#docker(['images', '--format', '{{.ID}}|{{.Repository}}:{{.Tag}}']);
    if (images.code !== 0) throw new ProviderError(`images failed: ${images.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
    const tags = images.stdout.split('\n').filter((l) => l && !l.endsWith(':<none>')).map((l) => {
      const [imageId, tag] = l.split('|');
      return { tag: tag!, imageId: shortId(imageId!) };
    });
    const ps = await this.#docker(['ps', '-aq', '--no-trunc']);
    if (ps.code !== 0) throw new ProviderError(`ps failed: ${ps.stderr.slice(0, 300)}`, "Couldn't ask Docker for its containers.");
    const ids = ps.stdout.split('\n').filter(Boolean);
    if (!ids.length) return { containers: [], tags };
    // By exact image id: `ps --filter ancestor=` can also name containers of images built on top.
    const res = await this.#docker(['inspect', '--format', '{{.Name}}|{{.Image}}|{{.State.Status}}', ...ids]);
    // One removed since `ps` is not a failure: the others still print.
    if (res.code !== 0 && !/no such/i.test(res.stderr)) throw new ProviderError(`inspect failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its containers.");
    const containers = res.stdout.split('\n').filter(Boolean).map((l) => {
      const [name, imageId, state] = l.split('|');
      return { name: name!.replace(/^\//, ''), imageId: shortId(imageId!), state: state! };
    });
    return { containers, tags };
  }

  async modelCallLog(runtimeRef: string, sinceIso: string): Promise<string> {
    // Stream and filter: an agent that polls an inbox logs thousands of lines a
    // day, so never buffer the whole log — keep only the model-call results.
    const { container } = this.#names(runtimeRef);
    // `--since` gives back the line the cursor sits on: a call already counted.
    const sinceKey = logKey(sinceIso);
    if (!(await this.reachable())) throw this.#unreachableError();
    return new Promise<string>((resolve, reject) => {
      const child = spawn(this.docker, this.#argv(['logs', '--since', sinceIso, '--timestamps', container]), { env: serviceEnvironment() });
      const keep: string[] = [];
      let loops = 0, fresh = 0;
      // One line buffer per stream: docker writes the container's stdout and
      // stderr to ours separately, and a shared buffer spliced a half line of
      // one onto a half line of the other — a model call that never parsed (HB-0006).
      const eater = () => {
        let buf = '';
        return (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            if (line.includes('[model-fetch] response') && keep.length < 200_000) {
              keep.push(line);
              const call = CALL_RE.exec(line);
              if (call && stampKey(call[1]!) > sinceKey) fresh++;
            }
            // …and the loop lines token health counts (a channel message stalled
            // and retried, a compaction that failed): tokenHealth.ts LOOP_LINE.
            else if (LOOP_LINE.test(line) && loops++ < 20_000) keep.push(line);
          }
          if (buf.length > 1_000_000) buf = ''; // a pathological line: drop it
        };
      };
      child.stdout.on('data', eater());
      child.stderr.on('data', eater());
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
      timer.unref();
      // A failure must REJECT. Resolving with "" made a dead docker daemon
      // indistinguishable from an idle agent: the sampler logged nothing and
      // advanced its cursor, so every call made during the outage was lost
      // for good (audit 2026-09-16). A read cut short with new model calls
      // in it still counts them: the cursor moves only as far as the last.
      // Anything else is not that: loop lines, the call the cursor sits on
      // (given back by --since), a marker quoted in another line. With no new
      // call the sampler moved an old cursor to five minutes ago, past the
      // calls never read (HB-1064). New is as the sampler counts it
      // (src/domain/modelCallLines.ts).
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (fresh === 0 && (signal || (code ?? 0) !== 0)) {
          reject(new Error(`docker logs exited ${signal ?? code} for ${container}`));
          return;
        }
        resolve(keep.join('\n'));
      });
    });
  }

  async stats(): Promise<ContainerStats[]> {
    // One call for the whole daemon: docker samples every container for a
    // second, so per-agent calls would take a second each.
    const res = await this.#docker(['stats', '--no-stream', '--format', '{{json .}}'], 30_000);
    if (res.code !== 0) throw new ProviderError(`docker stats failed: ${res.stderr.slice(-300)}`, "Couldn't read container usage.");
    const out: ContainerStats[] = [];
    const ids = new Map<string, ContainerStats>();
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue;
      let j: { Name?: string; ID?: string; CPUPerc?: string; MemUsage?: string; PIDs?: string };
      try { j = JSON.parse(line); } catch { continue; }
      const name = j.Name ?? '';
      // This install's containers — by ITS prefix (a shared-host tenant runs
      // as t1-…; the fixed name left its usage view and the engine's memory
      // guard blind, 30th audit) — and the old spelling's.
      if (!name.startsWith(`${this.prefix}-`) && !name.startsWith('agentclaw-')) continue;
      const [used, limit] = (j.MemUsage ?? '').split('/');
      const row: ContainerStats = {
        name,
        cpuPct: Number((j.CPUPerc ?? '0').replace('%', '')) || 0,
        memBytes: parseByteSize(used ?? ''),
        memLimitBytes: parseByteSize(limit ?? ''),
        pids: Number(j.PIDs) || 0,
        ...this.#cgroupMemory(j.ID ?? ''),
      };
      out.push(row);
      if (/^[0-9a-f]{12,64}$/.test(j.ID ?? '')) ids.set(j.ID!, row);
    }
    // When each started, in one more call: its cgroup counters (cap hits) count
    // from then, so a reading is judged against the right container (HB-0234).
    // None when it cannot be read; the counters are still shown.
    if (ids.size) {
      const ins = await this.#docker(['inspect', '-f', '{{.Id}}|{{.State.StartedAt}}', ...ids.keys()], 30_000).catch(() => undefined);
      for (const l of ins?.stdout.split('\n') ?? []) {
        const [id, started] = l.trim().split('|');
        const row = id ? [...ids].find(([short]) => id.startsWith(short))?.[1] : undefined;
        if (row && started && !Number.isNaN(Date.parse(started)) && !started.startsWith('0001-')) row.startedAt = new Date(started).toISOString();
      }
    }
    return out;
  }

  /**
   * What `docker stats` does not say: the container's memory peak and how
   * often it hit its cap (cgroup v2, same machine, where the daemon puts
   * each container under system.slice). Five 2026.9 agents had hit a 2 GiB
   * cap hundreds of times before anyone could see it (2026-09-24). Absent
   * when the files are not there (cgroup v1, a remote daemon, macOS).
   */
  #cgroupDirs?: { at: number; names: string[] };
  #cgroupMemory(shortId: string): Pick<ContainerStats, 'memPeakBytes' | 'memCapHits' | 'memOomKills' | 'swapBytes'> {
    if (!shortId || process.platform !== 'linux' || this.remote) return {};
    try {
      // Root docker puts containers under system.slice; rootless (a tenant on a
      // shared host) under the user's own systemd manager.
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      const bases = ['/sys/fs/cgroup/system.slice', ...(uid ? [`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/user.slice`] : [])];
      if (!this.#cgroupDirs || Date.now() - this.#cgroupDirs.at > 30_000) {
        const names: string[] = [];
        for (const b of bases) { try { names.push(...readdirSync(b).map((n) => `${b}/${n}`)); } catch { /* not this layout */ } }
        this.#cgroupDirs = { at: Date.now(), names };
      }
      const dir = this.#cgroupDirs.names.find((n) => { const leaf = n.slice(n.lastIndexOf('/') + 1); return leaf.startsWith(`docker-${shortId}`) && leaf.endsWith('.scope'); });
      if (!dir) return {};
      const read = (f: string) => { try { return readFileSync(`${dir}/${f}`, 'utf8'); } catch { return undefined; } };
      return parseCgroupMemory(read('memory.events'), read('memory.peak'), read('memory.swap.current'));
    } catch {
      return {};
    }
  }

  async updateMemory(runtimeRef: string, cap: string, swap: string | undefined): Promise<void> {
    const { container } = this.#names(runtimeRef);
    if (!/^\d+(\.\d+)?[mg]$/.test(cap)) throw new ProviderError(`bad memory cap ${cap}`, 'That memory cap is not valid.');
    if (swap !== undefined && !/^\d+(\.\d+)?[mg]$/.test(swap)) throw new ProviderError(`bad swap allowance ${swap}`, 'That swap allowance is not valid.');
    const res = await this.#docker(['update', ...(await this.#memoryArgs(cap, swap)), container]);
    this.#infoCache.forget(container);
    if (res.code !== 0) throw new ProviderError(`docker update failed: ${res.stderr.slice(-300)}`, "Couldn't change the container's memory cap.");
  }

  /** --memory and --memory-swap for a cap and an allowance on this host (see provision). */
  async #memoryArgs(memory: string, swap: string | undefined): Promise<string[]> {
    const compressed = swap ? (await this.compressedSwap()).compressed : false;
    return ['--memory', memory, '--memory-swap', dockerMemorySwap(memory, swap, compressed)];
  }

  async memoryLimitsLive(runtimeRefs: string[], opts: { missing?: Set<string> } = {}): Promise<Map<string, LiveMemoryLimits>> {
    const out = new Map<string, LiveMemoryLimits>();
    if (!runtimeRefs.length) return out;
    const names = runtimeRefs.map((r) => this.#names(r).container);
    // One inspect for all of them; a missing container makes it exit non-zero, the others still print.
    const res = await this.#docker(['inspect', '-f', '{{.Name}}|{{.Id}}|{{.State.Running}}|{{.State.Pid}}|{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}', ...names], 60_000);
    if (opts.missing) {
      // Only docker's own "No such object: <name>" says a container is not
      // there. A failed inspect (dockerd stopped, the time limit) printed
      // nothing for anyone, and is not "no containers" (HB-1106).
      const gone = new Set([...res.stderr.matchAll(/no such (?:object|container): *"?([^"\s]+)"?/gi)].map((m) => m[1]!));
      if (res.timedOut || res.unreachable || (res.code !== 0 && !gone.size && !res.stdout.trim())) {
        throw new ProviderError(`docker inspect failed: ${res.stderr.slice(-300)}`, "Couldn't read the containers' memory limits.");
      }
      names.forEach((nm, i) => { if (gone.has(nm)) opts.missing!.add(runtimeRefs[i]!); });
    }
    const local = !this.remote && process.platform === 'linux' && !(await this.desktop());
    for (const line of res.stdout.split('\n')) {
      const [nm, id, running, pid, mem, msw] = line.trim().split('|');
      const idx = names.indexOf((nm ?? '').replace(/^\//, ''));
      if (idx < 0 || !id) continue;
      const live: LiveMemoryLimits = { running: running === 'true', dockerMemory: Number(mem) || 0, dockerMemorySwap: Number(msw) || 0 };
      if (live.running) {
        const cg = local ? this.#cgroupLimitsLocal(id, Number(pid) || 0) : await this.#cgroupLimitsExec(names[idx]!);
        if (cg) live.cgroup = cg;
      }
      out.set(runtimeRefs[idx]!, live);
    }
    return out;
  }

  /**
   * The container's own cgroup, found by its init process (/proc/<pid>/cgroup
   * names the path whatever the driver: system.slice/docker-<id>.scope with
   * systemd, docker/<id> with cgroupfs, under the user's manager rootless),
   * else by the usual places.
   */
  #cgroupLimitsLocal(id: string, pid: number): { memoryMax: number | null; swapMax: number | null } | undefined {
    const R = this.#hostRoot;
    const dirs: string[] = [];
    if (pid > 0) { try { const p = procCgroupPath(readFileSync(`${R}/proc/${pid}/cgroup`, 'utf8')); if (p) dirs.push(`${R}/sys/fs/cgroup${p}`); } catch { /* gone */ } }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    dirs.push(`${R}/sys/fs/cgroup/system.slice/docker-${id}.scope`, `${R}/sys/fs/cgroup/docker/${id}`,
      `${R}/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/user.slice/docker-${id}.scope`);
    for (const d of dirs) {
      let mem: string | undefined, swap: string | undefined;
      try { mem = readFileSync(`${d}/memory.max`, 'utf8'); swap = readFileSync(`${d}/memory.swap.max`, 'utf8'); } catch { continue; }
      const m = parseCgroupLimit(mem), w = parseCgroupLimit(swap);
      if (m !== undefined && w !== undefined) return { memoryMax: m, swapMax: w };
    }
    return undefined;
  }

  /** A runner's (or Docker Desktop's) container reads its own cgroup: with a private cgroup namespace /sys/fs/cgroup is it. */
  async #cgroupLimitsExec(container: string): Promise<{ memoryMax: number | null; swapMax: number | null } | undefined> {
    const res = await this.#docker(['exec', container, 'cat', '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.swap.max'], 15_000);
    if (res.code !== 0) return undefined;
    const [a, b] = res.stdout.split('\n');
    const m = parseCgroupLimit(a), w = parseCgroupLimit(b);
    return m !== undefined && w !== undefined ? { memoryMax: m, swapMax: w } : undefined;
  }

  #swapState?: { at: number; p: Promise<CompressedSwap> };
  /**
   * Does this host compress swap (zswap in front of a swap device, or zram)?
   * This machine is read directly; a runner or Docker Desktop's VM through a
   * one-shot container (sysfs and /proc/swaps there are the host's). A read
   * that fails is "unknown", and unknown means no swap. Cached for a minute.
   */
  compressedSwap(opts: { fresh?: boolean } = {}): Promise<CompressedSwap> {
    if (!opts.fresh && this.#swapState && Date.now() - this.#swapState.at < 60_000) return this.#swapState.p;
    const p = this.#readSwap().then(parseSwapProbe, () => parseSwapProbe(undefined));
    this.#swapState = { at: Date.now(), p };
    return p;
  }
  async #readSwap(): Promise<string | undefined> {
    if (this.#swapProbe) return this.#swapProbe();
    if (!this.remote && process.platform === 'linux' && !(await this.desktop())) {
      const { stdout } = await execFileP('sh', ['-c', SWAP_PROBE_SCRIPT], { env: serviceEnvironment(), timeout: 5000, killSignal: 'SIGKILL' });
      return stdout;
    }
    const res = await this.#runOneShot((flags) => ['run', '--rm', ...flags, '--network', 'none', 'alpine', 'sh', '-c', SWAP_PROBE_SCRIPT], { timeoutMs: 60_000 });
    return res.code === 0 ? res.stdout : undefined;
  }

  async logs(runtimeRef: string, lines: number): Promise<string> {
    const { container } = this.#names(runtimeRef);
    // Both of docker's streams into one pipe: it writes the container's
    // stdout and stderr each to its own, line by line in the order the
    // container wrote them, and read apart every stderr line came after all
    // of stdout: an early error after the recovery that followed it (HB-1107).
    const res = await this.#docker(['logs', '--tail', String(lines), container], undefined, undefined, { merged: true });
    return (res.stdout + res.stderr).trim();
  }

  async exportState(runtimeRef: string): Promise<Buffer> {
    const { volume } = this.#names(runtimeRef);
    // Asked first: `-v name:/vol` CREATES a volume that is not there, empty,
    // and its archive is a valid empty tarball. An export from the wrong
    // machine (or of a volume already gone) "succeeded" with nothing in it,
    // and a move went on to retire the real one (concurrency review,
    // 2026-10-09). The nightly backup script checks the same way.
    await this.#requireVolume(volume, EXPORT_VOLUME_GONE, EXPORT_FAILED);
    const one = this.#oneShot('ex');
    try {
      const { stdout } = await execFileP(
        this.docker,
        this.#argv(exportArgs(volume, one.flags)),
        { env: serviceEnvironment(), encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, timeout: IO_TIMEOUT_MS, killSignal: 'SIGKILL' },
      );
      return stdout as Buffer;
    } catch (err) {
      // A killed client (the timeout, an archive past maxBuffer) leaves the
      // one-shot behind; so does one cut off (a dropped SSH link: 255,
      // docker's own failure: 125, a signal), whose tar may read on there (HB-1114).
      const e = err as { killed?: boolean; code?: unknown; signal?: unknown };
      if (e?.killed || /maxBuffer/i.test(String(err)) || !!e?.signal || (typeof e?.code === 'number' && cutOff({ code: e.code }))) await this.#reapOneShot(one.name);
      throw new ProviderError(
        `volume export failed: ${String(err).slice(0, 500)}`,
        EXPORT_FAILED,
        { cause: err },
      );
    }
  }

  async exportStateToFile(runtimeRef: string, file: string): Promise<void> {
    const { volume } = this.#names(runtimeRef);
    await this.#requireVolume(volume, EXPORT_VOLUME_GONE, EXPORT_FAILED);
    // Written beside it and renamed only once docker said the archive is
    // whole: whoever finds `file` may rely on it to put an agent back.
    const part = `${file}.part`;
    try {
      await this.#pipeExport(volume, part);
      // On the disk, not just in its cache, before anyone relies on it: the
      // caller goes on to empty the volume this is the only copy of.
      const handle = await open(part, 'r+');
      try {
        if ((await handle.stat()).size === 0) throw new ProviderError('volume export wrote nothing', EXPORT_FAILED);
        await handle.sync();
      } finally { await handle.close(); }
      await rename(part, file);
      // The name too: across filesystems nothing orders this rename before the
      // volume is emptied, and a power cut then left only `.part`.
      await syncFolder(dirname(file));
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      await rm(file, { force: true }).catch(() => {}); // only ever this call's: renamed just above
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`volume export failed: ${String(err).slice(0, 500)}`, EXPORT_FAILED, { cause: err });
    }
  }

  /** The archive into `part`, a new owner-only file (it holds the agent's secrets). Resolves when it is written AND docker exited 0. */
  #pipeExport(volume: string, part: string): Promise<void> {
    const one = this.#oneShot('ex');
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.docker, this.#argv(exportArgs(volume, one.flags)), { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (c: Buffer) => { if (stderr.length < 2000) stderr += c.toString('utf8'); });
      let over = false, written = false;
      let exit: number | undefined;
      // Whichever failure comes first owns the outcome, heard only once the
      // one-shot is gone: a full disk stops our writes while tar runs on.
      const fail = (err: unknown) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        void this.#reapOneShot(one.name).finally(() => reject(err));
      };
      const settled = () => {
        if (over || !written || exit === undefined) return;
        if (exit !== 0) { fail(new ProviderError(`volume export failed (${exit}): ${stderr.trim().slice(-500)}`, EXPORT_FAILED)); return; }
        over = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => fail(new ProviderError('docker export timed out', 'Docker did not respond in time.')), IO_TIMEOUT_MS);
      timer.unref();
      child.on('error', fail);
      child.on('close', (code) => { exit = code ?? 1; settled(); });
      pipeline(child.stdout, createWriteStream(part, { flags: 'wx', mode: 0o600 }), (err) => {
        if (!err) { written = true; settled(); return; }
        fail(new ProviderError(
          `saving the volume export failed: ${String(err).slice(0, 300)}`,
          isDiskFull(err) ? DISK_FULL_COPY : EXPORT_FAILED,
          { cause: err },
        ));
      });
    });
  }

  async importState(runtimeRef: string, data: Buffer): Promise<void> {
    await this.#importVolume(runtimeRef, data);
  }

  async importStateFromFile(runtimeRef: string, file: string, opts?: { ownCopy?: boolean }): Promise<void> {
    // Opened before anything starts: no file, or an empty one, must never
    // reach the script as an empty stdin.
    const handle = await open(file, 'r');
    try {
      if ((await handle.stat()).size === 0) throw new ProviderError(`archive ${file} is empty`, "That copy of the agent's state is empty, so it was not used. The agent's state was left as it was.");
    } finally {
      await handle.close().catch(() => {});
    }
    // By its path: a try docker refused before it made anything is made again
    // from the start of the file (idFileFor).
    await this.#importVolume(runtimeRef, file, opts?.ownCopy === true);
  }

  async #importVolume(runtimeRef: string, source: Buffer | string, ownCopy = false): Promise<void> {
    const { volume } = this.#names(runtimeRef);
    if (!(await this.reachable())) {
      // Nothing was started: the volume is as it was (HB-0384).
      const down = this.#unreachableError();
      throw new VolumeUntouchedError(down.message, down.userMessage);
    }
    // The volume to itself from here to its end, its look for writers too:
    // this process's everyday writes already under way are waited for, and
    // new ones are refused until it ends (VOLUME_LOCKS; HB-0509, sixth review).
    const letGo = await holdVolume(this.#volumeKey(volume));
    try {
      // Never alongside an earlier copy that may still be unpacking (HB-0385).
      const busy = await this.#clearVolumeWriters(volume);
      if (busy) {
        throw new VolumeUntouchedError(
          `another one-shot may still be writing ${volume}: ${busy}`,
          `An earlier copy into this agent's memory may still be running (${busy}), so nothing was changed. Try again once its machine answers.`,
        );
      }
      // Where docker writes the one-shot's id once it has made it, before it
      // starts it: no id after a failure means it never made one (HB-0384). Not
      // for an agent's own copy going back (a rollback, Put back): what fails
      // there is told the same either way, and on a full disk this file must not
      // be what stops it. Without the file, `container inspect` alone decides.
      const ids = ownCopy ? undefined : await idFileFor();
      try {
        await this.#importInto(volume, source, ownCopy, ids);
      } finally {
        if (ids) await rm(ids.dir, { recursive: true, force: true }).catch(() => {});
      }
    } finally { letGo(); }
  }

  async #importInto(volume: string, source: Buffer | string, ownCopy: boolean, ids: IdFile | undefined): Promise<void> {
    // Opened again here, maybe minutes after it was first read (an earlier
    // copy was being stopped): a set deleted meanwhile changed nothing yet.
    const handle = typeof source === 'string'
      ? await open(source, 'r').catch((err: unknown) => {
        throw new VolumeUntouchedError(
          `opening ${source} failed: ${String(err).slice(0, 200)}`,
          "The copy to restore from is no longer on disk (it was removed while the restore waited), so nothing was changed.",
        );
      })
      : undefined;
    // An archive is untrusted input, so it must not dictate ownership or
    // carry setuid bits — but the runtime runs as uid 1000 and has to be
    // able to read what we extract. --no-same-owner alone left everything
    // root-owned and every import failed with EACCES on openclaw.json.
    // So: refuse the archive's ownership, then set the correct one, and
    // strip setuid/setgid while KEEPING modes (credentials rely on 0600).
    // Clear the volume FIRST so this is a true replace, not an overlay — a
    // restore/rollback must not leave behind files created since the snapshot
    // (and on import it discards the provisioned seed skeleton). But VALIDATE
    // the archive (gzip -t on a staged copy) BEFORE deleting: a truncated or
    // corrupt snapshot must not empty the agent's volume and then fail,
    // leaving no state and nothing to roll back to.
    // Named, so a timeout removes the one-shot itself: killing the docker
    // client alone left it extracting while the rollback extracted into the
    // same volume (night review, 2026-09-28). Not --rm: after a failure its
    // container says whether it ever ran (.State.StartedAt) until this call
    // removes it, as it does on every path (HB-0384); the sweep (at boot,
    // then every 10 minutes) takes one a dead process left.
    const { name: ioName, flags: ioFlags } = this.#oneShot('io');
    const child = spawn(this.docker, this.#argv([
      'run', '-i', ...ioFlags, ...(ids ? ['--cidfile', ids.id] : []), '-v', `${volume}:/vol`, 'alpine',
      'sh', '-c',
      // Archives made before the home-as-volume change hold ~/.openclaw's
      // CONTENTS at their root; newer ones hold the whole home (with
      // .openclaw/ inside it). Detect which, and extract to the matching
      // place, so old backups and .hatchabot files still restore.
      // Exits 3, 4 and 5 all come before `find -delete`: the volume is untouched.
      // Its copy of the archive (an agent's credentials) goes with it however
      // it ends: a container left exited keeps its files until it is removed.
      "trap 'rm -f /tmp/s.tgz /tmp/s.list' EXIT; " +
      '{ cat > /tmp/s.tgz && gzip -t /tmp/s.tgz; } || exit 5; ' +
        // What it EXPANDS to is bounded too: a ~190 MB gzip of zeros is
        // ~190 GB on disk, filling the host for every agent (26th audit).
        // Counted by decompressing once more (CPU), never by trusting the
        // gzip trailer (mod 2^32). Not for a copy this install took of the
        // agent's own volume: that size was already on the disk, and a limit
        // here would refuse to put a large agent back after its volume was
        // emptied (HB-0066).
        (ownCopy ? '' : `if [ "$(gzip -dc /tmp/s.tgz | head -c ${IMPORT_MAX_BYTES + 1} | wc -c)" -gt ${IMPORT_MAX_BYTES} ]; then echo "archive expands past the size limit" >&2; exit 3; fi && `) +
        // The whole tar is read before anything is deleted: gzip -t checks
        // only the compression, and a failed listing used to pick the old
        // layout and empty the volume before extraction found the junk (#213).
        'if ! tar tzf /tmp/s.tgz > /tmp/s.list; then echo "not a tar archive" >&2; exit 4; fi && ' +
        // `./.openclaw/…` and `.openclaw/…` are the same home layout: an
        // archive made with `tar czf x .openclaw` went one level too deep (HB-0333).
        'if grep -qE "^(\\./)?\\.openclaw/" /tmp/s.list; then DEST=/vol; else DEST=/vol/.openclaw; fi && ' +
        'find /vol -mindepth 1 -delete && mkdir -p "$DEST" && ' +
        'tar xz --no-same-owner -C "$DEST" -f /tmp/s.tgz && ' +
        // An old-layout archive is already in the home layout once here:
        // without the marker the next provision "moved" the agent's own
        // ~/.config and ~/.local into ~/.openclaw (night review).
        'if [ "$DEST" = /vol/.openclaw ]; then touch /vol/.openclaw/.agentclaw-home-v2; fi && ' +
        'chown -R 1000:1000 /vol && chmod -R a-s /vol',
    ]), { env: serviceEnvironment() });
    // Unreadable half-way: killed, and what reached the container fails its
    // `gzip -t` before anything is deleted.
    let readErr: unknown;
    const input = handle?.createReadStream();
    input?.on('error', (err) => { readErr = err; child.kill('SIGKILL'); });
    // Putting an agent's own copy back must not be what gives up: a volume
    // that took the whole limit to copy out takes longer to extract, and by
    // then it has been emptied (HB-0066).
    const ending = this.#oneShotExit(child, ioName, ownCopy ? OWN_COPY_IMPORT_TIMEOUT_MS : IO_TIMEOUT_MS, volume);
    // Same EPIPE race as #runStdin: if the child exits before draining stdin
    // (a corrupt archive fails `gzip -t` early, docker refuses to start), the
    // write emits an unhandled stream error and takes the PROCESS down. The
    // real failure is already reported by the close handler above.
    child.stdin.on('error', () => {});
    if (input) input.pipe(child.stdin);
    else child.stdin.end(source as Buffer);
    // The read stream closes the handle it was made from.
    const end = await ending.finally(() => input?.destroy());
    const { code, stderr } = end;
    if (end.error === undefined && code === 0 && !readErr) {
      // It has exited, so it writes nothing: removed without holding the caller.
      void this.#docker(['rm', '-f', ioName], 60_000).catch(() => {});
      return;
    }
    // A docker that could not make the id file (a confined CLI) refused before
    // it made anything: once more without it, as before (HB-0384). It exits
    // 126 or 127 for that, not 125.
    if (ids && end.error === undefined && code !== 0 && /container ID file/i.test(stderr) && end.settled?.last.found === false) {
      return this.#importInto(volume, source, ownCopy, undefined);
    }
    const detail = end.error !== undefined
      ? String((end.error as { message?: string }).message ?? end.error)
      : readErr
        ? `reading the archive failed: ${String(readErr).slice(0, 300)}`
        : `volume import failed (${code}): ${stderr.slice(-500)}`;
    const said = end.error !== undefined
      ? ((end.error as { userMessage?: string }).userMessage ?? "Couldn't restore the agent's state.")
      : code === 3
        ? `This archive would expand to more than ${Math.round(IMPORT_MAX_BYTES / 2 ** 30)} GB, which this machine does not allow (HATCHABOT_IMPORT_MAX_GB).`
        : isDiskFull(stderr)
          ? 'The disk of the machine it runs on is full, so the copy could not be unpacked. Free some space, then try again.'
          : code === 4
            ? "That file is not a valid agent archive (it is not a tar archive). The agent's state was left as it was."
            : "Couldn't restore the agent's state.";
    const seen = end.settled?.last ?? {};
    const notWriting = end.settled?.notWriting ?? true;
    const id = ids ? await ids.read() : undefined;
    // Untouched: the script's own exits, all before it empties the volume; no
    // id, so docker made nothing, whatever it exited with (it writes the id
    // once it has made the one-shot, before it starts it; an unreachable
    // daemon or runner exits 1); an id file it began and never filled, and no
    // one-shot; or one made, never started and now removed. Not a 125 with an
    // id: docker also says that when it loses a one-shot that is already
    // extracting (the daemon restarts, the link to a runner drops). A killed
    // reader proves nothing about how far it had got either.
    const untouched = (end.error === undefined && !readErr && (code === 3 || code === 4 || code === 5))
      || id === 'none'
      || (id === 'empty' && seen.found === false)
      || (seen.neverRan === true && notWriting);
    if (untouched) throw new VolumeUntouchedError(detail, said);
    if (end.settled && !end.settled.notWriting) throw notGoneError(new ProviderError(detail, said, { cause: end.error }), ioName);
    throw end.error ?? new ProviderError(detail, said);
  }

  /**
   * The one way a volume-writing one-shot ends (#205). Its close and the
   * timeout each used to settle the call: the kill made the client close at
   * once, so the caller heard "failed" and began its rollback while the named
   * container was still extracting into the same volume. A stalled daemon must
   * still fail the call, not pin the agent busy for ever (30th audit), but now
   * whichever comes first owns the outcome, and a failure of any kind (timeout,
   * error exit, a client killed by a signal) is reported only once the one-shot
   * has been removed. A writer's (`volume`) is this process's own (IN_FLIGHT)
   * from just after its start until that is done.
   */
  #oneShotExit(child: ChildProcess, name: string, timeoutMs = IO_TIMEOUT_MS, volume?: string): Promise<OneShotEnd> {
    const tracked = volume ? this.#track(name) : undefined;
    return new Promise((resolve) => {
      let stderr = '';
      let over = false;
      // Every failure waits for the one-shot to be settled (removed, and known
      // not writing: HB-0385); a clean exit does not. It stays this process's
      // own until then, and the caller's hold on the volume (VOLUME_LOCKS)
      // with it: a restore cut off while it may still be unpacking keeps
      // everyday writes out until it is removed (HB-0509, fourth review).
      const finish = (end: Omit<OneShotEnd, 'stderr' | 'settled'>, settle: boolean) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        const done = (settled?: OneShotEnd['settled']) => {
          // Not seen removed or finished: it may write on, and the next write
          // looks for it. Every failure is settled, the timeout too.
          if (settled && !settled.notWriting) this.#gaveUpOn(volume);
          tracked?.();
          resolve(settled ? { ...end, stderr, settled } : { ...end, stderr });
        };
        if (settle) void this.#settleOneShot(name).then(done);
        else done();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ code: -1, signalled: true, error: new ProviderError('docker import timed out', 'Docker did not respond in time.') }, true);
      }, timeoutMs);
      timer.unref();
      child.stderr?.on('data', (c) => (stderr += c));
      child.on('error', (err) => finish({ code: -1, signalled: false, error: err }, true));
      child.on('close', (code, signal) => finish({ code: code ?? 1, signalled: code === null && signal !== null }, code !== 0));
    });
  }

  async importWorkspace(runtimeRef: string, slug: string, data: Buffer): Promise<void> {
    const { volume } = this.#names(runtimeRef);
    if (!(await this.reachable())) throw this.#unreachableError();
    // One workspace's files must not become a whole agent on a volume this just made (HB-0373).
    await this.#requireVolume(volume, VOLUME_GONE, "Couldn't copy the agent's files into its new home.");
    const refused = (busy: string): never => {
      throw new ProviderError(busy, busy === RESTORE_RUNNING
        ? "Couldn't copy the agent's files into its new home: a restore is running on them. Try again when it ends."
        : busy === UNSURE_WRITER
          ? "Couldn't copy the agent's files into its new home: what else is writing there could not be checked. Try again."
          : "Couldn't copy the agent's files into its new home: an earlier copy is still writing there. Try again in a few minutes.");
    };
    const dir = `/vol/.openclaw/agents/${slug}/agent`;
    await this.#everydayWrite(volume, { runtimeRef }, refused, () => new Promise<void>((resolve, reject) => {
      const { name: ioName, flags: ioFlags } = this.#oneShot('io');
      const child = spawn(this.docker, this.#argv([
        'run', '--rm', '-i', ...ioFlags, '-v', `${volume}:/vol`, 'alpine',
        'sh', '-c',
        // Same untrusted-input rules as importState: refuse the archive's
        // ownership, then set the one the runtime actually needs.
        `mkdir -p ${dir} && tar xz --no-same-owner -C ${dir} && ` +
          `chown -R 1000:1000 /vol/.openclaw && chmod -R a-s /vol/.openclaw`,
      ]), { env: serviceEnvironment() });
      this.#oneShotExit(child, ioName, IO_TIMEOUT_MS, volume).then((end) => {
        if (end.error === undefined && end.code === 0) { resolve(); return; }
        const err = end.error ?? new ProviderError(`workspace import failed (${end.code}): ${end.stderr.slice(-500)}`, "Couldn't copy the agent's files into its new home.");
        reject(end.settled?.notWriting === false ? notGoneError(err, ioName) : err);
      }, reject);
      // Same EPIPE race as #runStdin: if the child exits before draining stdin
      // (a corrupt archive fails `gzip -t` early, docker refuses to start), the
      // write emits an unhandled stream error and takes the PROCESS down. The
      // real failure is already reported by the close handler above.
      child.stdin.on('error', () => {});
      child.stdin.end(data);
    }));
  }

  /** One jail per management agent: `<prefix>-ops-<agent>`, `--internal` so it
   *  has no route off this machine, with exactly two containers on it — the
   *  agent and its doorman. */
  #opsNetworkName(agentId: string): string { return `${this.prefix}-ops-${agentId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`; }
  #doormanName(agentId: string): string { return `${this.prefix}-doorman-${agentId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`; }

  async ensureOpsJail(opts: { agentId: string; slug: string; runtimeRef?: string; opsPort: number; consolePort: number; embedPort?: number; doormanKey?: string }): Promise<{ network: string; doorHost: string; doorPort: number }> {
    const agentContainer = opts.runtimeRef
      ? this.#names(opts.runtimeRef).container
      : this.#namesFor({ agentId: opts.agentId, slug: opts.slug }).container;
    const network = this.#opsNetworkName(opts.agentId);
    if ((await this.#docker(['network', 'inspect', network])).code !== 0) {
      // Traffic between containers is ALLOWED here, unlike the shared jail it
      // replaces — the only other container on this network is the agent's own
      // doorman, and the agent must be able to reach it.
      const made = await this.#docker([
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', 'hatchabot.role=ops', '--label', `hatchabot.agent=${opts.agentId}`, network,
      ]);
      if (made.code !== 0 && (await this.#docker(['network', 'inspect', network])).code !== 0) {
        throw new ProviderError(`docker network create failed: ${made.stderr.slice(-500)}`, 'Could not create the management agent’s network.');
      }
    }
    // The doorman is replaced on every build: its routes carry the ports.
    const name = this.#doormanName(opts.agentId);
    await this.#docker(['rm', '-f', name]);
    const routes = JSON.stringify(doormanRoutes({ opsPort: opts.opsPort, agentContainer, embedPort: opts.embedPort }));
    const alias = await this.hostAliasTarget();
    const runDoorman = () => this.#withEnvFile(opts.doormanKey ? { DOORMAN_KEY: opts.doormanKey } : {}, (keyFlag, childEnv) => this.#docker([
      'run', '-d', '--name', name,
      '--network', network, '--network-alias', DOORMAN_ALIAS,
      // Maps to this machine on every platform — the one thing the doorman may reach.
      '--add-host', `${HOST_ALIAS}:${alias}`,
      '--restart', 'unless-stopped',
      '--label', 'hatchabot.role=doorman', '--label', `hatchabot.agent=${opts.agentId}`,
      // The console's way in, on this machine's loopback only.
      '-p', `127.0.0.1:${opts.consolePort}:${DOORMAN_CONSOLE_PORT}`,
      '--memory', '128m', '--pids-limit', '64', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '-e', `DOORMAN_ROUTES=${routes}`,
      ...keyFlag,
      '--entrypoint', 'node',
      this.image, '-e', doormanScript(),
    ], undefined, childEnv));
    // A doorman of a previous install (the uninstall never knew it) may still
    // hold this console port: a MacBook reinstall failed on it (2026-09-25).
    // Only a doorman of THIS prefix that serves another agent is an orphan.
    const evictOrphan = async (): Promise<boolean> => {
      const holder = await this.#docker(['ps', '-q', '--filter', `publish=${opts.consolePort}`, '--filter', 'label=hatchabot.role=doorman']);
      let evicted = false;
      for (const id of holder.stdout.trim().split(/\s+/).filter(Boolean)) {
        const who = await this.#docker(['inspect', id, '--format', '{{.Name}} {{ index .Config.Labels "hatchabot.agent" }}']);
        const [cname = '', agent = ''] = who.stdout.trim().split(/\s+/);
        if (cname.replace(/^\//, '').startsWith(`${this.prefix}-doorman-`) && agent !== opts.agentId) {
          await this.#docker(['rm', '-f', id]);
          evicted = true;
        }
      }
      return evicted;
    };
    const taken = (r: ExecResult) => r.code !== 0 && /port is already allocated/i.test(r.stderr);
    // The jail network is internal, so Docker binds the published console port
    // only when the doorman joins the bridge: the clash shows up at either step.
    const bringUp = async () => {
      const run = await runDoorman();
      if (run.code !== 0) return { step: 'run' as const, res: run };
      // It reaches this machine through an ordinary network; the jail itself has
      // no route out, so this is the doorman's alone.
      const connect = await this.#docker(['network', 'connect', 'bridge', name]);
      if (connect.code !== 0 && !/already exists/i.test(connect.stderr)) return { step: 'connect' as const, res: connect };
      return undefined;
    };
    let failed = await bringUp();
    if (failed && taken(failed.res)) {
      await this.#docker(['rm', '-f', name]);
      if (await evictOrphan()) failed = await bringUp();
    }
    if (failed) {
      await this.#docker(['rm', '-f', name]);
      throw failed.step === 'run'
        ? new ProviderError(`doorman failed: ${failed.res.stderr.slice(-500)}`, 'Could not start the management agent’s doorman container.')
        : new ProviderError(`doorman network connect failed: ${failed.res.stderr.slice(-500)}`, 'Could not connect the management agent’s doorman to this machine.');
    }
    return { network, doorHost: DOORMAN_ALIAS, doorPort: DOORMAN_DOOR_PORT };
  }

  async doormanAddresses(agentId: string): Promise<string[]> {
    const res = await this.#docker(['inspect', this.#doormanName(agentId), '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}']);
    if (res.code !== 0) return [];
    return res.stdout.trim().split(/\s+/).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
  }

  async hostGatewayAddress(): Promise<string | undefined> {
    // Rootless: the bridge is inside the user's namespace. Docker Desktop: inside
    // its VM (a MacBook's memory-search door died on "listen tcp4 172.17.0.1:8093:
    // can't assign requested address", 2026-09-25). Neither is bindable here.
    // A rootless runner's bridge is no more bindable on the runner (HB-0331);
    // a Desktop runner's door is put on loopback by its caller (routes.ts).
    // macOS and Windows run Docker in a VM whatever it answers, and before it
    // answers anything (envCatalog: they count as Desktop unless the setting says no).
    if (!this.remote && this.#vmPlatform()) return undefined;
    if (await this.rootless()) return undefined;
    if (!this.remote && (await this.desktop())) return undefined;
    const res = await this.#docker(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']);
    // A daemon that did not answer (not started yet, restarting, hung; a runner
    // away) has said nothing of what this machine can bind, and is not the
    // "nothing" of Docker Desktop or rootless above: whoever asked must not
    // settle on loopback for it. The ops door did, and kept it for the whole
    // run while its doorman dialled the gateway (HB-1718). A daemon that
    // answered with an error ("network bridge not found") did answer: nothing
    // to bind, as before, so a build keeps its fallback address and the
    // memory search its loopback door.
    if (res.code !== 0) {
      if (!res.unreachable && !res.timedOut && !res.signalled && res.stderr.trim() && !DAEMON_UNREACHED.test(res.stderr)) return undefined;
      throw new ProviderError(`docker did not answer the bridge gateway's read: ${res.stderr.trim().slice(-300)}`, this.#unansweredWords());
    }
    const ip = res.stdout.trim();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : undefined;
  }
  /**
   * What a person is told when this machine's Docker did not answer: the
   * context the start pinned, which later starts keep, and the two ways on
   * (HB-1732). A runner's, or a start with no context: as before.
   */
  #unansweredWords(): string {
    const context = this.remote ? undefined : this.#env.DOCKER_CONTEXT?.trim();
    return context ? contextUnansweredWords(context) : 'Docker did not answer. Try again once it is running.';
  }
  /** macOS or Windows: Docker runs in a VM there, so nothing of it binds here, unless HATCHABOT_DOCKER_DESKTOP says it is not Desktop. */
  #vmPlatform(): boolean {
    const forced = this.#env.HATCHABOT_DOCKER_DESKTOP;
    return forced !== '0' && forced !== 'false' && (this.#platform === 'darwin' || this.#platform === 'win32');
  }

  /**
   * The container user that reads files this process owns. Root Docker: the
   * same uid. Rootless: this user IS the container's root (uid 0), and the
   * same number inside the container is a subordinate id that cannot open a
   * 0600 file — the embedder died on its key file (shared-host bed, 2026-09-25).
   */
  async containerUserFor(uid: number, gid: number): Promise<string> {
    if (!this.remote && (await this.rootless()) && typeof process.getuid === 'function' && uid === process.getuid()) return '0:0';
    return `${uid}:${gid}`;
  }

  #daemon?: Promise<DaemonKind>;
  /** What kind of daemon this is, asked once: rootless, and Docker Desktop
   *  (macOS, Windows), whose bridge lives inside its VM so no bridge address
   *  can be bound on this machine. `unanswered`: what the client said when
   *  the daemon did not answer (daemonKind.ts), read as neither by rootless()
   *  and desktop(), and never remembered. */
  #daemonKind(): Promise<DaemonKind> {
    // Only a daemon that ANSWERED is remembered: asked before dockerd is up
    // (a tenant's reboot, a Mac's login), a failed probe read as "root docker"
    // for the life of the process — bind-mounted seeds, the wrong host alias,
    // a door on an address that does not exist (30th audit). A client that
    // exits 0 with nothing from the daemon did not answer either (HB-1720).
    // A start that could not pin the docker CLI's context names it again
    // around the read: the read kept is made on the context pinned (HB-1728,
    // readPinned in daemonKind.ts).
    this.#daemon ??= readPinned(this.#pinContext, () => this.#docker(['info', '--format', DAEMON_KIND_FORMAT], undefined, this.#env).then(
      (r) => daemonKind(r.code, r.stdout, r.stderr),
      (err): DaemonKind => ({ rootless: false, desktop: false, unanswered: String(err) }),
    )).then((kind) => {
      if (kind.unanswered !== undefined) this.#daemon = undefined;
      return kind;
    });
    return this.#daemon;
  }
  /** What HATCHABOT_DOCKER_ROOTLESS (this machine's only: a runner's is always asked) or HATCHABOT_DOCKER_DESKTOP says, if anything. */
  #said(kind: 'rootless' | 'desktop'): boolean | undefined {
    const set = kind === 'rootless' ? (this.remote ? undefined : this.#env.HATCHABOT_DOCKER_ROOTLESS) : this.#env.HATCHABOT_DOCKER_DESKTOP;
    return set === '1' || set === 'true' ? true : set === '0' || set === 'false' ? false : undefined;
  }
  /** Is this daemon rootless? HATCHABOT_DOCKER_ROOTLESS=1|0 overrides the
   *  probe of this machine's daemon; a runner's is always asked. */
  async rootless(): Promise<boolean> {
    return this.#said('rootless') ?? (await this.#daemonKind()).rootless;
  }
  /** Docker Desktop? HATCHABOT_DOCKER_DESKTOP=1|0 overrides the probe. */
  async desktop(): Promise<boolean> {
    return this.#said('desktop') ?? (await this.#daemonKind()).desktop;
  }
  /**
   * Both, as the settings say, else as the daemon answered: never "neither"
   * for a daemon that did not answer, which says nothing of what reaches
   * this machine's loopback. The sign-in's "on this machine" waits for it
   * (HB-1720): Docker Desktop on Linux, started after Hatchabot, was read as
   * neither for the whole run.
   */
  async loopbackPeers(): Promise<LoopbackPeers> {
    const rootless = this.#said('rootless'), desktop = this.#said('desktop');
    if (rootless !== undefined && desktop !== undefined) return { rootless, desktop };
    const kind = await this.#daemonKind();
    if (kind.unanswered !== undefined) {
      throw new ProviderError(`docker did not answer whether it is rootless or Docker Desktop: ${kind.unanswered}`, this.#unansweredWords());
    }
    return { rootless: rootless ?? kind.rootless, desktop: desktop ?? kind.desktop };
  }

  /** What `host.docker.internal` maps to in a container this provider starts. */
  async hostAliasTarget(): Promise<string> {
    const set = process.env.HATCHABOT_HOST_ALIAS_IP?.trim();
    if (set) return set;
    // A rootless runner's host-gateway is its namespace's bridge, not the runner (HB-0331).
    return (await this.rootless()) ? ROOTLESS_HOST_ADDRESS : 'host-gateway';
  }

  async hostAddressForAgents(): Promise<string | undefined> {
    const set = process.env.HATCHABOT_HOST_ALIAS_IP?.trim();
    if (set && /^\d{1,3}(\.\d{1,3}){3}$/.test(set)) return set;
    if (await this.rootless()) return ROOTLESS_HOST_ADDRESS;
    if (!this.remote && (await this.desktop())) return HOST_ALIAS; // Docker Desktop defines it for every container
    return this.hostGatewayAddress();
  }

  async removeOpsJail(agentId: string): Promise<void> {
    await this.#docker(['rm', '-f', this.#doormanName(agentId)]);
    await this.#docker(['network', 'rm', this.#opsNetworkName(agentId)]);
  }


  /**
   * The agent's console is published on its host's loopback only — never the
   * LAN. On this machine that is simply the port. On a runner it is the
   * RUNNER's loopback, which the control plane's console proxy can't reach, so
   * every runner agent's console answered "The agent's gateway did not answer"
   * (2026-09-23). Over the SSH the docker connection already uses, forward a
   * local port to it: one tunnel per port, reused while it lives, reopened when
   * it dies. The console stays closed to the network on the runner.
   *
   * Each tunnel is its agent's (`container`, from the runtimeRef the console
   * names): closed when that container is stopped (Stop, archive, sleep) or
   * destroyed (deleted, moved away), and every one when the runner is removed
   * (`dispose`). They lived until ssh or Hatchabot ended, a connection and a
   * port for every console opened before (HB-1030).
   */
  readonly #tunnels = new Map<number, { local: number; child: ChildProcess; container?: string }>();
  /**
   * Opening, so a second caller waits for the same tunnel instead of spawning
   * another (26th audit). Its agent's too: one whose container goes while it
   * opens is `cancelled`, and starts no ssh (HB-1030 review).
   */
  readonly #tunnelOpening = new Map<number, { container?: string; cancelled: boolean; tunnel: Promise<{ host: string; port: number } | undefined> }>();
  /** Its host is gone (dispose): no tunnel is opened or kept. */
  #disposed = false;
  async gatewayEndpoint(port: number, runtimeRef?: string): Promise<{ host: string; port: number } | undefined> {
    if (!this.remote) return { host: '127.0.0.1', port };
    if (this.#disposed) return undefined;
    const target = sshTarget(this.#conn[1] ?? '');
    if (!target) return undefined; // tcp:// — no tunnel to be had
    const container = runtimeRef ? this.#names(runtimeRef).container : undefined;
    const open = this.#tunnels.get(port);
    if (open && open.child.exitCode === null && !open.child.killed) {
      if (container) open.container = container;
      return { host: '127.0.0.1', port: open.local };
    }
    const opening = this.#tunnelOpening.get(port);
    if (opening) {
      if (container) opening.container = container;
      return opening.tunnel;
    }
    const entry = { container, cancelled: false } as { container?: string; cancelled: boolean; tunnel: Promise<{ host: string; port: number } | undefined> };
    entry.tunnel = this.#openTunnel(target, port, entry).finally(() => { if (this.#tunnelOpening.get(port) === entry) this.#tunnelOpening.delete(port); });
    this.#tunnelOpening.set(port, entry);
    return entry.tunnel;
  }
  /**
   * End the tunnels `which` picks: each ssh is stopped and forgotten (its exit
   * listener goes as it exits), and each one still opening is cancelled and
   * forgotten, so the next console opens afresh.
   */
  #closeTunnels(which: (t: { container?: string }) => boolean): void {
    for (const [port, t] of [...this.#tunnels]) {
      if (!which(t)) continue;
      this.#tunnels.delete(port);
      try { t.child.kill(); } catch { /* gone */ }
    }
    for (const [port, o] of [...this.#tunnelOpening]) {
      if (!which(o)) continue;
      o.cancelled = true;
      this.#tunnelOpening.delete(port);
    }
  }
  /** The runner is removed: its console tunnels end now, and none opens again. */
  dispose(): void {
    this.#disposed = true;
    this.#closeTunnels(() => true);
  }
  async #openTunnel(target: { dest: string; port?: string }, port: number, opening: { container?: string; cancelled: boolean }): Promise<{ host: string; port: number } | undefined> {
    if (!(await this.reachable())) return undefined;
    const local = await freePort();
    // Its agent or its runner went while this was being asked: no ssh.
    if (this.#disposed || opening.cancelled) return undefined;
    const child = spawn('ssh', sshTunnelArgs(target, local, port), { env: serviceEnvironment(), stdio: 'ignore' });
    child.unref(); // never keeps the process alive…
    const stop = () => { try { child.kill(); } catch { /* gone */ } };
    process.once('exit', stop); // …and never outlives it, holding a loopback port forever
    this.#tunnels.set(port, { local, child, container: opening.container });
    const forget = () => {
      process.removeListener('exit', stop);
      if (this.#tunnels.get(port)?.child === child) this.#tunnels.delete(port);
    };
    child.once('exit', forget);
    // No ssh on the service's PATH (or one that cannot run): the child emits
    // 'error' and never 'exit'. Unhandled, that took the whole service down
    // when someone opened a runner agent's console (review R21, 2026-10-23).
    // Here it is "console unavailable", said by the caller.
    let failed = false;
    child.once('error', () => { failed = true; forget(); });
    // Wait for the forward to accept (ExitOnForwardFailure ends ssh otherwise).
    // One closed meanwhile (its agent destroyed, its runner removed) is not handed out.
    for (let i = 0; i < 40; i++) {
      if (failed || child.exitCode !== null || this.#tunnels.get(port)?.child !== child) break;
      if (await canConnect(local)) {
        if (this.#tunnels.get(port)?.child === child) return { host: '127.0.0.1', port: local };
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!failed) child.kill();
    return undefined;
  }

  async checkConsoleMounts(runtimeRefs: string[], database: string, cacheDir: string): Promise<void> {
    // Include stopped containers: their existing binds take effect again at
    // start. The generation label also finds containers absent from the registry.
    const known = new Set(runtimeRefs.map(ref => this.containerName(ref)));
    const list = await this.#must(['ps', '-a', '--format', '{{.Names}}|{{.Label "hatchabot.gen"}}'], 'Cannot check existing console mounts.');
    const agents = list.stdout.trim().split('\n').map(line => line.split('|'))
      .filter(([name, gen]) => name && (gen || known.has(name))).map(([name]) => name!);
    if (!agents.length) return;
    const inspected = await this.#must(['container', 'inspect', '--format', '{{json .Mounts}}', ...agents], 'Cannot check existing console mounts.');
    const rows = inspected.stdout.trim().split('\n');
    if (rows.length !== agents.length) throw new Error('Incomplete console mount inspection.');
    for (const row of rows) {
      for (const m of JSON.parse(row)) {
        if (m.Type === 'bind' && m.RW !== false && overlapsConsoleStorage(m.Source, database, cacheDir)) {
          throw new Error('An existing writable agent mount covers the database or console files.');
        }
      }
    }
  }

  async copyControlUi(imageId: string, dest: string): Promise<string> {
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('An immutable console image ID is required.');
    const inventory = await this.#runOneShot(flags => [
      'run', '--rm', ...flags, '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--workdir', IMAGE_CONTROL_UI, '--entrypoint', '/usr/local/bin/node',
      imageId, '-e', CONTROL_UI_INVENTORY_SCRIPT,
    ], { readOnly: true, timeoutMs: IO_TIMEOUT_MS });
    if (inventory.code !== 0 || !(await this.copyFromImage(imageId, IMAGE_CONTROL_UI, dest))) {
      throw new Error('Could not read the console from the pinned image on the agent’s machine.');
    }
    return inventory.stdout;
  }

  async copyFromImage(image: string, srcPath: string, destPath: string): Promise<boolean> {
    if (!IMAGE_REF_RE.test(image)) return false;
    // Named and labelled as every one-shot is (#oneShot): one this process
    // left (it ended after the create, or the removal below failed) was a
    // 'created' container nothing could find, pinning an old runtime image
    // for good (HB-1027). The sweep takes it now, as it takes the others.
    const { name, flags } = this.#oneShot('cp');
    const copied = COPYING.enter(name);
    try {
      const made = await this.#docker(['create', ...flags, ...(/^sha256:[a-f0-9]{64}$/.test(image) ? ['--pull=never'] : []), image]);
      if (made.code !== 0) return false;
      try {
        const cp = await this.#docker(['cp', `${name}:${srcPath}`, destPath], IO_TIMEOUT_MS);
        return cp.code === 0;
      } finally {
        await this.#docker(['rm', '-f', name]);
      }
    } finally { copied(); }
  }

  // ---- an agent's own browser (src/orchestrator/console/browser.ts) ----------------
  // One Chromium per agent that has the browser on, in the agent's network
  // namespace: the agent reaches it at 127.0.0.1:9222 and nothing else can.
  // Its own container: none of the agent's files, its own memory limit, its
  // profile in memory only (nothing it logs into survives a restart), or with
  // Keep its logins a volume of its own, closed before it goes (HB-0680).
  #browserName(agentContainer: string): string { return `${agentContainer}-browser`; }
  /**
   * A browser that keeps logins, closed the way Chromium writes its profile
   * (Browser.close over its port, from the agent's container) and waited for.
   * Before anything that ends it or its agent's network: a stop, a rebuild, a
   * new browser in its place. Nothing to do for one that keeps none, or one
   * whose agent is not running (its port went with the agent's network).
   * Never throws: what cannot be closed is removed as before, and loses what
   * changed in its last half minute or so.
   */
  async #closeKeptBrowser(agentContainer: string): Promise<boolean> {
    const name = this.#browserName(agentContainer);
    const cur = await this.#docker(['inspect', name, '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.browser-logins" }}'], 15_000);
    const [running, logins = ''] = cur.stdout.trim().split('|');
    if (cur.code !== 0 || running !== 'true' || !BROWSER_LOGINS_RE.test(logins)) return false;
    const r = await this.#docker(['exec', agentContainer, 'node', '--input-type=module', '-e', BROWSER_CLOSE_SOURCE], 10_000);
    if (r.code !== 0 || !/^CLOSING$/m.test(r.stdout)) return false;
    return (await this.#docker(['wait', name], 10_000)).code === 0;
  }
  /**
   * The volume a browser keeps its logins in (browser.ts): made and prepared
   * once (owned by the browser's user, "continue where you left off"), then
   * the lock of a browser that was removed without closing cleared, before
   * every start. A volume of that name that is not labelled as this profile
   * is never mounted.
   */
  #ownsBrowserProfile(raw: string, volume: string, expected?: { agent: string; agentId?: string; logins: string }): boolean {
    try {
      const labels = JSON.parse(raw) as Record<string, unknown> | null;
      if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return false;
      const agent = labels['hatchabot.browser-of'], logins = labels['hatchabot.browser-logins'];
      return labels['hatchabot.role'] === BROWSER_LOGINS_ROLE && labels['hatchabot.browser-prefix'] === this.prefix
        && typeof agent === 'string' && !!agent && typeof logins === 'string' && BROWSER_LOGINS_RE.test(logins)
        && volume === browserLoginsVolume(agent, logins)
        && (!expected || (agent === expected.agent && logins === expected.logins
          // The agent-id label was optional; the container, install and
          // random profile-id labels still bind an older profile. A present
          // agent-id must agree with the current request.
          && (!expected.agentId || labels['hatchabot.agent'] === undefined || labels['hatchabot.agent'] === ''
            || labels['hatchabot.agent'] === expected.agentId)));
    } catch { return false; }
  }
  async #loginsVolume(agent: string, agentId: string | undefined, logins: string, image: string, current: () => void): Promise<string> {
    const vol = browserLoginsVolume(agent, logins);
    const failed = "Could not ready the place its browser keeps its logins, so it was not started.";
    const oneShot = (user: string, caps: string[], script: string) => this.#docker([
      'run', '--rm', '--network', 'none', '--label', 'hatchabot.role=browser-prep', '--user', user,
      '--cap-drop', 'ALL', ...caps, '--security-opt', 'no-new-privileges', '-v', `${vol}:/profile`, '--entrypoint', 'sh', image, '-c', script,
    ], IO_TIMEOUT_MS);
    const inspect = () => this.#docker(['volume', 'inspect', '--format', '{{json .Labels}}', vol]);
    let seen = await inspect();
    current();
    let created = false;
    if (seen.code !== 0) {
      if (!/no such volume/i.test(seen.stderr)) throw new ProviderError(`browser logins check failed: ${seen.stderr.slice(-300)}`, failed);
      const made = await this.#docker(['volume', 'create',
        '--label', `hatchabot.role=${BROWSER_LOGINS_ROLE}`, '--label', `hatchabot.browser-of=${agent}`, '--label', `hatchabot.browser-prefix=${this.prefix}`,
        '--label', `hatchabot.browser-logins=${logins}`, ...(agentId ? ['--label', `hatchabot.agent=${agentId}`] : []), vol]);
      if (made.code !== 0) throw new ProviderError(`browser logins volume: ${made.stderr.slice(-300)}`, failed);
      current();
      // Docker create is idempotent: a volume appearing between inspect and
      // create must still carry all of this profile's ownership labels.
      seen = await inspect();
      current();
      created = true;
    }
    if (seen.code !== 0) throw new ProviderError(`browser logins check failed: ${seen.stderr.slice(-300)}`, failed);
    if (!this.#ownsBrowserProfile(seen.stdout, vol, { agent, agentId, logins })) {
      throw new ProviderError(`volume ${vol} is not a browser profile of this install`, failed);
    }
    // Made here: removed again when its prep fails. One that was there and
    // never prepared (HB-0975) is prepared now, and kept either way.
    const prepare = async (made: boolean) => {
      const prep = await oneShot('0:0', ['--cap-add', 'CHOWN'], BROWSER_PROFILE_PREP);
      if (prep.code !== 0 || !/^READY$/m.test(prep.stdout)) {
        if (made) await this.removeBrowserLogins(vol);
        throw new ProviderError(`browser logins prep failed: ${`${prep.stderr} ${prep.stdout}`.trim().slice(-300)}`, failed);
      }
    };
    if (created) await prepare(true);
    current();
    const unlockIt = () => oneShot(`${BROWSER_UID}:${BROWSER_UID}`, [], BROWSER_PROFILE_UNLOCK);
    let unlock = await unlockIt();
    if (unlock.code === 0 && /^UNPREPARED$/m.test(unlock.stdout)) {
      current();
      await prepare(false);
      current();
      unlock = await unlockIt();
    }
    if (unlock.code !== 0 || !/^UNLOCKED$/m.test(unlock.stdout)) throw new ProviderError(`browser logins unlock failed: ${`${unlock.stderr} ${unlock.stdout}`.trim().slice(-300)}`, failed);
    return vol;
  }
  async #ensureBrowserImage(image: string, dockerfile: string): Promise<void> {
    if ((await this.#docker(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0) return;
    if (!IMAGE_REF_RE.test(image)) throw new ProviderError(`bad browser image ${image}`, 'The browser image name is not valid.');
    const res = await this.#runStdin(['build', '-t', image, '-'], Buffer.from(dockerfile));
    if (res.code !== 0) throw new ProviderError(`browser image build failed: ${res.stderr.slice(-500)}`, "Could not build the agent's browser (its image).");
    // The images this one replaces (a moved CHROMIUM_REFRESH, a changed
    // Dockerfile): about a gigabyte each, and nothing else removes them
    // (HB-0677). Docker refuses one a browser still runs from (another
    // install's on this Docker, at another version); the next build tries
    // again. One removed from under an idle install is built again by it.
    const repo = image.slice(0, image.lastIndexOf(':'));
    const old = await this.#docker(['images', repo, '--format', '{{.Repository}}:{{.Tag}}']);
    for (const ref of old.stdout.split('\n').map((l) => l.trim())) {
      if (ref && ref !== image && IMAGE_REF_RE.test(ref) && ref.startsWith(`${repo}:`)) await this.#docker(['rmi', ref]);
    }
  }
  /**
   * The sign-in panel's relay (browserPanel.ts): `docker exec -i` in the agent's
   * container, over this provider's own Docker connection (a runner's too), so
   * the browser's DevTools port is reached where it is, inside the agent's
   * network, and never published. It runs as the agent's user: the fence holds
   * the browser's user (1001) off loopback, where the port is.
   */
  openBrowserPanel(agentContainer: string): BrowserPanelChannel {
    return channelFromChild(spawn(this.docker, this.#argv(['exec', '-i', agentContainer, 'node', '--input-type=module', '-e', PANEL_RELAY_SOURCE]), { env: serviceEnvironment() }));
  }

  async browserVersion(agentContainer: string): Promise<string | undefined> {
    const r = await this.#docker(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, this.#browserName(agentContainer), 'chromium', '--version']);
    return r.code === 0 ? /(\d+\.\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] : undefined;
  }
  async ensureBrowser(spec: import('./browserContainer.js').BrowserSpec): Promise<'running' | 'started'> {
    const current = () => {
      if (spec.stillWanted && !spec.stillWanted()) throw new ProviderError('browser settings changed during startup', 'The browser settings changed. Its next check will use the current settings.');
    };
    current();
    const agent = spec.agentContainer;
    const a = await this.#docker(['inspect', agent, '--format', '{{.State.Running}}|{{.State.StartedAt}}']);
    current();
    const [running, startedAt] = a.stdout.trim().split('|');
    if (a.code !== 0 || running !== 'true') throw new ProviderError(`agent container ${agent} is not running`, 'The agent is not running, so its browser cannot start.');
    const name = this.#browserName(agent);
    // Kept only while it shares the CURRENT network namespace: an agent that
    // restarted has a new one, and a browser left in the old one is unreachable.
    // And only at the memory limit asked for now: a changed
    // HATCHABOT_BROWSER_MEMORY reached no running browser (HB-0326).
    // What it was started with is its label: where the kernel has no memory
    // limits Docker holds none (0), and a browser judged by that would be
    // replaced every minute. One from before the label: the limit it holds.
    // And only on the profile asked for: a kept one (its id), or one in memory.
    if (spec.logins && !BROWSER_LOGINS_RE.test(spec.logins)) throw new ProviderError(`bad browser logins id ${spec.logins}`, "Could not start the agent's browser.");
    const cur = await this.#docker(['inspect', name, '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.browser-with" }}|{{.Config.Image}}|{{ index .Config.Labels "hatchabot.browser-memory" }}|{{.HostConfig.Memory}}|{{ index .Config.Labels "hatchabot.browser-logins" }}|{{ index .Config.Labels "hatchabot.browser-fence" }}']);
    current();
    if (cur.code !== 0 && !NO_SUCH_CONTAINER.test(cur.stderr)) {
      throw new ProviderError(`browser check failed: ${cur.stderr.slice(-300)}`, "Could not check the previous browser, so its replacement was not started.");
    }
    const [bRunning, bWith, bImage, bAsked = '', bMemory = '', bLogins = '', bFence = ''] = cur.stdout.trim().split('|');
    const had = bAsked && bAsked !== '<no value>' ? dockerMemoryBytes(bAsked) : (/^\d+$/.test(bMemory) ? Number(bMemory) : undefined);
    const wantMemory = dockerMemoryBytes(spec.memory);
    const memoryOk = wantMemory === undefined || had === wantMemory;
    const haveLogins = BROWSER_LOGINS_RE.test(bLogins) ? bLogins : '';
    const sameLogins = haveLogins === (spec.logins ?? '');
    if (cur.code === 0 && bRunning === 'true' && bWith === startedAt && bImage === spec.image && memoryOk && sameLogins && bFence === BROWSER_FENCE_VERSION) return 'running';
    if (cur.code === 0) {
      // On the same kept profile again (a new image or memory limit): closed first, so it writes it.
      if (bRunning === 'true' && bWith === startedAt && haveLogins && sameLogins) await this.#closeKeptBrowser(agent);
      current();
      const removed = await this.#docker(['rm', '-f', name]);
      if (removed.code !== 0 && !NO_SUCH_CONTAINER.test(removed.stderr)) {
        throw new ProviderError(`browser removal failed: ${removed.stderr.slice(-300)}`, "Could not remove the previous browser, so its replacement was not started.");
      }
    }
    current();
    await this.#ensureBrowserImage(spec.image, spec.dockerfile);
    current();
    const profile = spec.logins
      ? ['-v', `${await this.#loginsVolume(agent, spec.agentId, spec.logins, spec.image, current)}:/profile`]
      : ['--tmpfs', `/profile:size=512m,uid=${BROWSER_UID},gid=${BROWSER_UID}`];
    current();
    const run = await this.#docker([
      'run', '-d', '--name', name, '--network', `container:${agent}`,
      '--label', 'hatchabot.role=browser', '--label', `hatchabot.browser-of=${agent}`, '--label', `hatchabot.browser-with=${startedAt}`,
      '--label', `hatchabot.browser-prefix=${this.prefix}`, '--label', `hatchabot.browser-memory=${spec.memory}`,
      '--label', `hatchabot.browser-logins=${spec.logins ?? 'none'}`,
      '--label', `hatchabot.browser-fence=${BROWSER_FENCE_VERSION}`,
      // iptables needs its root-owned /run/xtables.lock during startup.
      '--read-only', '--tmpfs', '/tmp:size=256m', '--tmpfs', '/run:size=1m,mode=0755', ...profile,
      // Startup fences this exact namespace, then drops every capability and
      // uid/gid before Chromium. No healthcheck or exec inherits startup root.
      '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'SETPCAP',
      '--security-opt', 'no-new-privileges', '--user', '0:0', '--entrypoint', 'sh', '--no-healthcheck',
      '--memory', spec.memory, '--pids-limit', '512', '--shm-size', '256m',
      spec.image, '-c', BROWSER_START_SCRIPT, 'sh', ...BROWSER_CHROMIUM_ARGV,
    ], IO_TIMEOUT_MS);
    if (run.code !== 0) throw new ProviderError(`browser failed: ${run.stderr.slice(-500)}`, "Could not start the agent's browser.");
    if (spec.stillWanted && !spec.stillWanted()) { await this.stopBrowser(agent); current(); }
    // A detached run can succeed while its startup immediately refuses the
    // fence or privilege drop. Wait boundedly for that proof, as user 1001.
    const ready = await this.#docker(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, name, 'sh', '-c',
      `n=0; until [ -f ${BROWSER_READY_FILE} ]; do n=$((n+1)); [ "$n" -lt 100 ] || exit 1; sleep 0.1; done; echo READY`,
    ], 15_000);
    if (spec.stillWanted && !spec.stillWanted()) { await this.stopBrowser(agent); current(); }
    if (ready.code !== 0 || !/^READY$/m.test(ready.stdout)) {
      await this.#docker(['rm', '-f', name]);
      throw new ProviderError('browser fence failed: startup did not confirm the fence and privilege drop', "Could not confirm that the agent's browser is ready and fenced off private addresses.");
    }
    return 'started';
  }
  async stopBrowser(agentContainer: string): Promise<void> {
    await this.#closeKeptBrowser(agentContainer);
    const r = await this.#docker(['rm', '-f', this.#browserName(agentContainer)]);
    if (r.code !== 0 && !/no such container/i.test(r.stderr)) throw new ProviderError(`docker rm browser: ${r.stderr.slice(-300)}`, "Couldn't stop the agent's browser.");
  }
  /**
   * This install's browsers only. Another Hatchabot on the same Docker (a
   * shared-host tenant, a smoke test's install under its own prefix) has its
   * own, and the sweep removes every browser it lists whose agent it does not
   * know — it used to remove the other install's (2026-10-09). The prefix
   * label is new in 2.153; one from before has none, and is told by its
   * agent's container name instead.
   */
  async listBrowsers(): Promise<Array<{ name: string; agentContainer: string; running: boolean; logins?: string }>> {
    const r = await this.#docker(['ps', '-a', '--filter', 'label=hatchabot.role=browser', '--format', '{{.Names}}|{{ .Label "hatchabot.browser-of" }}|{{.State}}|{{ .Label "hatchabot.browser-prefix" }}|{{ .Label "hatchabot.browser-logins" }}']);
    if (r.code !== 0) return [];
    const ours = (agentContainer: string, prefix: string): boolean => {
      if (prefix && prefix !== '<no value>') return prefix === this.prefix;
      return agentContainer.startsWith(`${this.prefix}-`)
        || (this.prefix === DEFAULT_PREFIX && LEGACY_PREFIXES.some((p) => agentContainer.startsWith(`${p}-`)));
    };
    return r.stdout.trim().split('\n').filter(Boolean).flatMap((l) => {
      const [name = '', agentContainer = '', state = '', prefix = '', logins = ''] = l.split('|');
      const kept = BROWSER_LOGINS_RE.test(logins.trim()) ? { logins: logins.trim() } : {};
      return ours(agentContainer, prefix.trim()) ? [{ name, agentContainer, running: state === 'running', ...kept }] : [];
    });
  }
  /** This install's kept browser profiles, by their labels (every one carries the prefix label). */
  async listBrowserLogins(): Promise<Array<{ name: string; agentContainer: string; agentId?: string; logins?: string }>> {
    return (await this.#browserLoginsListed()) ?? [];
  }
  /** See listBrowserLogins; undefined when Docker could not list them. */
  async #browserLoginsListed(): Promise<Array<{ name: string; agentContainer: string; agentId?: string; logins?: string }> | undefined> {
    const r = await this.#docker(['volume', 'ls', '--filter', `label=hatchabot.role=${BROWSER_LOGINS_ROLE}`, '--filter', `label=hatchabot.browser-prefix=${this.prefix}`,
      '--format', '{{.Name}}|{{ .Label "hatchabot.browser-of" }}|{{ .Label "hatchabot.agent" }}|{{ .Label "hatchabot.browser-logins" }}']);
    if (r.code !== 0) return undefined;
    return r.stdout.trim().split('\n').filter(Boolean).flatMap((l) => {
      const [name = '', agentContainer = '', agentId = '', logins = ''] = l.split('|').map((x) => x.trim());
      if (!name || !agentContainer) return [];
      return [{ name, agentContainer, ...(agentId && agentId !== '<no value>' ? { agentId } : {}), ...(BROWSER_LOGINS_RE.test(logins) ? { logins } : {}) }];
    });
  }
  async removeBrowserLogins(volume: string): Promise<boolean> {
    return (await this.#removeBrowserProfile(volume)).removed;
  }
  /** See removeBrowserLogins; `failed`: what Docker said when it would not (not when the volume is not one). */
  async #removeBrowserProfile(volume: string): Promise<{ removed: boolean; failed?: string }> {
    if (!/-browser-logins-[0-9a-f]{12}$/.test(volume)) return { removed: false };
    const seen = await this.#docker(['volume', 'inspect', '--format', '{{json .Labels}}', volume]);
    if (seen.code !== 0) return /no such volume/i.test(seen.stderr) ? { removed: true } : { removed: false, failed: seen.stderr || 'no answer' };
    if (!this.#ownsBrowserProfile(seen.stdout, volume)) return { removed: false };
    const r = await this.#docker(['volume', 'rm', volume]);
    return r.code === 0 || /no such volume/i.test(r.stderr) ? { removed: true } : { removed: false, failed: r.stderr || 'no answer' };
  }
  async browserProfileBytes(agentContainer: string): Promise<number | undefined> {
    const r = await this.#docker(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, this.#browserName(agentContainer), 'du', '-sk', '/profile'], 30_000);
    const kb = r.code === 0 ? /^(\d+)/.exec(r.stdout.trim())?.[1] : undefined;
    return kb ? Number(kb) * 1024 : undefined;
  }

  // ---- the embedding service (src/embedder/embedder.ts) --------------------
  #embedNetwork(): string { return `${this.prefix}-embed`; }
  #embedderName(): string { return `${this.prefix}-embedder`; }
  #embedDoorName(): string { return `${this.prefix}-embed-door`; }
  /** On a runner the files live in volumes there: the daemon cannot see this machine's disk. */
  #embedModelVolume(): string { return `${this.prefix}-embed-model`; }
  #embedKeysVolume(): string { return `${this.prefix}-embed-keys`; }
  /** One file from this machine into a volume on the runner, whole or not at all (written aside, then renamed). */
  async #putVolumeFile(volume: string, image: string, src: string, name: string, owner: string, mode: string): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !/^\d+:\d+$/.test(owner) || !/^[0-7]{3}$/.test(mode)) throw new Error(`bad volume file ${name}`);
    // Its own aside name: two copies at once (a key minted during a start) each land whole.
    const part = `/v/.${name}.${randomBytes(4).toString('hex')}.part`;
    // Renamed into place only at its full size: a stream that broke midway
    // ends like a finished one for `cat`, and a cut-short model or keys file
    // was moved in as if whole (2026-10-09). The part goes on any failure.
    // A small file (the keys, replaced by rename at any moment) is read once,
    // so the size checked is the size sent.
    const size = statSync(src).size;
    const body: Buffer | { file: string } = size < 1024 * 1024 ? readFileSync(src) : { file: src };
    const want = Buffer.isBuffer(body) ? body.length : size;
    const res = await this.#runStdin([
      'run', '--rm', '-i', '--network', 'none', '--user', '0', '-v', `${volume}:/v`, '--entrypoint', 'sh', image,
      '-c', `set -e; trap 'rm -f ${part}' EXIT; cat > ${part}; [ "$(wc -c < ${part})" -eq ${want} ] || { echo "short copy: $(wc -c < ${part}) of ${want} bytes" >&2; exit 1; }; chown ${owner} ${part}; chmod ${mode} ${part}; mv -f ${part} /v/${name}`,
    ], body);
    if (res.code !== 0) throw new ProviderError(`copy ${name} to the runner failed: ${res.stderr.slice(-300)}`, "Could not copy the memory search service's files to that machine.");
  }
  /**
   * The memory search service on a runner: the model and both key files go
   * over the docker connection into volumes there (the runner downloads
   * nothing but the engine's image). The model only when the runner's copy
   * differs; the key files every time (they are small).
   */
  async #embedFilesToRunner(spec: import('../embedder/embedder.js').EmbedderSpec): Promise<void> {
    if ((await this.#docker(['image', 'inspect', '--format', '{{.Id}}', spec.doorImage])).code !== 0) {
      throw new ProviderError(`runtime image ${spec.doorImage} is not on the runner`, 'That machine does not have the runtime image yet: Settings → Hosts → Check, then Install image.');
    }
    const base = EMBED_MODEL_BASENAME(spec.modelPath);
    const want = spec.modelSha256 ?? createHash('sha256').update(readFileSync(spec.modelPath)).digest('hex');
    const have = await this.#docker(['run', '--rm', '--network', 'none', '--user', '0', '-v', `${this.#embedModelVolume()}:/v:ro`, '--entrypoint', 'sha256sum', spec.doorImage, `/v/${base}`], IO_TIMEOUT_MS);
    if (have.code !== 0 || have.stdout.trim().split(/\s+/)[0] !== want) {
      await this.#putVolumeFile(this.#embedModelVolume(), spec.doorImage, spec.modelPath, base, '0:0', '644');
    }
    await this.pushEmbedKeys(spec);
  }
  /** A runner's copy of the key files, after keys changed here (a no-op on this machine, where the door reads them directly). */
  async pushEmbedKeys(spec: import('../embedder/embedder.js').EmbedKeyFiles): Promise<void> {
    if (!this.remote) return;
    const owner = await this.containerUserFor(spec.uid, spec.gid);
    for (const f of [spec.serverKeyFile, spec.keysFile]) {
      await this.#putVolumeFile(this.#embedKeysVolume(), spec.doorImage, f, EMBED_MODEL_BASENAME(f), owner, '600');
    }
  }
  /** How many CPUs the daemon's machine has (a runner's, not this one's). */
  async #daemonCpus(): Promise<number> {
    if (!this.remote) return cpus().length || 8;
    const r = await this.#docker(['info', '--format', '{{.NCPU}}']);
    return Number(r.stdout.trim()) || 4;
  }
  async #containerState(name: string): Promise<'running' | 'stopped' | 'absent'> {
    const r = await this.#docker(['inspect', '--format', '{{.State.Running}}', name]);
    if (r.code !== 0) return 'absent';
    return r.stdout.trim() === 'true' ? 'running' : 'stopped';
  }
  async embedderStatus(): Promise<import('../embedder/embedder.js').EmbedderStatus> {
    // The engine's state and the limit it runs on in the one look the health
    // loop already takes: a runner's engine, which no boot start visits, took
    // a new limit only when it fell over (HB-1021).
    const [engine, door] = await Promise.all([
      this.#docker(['inspect', '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.embed-memory" }}|{{.HostConfig.Memory}}', this.#embedderName()]),
      this.#containerState(this.#embedDoorName()),
    ]);
    const [running = '', asked = '', held = ''] = engine.stdout.trim().split('|');
    const embedder = engine.code !== 0 ? 'absent' : running === 'true' ? 'running' : 'stopped';
    let doorAddress: string | undefined;
    if (door === 'running') {
      const p = await this.#docker(['port', this.#embedDoorName()]);
      const m = /-> ([\d.]+:\d+)/.exec(p.stdout);
      if (m) doorAddress = m[1];
    }
    return { embedder, door, doorAddress, ...(embedder !== 'absent' && engineOffLimit(asked, held) ? { engineMemoryOff: true } : {}) };
  }
  async ensureEmbedder(spec: import('../embedder/embedder.js').EmbedderSpec): Promise<import('../embedder/embedder.js').EmbedderStatus> {
    // Until the old engine is removed, nothing here has changed what serves:
    // a failure so far says so (EmbedderUntouchedError), and the health
    // loop's limit restart leaves the service up on its old limit (HB-1021).
    const untouched = (err: unknown) => err instanceof EmbedderUntouchedError ? err
      : new EmbedderUntouchedError(String((err as Error)?.message ?? err), err instanceof ProviderError ? err.userMessage : 'Could not start the embedding service.', { cause: err });
    if (this.remote) await this.#embedFilesToRunner(spec).catch((err) => { throw untouched(err); });
    const modelMount = this.remote ? `${this.#embedModelVolume()}:/models:ro` : `${spec.modelPath}:/models/${EMBED_MODEL_BASENAME(spec.modelPath)}:ro`;
    const keysMount = this.remote ? `${this.#embedKeysVolume()}:/keys:ro` : `${dirname(spec.serverKeyFile)}:/keys:ro`;
    const net = this.#embedNetwork();
    if ((await this.#docker(['network', 'inspect', net])).code !== 0) {
      // Internal: neither container has a way out; the door is published by port below.
      const made = await this.#docker(['network', 'create', '--driver', 'bridge', '--internal', '--label', 'hatchabot.role=embed', net]);
      if (made.code !== 0 && (await this.#docker(['network', 'inspect', net])).code !== 0) {
        throw untouched(new ProviderError(`docker network create failed: ${made.stderr.slice(-500)}`, "Could not create the embedding service's network."));
      }
    }
    // The server: the model read-only, no ports, nothing writable but /tmp.
    // llama-server reads its key file once, at start: a container left over
    // from a previous install (the uninstall never knew it) kept answering
    // with the OLD key, and every agent's memory index got 401s (a MacBook,
    // 2026-09-25). The key's hash rides on the container as a label, and a
    // container wearing another key is replaced.
    const embedder = this.#embedderName();
    // The label also carries what the engine runs (image, model): a new
    // engine image (a llama.cpp fix, HATCHABOT_EMBEDDER_IMAGE) never reached
    // a running engine otherwise (night review, 2026-09-28).
    const keyOnly = (() => { try { return createHash('sha256').update(readFileSync(spec.serverKeyFile)).digest('hex').slice(0, 16); } catch { return ''; } })();
    const keyHash = keyOnly && `${keyOnly}.${createHash('sha256').update(JSON.stringify([spec.image, spec.modelPath, spec.modelAlias])).digest('hex').slice(0, 12)}`;
    // And at the memory limit asked for now: a changed HATCHABOT_EMBEDDER_MEMORY
    // reached only an engine made after it, so a raised limit never ended the
    // kills it was raised for (HB-1021; engineOffLimit). Not in the key's
    // hash: every engine would be replaced on upgrade.
    const memory = embedderMemory();
    let replaced = false;
    if ((await this.#containerState(embedder)) !== 'absent') {
      const look = () => this.#docker(['inspect', embedder, '--format', '{{ index .Config.Labels "hatchabot.embed-key" }}|{{ index .Config.Labels "hatchabot.embed-memory" }}|{{.HostConfig.Memory}}']);
      const unread = (r: { code: number; stderr: string }) => r.code !== 0 && !NO_SUCH_CONTAINER.test(r.stderr);
      let worn = await look();
      // One failed answer is asked again, twice, a second apart: a start that
      // fails stops the service (embedder.ts), and one inspect that failed
      // took an engine serving on the right key and limit down (HB-1402
      // review). Not one that had no answer in its time: a hung daemon held
      // the embedder's turn three times over (HB-1402 re-review).
      for (let again = 0; again < EMBED_LOOK_TRIES - 1 && unread(worn) && !worn.timedOut; again++) {
        await new Promise((r) => setTimeout(r, EMBED_LOOK_GAP_MS));
        worn = await look();
      }
      const [wornKey = '', asked = '', held = ''] = worn.stdout.trim().split('|');
      // Unread is not "the same": an engine whose key or limit could not be
      // read was kept, on its old ones, and the start said it was up (HB-1402),
      // as one whose removal Docker refused did. Gone since the look above,
      // it is made again below.
      if (unread(worn)) {
        throw untouched(new ProviderError(`embedder inspect failed: ${worn.stderr.slice(-300)}`, "Couldn't read the memory search engine's settings to start it. Try again in a moment."));
      }
      if (worn.code === 0 && ((keyHash && wornKey !== keyHash) || engineOffLimit(asked, held))) {
        // A removal Docker refused (a slow daemon's timeout) kept the old
        // engine, on its old key or limit, and the start went on and said it
        // was up: a Restart for a new limit "worked" on the old one. The start
        // fails instead, as a browser's replacement does (ensureBrowser).
        const removed = await this.#docker(['rm', '-f', embedder]);
        if (removed.code !== 0 && !NO_SUCH_CONTAINER.test(removed.stderr)) {
          throw untouched(new ProviderError(`embedder removal failed: ${removed.stderr.slice(-300)}`, "Couldn't replace the memory search engine to start it on its new settings. Try again in a moment."));
        }
        replaced = true;
      }
    }
    if ((await this.#containerState(embedder)) === 'absent') {
      if (!IMAGE_REF_RE.test(spec.image.replace(/@sha256:[0-9a-f]{64}$/, ''))) throw new ProviderError(`bad embedder image ${spec.image}`, 'The embedding service image name is not valid.');
      const run = await this.#docker([
        'run', '-d', '--name', embedder, '--network', net, '--network-alias', 'embedder',
        '--restart', 'unless-stopped', '--label', 'hatchabot.role=embedder', '--label', `hatchabot.embed-key=${keyHash}`,
        '--label', `hatchabot.embed-memory=${memory}`,
        '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '-e', 'MALLOC_ARENA_MAX=2',
        // 2 GiB: indexing several agents at once pushed the server past 1 GiB
        // and it was killed mid-index (2026-09-23, five agents switched together).
        '--memory', memory, '--pids-limit', '64',
        // As this user, so it can read the 0600 key file; the key is a FILE,
        // never an argument — argv is world-readable in /proc (27th audit).
        '--user', await this.containerUserFor(spec.uid, spec.gid),
        '-v', modelMount,
        '-v', keysMount,
        spec.image,
        '--embeddings', '-m', `/models/${EMBED_MODEL_BASENAME(spec.modelPath)}`, '--alias', spec.modelAlias,
        // Measured 2026-09-24 under a re-index-style load (8 workers, 150 s):
        // the working set is ~900 MiB with a 512 batch and stays FLAT with
        // glibc capped at two malloc arenas and the threads bounded; without
        // the cap it crept (~7 MB/min — hours of storms reached 2 GiB). So
        // 2 GiB is enough; raising the cap was never the fix.
        // The physical batch must hold the longest chunk an agent sends: at
        // 512 the server refused a 546-token chunk outright ("input is too
        // large to process"), and that agent's index never built (the manager,
        // 2026-09-25). One batch per context: 2048 tokens.
        '-c', '2048', '-b', '2048', '-ub', '2048', '-t', String(Math.min(8, await this.#daemonCpus())), '--threads-http', '4', '--host', '0.0.0.0', '--port', '8080',
        '--api-key-file', `/keys/${EMBED_MODEL_BASENAME(spec.serverKeyFile)}`, '--no-webui',
      ], IO_TIMEOUT_MS);
      if (run.code !== 0) throw new ProviderError(`embedder failed: ${run.stderr.slice(-500)}`, 'Could not start the embedding service.');
    } else if ((await this.#containerState(embedder)) === 'stopped') {
      await this.#must(['start', embedder], 'Could not start the embedding service.');
    }
    // The door: kept when it is up and wears the same configuration (bind,
    // port, limits, key files, image, script, user), replaced when any of that
    // changed. It used to be replaced on every start, so every deploy of the
    // control plane paused memory search for every agent for the seconds the
    // new door took (30th audit); the door is the separate process precisely
    // so that a control-plane restart does not.
    const door = this.#embedDoorName();
    const doorUser = await this.containerUserFor(spec.uid, spec.gid);
    const doorHash = createHash('sha256').update(JSON.stringify([
      spec.doorBind, spec.doorPort, spec.perMin, spec.mbPerMin, dirname(spec.keysFile), EMBED_MODEL_BASENAME(spec.keysFile), EMBED_MODEL_BASENAME(spec.serverKeyFile),
      spec.doorImage, createHash('sha256').update(spec.doorScript).digest('hex'), doorUser,
    ])).digest('hex').slice(0, 16);
    const doorState = await this.#containerState(door);
    let keepDoor = false;
    let doorJoined = false;
    if (doorState !== 'absent') {
      const worn = await this.#docker(['inspect', door, '--format', '{{ index .Config.Labels "hatchabot.embed-door" }}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}']);
      const [wornHash = '', wornNets = ''] = worn.stdout.trim().split('|');
      keepDoor = worn.code === 0 && wornHash === doorHash;
      // A door kept is not thereby on the server's network: a start cut off
      // between its run and its connect left one that never joined, and the
      // health check timed out on every start after (HB-0330).
      doorJoined = keepDoor && wornNets.split(',').includes(net);
      if (!keepDoor) await this.#docker(['rm', '-f', door]);
      else if (doorState === 'stopped') await this.#must(['start', door], "Could not start the embedding service's door.");
    }
    // Docker publishes no port for a container whose only network is
    // internal: the door starts on the bridge (where its port is published,
    // on the one address asked for) and is then connected to the internal
    // network, where the server is — as the doorman does with its jail.
    const run = keepDoor ? { code: 0, stdout: '', stderr: '' } : await this.#docker([
      'run', '-d', '--name', door, '--network', 'bridge',
      '--restart', 'unless-stopped', '--label', 'hatchabot.role=embed-door', '--label', `hatchabot.embed-door=${doorHash}`,
      '-p', `${spec.doorBind}:${spec.doorPort}:8093`,
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '128m', '--pids-limit', '64',
      '--user', doorUser,
      // The DIRECTORY, not the file: Hatchabot replaces the file by rename,
      // and a bind-mounted file would keep the old inode — a re-minted key
      // would never be seen until the door restarted.
      '-v', this.remote ? keysMount : `${dirname(spec.keysFile)}:/keys:ro`, '-e', `EMBED_KEYS_FILE=/keys/${EMBED_MODEL_BASENAME(spec.keysFile)}`,
      '-e', 'EMBED_UPSTREAM=http://embedder:8080', '-e', `EMBED_SERVER_KEY_FILE=/keys/${EMBED_MODEL_BASENAME(spec.serverKeyFile)}`,
      '-e', `EMBED_PER_MIN=${spec.perMin}`, '-e', `EMBED_MB_PER_MIN=${spec.mbPerMin}`, '-e', 'EMBED_DOOR_PORT=8093',
      '--entrypoint', 'node', spec.doorImage, '-e', spec.doorScript,
    ]);
    if (run.code !== 0) {
      // Another Hatchabot on this Docker (a second install, a test server)
      // already serves memory search on that port (2026-10-08).
      const taken = /port is already allocated|address already in use/i.test(run.stderr);
      throw new ProviderError(`embed door failed: ${run.stderr.slice(-500)}`, taken
        ? `The memory search service's port ${spec.doorBind}:${spec.doorPort} is taken — likely by another Hatchabot on this Docker. Give this one its own port: HATCHABOT_EMBED_PORT in its .env, then restart it.`
        : "Could not start the embedding service's door.");
    }
    const joined = doorJoined ? { code: 0, stdout: '', stderr: '' } : await this.#docker(['network', 'connect', net, door]);
    if (joined.code !== 0) throw new ProviderError(`embed door network connect failed: ${joined.stderr.slice(-500)}`, "Could not connect the embedding service's door to its server.");
    // Loading the model takes a few seconds; the door's /health answers for the server.
    // A runner's door is on that machine's own addresses, out of reach from
    // here: it is asked from inside its container instead. Either way with
    // the server's key: the door answers /health to no one without a key (HB-0040).
    const deadline = Date.now() + 90_000;
    const serverKey = () => { try { return readFileSync(spec.serverKeyFile, 'utf8').trim(); } catch { return ''; } };
    while (Date.now() < deadline) {
      const ok = this.remote
        ? (await this.#docker(['exec', door, 'node', '-e', 'let k="";try{k=require("fs").readFileSync(process.env.EMBED_SERVER_KEY_FILE,"utf8").trim()}catch{}fetch("http://127.0.0.1:8093/health",{headers:{authorization:"Bearer "+k}}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))'])).code === 0
        : await this.#fetch(`http://${spec.doorBind}:${spec.doorPort}/health`, { headers: { authorization: `Bearer ${serverKey()}` }, signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
      if (ok) return replaced ? { ...await this.embedderStatus(), engineReplaced: true } : this.embedderStatus();
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new ProviderError('embedder did not become healthy', 'The embedding service started but did not answer its health check.');
  }
  async embedderStats(): Promise<ContainerStats | undefined> {
    const name = this.#embedderName();
    return (await this.stats()).find((r) => r.name === name);
  }

  async stopEmbedder(): Promise<void> {
    // A removal Docker refused (a timeout on a slow daemon) is a failed Stop:
    // the record said "stopped" while the door kept serving, unmanaged (night review).
    for (const name of [this.#embedDoorName(), this.#embedderName()]) {
      const r = await this.#docker(['rm', '-f', name]);
      if (r.code !== 0 && !/no such container/i.test(r.stderr)) {
        throw new ProviderError(`docker rm ${name}: ${r.stderr.slice(-300)}`, "Couldn't stop the memory search service. Try again in a moment.");
      }
    }
  }

  /**
   * The service gone for good: both containers, then the volumes holding a
   * runner's copy of the model and keys, then its network (a runner being
   * removed from this Hatchabot, 2026-10-09). Volumes that are not there (this
   * machine keeps its files on disk) are no failure.
   */
  async removeEmbedder(): Promise<void> {
    await this.stopEmbedder();
    for (const v of [this.#embedModelVolume(), this.#embedKeysVolume()]) {
      const r = await this.#docker(['volume', 'rm', '-f', v]);
      if (r.code !== 0 && !/no such volume/i.test(r.stderr)) {
        throw new ProviderError(`docker volume rm ${v}: ${r.stderr.slice(-300)}`, "Couldn't remove the memory search service's files on that machine.");
      }
    }
    const n = await this.#docker(['network', 'rm', this.#embedNetwork()]);
    if (n.code !== 0 && !/not found|no such network/i.test(n.stderr)) {
      throw new ProviderError(`docker network rm: ${n.stderr.slice(-300)}`, "Couldn't remove the memory search service's network on that machine.");
    }
  }

  async ensureBaseImage(tag: string): Promise<boolean> {
    if (!IMAGE_REF_RE.test(tag)) return false;
    if ((await this.#docker(['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0) return true;
    // Only a plain version tag has a published twin (release builds push
    // <registry>:<openclaw version>, multi-arch). Anything else is local-only.
    // The version is the tag after the repository, which may name a registry with a port (HB-1357 review).
    const m = /^(\d{4}\.\d+\.\d+(?:-\d+)?)$/.exec(tag.slice(imageRepository(tag).length + 1));
    if (!m) return false;
    // The image this release vouches for (#47, 2026-10-10): by the digest in
    // its manifest, and only for the OpenClaw it names; a release made before
    // manifests pulls by tag (legacy).
    const found = await this.#publishedImage(m[1]!);
    if ('problem' in found) return false;
    const published = found.ref;
    const pull = await this.#docker(['pull', '--quiet', published], IO_TIMEOUT_MS);
    if (pull.code !== 0) return false;
    if (found.pinned) {
      // The digest's image must also say, by its label, the OpenClaw the manifest names.
      const label = await this.#docker(['image', 'inspect', '--format', '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}', published]);
      if (label.code !== 0 || label.stdout.trim() !== m[1]) return false;
    }
    return (await this.#docker(['tag', published, tag])).code === 0;
  }

  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
    if (!IMAGE_REF_RE.test(tag)) return { ok: false, error: 'That image name is not valid.' };
    const dir = await mkdtemp(join(tmpdir(), 'hatchabot-recipe-'));
    try {
      await writeFile(join(dir, 'Dockerfile'), dockerfile, 'utf8');
      const labelArgs = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
      // The context is one Dockerfile, so it streams to a remote daemon as easily as a local one.
      const res = await this.#docker(['build', '-t', tag, ...labelArgs, dir], 30 * 60_000);
      return res.code === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout).trim().slice(-800) || `docker build exited ${res.code}` };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async containerIp(runtimeRef: string): Promise<string | undefined> {
    const { container } = this.#names(runtimeRef);
    const res = await this.#docker(['inspect', container, '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}']);
    const ip = res.code === 0 ? res.stdout.trim().split(/\s+/)[0] : undefined;
    return ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : undefined;
  }

  /**
   * Where an agent's gateway sees this machine's connections come from: the
   * gateway address of the network agents run on (the published port is
   * forwarded into the container from there). Its console trusts that
   * address as the proxy that names people (openclaw/consoleIdentity.ts).
   */
  async agentProxySource(): Promise<string | undefined> {
    const name = (process.env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
    const net = !name || name === 'default' ? 'bridge' : name;
    if (net !== 'bridge') await this.#agentNetworkArgs().catch(() => []);
    const ask = () => this.#docker(['network', 'inspect', net, '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}']);
    let res = await ask();
    // Gone since it was made (HB-1029): made again, as the create below would, and asked once more.
    if (res.code !== 0 && net !== 'bridge' && (await this.#agentNetworkGone(res.stderr))) res = await ask();
    const ip = res.code === 0 ? res.stdout.trim().split(/\s+/).find((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(x)) : undefined;
    return ip;
  }

  #networkReady = false;
  /** The agents network being made again, which every use that finds it gone meanwhile waits on (HB-1029). */
  readonly #networkRemake = coalescer<boolean>();
  /**
   * Whether a failure was the agents network missing, though this process
   * made it (HB-1029); if so it is made again here. Asked only after a use of
   * it failed, never before each: the network is otherwise known made. Two
   * creates that met the pruned network at once share the one re-make: the
   * second used to find it not yet known made, and failed, its old container
   * already removed by a rebuild.
   */
  async #agentNetworkGone(err: unknown): Promise<boolean> {
    const said = typeof err === 'string' ? err : String((err as Error)?.message ?? err);
    if (!NO_SUCH_NETWORK.test(said)) return false;
    const under = this.#networkRemake.get('');
    if (under) return under;
    if (!this.#networkReady) return false;
    this.#networkReady = false;
    return this.#networkRemake.run('', () => this.#agentNetworkArgs().then((a) => a.length > 0));
  }
  /** `--network <name>`, creating the isolated agent network on first use. */
  async #agentNetworkArgs(): Promise<string[]> {
    const name = (process.env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
    if (!name || name === 'bridge' || name === 'default') return [];
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
      throw new ProviderError(`bad network name ${name}`, 'HATCHABOT_AGENT_NETWORK is not a valid docker network name.');
    }
    if (!this.#networkReady) {
      if ((await this.#docker(['network', 'inspect', name])).code !== 0) {
        const made = await this.#docker([
          'network', 'create', '--driver', 'bridge',
          '-o', 'com.docker.network.bridge.enable_icc=false',
          '--label', 'hatchabot.role=agents', name,
        ]);
        // Another provision may have created it a moment ago: fine if it now exists.
        if (made.code !== 0 && (await this.#docker(['network', 'inspect', name])).code !== 0) {
          // Keeping agents apart on the network needs the br_netfilter kernel
          // module; root Docker loads it, a rootless daemon cannot (2026-09-25).
          const why = /bridge-nf-call|inter-container communication/.test(made.stderr)
            ? 'Could not create the agents network: Docker needs the br_netfilter kernel module. As root: modprobe br_netfilter, and echo br_netfilter > /etc/modules-load.d/br_netfilter.conf to keep it after a reboot.'
            : 'Could not create the agents network.';
          throw new ProviderError(`docker network create failed: ${made.stderr.slice(-500)}`, why);
        }
      }
      this.#networkReady = true;
    }
    return ['--network', name];
  }

  /**
   * Run `fn` with `--env-file <0600 file>` holding `env`; the file is gone
   * afterwards. A value an env file cannot carry (a line break: a PEM, a
   * pretty-printed JSON credential) goes as a bare `-e NAME`, which the docker
   * client fills from its own environment: `fn` gets those values to run the
   * client with. They were `-e NAME=value` arguments, readable by every user
   * of the machine in /proc/<pid>/cmdline (#203); a process's environment is
   * readable only by its own user. Refusing such a value failed the rebuild
   * after the old container was already removed (regression review, 2026-09-28).
   *
   * The client's environment is this process's (serviceEnvironment(): the
   * pinned context, HB-1724) plus those values, and only under a name the
   * client neither reads nor has already (keptFromClient: DOCKER_HOST, GODEBUG,
   * HOME, LD_PRELOAD would be its own settings, HB-1727). An agent's own rows
   * are held to that, and to the agent policy, where they are read
   * (runtimeSpec.ts); anything else that would be is left out here, and
   * `owner`'s trail says so.
   */
  async #withEnvFile<T>(env: Record<string, string>, fn: (flag: string[], childEnv?: NodeJS.ProcessEnv) => Promise<T>, owner?: VolumeOwner): Promise<T> {
    const entries = Object.entries(env);
    if (!entries.length) return fn([]);
    const inFile = entries.filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/[\r\n\0]/.test(v));
    const clientEnv = serviceEnvironment();
    const left = entries.filter((e) => !inFile.includes(e) && keptFromClient(e[0], clientEnv)).map(([k]) => k);
    if (left.length && owner) this.#volumeEvent('runtime.env_left_out', { ...owner, names: left.join(', ') });
    const passed = entries.filter((e) => !inFile.includes(e) && !keptFromClient(e[0], clientEnv));
    const asArgs = passed.flatMap(([k]) => ['-e', k]);
    const childEnv = passed.length ? { ...clientEnv, ...Object.fromEntries(passed) } : undefined;
    if (!inFile.length) return fn(asArgs, childEnv);
    const dir = await mkdtemp(join(tmpdir(), 'hatchabot-env-'));
    const file = join(dir, 'env');
    try {
      await writeFile(file, inFile.map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
      return await fn(['--env-file', file, ...asArgs], childEnv);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #must(args: string[], userMessage: string, childEnv?: NodeJS.ProcessEnv): Promise<ExecResult> {
    const res = await this.#docker(args, undefined, childEnv);
    if (res.code !== 0) {
      throw new ProviderError(
        `docker ${args[0]} failed: ${res.stderr.slice(-2000)}`,
        userMessage,
      );
    }
    return res;
  }

  /**
   * Run a docker command, piping `data` to its stdin (for tar-over-stdin on a
   * remote daemon, where bind mounts of this box's paths aren't possible).
   * `args` as a function of a one-shot's flags: a named one-shot, made here.
   * `writes`: the volume it writes, listed as this process's own from its
   * start until all after its end is done (see IN_FLIGHT).
   */
  async #runStdin(args: string[] | ((flags: string[]) => string[]), data: Buffer | { file: string }, writes?: string): Promise<ExecResult> {
    if (!(await this.reachable())) throw this.#unreachableError();
    const one = typeof args === 'function' ? this.#oneShot('vx') : undefined;
    const argv = typeof args === 'function' ? args(one!.flags) : args;
    const oneShot = one?.name;
    const volume = one ? writes : undefined;
    return new Promise<ExecResult>((resolve, reject) => {
      const tracked = oneShot && volume ? this.#track(oneShot) : undefined;
      const letGo = () => { tracked?.(); };
      // A file sent as the input is closed however the call ends: a client
      // that exits before reading it all (a daemon or a disk that failed)
      // leaves a piped stream paused with its file still open, and failed
      // copies of a model to a runner ran out of descriptors (HB-0928).
      let input: Readable | undefined;
      const dropInput = () => { input?.destroy(); };
      let child: ChildProcessWithoutNullStreams;
      try { child = spawn(this.docker, this.#argv(argv), { env: serviceEnvironment() }); } catch (err) { letGo(); reject(err); return; }
      // Once the call is given up (timeout, unreadable input), the killed
      // client's close is not the answer: the caller hears only after the
      // one-shot is removed, or its next step (a rollback) races it (#205).
      let abandoned = false;
      const abandon = (err: unknown) => {
        if (abandoned) return;
        abandoned = true;
        clearTimeout(timer);
        dropInput();
        child.kill('SIGKILL');
        // Given up only when its removal did not show it gone.
        const after = (gone: boolean) => { if (!gone) this.#gaveUpOn(volume); letGo(); reject(err); };
        if (oneShot) this.#reapOneShot(oneShot).then(after, () => after(false)); else after(true);
      };
      // A stalled daemon/runner must fail the call, not pin the agent busy forever.
      // A named one-shot goes with it: the killed client alone leaves it running.
      const timer = setTimeout(() => abandon(new ProviderError('docker stdin op timed out', 'Docker did not respond in time.')), IO_TIMEOUT_MS);
      timer.unref();
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', (err) => {
        dropInput();
        if (abandoned) return;
        abandoned = true;
        clearTimeout(timer);
        // Started, then lost: it may write on. Never started: nothing to note.
        if (child.pid !== undefined) this.#gaveUpOn(volume);
        letGo();
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        dropInput();
        if (abandoned) return;
        const r = { code: code ?? 1, stdout, stderr };
        const done = () => { letGo(); resolve(r); };
        // A writer whose client was cut off (killed, a dropped link to a
        // runner) may write on: known before the caller writes again.
        if (oneShot && volume && cutOff({ code })) this.#endedBadly(oneShot, volume).then(done, done);
        else done();
      });
      // If the child exits without draining stdin, the write races to EPIPE —
      // swallow it (the close handler above is the real result).
      child.stdin.on('error', () => {});
      if (Buffer.isBuffer(data)) child.stdin.end(data);
      else (input = createReadStream(data.file)).on('error', abandon).pipe(child.stdin);
    });
  }

  /**
   * `childEnv`: the Docker client's full environment. Omit to inherit the process environment.
   * `merged`: the client's stderr is its stdout, one pipe, so what it writes to
   * the two comes back in the order it wrote it (logs, HB-1107); a client that
   * could not be run is told by its shell's 126 or 127.
   */
  async #docker(args: string[], timeoutMs?: number, childEnv?: NodeJS.ProcessEnv, o: { merged?: boolean } = {}): Promise<ExecResult> {
    if (!(await this.reachable())) return { code: 1, stdout: '', stderr: `cannot connect: ${UNREACHABLE_WORDS}`, timedOut: true, unreachable: true };
    const [file, argv] = o.merged ? ['sh', ['-c', 'exec "$0" "$@" 2>&1', this.docker, ...this.#argv(args)]] : [this.docker, this.#argv(args)];
    try {
      const { stdout, stderr } = await execFileP(file, argv, {
        env: childEnv ?? serviceEnvironment(),
        maxBuffer: 8 * 1024 * 1024,
        // A hung daemon must fail this call, not freeze the control plane.
        timeout: timeoutMs ?? Number(process.env.HATCHABOT_DOCKER_TIMEOUT_MS ?? 60_000),
        killSignal: 'SIGKILL',
      });
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      // execFile's timeout kill surfaces as killed+signal with empty streams —
      // indistinguishable from "exited 1, said nothing" unless flagged here.
      if (err?.killed && err?.signal) {
        return {
          code: 1,
          timedOut: true,
          stdout: String(err.stdout ?? ''),
          stderr: `docker ${args[0]} timed out`,
        };
      }
      // A docker that could not be run at all (ENOENT: not on PATH, as under
      // launchd; EACCES) is "docker unavailable", not "exited 1": a rejected
      // execFile always carries stdout '', which used to read as a clean
      // failure — and status() then called every container absent (night review).
      if (err?.code === 'ENOENT' || err?.code === 'EACCES' || (o.merged && (err?.code === 126 || err?.code === 127))) {
        throw new ProviderError(`docker unavailable: ${o.merged ? String(err?.stdout ?? err).trim().slice(0, 300) : String(err)}`, 'Docker is not available on this host.');
      }
      if (typeof err?.code === 'number' || err?.stdout !== undefined) {
        return {
          code: typeof err.code === 'number' ? err.code : 1,
          stdout: String(err.stdout ?? ''),
          stderr: String(err.stderr ?? err.message ?? ''),
          ...(err?.signal ? { signalled: true } : {}),
        };
      }
      throw new ProviderError(
        `docker unavailable: ${String(err)}`,
        'Docker is not available on this host.',
      );
    }
  }
}

/** A script as `bash -s` reads it for execShell's `secret` mode: one group, its own stdin empty. */
export const stdinScript = (script: string): string => `{\n${script}\n} </dev/null\n`;

/**
 * A setting's value, or its default when it is unset or empty. `X=` in .env
 * is set and empty: taken with ??, the engine was started with `--memory ''`,
 * which Docker refuses, while Settings showed 2g (HB-1401).
 */
const orDefault = (v: string | undefined, fallback: string): string => v?.trim() || fallback;

/** The memory search engine's limit, as asked for now (Settings → Hosts, or .env). */
const embedderMemory = () => orDefault(readSetting('HATCHABOT_EMBEDDER_MEMORY'), '2g');

/**
 * Whether an engine runs on another limit than the one asked for now
 * (HB-1021). Judged as a browser's is (HB-0326): by the limit it was started
 * with, its label (`asked`); an engine from before the label by the limit
 * Docker holds (`held`, bytes), and not at all where Docker holds none (a
 * kernel without memory limits), so no engine is replaced for nothing.
 */
function engineOffLimit(asked: string, held: string): boolean {
  const had = asked && asked !== '<no value>' ? dockerMemoryBytes(asked) : (/^\d+$/.test(held) && Number(held) > 0 ? Number(held) : undefined);
  const want = dockerMemoryBytes(embedderMemory());
  return had !== undefined && want !== undefined && had !== want;
}

/**
 * A `docker --memory` value in bytes, as Docker reads it (go-units'
 * RAMInBytes, Podman's too): a number as Go's ParseFloat reads one (".5",
 * "5.", "1e9"), one space or none, then no unit, b, or k, m, g, t or p in
 * binary units with an optional b or ib ("1g", "512m", "1.5GiB"), in any
 * case, and nothing around it; undefined where Docker refuses it ("1gi",
 * "-1g", " 2g", "2g "). It used to refuse ".5g", "5." and "1e9", which Docker
 * takes: a limit so written was never judged, and an engine or browser on
 * another kept it. And it took " 2g", which Docker refuses: an engine on 2g
 * was judged off that limit, only for its replacement's run to be refused.
 * Go's hexadecimal floats and "inf" are left out: no one writes a memory
 * limit so.
 */
export function dockerMemoryBytes(value: string): number | undefined {
  const m = /^(\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?) ?(b|[kmgtp](?:i?b)?)?$/i.exec(value);
  if (!m) return undefined;
  const bytes = Number(m[1]) * 1024 ** 'bkmgtp'.indexOf((m[2]?.[0] ?? 'b').toLowerCase());
  return Number.isFinite(bytes) ? Math.trunc(bytes) : undefined;
}

/** Every secret a seed carries: token-like values in the config patch and the env. */
export function secretValuesOf(spec: RuntimeSpec): string[] {
  const out = new Set<string>();
  const KEY = /token|secret|password|passphrase|api[_-]?key|key$/i;
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') { if (KEY.test(key) && v.length >= 8) out.add(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, k);
  };
  walk(spec.workspace.configPatch, '');
  walk(spec.env ?? {}, '');
  return [...out];
}

/** The text with every secret value replaced, longest first (a token inside a longer one). */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const v of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(v).join('<redacted>');
  return out;
}

/**
 * The seed's failure, worded from what it wrote: the step named by the trap
 * first, then the last of stderr and stdout — OpenClaw puts many of its
 * errors on stdout, which the stderr-only tail used to drop.
 */
export function seedFailure(res: { stdout: string; stderr: string }, secrets: string[] = []): string {
  res = { stdout: redact(res.stdout, secrets), stderr: redact(res.stderr, secrets) };
  const marks = res.stderr.split('\n').filter((l) => l.startsWith(SEED_STEP_MARK));
  const step = marks.length ? marks[marks.length - 1]!.slice(SEED_STEP_MARK.length).trim() : '';
  const err = res.stderr.split('\n').filter((l) => !l.startsWith(SEED_STEP_MARK)).join('\n').trim().slice(-1500);
  const out = res.stdout.trim().slice(-500);
  const detail = [err, out].filter(Boolean).join('\n--- stdout ---\n');
  return `seed failed${step ? ` at ${JSON.stringify(step)}` : ''}: ${detail || '(no output)'}`;
}


const REACH_PROBE_MS = 2_500;
/** How long a container's inspect answer serves info() (HB-0050): two of every three of the home screen's 8 s polls. */
const INFO_CACHE_MS = 20_000;
const REACH_OK_MS = 15_000;
const REACH_DOWN_MS = 30_000;
const UNREACHABLE_WORDS = "the machine isn't answering (asleep or offline)";
/**
 * What a docker client says when it could not reach or use its daemon, as
 * opposed to an answer of the daemon's: down, a permission error (a user
 * briefly out of the docker group after a reboot), a TLS, context or connect
 * misconfiguration. Docker 29 says "failed to connect to the docker API at …"
 * (HB-1718). `status()` reads it as "unknown", `hostGatewayAddress` as "did
 * not answer".
 */
const DAEMON_UNREACHED = /cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker|permission denied|denied while trying to connect|error during connect|cannot connect|no such host|context .* not found/i;

/** Where a remote docker endpoint is to be reached: ssh://[user@]host[:port] (22) or tcp://host:port. */
export function remoteTarget(dockerHost: string): { host: string; port: number } | undefined {
  const m = /^(ssh|tcp):\/\/(?:[^@/\s]+@)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(dockerHost.trim());
  if (!m) return undefined;
  // tcp:// is TLS only (runnerEndpoint.ts): docker's TLS port when none is named.
  const port = m[3] ? Number(m[3]) : m[1] === 'ssh' ? 22 : 2376;
  return { host: m[2]!.replace(/^\[|\]$/g, ''), port };
}

/** A TCP connect within `timeoutMs`: true when something answered on the port. */
export function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** Where ssh connects for a runner: a host and port, or `through` another machine first. */
export type SshRoute = { host: string; port: number } | 'through';

/**
 * Where ssh itself connects for an ssh:// endpoint, from what `ssh -G` says
 * its config makes of it (HostName, Port, ProxyJump, ProxyCommand) with the
 * name and port docker passes it. Undefined when ssh cannot say (no ssh, an
 * address sshTarget does not take, no answer in 5 s): the address as
 * written is all there is.
 */
export async function sshRoute(endpoint: string, ssh = 'ssh'): Promise<SshRoute | undefined> {
  const t = sshTarget(endpoint);
  if (!t) return undefined;
  let out: string;
  try {
    ({ stdout: out } = await execFileP(ssh, ['-G', ...(t.port ? ['-p', t.port] : []), t.dest], { env: serviceEnvironment(), timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }));
  } catch { return undefined; }
  const said = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^(\S+)\s+(.+)$/.exec(line.trim());
    if (m && !said.has(m[1]!.toLowerCase())) said.set(m[1]!.toLowerCase(), m[2]!.trim());
  }
  const set = (key: string) => { const v = said.get(key); return !!v && v.toLowerCase() !== 'none'; };
  if (set('proxyjump') || set('proxycommand')) return 'through';
  const host = said.get('hostname'), port = Number(said.get('port'));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return { host, port };
}

/**
 * The quick connect test for an ssh:// runner: a TCP connect to where its
 * ssh connects, not to the name as written and port 22. One added through
 * a Host alias in ~/.ssh/config (another HostName or Port) answered Docker,
 * and then every call to it was refused at once as "not answering"
 * (HB-1057). One reached through another machine (ProxyJump, ProxyCommand)
 * is not probed: a connect from here says nothing of it, and its calls wait
 * on docker's own time limits, as before the probe. ssh is asked on every
 * probe (milliseconds; reachable() probes at most every REACH_OK_MS): an
 * alias edited to a new HostName, a machine made again elsewhere, is where
 * docker goes next, and a route kept for the life of the process knocked
 * on the old one, every call refused until a restart. One `ssh -G` that
 * fails (killed at its limit under load, a `Match exec` that failed) knocks
 * where the last answer said, not on the name as written: an alias's name
 * and port 22 failed, and its runner was refused as "not answering" for 30
 * seconds while it was up (HB-1157).
 */
export function sshReachProbe(endpoint: string, ssh = 'ssh'): (host: string, port: number, timeoutMs: number) => Promise<boolean> {
  let last: SshRoute | undefined;
  return async (host, port, timeoutMs) => {
    const route = (await sshRoute(endpoint, ssh)) ?? last;
    last = route;
    if (route === 'through') return true;
    return tcpReachable(route?.host ?? host, route?.port ?? port, timeoutMs);
  };
}

/** `ssh://user@host[:port]` → what ssh wants, or undefined for anything else. */
export function sshTarget(dockerHost: string): { dest: string; port?: string } | undefined {
  // A plain user@host only: nothing that ssh could read as an option
  // (a leading "-", e.g. -oProxyCommand=…), no spaces. A host may have an
  // underscore, as an ssh alias may and as Add takes it (parseSshEndpoint):
  // refused here, its runner ran agents whose consoles never opened (HB-1115).
  // A user or host may start with a "." for the same reason: ssh and Docker
  // take it, and it is no option (HB-1258).
  const m = /^ssh:\/\/([A-Za-z0-9_.][A-Za-z0-9._-]*(?:@[A-Za-z0-9_.][A-Za-z0-9._-]*)?)(?::(\d{1,5}))?\/?$/.exec(dockerHost.trim());
  return m ? { dest: m[1]!, port: m[2] } : undefined;
}

/** A forward of one local port to the runner's loopback — nothing else. */
export function sshTunnelArgs(t: { dest: string; port?: string }, local: number, remote: number): string[] {
  return [
    '-N', '-T',
    '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    ...(t.port ? ['-p', t.port] : []),
    '-L', `127.0.0.1:${local}:127.0.0.1:${remote}`,
    t.dest,
  ];
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(500, () => done(false));
  });
}
