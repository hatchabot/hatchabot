import { gatewayConfigOnVolume, gatewayPaths, GATEWAY_PATH_INSPECT, portableConfig } from './gatewayConfigPath.js';
import { authenticatedHealthShell, GATEWAY_AUTH_REFUSED } from './gatewayHealth.js';
import type { GatewayHealthCredential } from './provider.js';
import { readSetting, serviceEnvironment } from '../config/liveSettings.js';
import { currentShutdown } from '../util/appShutdown.js';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { addAbortSignal, PassThrough, pipeline, type Readable } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { type FileHandle, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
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
  PortableCopyConfig,
  PortableStateInspection,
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
import { DISK_FULL_COPY, EmbedderUntouchedError, isDiskFull, OneShotNotGoneError, ProviderError, SshClientTooOldError, VOLUME_GONE, VolumeGoneError, VolumeUntouchedError, parseByteSize, parseCgroupMemory, parseChannelsLabel, parseEmbedEngineLabel, parsePluginInstallLabel, parsePluginsLabel, type ContainerStats } from './provider.js';
import { redactConsoleIdentities } from '../domain/consoleIdentityShape.js';
import { captureSeedOutput, type SeedMarkers } from './seedCapture.js';
import { SEED_STEP_MARK } from '../domain/seedOutput.js';
import { CONTAINER_GEN } from '../domain/rebuildPolicy.js';
import { isLoopLine } from '../domain/loopLines.js';
import { decodedCommand, envFilePlan } from './envLines.js';
import { logKey, readCallLine, stampKey } from '../domain/modelCallLines.js';
import { dockerMemorySwap, parseCgroupLimit, parseSwapProbe, procCgroupPath, SWAP_PROBE_SCRIPT, type CompressedSwap } from '../domain/swap.js';

/** How much an imported archive may expand to on the volume (default 8 GiB). */
const IMPORT_MAX_BYTES = Math.floor((Number(process.env.HATCHABOT_IMPORT_MAX_GB) || 8) * 2 ** 30);
/** How much of a log line the usage read looks at: what it counts stands in the first few hundred characters, and docker itself keeps a longer line in pieces of this size. */
const MAX_LOG_LINE = 16 * 1024;
import { DockerOpsJails } from './dockerOpsJails.js';
import { HOST_ALIAS } from './doorman.js';
import type { PublishedImage } from './releaseManifest.js';
import { DockerImages, IMAGE_REF_RE, imageToRunOk } from './dockerImages.js';
import { BROWSER_CHROMIUM_ARGV, BROWSER_CLOSE_SOURCE, BROWSER_FENCE_VERSION, BROWSER_LOGINS_RE, BROWSER_LOGINS_ROLE, BROWSER_PROFILE_PREP, BROWSER_PROFILE_UNLOCK, BROWSER_READY_FILE, BROWSER_START_SCRIPT, BROWSER_UID, browserLoginsVolume } from './browserContainer.js';
import { channelFromChild, PANEL_RELAY_SOURCE, type BrowserPanelChannel } from './browserPanelRelay.js';

export { SEED_OPTIONAL_MARK, SEED_STEP_MARK, seedStepLabel } from '../domain/seedOutput.js';

const execFileP = promisify(execFile);
const compressSeed = promisify(gzip);

// Runs in the image. Read and validate the whole compressed input before bash
// can start. Keep the files private, including when Docker remaps the image uid.
const UNPACK_SEED = [
  'const fs = require("node:fs"), path = require("node:path"), base = process.argv[1];',
  'const { script, files } = JSON.parse(require("node:zlib").gunzipSync(fs.readFileSync(0)).toString("utf8"));',
  'for (const [name, contents] of Object.entries(files)) {',
  '  if (path.isAbsolute(name) || name.split("/").includes("..")) throw Error("Invalid workspace file path");',
  '  const file = path.join(base, "workspace", name);',
  '  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });',
  '  fs.writeFileSync(file, contents);',
  '}',
  'fs.writeFileSync(path.join(base, "seed.sh"), script, { mode: 0o600 });',
].join(' ');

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
   * When set, every docker command targets that daemon via `-H`,
   * and host-path bind mounts are skipped (they name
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
import { DockerClient, IO_TIMEOUT_MS, NO_SUCH_CONTAINER, UNREACHABLE_WORDS } from './dockerClient.js';
export { clientUnrunWords } from './dockerClient.js';
import { portableArchiveArgs, portableArchiveProblem, PORTABLE_CONFIG_DIFFERS, PORTABLE_CONFIG_OUTSIDE, PORTABLE_IMAGE_UNANSWERED, PORTABLE_IMAGE_UNKNOWN, PORTABLE_STATE_DIR_ERROR } from './portableConfig.js';
import { STATE_CACHE_EXCLUDES } from './volumeCopy.js';
import { processAlive } from '../domain/processAlive.js';
import { cachedReads, coalescer, underWay } from '../util/queues.js';
export { DEFAULT_PREFIX, LEGACY_PREFIXES };
/** basename() for a model path — the container sees the file under /models. */
const EMBED_MODEL_BASENAME = (p: string): string => p.split('/').pop() ?? p;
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
/** A download from a volume that sends nothing for this long has stalled (#217). */
const STREAM_STALL_MS = Math.min(IO_TIMEOUT_MS, 2 * 60_000);
/** See #importVolume: a copy of the agent's own volume, past every other limit, goes back. */
const OWN_COPY_IMPORT_TIMEOUT_MS = IO_TIMEOUT_MS * 4;
const EXPORT_FAILED = "Couldn't snapshot the agent's state.";
const EXPORT_VOLUME_GONE = "This agent's data isn't on that machine, so nothing was copied.";

/** The one-shot that tars a volume to stdout: read-only, no network, no caches. */
function exportArgs(volume: string, flags: string[], portable?: PortableCopyConfig & { image: string }, measure: boolean | 'inspect' = false, stateRoot?: string): string[] {
  const run = ['run', '--rm', ...flags, '--network', 'none', '-v', `${volume}:/vol:ro`];
  if (!portable) return [...run, 'alpine', 'tar', 'cz', ...STATE_CACHE_EXCLUDES, '-C', '/vol', '.'];
  return [...run, '--pull=never', '--tmpfs', '/tmp', '--user', '0:0', '--entrypoint', 'node', portable.image,
    ...portableArchiveArgs('/vol', portable, measure, stateRoot)];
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
 * The states of a container that is not Hatchabot's that can still write into
 * a volume it mounts (`othersOnVolume`, HB-1743): `created` too, as `docker
 * cp` writes into a made one's mounts, which Hatchabot's own one-shots never
 * use.
 */
const CAN_WRITE = new Set(['created', 'running', 'paused', 'restarting']);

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
interface VolumeLock { shared: number; restores: number; held: boolean; wake: Array<() => void>; forgotten: number }
const VOLUME_LOCKS = new Map<string, VolumeLock>();
function volumeLock(key: string): VolumeLock {
  let l = VOLUME_LOCKS.get(key);
  if (!l) VOLUME_LOCKS.set(key, (l = { shared: 0, restores: 0, held: false, wake: [], forgotten: 0 }));
  return l;
}
/**
 * A hold on a volume's lock (shareVolume, holdVolume): `letGo` once its
 * operation ends, and `current` while what this process knows of the volume
 * has not been forgotten since the hold was taken (#forgetVolume counts each
 * forget on the lock it keeps). A look for writers keeps what it found only
 * while its hold is current: one that began before the volume was removed, or
 * its agent archived, and answered after, left its entry for good (HB-1745).
 */
interface VolumeHold { letGo: () => void; current: () => boolean }
function volumeHold(key: string, l: VolumeLock, release: () => void): VolumeHold {
  const forgotten = l.forgotten;
  let done = false;
  return {
    letGo: () => { if (done) return; done = true; release(); },
    current: () => VOLUME_LOCKS.get(key) === l && l.forgotten === forgotten,
  };
}
/** Wakes whoever waits; the entry goes once nobody holds or waits for it. */
function letGoOf(key: string, l: VolumeLock): void {
  for (const w of l.wake.splice(0)) w();
  if (!l.shared && !l.restores && VOLUME_LOCKS.get(key) === l) VOLUME_LOCKS.delete(key);
}
/** The volume shared, for an everyday write; undefined while a restore waits for it or holds it. */
function shareVolume(key: string): VolumeHold | undefined {
  if (VOLUME_LOCKS.get(key)?.restores) return undefined;
  const l = volumeLock(key);
  l.shared++;
  return volumeHold(key, l, () => { l.shared--; letGoOf(key, l); });
}
/** The volume to itself, for a restore: once the everyday writes holding it, and any restore before it, are done. */
async function holdVolume(key: string): Promise<VolumeHold> {
  const l = volumeLock(key);
  l.restores++;
  // Taken from here, its wait too: a forget while it waits is one since it began.
  const hold = volumeHold(key, l, () => { l.held = false; l.restores--; letGoOf(key, l); });
  while (l.shared || l.held) await new Promise<void>((r) => l.wake.push(r));
  l.held = true;
  return hold;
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
 * An adopted workspace's archive (stdin) extracted into `dir`, its owner the
 * archive's refused (importWorkspace adds the one the runtime needs). Then
 * each regular file the archive made that has more than one name gets a copy
 * of its own, renamed over it (HB-2062): a tar that keeps hard links (a
 * Mac's bsdtar, or GNU tar without --hard-dereference) stores AGENTS.md and
 * CLAUDE.md, two names of one file, as a file and a link the extract makes
 * again, and every read of a core file refuses a hard link. Only the
 * archive's own names, inside `dir`, reached through no link; a file the
 * agent linked there itself is left as it is. Busybox's sh, tar, stat, cp,
 * mv and realpath, as alpine has them; one it lacks leaves the links, never
 * fails the copy.
 */
export function workspaceExtractScript(dir: string): string {
  const d = JSON.stringify(dir);
  return `mkdir -p ${d} && N="\${TMPDIR:-/tmp}/hb-import-names.$$" && tar xvz --no-same-owner -C ${d} > "$N" && ` +
    `{ R=$(realpath ${d} 2>/dev/null) || R=; while [ -n "$R" ] && IFS= read -r n; do ` +
    `case "$n" in ''|/*|..|../*|*/..|*/../*) continue;; esac; F="$R/$n"; T="$F.hb-own-$$"; ` +
    `[ -f "$F" ] && [ ! -L "$F" ] && [ "$(realpath "$F" 2>/dev/null)" = "$F" ] && [ "$(stat -c %h "$F" 2>/dev/null)" -gt 1 ] 2>/dev/null ` +
    `&& [ ! -e "$T" ] && [ ! -L "$T" ] || continue; ` +
    `cp -p "$F" "$T" && mv -f "$T" "$F" || { rm -f "$T"; rm -f "$N"; exit 1; }; ` +
    `done < "$N"; rm -f "$N"; }`;
}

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

export class LocalDockerProvider implements RuntimeProvider {
  readonly key: string;
  readonly image: string;
  readonly prefix: string;
  readonly docker: string;
  /** True when pointed at a remote daemon (opts.host set). */
  readonly remote: boolean;
  readonly #runnerEndpoint?: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #pinContext?: PinAsk;
  readonly #client: DockerClient;
  readonly #fetch: typeof fetch;
  readonly #swapProbe?: () => Promise<string | undefined>;
  readonly #hostRoot: string;
  readonly #images: DockerImages;
  readonly #opsJails: DockerOpsJails;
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
    this.#swapProbe = opts.swapProbe;
    this.#hostRoot = opts.hostRoot ?? '';
    this.image = opts.image ?? 'hatchabot-runtime:latest';
    this.prefix = opts.prefix ?? DEFAULT_PREFIX;
    this.docker = opts.docker ?? 'docker';
    this.remote = !!opts.host;
    this.#runnerEndpoint = opts.host;
    this.#client = new DockerClient(this.docker, opts.host, this.#platform, () => this.reachable());
    this.#images = new DockerImages(this.#client, this.image, {
      publishedImage: opts.publishedImage?.bind(this),
      containerName: ref => this.containerName(ref),
      runInventory: args => this.#runOneShot(args, { readOnly: true, timeoutMs: IO_TIMEOUT_MS }),
      beginCopy: () => {
        const one = this.#oneShot('cp');
        return { ...one, done: COPYING.enter(one.name) };
      },
    });
    this.#opsJails = new DockerOpsJails(this.#client, this.prefix, this.image, {
      agentContainer: opts => opts.runtimeRef ? this.containerName(opts.runtimeRef) : this.#namesFor(opts).container,
      hostAliasTarget: () => this.hostAliasTarget(),
      withEnvFile: (env, run) => this.#withEnvFile(env, run),
    });
    this.#target = opts.host ? remoteTarget(opts.host) : undefined;
    this.#reachProbe = opts.reachProbe ?? (opts.host && sshTarget(opts.host) ? sshReachProbe(opts.host, opts.ssh) : tcpReachable);
    this.key = this.remote ? 'remote-docker' : 'local-docker';
  }

  // Its capabilities (provider.ts, HB-1629): every one, its own methods; a
  // runner's only when it drives another machine.
  get files(): VolumeFiles { return this; }
  get oneShots(): OneShots { return this; }
  get opsJails(): OpsJails { return this.#opsJails; }
  get hostAddresses(): HostAddresses { return this; }
  get containers(): AgentContainers { return this; }
  get images(): ImageBuilds { return this.#images; }
  get resources(): ContainerResources { return this; }
  get embedding(): EmbedderHost { return this; }
  get agentBrowsers(): AgentBrowsers { return this; }
  get runner(): RunnerMachine | undefined { return this.remote ? this : undefined; }

  /**
   * A remote machine that is asleep or offline (a laptop runner) used to hold
   * every call to it for ssh's connect timeout — a minute or two — so pages
   * like Resources hung (Chris, 2026-10-05). Before any docker call to another
   * machine, a quick TCP connect to its ssh/tcp port says whether it is there:
   * remembered REACH_OK_MS when it is, REACH_DOWN_MS when it is not (calls
   * then fail at once, shaped like a timeout so nothing reads "gone").
   * One probe at a time; this machine is never probed.
   */
  #reach: { at: number; ok: boolean; untested?: boolean } | undefined;
  /** The probe under way, which every ask meanwhile shares (key ''). */
  readonly #reachPending = coalescer<boolean>();
  readonly #reachProbe: (host: string, port: number, timeoutMs: number) => Promise<boolean | undefined>;
  readonly #target: { host: string; port: number } | undefined;
  async reachable(opts: { fresh?: boolean } = {}): Promise<boolean> {
    if (!this.#target) return true;
    if (opts.fresh) this.#reach = undefined;
    const now = Date.now(), r = this.#reach;
    if (r && now - r.at < (r.ok ? REACH_OK_MS : REACH_DOWN_MS)) return r.ok;
    const t = this.#target;
    return this.#reachPending.run('', () => this.#reachProbe(t.host, t.port, REACH_PROBE_MS).catch(() => false)
      .then((said) => { const ok = said !== false; this.#reach = { at: Date.now(), ok, untested: said === undefined }; return ok; }));
  }
  async takesConnections(): Promise<boolean | undefined> {
    const ok = await this.reachable({ fresh: true });
    return !this.#target || this.#reach?.untested ? undefined : ok;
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
    const user = t ? /^ssh:\/\/([^@/\s]+)@/i.exec((this.#client.connection[1] ?? '').trim())?.[1] : undefined;
    return `${this.prefix}|${t ? `${user ? `${user}@` : ''}${t.host}:${t.port}` : 'local'}|${volume}`;
  }
  /**
   * What this process knows of a volume's writers, forgotten: its volume
   * removed (destroy), or its agent archived. Each map only ever saves a look:
   * forgotten, the next write there looks once. Its lock goes only when
   * nobody holds it (seventh review); held, it counts the forget, so a look
   * its holders began before keeps nothing (VolumeHold, HB-1745).
   */
  #forgetVolume(volume: string): void {
    const k = this.#volumeKey(volume);
    GIVEN_UP.delete(k);
    LOOKED.delete(k);
    UNLISTED.delete(k);
    const l = VOLUME_LOCKS.get(k);
    if (l && !l.shared && !l.restores) VOLUME_LOCKS.delete(k);
    else if (l) l.forgotten++;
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
   * A one-shot run through the shared Docker client, with all its bookkeeping in one place. A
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
      const res = await this.#client.run(args(one.flags), o.timeoutMs);
      if (res.unreachable) return res;
      // Given up only when its removal did not show it gone.
      if (res.timedOut || res.incomplete) { if (!(await this.#reapOneShot(one.name))) this.#gaveUpOn(writes); }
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
    const hold = shareVolume(this.#volumeKey(volume));
    if (!hold) return refused(RESTORE_RUNNING);
    try {
      const busy = await this.#clearVolumeWriters(volume, hold, owner);
      return busy ? refused(busy) : await run();
    } finally { hold.letGo(); }
  }

  /** What `container inspect` says of a one-shot: there or not (undefined: Docker did not say), its status, and whether it never started. */
  async #inspectOneShot(name: string): Promise<OneShotSeen> {
    const res = await this.#client.run(['container', 'inspect', '--format', '{{.State.Status}}|{{.State.StartedAt}}', name], 30_000);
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
        const rm = await this.#client.run(['rm', '-f', name], 30_000);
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
   *
   * `hold`: the caller's on the volume's lock. What the look found (LOOKED,
   * UNLISTED) is kept only while it is current (VolumeHold, HB-1745).
   */
  async #clearVolumeWriters(volume: string, hold: VolumeHold, ordinary: false | VolumeOwner = false, checkDaemon?: () => Promise<void>): Promise<string | undefined> {
    const key = this.#volumeKey(volume);
    const looked = (n: number) => { if (hold.current()) LOOKED.set(key, n); };
    const unlisted = (n: number) => { if (hold.current()) UNLISTED.set(key, { at: Date.now(), givenUp: n }); };
    const givenUp = GIVEN_UP.get(key) ?? 0;
    const awaitingWriter = givenUp > (LOOKED.get(key) ?? 0);
    if (ordinary && LOOKED.get(key) === givenUp) return undefined;
    // Its listing failed lately: not asked again yet, but never off for good,
    // and asked at once when a write there was given up since.
    const lately = UNLISTED.get(key);
    if (ordinary && !awaitingWriter && lately && lately.givenUp === givenUp && Date.now() - lately.at < this.#listRetryMs) return undefined;
    // Asked again a little later, with a fresh look at whether a runner
    // answers, as #settleOneShot does: one dropped answer must not refuse a
    // rollback that could go ahead. An everyday write asks once. After a lost
    // writer it needs a successful check before it can proceed.
    let res: { code: number; stdout: string; stderr: string } = { code: 1, stdout: '', stderr: '' };
    for (let i = 0; i < (ordinary ? 1 : REAP_TRIES); i++) {
      if (i) {
        await new Promise((r) => setTimeout(r, this.#reapRetryMs));
        this.#reach = undefined;
      }
      const format = checkDaemon ? ['--no-trunc', '--format', '{{.ID}}|{{.State}}'] : ['--format', '{{.Names}}|{{.State}}'];
      res = await this.#client.run(['ps', '-a', '--filter', `volume=${volume}`, '--filter', `label=${ONESHOT_LABEL}=${this.prefix}`, ...format], 15_000)
        .catch((err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }));
      if (res.code === 0) break;
    }
    if (res.code !== 0) {
      const why = `its containers could not be listed (${redactConsoleIdentities(res.stderr).trim().slice(0, 160) || 'no answer'})`;
      if (!ordinary) return why;
      if (awaitingWriter) return UNSURE_WRITER;
      // An everyday write goes ahead, as before the look was added: a listing
      // that failed says nothing of a writer. Said on the agent, and asked
      // again only after a while (LIST_RETRY_MS): every write waited on it.
      // Said once until a listing works again, not at each try.
      const first = !UNLISTED.has(key);
      unlisted(givenUp);
      if (first) this.#volumeEvent('volume.writers_unlisted', { ...ordinary, volume, error: why });
      return undefined;
    }
    // Whether the last look failed: said once until a look works again.
    const saidUnlisted = UNLISTED.delete(key);
    const listed = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [name = '', state = ''] = l.split('|');
      return { name, state };
    }).filter((c) => c.name);
    if (checkDaemon) {
      await checkDaemon(); // Validate the daemon that returned the listing before removing any of its writers.
      if (listed.some(c => !/^[a-f0-9]{64}$/.test(c.name))) return UNSURE_WRITER;
    }
    // A lost client's start may still reach a created container. Remove it before releasing the volume.
    const finished = (state: string) => NOT_WRITING.has(state) && !((!ordinary || awaitingWriter) && state === 'created');
    const done = listed.filter((c) => finished(c.state)).map((c) => c.name);
    if (done.length && !ordinary && !checkDaemon) void this.#client.run(['rm', '-f', ...done], 30_000).catch(() => {});
    // Being removed, it has finished already.
    const live = listed.filter((c) => !finished(c.state) && !(ordinary && (c.state === 'removing' || IN_FLIGHT.has(c.name))));
    if (!live.length) { looked(givenUp); return undefined; }
    // How each mounts this volume: "true" writes, "false" is read-only.
    const rw = new Map<string, string>();
    const mounts: { code: number; stdout: string; stderr: string; timedOut?: boolean } = await this.#client.run(['container', 'inspect', '--format', `${checkDaemon ? '{{.Id}}' : '{{.Name}}'}|{{range .Mounts}}{{if eq .Name ${JSON.stringify(volume)}}}{{.RW}}{{end}}{{end}}`, ...live.map((c) => c.name)], 15_000)
      .catch((err: unknown) => ({ code: 1, stdout: '', stderr: String(err) }));
    for (const l of mounts.stdout.split('\n')) {
      const [n = '', mode = ''] = l.trim().split('|');
      if (n) rw.set(n.replace(/^\//, ''), mode);
    }
    if (awaitingWriter && mounts.code !== 0) {
      if (ordinary) return UNSURE_WRITER;
      return `Docker listed ${live.map(c => c.name).join(', ')} but could not confirm which containers have write access`;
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
    if (checkDaemon) {
      await checkDaemon();
      if (here.some(c => !known(c))) return UNSURE_WRITER;
      // The listing and mount inspection used full IDs. Never remove a reused name or retry removal on a different engine.
      if (writers.length) {
        const removed = await this.#client.run(['rm', '-f', ...writers.map(c => c.name)], 30_000);
        if (removed.code !== 0) return UNSURE_WRITER;
      }
      looked(givenUp);
      return undefined;
    }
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
        unlisted(givenUp);
        if (!saidUnlisted && ordinary) this.#volumeEvent('volume.writers_unlisted', { ...ordinary, volume, error: `how ${unsure.map((c) => c.name).join(', ')} mount its files could not be read (${redactConsoleIdentities(mounts.stderr).trim().slice(0, 160) || (mounts.timedOut ? 'no answer in time' : 'no answer')})` });
        return undefined;
      }
      return UNSURE_WRITER;
    }
    looked(givenUp);
    return undefined;
  }

  /**
   * See #clearVolumeWriters: for a restore, before it copies or replaces the
   * volume. With the volume to itself (VOLUME_LOCKS): this process's everyday
   * writes are waited for, not cut off.
   */
  async stopVolumeWriters(runtimeRef: string, checkDaemon?: () => Promise<void>): Promise<string | undefined> {
    if (!(await this.reachable())) return "its machine isn't answering";
    const { volume } = this.#names(runtimeRef);
    const hold = await holdVolume(this.#volumeKey(volume));
    try { return await this.#clearVolumeWriters(volume, hold, false, checkDaemon); } finally { hold.letGo(); }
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
      const res = await this.#client.run(['ps', '-aq', '--filter', label, ...(opts.created === false ? [] : ['--filter', 'status=created']), '--filter', 'status=exited', '--filter', 'status=dead']);
      if (res.code === 0) ids.push(...res.stdout.split(/\s+/).filter(Boolean));
      else if (opts.orThrow) throw new Error(`docker ps failed: ${res.stderr.trim().slice(0, 200)}`);
    } else {
      const made = await this.#client.run(['ps', '-a', '--filter', label, '--filter', 'status=created', '--filter', 'status=exited', '--filter', 'status=dead',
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
      const rm = await this.#client.run(['rm', '-f', ...ids]);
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
      this.#client.run(['info', '--format', '{{.SystemTime}}']),
      this.#client.run(['container', 'inspect', '--format', '{{.Id}}|{{.Created}}|{{.State.Status}}|{{.State.FinishedAt}}', ...ids]),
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
    // A verified container is addressed by Docker ID. Its volume keeps the agent's name.
    const [name, id] = runtimeRef.split('#');
    const names = dockerNames(name!, this.prefix);
    if (id === undefined) return names;
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid container identity.');
    return { ...names, container: id };
  }

  volumeName(runtimeRef: string): string {
    return this.#names(runtimeRef).volume;
  }

  containerName(runtimeRef: string): string {
    return this.#names(runtimeRef).container;
  }

  async provision(spec: ProvisionSpec): Promise<{ runtimeRef: string; instanceRef?: string }> {
    // Rebuild/retry path: reuse the existing names wholesale (container AND
    // volume) so the agent's memory survives and the stored ref stays valid —
    // including for legacy agents named under the old scheme.
    const { volume, container, runtimeRef } = spec.previousRef
      ? { ...this.#names(spec.previousRef), runtimeRef: spec.previousRef }
      : this.#namesFor(spec);

    // The image's name first: the seed below runs in it, so a pre-rename
    // daemon's alias has to exist before that, not only for the container (HB-0065).
    const image = spec.image ?? this.image;
    if (!imageToRunOk(image)) throw new ProviderError(`bad image ref ${image}`, 'That image name is not valid.');
    await this.#images.ensureRuntimeTag(image);
    const cpuLimit = spec.cpuLimit === undefined ? await this.agentCpuLimit(spec.agentId, runtimeRef) : spec.cpuLimit;

    // `docker volume create` is idempotent by name — a retry reuses the volume.
    await this.#client.must(['volume', 'create', volume], 'Could not create the agent volume.');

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

    // Seeding may have pulled the selected image onto this daemon for the first time.
    const label = await this.#client.must(['image', 'inspect', '--format', '{{ index .Config.Labels "org.hatchabot.caps-free" }}', image],
      'Could not read the capabilities label on the agent image.');
    const capsFree = label.stdout.trim() === '1';

    // Replace any existing container so a re-provision picks up new env/mounts.
    // Safe because all durable state lives on the volume. A browser that keeps
    // logins is closed first, in the network it shares with this container.
    const predecessor = spec.predecessorRef === undefined ? container : spec.predecessorRef && this.#names(spec.predecessorRef).container;
    if (predecessor) {
      await this.#closeKeptBrowser(container, predecessor);
      await this.#client.run(['rm', '-f', predecessor]);
    }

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
      '--cap-drop', 'ALL',
      // Older ping binaries carry cap_net_raw=ep and cannot exec outside that bounding set.
      ...(capsFree ? [] : ['--cap-add', 'NET_RAW']),
      '--user', 'node', '--security-opt', 'no-new-privileges',
      // One misbehaving agent must not fill the disk or the box. Overridable
      // for hosts that want to run bigger agents.
      '--log-opt', 'max-size=10m',
      '--log-opt', 'max-file=3',
      // Which way of making containers this one came from, so a release that
      // changes it can tell which agents still need a rebuild (rebuildPolicy.ts).
      '--label', `hatchabot.gen=${CONTAINER_GEN}`,
      ...(spec.buildRevision ? ['--label', `hatchabot.build-revision=${spec.buildRevision}`] : []),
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
      ...(spec.isolated ? ['--network', this.#opsJails.networkName(spec.agentId)] : await this.#agentNetworkArgs()),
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
      ...(cpuLimit === null ? [] : ['--cpus', String(cpuLimit)]),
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
    // A value with a line break rides in it encoded, and the command decodes
    // it in the container first (HB-1729, envLines.ts).
    const create = () => this.#withEnvFile(spec.env, (flag, command) => this.#client.must([...args, ...flag, image, ...command(['openclaw', 'gateway'])], 'The agent runtime could not be created.'),
      { runtimeRef, agentId: spec.agentId });
    let created: ExecResult;
    try { created = await create(); }
    catch (err) {
      // The agents network, made once by this process, can be gone since: a
      // `docker network prune` after the last container on it was deleted.
      // Known made, it was never looked for again, and every create failed
      // until a restart (HB-1029). Made again, and the create tried once more.
      if (spec.isolated || !(await this.#agentNetworkGone(err))) throw err;
      if (predecessor) await this.#client.run(['rm', '-f', predecessor]);
      created = await create();
    }
    this.#infoCache.forget(container);
    this.#listing.forget('');

    const id = created.stdout.trim();
    return { runtimeRef, ...(spec.buildRevision && /^[a-f0-9]{64}$/.test(id) ? { instanceRef: runtimeRef + '#' + id } : {}) };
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
    // Both local and remote one-shots receive the entire seed over stdin.
    // The unpacker writes only inside the one-shot's tmpfs. A service kill
    // before or during delivery cannot strand a credential-bearing host file.
    const base = '/seed';
    const { script, optionalWarnings, failureSteps = [] } = spec.renderSeedScript(spec.workspace, base);
    const payload = await compressSeed(JSON.stringify({ script, files: spec.workspace.files }));
    const warnings = new Set<string>();
    let failedStep = '';
    await spec.checkSeedDaemon?.();
    const res = await this.#runStdin(flags => [
      'run', '--rm', '-i', ...flags, '--network', 'none', '--tmpfs', base + ':mode=1777',
      '-v', `${volume}:/home/node`, spec.image ?? this.image,
      'bash', '-c', 'node -e "$1" "$2" && exec bash "$2/seed.sh" </dev/null', 'seed', UNPACK_SEED, base,
    ], payload, volume, {
      warning(index) {
        const name = optionalWarnings[index];
        if (name !== undefined) warnings.add(name);
      },
      failed(label) {
        if (failureSteps.includes(label)) failedStep = label;
      },
    });
    await spec.checkSeedDaemon?.();
    if (res.incomplete) throw new ProviderError('seed failed: Docker output was incomplete.', 'Setting up the agent workspace failed.');
    for (const name of warnings) spec.onSetupWarning?.(name);
    if (res.code !== 0) {
      // The failure text is recorded as an event every member of the agent
      // can read: whatever the CLI echoed of a rejected value is redacted.
      const detail = spec.omitSeedOutput ? { stdout: '', stderr: '' } : res;
      throw new ProviderError(seedFailure(detail, secretValuesOf(spec), failedStep), 'Setting up the agent workspace failed.');
    }
  }

  async start(runtimeRef: string): Promise<void> {
    const { container } = this.#names(runtimeRef);
    try {
      await this.#onSomeNetwork(container);
      const res = await this.#client.run(['start', container]);
      if (res.code === 0) return;
      if (!(await this.#rejoinAgentNetwork(container, res.stderr))) {
        throw new ProviderError(`docker start failed: ${res.stderr.slice(-2000)}`, 'The agent could not start. Try again?');
      }
      await this.#client.must(['start', container], 'The agent could not start. Try again?');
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
    const on = await this.#client.run(['container', 'inspect', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.NetworkID}} {{end}}', container]);
    if (on.code !== 0) return false;
    const held = on.stdout.trim().split(/\s+/).map((x) => x.split('=')).find(([k]) => k === name)?.[1];
    if (held === undefined || !(said.includes(`network ${name} `) || (held.length >= 12 && said.includes(held)))) return false;
    const made = this.#networkReady || this.#networkRemake.has('')
      ? await this.#agentNetworkGone(said)
      : await this.#agentNetworkArgs().then((a) => a.length > 0, () => false);
    if (!made) return false;
    if ((await this.#client.run(['network', 'disconnect', '--force', name, container])).code !== 0) return false;
    const back = await this.#client.run(['network', 'connect', name, container]);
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
    const on = await this.#client.run(['container', 'inspect', '--format', '{{len .NetworkSettings.Networks}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "hatchabot.console-port"}}', container]);
    if (on.code !== 0) return;
    const [count, madeOn = '', consolePort = ''] = on.stdout.trim().split('|');
    if (count !== '0') return;
    const jailOf = `${this.prefix}-ops-`;
    const jail = madeOn.startsWith(jailOf) && /^[A-Za-z0-9]{1,12}$/.test(madeOn.slice(jailOf.length));
    if (jail || /^\d+$/.test(consolePort)) {
      const internal = jail ? await this.#client.run(['network', 'inspect', '--format', '{{.Internal}}', madeOn]) : undefined;
      const back = internal?.code === 0 && internal.stdout.trim() === 'true' ? await this.#client.run(['network', 'connect', madeOn, container]) : undefined;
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
    const connect = () => this.#client.run(['network', 'connect', name, container]);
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
    const name = this.#names(runtimeRef.split('#')[0]!).container;
    // Its console's tunnel goes with its gateway (Stop, archive, sleep): one is opened again on use (HB-1030 review).
    this.#closeTunnels((t) => t.container === name);
    // Its browser first, while the agent's network (where its port is) is still there.
    await this.#closeKeptBrowser(name, container);
    try { await this.#client.must(['stop', '-t', '10', container], 'The agent could not be stopped.'); }
    finally { this.#infoCache.forget(name); this.#infoCache.forget(container); this.#listing.forget(''); }
  }

  async destroy(runtimeRef: string, opts?: { purge?: boolean }): Promise<void> {
    const { container, volume } = this.#names(runtimeRef);
    this.#infoCache.forget(container);
    this.#listing.forget('');
    // Its console's tunnel goes with it: the ssh held an authenticated
    // connection and a local port until the process ended (HB-1030).
    this.#closeTunnels((t) => t.container === container);
    // The client turns every non-zero exit (including an unreachable daemon) into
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
    check(await this.#client.run(['rm', '-f', container]), 'rm');
    if (opts?.purge) {
      await this.#removeVolumeOneShots(volume, container);
      check(await this.#client.run(['volume', 'rm', '-f', volume]), 'volume rm');
      this.#forgetVolume(volume);
      // Its browser and the logins it kept go with it (deleted, moved away):
      // the sweep would, a minute later; a delete should not leave sign-ins behind.
      // Each is tried, and what is left fails the purge: a delete said it was
      // done with the browser and its sign-ins still there (HB-1078). Tried
      // again, the rest is already gone.
      const left: string[] = [];
      const browser = await this.#client.run(['rm', '-f', this.#browserName(container)]);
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
    const users = await this.#client.run(['ps', '-aq', '--filter', `volume=${volume}`]);
    const ids = users.code === 0 ? users.stdout.split(/\s+/).filter(Boolean) : [];
    if (!ids.length) return;
    const ins = await this.#client.run(['inspect', '--format', `{{.Id}}|{{.Name}}|{{ index .Config.Labels "${ONESHOT_LABEL}" }}|{{.HostConfig.AutoRemove}}|{{.State.Status}}`, ...ids]);
    const doomed: string[] = [];
    for (const line of ins.stdout.split('\n')) {
      const [id, name, rawLabel, autoRemove, state] = line.trim().split('|');
      const label = rawLabel === '<no value>' ? '' : rawLabel;
      if (!id || name?.replace(/^\//, '') === container) continue;
      const labelled = label === this.prefix;
      const oldUnnamed = !label && autoRemove === 'true' && (state === 'created' || state === 'exited');
      if (labelled || oldUnnamed) doomed.push(id);
    }
    if (doomed.length) await this.#client.run(['rm', '-f', ...doomed]);
  }

  async status(runtimeRef: string, identify = false, credential?: GatewayHealthCredential): Promise<RuntimeStatus> {
    const { container } = this.#names(runtimeRef);
    // State, the container's addresses, and the host port its gateway is
    // published on (empty when nothing is published).
    const res = await this.#client.run(['inspect', '-f', `{{.State.Status}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}|{{with index .NetworkSettings.Ports "${GATEWAY_PORT}/tcp"}}{{(index . 0).HostPort}}{{end}}|{{ index .Config.Labels "hatchabot.console-port" }}|{{with index .Config.Labels "hatchabot.build-revision"}}{{.}}{{end}}|${identify ? '{{.Id}}' : ''}`, container]);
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
    const [addrs = '', publishedSelf = '', viaDoorman = '', buildRevision, id] = res.stdout.trim().split('|');
    const instanceRef = id && /^[a-f0-9]{64}$/.test(id) ? runtimeRef.split('#')[0] + '#' + id : undefined;
    const identity = { ...(instanceRef ? { instanceRef } : {}), ...(buildRevision ? { buildRevision } : {}) };
    const published = publishedSelf.trim() || viaDoorman.trim();
    const [state = '', ip] = addrs.trim().split(/\s+/);
    // Not paused: a paused process is frozen, not stopped — `docker stop`
    // refuses it, and unpaused it polls its bot again. Called stopped, an
    // archive gave that bot back to the pool (audit #084). It falls to the
    // error below, which nothing takes for stopped.
    if (state === 'exited' || state === 'created') {
      return { phase: 'stopped', ...identity };
    }
    if (state === 'running') {
      if (credential) {
        if (!instanceRef || instanceRef !== credential.instanceRef) return { phase: 'running', healthy: false, ...identity };
        const answer = await this.execShell(instanceRef, authenticatedHealthShell(credential), { secret: true, imageShell: true, timeoutMs: 12000 }).catch(() => undefined);
        if (!answer || answer.signalled || answer.timedOut || answer.unreachable || answer.incomplete || ![0, GATEWAY_AUTH_REFUSED].includes(answer.code)) return { phase: 'unknown' };
        const healthy = answer.code === 0;
        return { phase: 'running', healthy, ...(healthy ? { gatewayAuthenticated: true } : {}), ...identity };
      }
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
          return { phase: 'running', healthy: r.ok, ...identity };
        } catch { /* unreachable from here: ask the CLI */ }
      }
      const health = await this.exec(instanceRef ?? runtimeRef, ['health']);
      return { phase: 'running', healthy: health.code === 0, ...identity };
    }
    if (state === 'restarting') return { phase: 'starting', ...identity };
    return { phase: 'error', message: `container state: ${state}`, ...identity };
  }

  async volumesThere(runtimeRefs: string[]): Promise<Set<string>> {
    const res = await this.#client.run(['volume', 'ls', '--format', '{{.Name}}']);
    // An error on stderr is no listing, whatever the exit code: an empty one
    // read as "none of them here" would hold every agent (HB-1733).
    if (res.code !== 0 || res.timedOut || DAEMON_UNREACHED.test(res.stderr)) {
      throw new ProviderError(`volume ls failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its volumes.");
    }
    const there = new Set(res.stdout.split('\n').map((v) => v.trim()).filter(Boolean));
    return new Set(runtimeRefs.filter((ref) => there.has(this.#names(ref).volume)));
  }

  async othersOnVolume(runtimeRef: string): Promise<string[]> {
    const { volume, container } = this.#names(runtimeRef);
    const unanswered = (what: string, r: { stderr: string }) => new ProviderError(`${what} failed: ${r.stderr.slice(0, 300)}`, "Couldn't ask Docker which containers have its volume.");
    // Only one that can still write: running, paused, restarting, or made and
    // not started (`docker create`, then `docker cp` into it); Docker or's the
    // status filters. An exited or dead one has ended, its copy finished or
    // not: listed, the hold stayed for good, and the move its words give did
    // not let it go (S14 review 1 #2).
    const res = await this.#client.run(['ps', '-a', '--filter', `volume=${volume}`, ...[...CAN_WRITE].flatMap((s) => ['--filter', `status=${s}`]), '--format', `{{.Names}}|{{.Label "${ONESHOT_LABEL}"}}`]);
    // No listing is no answer: read as "none there", a copy under way let the hold go (HB-1743).
    if (res.code !== 0 || res.timedOut || DAEMON_UNREACHED.test(res.stderr)) throw unanswered('ps', res);
    const listed = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).flatMap((line) => {
      const [name = '', label = ''] = line.split('|');
      return !name || name === container || label === this.prefix ? [] : [name];
    });
    if (!listed.length) return [];
    // And only one that mounts it read-write: a backup container of the
    // owner's own that reads the agents' volumes held them all for good.
    const mounts = await this.#client.run(['container', 'inspect', '--format', `{{.Name}}|{{range .Mounts}}{{if eq .Name ${JSON.stringify(volume)}}}{{.RW}}{{end}}{{end}}`, ...listed]);
    if (mounts.timedOut || DAEMON_UNREACHED.test(mounts.stderr)) throw unanswered('inspect', mounts);
    const rw = new Map<string, string>();
    for (const l of mounts.stdout.split('\n')) {
      const [n = '', mode = ''] = l.trim().split('|');
      if (n) rw.set(n.replace(/^\//, ''), mode);
    }
    // Gone since it was listed, by Docker's word, by name: it writes no more.
    const gone = new Set([...mounts.stderr.matchAll(/no such (?:container|object):\s*(\S+)/gi)].map((m) => m[1]!.replace(/^\//, '')));
    // One not answered for otherwise is taken as one that writes: kept, never let go on a guess.
    return listed.filter((n) => !gone.has(n) && (rw.get(n) ?? 'true').includes('true'));
  }

  /** The context the start pinned (or DOCKER_CONTEXT's), as a hold names it; none for a runner, or with DOCKER_HOST set (HB-1739). */
  dockerContext(): string | undefined {
    if (this.remote || this.#env.DOCKER_HOST?.trim()) return undefined;
    return this.#env.DOCKER_CONTEXT?.trim() || undefined;
  }

  async exec(runtimeRef: string, openclawArgv: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const { container } = this.#names(runtimeRef);
    return this.#client.run(['exec', container, 'openclaw', ...openclawArgv], opts?.timeoutMs);
  }

  async execShell(runtimeRef: string, script: string, opts?: { timeoutMs?: number; secret?: boolean; imageShell?: boolean }): Promise<ExecResult> {
    const { container } = this.#names(runtimeRef);
    if (opts?.secret) {
      // Over stdin, not argv: `docker exec … bash -c '<script>'` showed a
      // refresh token or deploy key to anyone running ps, both here and in
      // the container (2026-09-30). One brace group, so bash has read the
      // whole script before anything runs, and nothing in it can read the
      // rest of the script as its own input.
      const shell = opts.imageShell ? ['/bin/bash', '-p', '-s'] : ['bash', '-s'];
      return this.#client.run(['exec', '-i', container, ...shell], opts.timeoutMs, undefined, { input: stdinScript(script) });
    }
    return this.#client.run(['exec', container, 'bash', '-c', script], opts?.timeoutMs);
  }

  async #gatewayConfig(runtimeRef: string) {
    const { volume } = this.#names(runtimeRef);
    const output = await this.#gatewayInspect(runtimeRef);
    return output === undefined ? undefined : gatewayConfigOnVolume(output, volume);
  }

  async #gatewayInspect(runtimeRef: string) {
    const { container } = this.#names(runtimeRef);
    const result = await this.#client.run(['container', 'inspect', '--format', GATEWAY_PATH_INSPECT, container]);
    if (result.code === 0 && !result.incomplete && !result.timedOut && !result.signalled && !result.unreachable) return result.stdout;
  }

  async execShellOnVolume(runtimeRef: string, script: string, opts?: { readOnly?: boolean; image?: string; gatewayConfig?: boolean }): Promise<ExecResult> {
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
    const configEnv: string[] = [];
    if (opts?.gatewayConfig) {
      const path = await this.#gatewayConfig(runtimeRef);
      if (!path) return { code: 1, stdout: '', stderr: 'The gateway config path could not be verified.' };
      configEnv.push('--env', 'HB_GATEWAY_CONFIG=' + path);
    }
    // The agent's own image when a caller runs its OpenClaw CLI against the
    // volume: the default image's version could refuse, or rewrite, a config
    // written by another (night review, 2026-09-28).
    const image = opts?.image && IMAGE_REF_RE.test(opts.image) ? opts.image : this.image;
    // No network: every caller only touches files on the volume (review,
    // 2026-09-29).
    const run = () => this.#runOneShot((flags) => [
      'run', '--rm', ...flags, '--network', 'none', ...configEnv, '-v', mount, image,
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
    const has = await this.#client.run(['volume', 'inspect', '--format', '{{.Name}}', volume]);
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
    throw new ProviderError(`volume check failed: ${redactConsoleIdentities(absent.stderr).slice(0, 300)}`, failed);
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
    const child = spawn(this.docker, this.#client.argv([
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
      void this.#client.run(['rm', '-f', name]).catch(() => {});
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
      return this.#client.run(['ps', '--format', '{{.Names}}|{{ .Label "org.agentclaw.openclaw-version" }}']).then((res) => ({ res, again }));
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
    return this.#client.run([
      'inspect',
      '-f',
      `{{.Image}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "hatchabot.gen" }}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}|{{.Created}}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{ index .Config.Labels "org.hatchabot.plugin-install" }}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.ExitCode}}|{{.HostConfig.Memory}}|{{.Id}}|{{.HostConfig.MemorySwap}}|{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{.}}{{end}}{{end}}`,
      container,
    ]);
  }

  #infoAnswer(res: ExecResult): RuntimeInfo {
    if (res.code !== 0) {
      // A runner that did not answer its probe is asleep or offline: that says nothing of its Docker.
      if (res.unreachable || !DAEMON_UNREACHED.test(res.stderr)) return {};
      return this.remote && WAY_FAILED.test(res.stderr) ? { runnerAway: true } : { dockerDown: true };
    }
    const [imageId, openclawVersion, channels, gen, nets, created, engine, plugins, install, restarts, started, exitCode, memLimit, fullId, swapLimit, zone] = res.stdout.trim().split('|');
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
      timeZone: zone === undefined ? undefined : /^TZ=(.+)$/.exec(zone)?.[1] ?? 'UTC',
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

  async dockerEndpoint(): Promise<string> {
    if (this.#runnerEndpoint) return this.#runnerEndpoint;
    const host = readSetting('DOCKER_HOST')?.trim();
    const context = readSetting('DOCKER_CONTEXT')?.trim();
    if (!context && host) return host;
    // With no explicit selector Docker inspects its current context. A name alone can be repointed.
    const result = await this.#client.run(['context', 'inspect', '--format', '{{.Name}}|{{.Endpoints.docker.Host}}', ...(context ? [context] : [])]).catch(() => undefined);
    const endpoint = result?.code === 0 && result.stdout.trim();
    if (!endpoint || !/^[^|]+\|[^|]+$/.test(endpoint)) {
      const message = 'The Docker context endpoint could not be identified.';
      throw new ProviderError(message, message);
    }
    return endpoint;
  }

  async daemonId(): Promise<string> {
    // Asked every time, never remembered. A daemon's ID lasts as long as the
    // daemon, but the daemon an address reaches does not: a runner's name
    // pointed at another machine (a VM made again, a new address) kept the
    // old one's ID for the life of the process, and a move or a removal took
    // two rows on one daemon for two and purged what the other used
    // (HB-0977). Every caller is about to do something that cannot be undone,
    // or is asking whether the machine answers at all, and asks seldom.
    const res = await this.#client.run(['info', '--format', '{{.ID}}']);
    const id = res.stdout.trim();
    if (res.code !== 0 || !id) {
      throw new ProviderError(
        `docker info failed on ${this.remote ? this.#client.connection.join(' ') : 'the local daemon'}: ${res.stderr.slice(-200)}`,
        "Couldn't reach that host's Docker daemon.",
      );
    }
    return id;
  }

  // The required provider image methods and the concrete adapter’s existing entry points.
  async daemonPlatform(): Promise<string | undefined> {
    const result = await this.#client.run(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}']);
    const platform = result.stdout.trim();
    return result.code === 0 && /^[a-z0-9]+\/[a-z0-9_]+$/.test(platform) ? platform : undefined;
  }
  currentImageInfo(image?: string) { return this.#images.currentImageInfo(image); }
  listImageTags() { return this.#images.listImageTags(); }
  tagImage(from: string, to: string) { return this.#images.tagImage(from, to); }
  inspectImage(ref: string) { return this.#images.inspectImage(ref); }
  imageHistory(ref: string) { return this.#images.imageHistory(ref); }
  removeImageTag(ref: string) { return this.#images.removeImageTag(ref); }
  imagesInUse() { return this.#images.imagesInUse(); }
  checkConsoleMounts(runtimeRefs: string[], database: string, cacheDir: string) { return this.#images.checkConsoleMounts(runtimeRefs, database, cacheDir); }
  copyControlUi(imageId: string, dest: string) { return this.#images.copyControlUi(imageId, dest); }
  copyFromImage(image: string, srcPath: string, destPath: string) { return this.#images.copyFromImage(image, srcPath, destPath); }
  pullIfMissing(image?: string, onPull?: (image: string) => void) { return this.#images.pullIfMissing(image, onPull); }
  ensureBaseImage(tag: string) { return this.#images.ensureBaseImage(tag); }
  buildImage(tag: string, dockerfile: string, labels: Record<string, string>) { return this.#images.buildImage(tag, dockerfile, labels); }

  async modelCallLog(runtimeRef: string, sinceIso: string): Promise<string> {
    // Stream and filter: an agent that polls an inbox logs thousands of lines a
    // day, so never buffer the whole log — keep only the model-call results.
    const { container } = this.#names(runtimeRef);
    // `--since` gives back the line the cursor sits on: a call already counted.
    const sinceKey = logKey(sinceIso);
    if (!(await this.reachable())) throw this.#unreachableError();
    return new Promise<string>((resolve, reject) => {
      const child = spawn(this.docker, this.#client.argv(['logs', '--since', sinceIso, '--timestamps', container]), { env: serviceEnvironment() });
      const keep: string[] = [];
      let loops = 0, fresh = 0;
      const read = (line: string) => {
        if (line.includes('[model-fetch] response') && keep.length < 200_000) {
          keep.push(redactConsoleIdentities(line));
          const call = readCallLine(line);
          if (call && stampKey(call.stamp) > sinceKey) fresh++;
        }
        // …and the loop lines token health counts (a channel message stalled
        // and retried, a compaction that failed): tokenHealth.ts parseLoopLines.
        else if (isLoopLine(line) && loops++ < 20_000) keep.push(redactConsoleIdentities(line));
      };
      // One line buffer per stream: docker writes the container's stdout and
      // stderr to ours separately, and a shared buffer spliced a half line of
      // one onto a half line of the other — a model call that never parsed (HB-0006).
      const eater = () => {
        let line = '';
        return (chunk: Buffer) => {
          chunk.toString('utf8').split('\n').forEach((piece, i) => {
            if (i > 0) { read(line); line = ''; }
            line += piece.slice(0, MAX_LOG_LINE - line.length);
          });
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
    const res = await this.#client.run(['stats', '--no-stream', '--format', '{{json .}}'], 30_000);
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
      const ins = await this.#client.run(['inspect', '-f', '{{.Id}}|{{.State.StartedAt}}', ...ids.keys()], 30_000).catch(() => undefined);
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
    const res = await this.#client.run(['update', ...(await this.#memoryArgs(cap, swap)), container]);
    this.#infoCache.forget(container);
    if (res.code !== 0) throw new ProviderError(`docker update failed: ${res.stderr.slice(-300)}`, "Couldn't change the container's memory cap.");
  }

  #lastCpuWarning?: string;
  async agentCpuLimit(agentId: string, runtimeRef: string): Promise<number | null> {
    const setting = readSetting('HATCHABOT_AGENT_CPUS')?.trim();
    const decimal = setting && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(setting);
    const override = decimal && Number.isFinite(Number(setting)) ? Number(setting) : undefined;
    if (override === 0 && !/[1-9]/.test(setting!)) {
      this.#lastCpuWarning = undefined;
      return null;
    }

    let info: { NCPU?: number; CpuCfsQuota?: boolean; CPUCfsQuota?: boolean; CpuCfsPeriod?: boolean; CPUCfsPeriod?: boolean } | undefined;
    try {
      const answer = await this.#client.run(['info', '--format', '{{json .}}']);
      if (answer.code === 0) info = JSON.parse(answer.stdout);
    } catch { /* A failed probe leaves the agent unlimited. */ }
    const count = info?.NCPU;
    const quotas = info?.CpuCfsQuota ?? info?.CPUCfsQuota;
    const period = info?.CpuCfsPeriod ?? info?.CPUCfsPeriod;
    let reason: string | undefined;
    let limit: number | null = null;
    if (count === undefined || !Number.isSafeInteger(count) || count < 1) {
      reason = 'Docker CPU count unknown; CPU limit omitted.';
    } else if (quotas === false || period === false) {
      reason = 'Docker CPU quotas are not enforced; CPU limit omitted.';
    } else if (quotas !== true) {
      reason = 'Docker CPU quota support unknown; CPU limit omitted.';
    } else {
      const requested = override ?? Math.max(1, count / 2);
      if (requested > count) reason = `Requested ${requested} CPUs; clamped to the Docker host’s ${count}.`;
      limit = Math.max(0.01, Number(Math.min(requested, count).toFixed(2)));
    }
    if (reason && reason !== this.#lastCpuWarning) this.#volumeEvent('runtime.cpu_limit', { agentId, runtimeRef, reason });
    this.#lastCpuWarning = reason;
    return limit;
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
    const res = await this.#client.run(['inspect', '-f', '{{.Name}}|{{.Id}}|{{.State.Running}}|{{.State.Pid}}|{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}', ...names], 60_000);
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
    const res = await this.#client.run(['exec', container, 'cat', '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.swap.max'], 15_000);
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
    const res = await this.#client.run(['logs', '--tail', String(lines), container], undefined, undefined, { merged: true });
    return (res.stdout + res.stderr).trim();
  }

  async inspectPortableState(runtimeRef: string, portable: PortableCopyConfig, options?: { skipSize?: boolean; signal?: AbortSignal }): Promise<PortableStateInspection> {
    const mode = options?.skipSize ? 'inspect' : true;
    // The image the container runs now, asked after the volume and its paths (#readArchive).
    const { data: result, image } = await this.#readArchive(runtimeRef, { ...portable, image: undefined }, mode, options?.signal);
    const inspection = JSON.parse(result.toString()) as PortableStateInspection;
    if (!Number.isSafeInteger(inspection.bytes) || inspection.bytes < (options?.skipSize ? 0 : 1) || !Array.isArray(inspection.omittedEnv)) {
      throw new ProviderError('invalid portable archive measurement', EXPORT_FAILED);
    }
    return { ...inspection, image };
  }

  async exportState(runtimeRef: string, portable?: PortableCopyConfig): Promise<Buffer> {
    return (await this.#readArchive(runtimeRef, portable)).data;
  }

  /**
   * The image the agent's container runs, which the archive helper runs on:
   * it reads that image's ENV (HB-1855). Never the default image in its
   * place, whose ENV says nothing of this agent's. Asked once the volume and
   * the container have answered, so a machine without them keeps its own words.
   */
  async #portableImage(runtimeRef: string): Promise<string> {
    const { imageId } = await this.info(runtimeRef);
    if (imageId === undefined) throw new ProviderError(PORTABLE_IMAGE_UNANSWERED, PORTABLE_IMAGE_UNANSWERED);
    if (!imageId) throw new ProviderError(PORTABLE_IMAGE_UNKNOWN, PORTABLE_IMAGE_UNKNOWN);
    return imageId;
  }

  /** The volume's archive; for a portable copy, also the image its helper ran on (the caller's, or the container's). */
  async #readArchive(runtimeRef: string, portable?: PortableCopyConfig, measure: boolean | 'inspect' = false, signal?: AbortSignal): Promise<{ data: Buffer; image?: string }> {
    const { volume } = this.#names(runtimeRef);
    // Asked first: `-v name:/vol` CREATES a volume that is not there, empty,
    // and its archive is a valid empty tarball. An export from the wrong
    // machine (or of a volume already gone) "succeeded" with nothing in it,
    // and a move went on to retire the real one (concurrency review,
    // 2026-10-09). The nightly backup script checks the same way.
    signal?.throwIfAborted();
    await this.#requireVolume(volume, EXPORT_VOLUME_GONE, EXPORT_FAILED);
    signal?.throwIfAborted();
    const { stateRoot, copy } = await this.#portablePaths(runtimeRef, portable);
    const config = copy && { ...copy, image: copy.image ?? await this.#portableImage(runtimeRef) };
    signal?.throwIfAborted();
    const one = this.#oneShot('ex');
    try {
      const { stdout } = await execFileP(
        this.docker,
        this.#client.argv(exportArgs(volume, one.flags, config, measure, stateRoot)),
        { signal, env: serviceEnvironment(), encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, timeout: IO_TIMEOUT_MS, killSignal: 'SIGKILL' },
      );
      return { data: stdout as Buffer, image: config?.image };
    } catch (err) {
      // A killed client (the timeout, an archive past maxBuffer) leaves the
      // one-shot behind; so does one cut off (a dropped SSH link: 255,
      // docker's own failure: 125, a signal), whose tar may read on there (HB-1114).
      const e = err as { killed?: boolean; code?: unknown; signal?: unknown };
      if (signal?.aborted || e?.killed || /maxBuffer/i.test(String(err)) || !!e?.signal || (typeof e?.code === 'number' && cutOff({ code: e.code }))) await this.#reapOneShot(one.name);
      signal?.throwIfAborted();
      const portableMessage = portable ? portableArchiveProblem((err as { stderr?: Buffer }).stderr) : EXPORT_FAILED;
      throw new ProviderError(
        portable ? portableMessage : `volume export failed: ${redactConsoleIdentities(String(err)).slice(0, 500)}`,
        portableMessage,
        { cause: err },
      );
    }
  }

  /**
   * Where a portable copy finds the agent's OpenClaw state and settings,
   * from one inspect of its container. The settings file must be the one
   * Hatchabot set and on the volume (portableConfig, HB-1855); the helper is
   * told it by its place on the volume (its `selector`), never by
   * Hatchabot's spelling, which on a legacy mount names another file.
   */
  async #portablePaths<T extends PortableCopyConfig>(runtimeRef: string, portable?: T): Promise<{ stateRoot?: string; copy?: T }> {
    if (!portable) return {};
    const output = await this.#gatewayInspect(runtimeRef);
    const paths = output === undefined ? undefined : gatewayPaths(output, this.#names(runtimeRef).volume);
    const stateRoot = paths?.state;
    if (!paths || (stateRoot !== '/home/node/.openclaw' && stateRoot !== '/home/node')) {
      throw new ProviderError(PORTABLE_STATE_DIR_ERROR, PORTABLE_STATE_DIR_ERROR);
    }
    const config = portableConfig(paths, portable.selector);
    if ('refused' in config) {
      const message = config.refused === 'outside' ? PORTABLE_CONFIG_OUTSIDE : PORTABLE_CONFIG_DIFFERS;
      throw new ProviderError(message, message);
    }
    return { stateRoot, copy: { ...portable, selector: config.selector } };
  }

  async exportStateToFile(runtimeRef: string, file: string, portable?: PortableCopyConfig, signal?: AbortSignal): Promise<void> {
    const { volume } = this.#names(runtimeRef);
    await this.#requireVolume(volume, EXPORT_VOLUME_GONE, EXPORT_FAILED);
    // Written beside it and renamed only once docker said the archive is
    // whole: whoever finds `file` may rely on it to put an agent back.
    const part = `${file}.part`;
    try {
      const { stateRoot, copy } = await this.#portablePaths(runtimeRef, portable);
      const config = copy && { ...copy, image: copy.image ?? await this.#portableImage(runtimeRef) };
      signal?.throwIfAborted();
      await this.#pipeExport(volume, part, config, stateRoot, signal);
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
      throw new ProviderError(`volume export failed: ${redactConsoleIdentities(String(err)).slice(0, 500)}`, EXPORT_FAILED, { cause: err });
    }
  }

  /** The archive into `part`, a new owner-only file (it holds the agent's secrets). Resolves when it is written AND docker exited 0. */
  #pipeExport(volume: string, part: string, portable?: PortableCopyConfig & { image: string }, stateRoot?: string, signal?: AbortSignal): Promise<void> {
    const one = this.#oneShot('ex');
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.docker, this.#client.argv(exportArgs(volume, one.flags, portable, false, stateRoot)), { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '', trailingSpace = '';
      // Keep trailing whitespace separately until another word makes it
      // internal. Keep one extra address (48 characters) in case the next
      // read completes a match and its replacement shortens the tail.
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        const joined = stderr ? stderr + trailingSpace + chunk : chunk.trimStart();
        const diagnostic = joined.trimEnd();
        trailingSpace = joined.slice(diagnostic.length).slice(-500);
        stderr = redactConsoleIdentities(diagnostic).slice(-548);
      });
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
        if (exit !== 0) {
          const message = isDiskFull(stderr) ? DISK_FULL_COPY : portable ? portableArchiveProblem(stderr) : EXPORT_FAILED;
          fail(new ProviderError(portable ? message : `volume export failed (${exit}): ${stderr.slice(-500)}`, message));
          return;
        }
        over = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => fail(new ProviderError('docker export timed out', 'Docker did not respond in time.')), IO_TIMEOUT_MS);
      timer.unref();
      child.on('error', fail);
      child.on('close', (code) => { exit = code ?? 1; settled(); });
      if (signal) addAbortSignal(signal, child.stdout);
      pipeline(child.stdout, createWriteStream(part, { flags: 'wx', mode: 0o600 }), (err) => {
        if (!err) { written = true; settled(); return; }
        fail(new ProviderError(
          `saving the volume export failed: ${redactConsoleIdentities(String(err)).slice(0, 300)}`,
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
    const hold = await holdVolume(this.#volumeKey(volume));
    try {
      // Never alongside an earlier copy that may still be unpacking (HB-0385).
      const busy = await this.#clearVolumeWriters(volume, hold);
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
    } finally { hold.letGo(); }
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
    const child = spawn(this.docker, this.#client.argv([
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
      void this.#client.run(['rm', '-f', ioName], 60_000).catch(() => {});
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
        ? `reading the archive failed: ${redactConsoleIdentities(String(readErr)).slice(0, 300)}`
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
          resolve({ ...end, stderr: redactConsoleIdentities(stderr), settled });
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
      const child = spawn(this.docker, this.#client.argv([
        'run', '--rm', '-i', ...ioFlags, '-v', `${volume}:/vol`, 'alpine',
        'sh', '-c',
        // Same untrusted-input rules as importState: refuse the archive's
        // ownership, then set the one the runtime actually needs.
        `${workspaceExtractScript(dir)} && ` +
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

  ensureOpsJail(opts: Parameters<OpsJails['ensureOpsJail']>[0]) { return this.#opsJails.ensureOpsJail(opts); }
  doormanAddresses(agentId: string) { return this.#opsJails.doormanAddresses(agentId); }
  removeOpsJail(agentId: string) { return this.#opsJails.removeOpsJail(agentId); }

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
    const res = await this.#client.run(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']);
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
  /** The last read of the daemon's kind could not run the docker client at all (HB-1721): what DockerClient.run threw, words and all. */
  #clientUnrun?: ProviderError;
  /** What kind of daemon this is, asked once: rootless, and Docker Desktop
   *  (macOS, Windows), whose bridge lives inside its VM so no bridge address
   *  can be bound on this machine. `unanswered`: what the client said when
   *  the daemon did not answer (daemonKind.ts), read as neither by rootless()
   *  and desktop(), and never remembered. */
  #daemonKind(): Promise<DaemonKind> {
    // Only a daemon that ANSWERED is remembered: asked before dockerd is up
    // (a tenant's reboot, a Mac's login), a failed probe read as "root docker"
    // for the life of the process — the wrong host alias,
    // a door on an address that does not exist (30th audit). A client that
    // exits 0 with nothing from the daemon did not answer either (HB-1720).
    // A start that could not pin the docker CLI's context names it again
    // around the read: the read kept is made on the context pinned (HB-1728,
    // readPinned in daemonKind.ts).
    this.#daemon ??= readPinned(this.#pinContext, () => this.#client.run(['info', '--format', DAEMON_KIND_FORMAT], undefined, this.#env).then(
      (r) => { this.#clientUnrun = undefined; return daemonKind(r.code, r.stdout, r.stderr); },
      (err): DaemonKind => {
        this.#clientUnrun = err instanceof ProviderError && err.message.startsWith('docker unavailable') ? err : undefined;
        return { rootless: false, desktop: false, unanswered: String(err) };
      },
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
      // A client this process cannot run is not a daemon that did not answer: starting Docker changes
      // nothing, and the words say what does (HB-1721).
      const unrun = this.#clientUnrun;
      if (unrun) throw new ProviderError(`the docker client could not be run, so Docker was not asked whether it is rootless or Docker Desktop: ${unrun.message}`, unrun.userMessage);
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
   *
   * Its local end is ssh's own (HB-0525): ssh forwards from a socket in a
   * folder only this user can enter, and the port handed out is one this
   * process opened itself (listen(0)) and holds for the tunnel's life, each
   * connection to it passed on to that socket (`openTunnelFront`). A port
   * picked by opening and closing it, then given to ssh, could be taken by
   * another process in between, and the first connection that worked was
   * taken for the forward: a console proxied to whatever listened there.
   * ssh runs under a watch that ends it when this process ends, however it
   * ends (`SSH_UNDER_WATCH`); a socket folder a process that ended left is
   * removed at the next opening (`reclaimTunnelFolders`), and a tunnel whose
   * socket is gone is opened afresh (HB-0525 review).
   */
  readonly #tunnels = new Map<number, { local: number; socket: string; child: ChildProcess; container?: string; close: () => void }>();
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
    const target = sshTarget(this.#client.connection[1] ?? '');
    if (!target) return undefined; // tcp:// — no tunnel to be had
    const container = runtimeRef ? this.#names(runtimeRef).container : undefined;
    const open = this.#tunnels.get(port);
    // Handed out once its own port is open (`local`); until then it is still opening.
    if (open && open.local && open.child.exitCode === null && !open.child.killed) {
      if (isSocket(open.socket)) {
        if (container) open.container = container;
        return { host: '127.0.0.1', port: open.local };
      }
      // Its socket gone while ssh lives (a cleaner of the temp folder): every
      // connection to its port would be refused. It ends, and one opens afresh.
      this.#tunnels.delete(port);
      open.close();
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
      t.close();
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
    // Its agent or its runner went while this was being asked, or another
    // opening took its place: no ssh. Asked after each wait (HB-0525 review).
    const stale = () => this.#disposed || opening.cancelled || this.#tunnelOpening.get(port) !== opening;
    if (!(await this.reachable())) return undefined;
    if (stale()) return undefined;
    // The forward's local end: a socket ssh makes in a folder only this user
    // can enter (mkdtemp makes it 0700), so a listener there is ssh's (HB-0525).
    // Its name carries this process's id, so a later start knows it as left.
    const parent = tunnelParent(tunnelFolderBase());
    if (parent.own) reclaimTunnelFolders(parent.dir);
    const dir = await mkdtemp(join(parent.dir, `hb-tunnel-${process.pid}-`)).catch(() => undefined);
    if (!dir) return undefined;
    // Removed where it is done with; one that cannot be (in use, or its rights
    // changed) is left to the next start's sweep, never thrown from a listener
    // or a Stop (release review of wave 4).
    const dropDir = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the next start's sweep */ } };
    if (stale()) {
      dropDir();
      return undefined;
    }
    const socket = join(dir, 'gw');
    // Asked before the spawn, and the opening asked again after the wait.
    const noFork = await sshKnowsNoFork();
    if (stale()) {
      dropDir();
      return undefined;
    }
    let front: TunnelFront | undefined;
    let child: ChildProcess;
    try {
      // Under a watch: it reads its stdin, whose other end only this process
      // holds, and ends ssh when that closes, as it does when this process
      // ends, a crash or a kill included. Detached, so the watch, ssh and
      // nothing else are the process group it ends (SSH_UNDER_WATCH). ssh's
      // own complaint is kept.
      child = spawn('/bin/sh', ['-c', SSH_UNDER_WATCH, 'hb-ssh-tunnel', 'ssh', ...sshTunnelArgs(target, socket, port, { noFork })],
        { env: serviceEnvironment(), stdio: ['pipe', 'ignore', 'pipe'], detached: true });
    } catch {
      dropDir();
      return undefined;
    }
    // Never keeps the process alive, nor do its pipes…
    child.unref();
    for (const pipe of [child.stdin, child.stderr]) {
      (pipe as unknown as { unref?: () => void } | null)?.unref?.();
      pipe?.on('error', () => {});
    }
    let said = '';
    child.stderr?.on('data', (d: Buffer) => { said = (said + d.toString()).slice(-2000); });
    const ended = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()); });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      process.removeListener('exit', stop);
      try { child.stdin?.destroy(); } catch { /* gone */ }
      try { child.kill(); } catch { /* gone */ }
      front?.close();
      dropDir();
    };
    // …and never outlives it, holding a loopback port forever.
    const stop = () => { try { child.kill(); } catch { /* gone */ } dropDir(); };
    process.once('exit', stop);
    const entry = { local: 0, socket, child, container: opening.container, close };
    this.#tunnels.set(port, entry);
    const forget = () => {
      if (this.#tunnels.get(port) === entry) this.#tunnels.delete(port);
      close();
    };
    child.once('exit', forget);
    // No shell to run it (or one that cannot run): the child emits 'error'
    // and never 'exit'. Unhandled, that took the whole service down when
    // someone opened a runner agent's console (review R21, 2026-10-23).
    // Here it is "console unavailable", said by the caller.
    let failed = false;
    child.once('error', () => { failed = true; forget(); });
    // Wait for the forward to accept (ExitOnForwardFailure ends ssh otherwise).
    // One closed meanwhile (its agent destroyed, its runner removed) is not handed out.
    for (let i = 0; i < 40; i++) {
      if (failed || closed || child.exitCode !== null || this.#tunnels.get(port) !== entry) break;
      if (await canConnectPath(socket)) {
        if (closed || this.#tunnels.get(port) !== entry) break;
        front = await openTunnelFront(socket).catch(() => undefined);
        // Closed while its front opened: that front goes with it.
        if (front && closed) front.close();
        if (!front || closed || this.#tunnels.get(port) !== entry) break;
        entry.local = front.port;
        return { host: '127.0.0.1', port: front.port };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const exited = failed || child.exitCode !== null;
    forget();
    // An ssh too old for a forward to a socket says so as it ends: said as
    // that, not as the runner being away (HB-0525 review).
    if (exited) await Promise.race([ended, new Promise((r) => setTimeout(r, 500))]);
    if (SSH_TOO_OLD.test(said)) throw new SshClientTooOldError(said);
    return undefined;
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
  async #closeKeptBrowser(agentContainer: string, execTarget = agentContainer): Promise<boolean> {
    const name = this.#browserName(agentContainer);
    const cur = await this.#client.run(['inspect', name, '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.browser-logins" }}'], 15_000);
    const [running, logins = ''] = cur.stdout.trim().split('|');
    if (cur.code !== 0 || running !== 'true' || !BROWSER_LOGINS_RE.test(logins)) return false;
    const r = await this.#client.run(['exec', execTarget, 'node', '--input-type=module', '-e', BROWSER_CLOSE_SOURCE], 10_000);
    if (r.code !== 0 || !/^CLOSING$/m.test(r.stdout)) return false;
    return (await this.#client.run(['wait', name], 10_000)).code === 0;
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
    const oneShot = (user: string, caps: string[], script: string) => this.#client.run([
      'run', '--rm', '--network', 'none', '--label', 'hatchabot.role=browser-prep', '--user', user,
      '--cap-drop', 'ALL', ...caps, '--security-opt', 'no-new-privileges', '-v', `${vol}:/profile`, '--entrypoint', 'sh', image, '-c', script,
    ], IO_TIMEOUT_MS);
    const inspect = () => this.#client.run(['volume', 'inspect', '--format', '{{json .Labels}}', vol]);
    let seen = await inspect();
    current();
    let created = false;
    if (seen.code !== 0) {
      if (!/no such volume/i.test(seen.stderr)) throw new ProviderError(`browser logins check failed: ${seen.stderr.slice(-300)}`, failed);
      const made = await this.#client.run(['volume', 'create',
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
    if ((await this.#client.run(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0) return;
    if (!IMAGE_REF_RE.test(image)) throw new ProviderError(`bad browser image ${image}`, 'The browser image name is not valid.');
    const res = await this.#runStdin(['build', '-t', image, '-'], Buffer.from(dockerfile));
    if (res.code !== 0) throw new ProviderError(`browser image build failed: ${res.stderr.slice(-500)}`, "Could not build the agent's browser (its image).");
    // The images this one replaces (a moved CHROMIUM_REFRESH, a changed
    // Dockerfile): about a gigabyte each, and nothing else removes them
    // (HB-0677). Docker refuses one a browser still runs from (another
    // install's on this Docker, at another version); the next build tries
    // again. One removed from under an idle install is built again by it.
    const repo = image.slice(0, image.lastIndexOf(':'));
    const old = await this.#client.run(['images', repo, '--format', '{{.Repository}}:{{.Tag}}']);
    for (const ref of old.stdout.split('\n').map((l) => l.trim())) {
      if (ref && ref !== image && IMAGE_REF_RE.test(ref) && ref.startsWith(`${repo}:`)) await this.#client.run(['rmi', ref]);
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
    return channelFromChild(spawn(this.docker, this.#client.argv(['exec', '-i', agentContainer, 'node', '--input-type=module', '-e', PANEL_RELAY_SOURCE]), { env: serviceEnvironment() }));
  }

  async browserVersion(agentContainer: string): Promise<string | undefined> {
    const r = await this.#client.run(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, this.#browserName(agentContainer), 'chromium', '--version']);
    return r.code === 0 ? /(\d+\.\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] : undefined;
  }
  async ensureBrowser(spec: import('./browserContainer.js').BrowserSpec): Promise<'running' | 'started'> {
    const current = () => {
      if (spec.stillWanted && !spec.stillWanted()) throw new ProviderError('browser settings changed during startup', 'The browser settings changed. Its next check will use the current settings.');
    };
    current();
    const agent = spec.agentContainer;
    const a = await this.#client.run(['inspect', agent, '--format', '{{.State.Running}}|{{.State.StartedAt}}']);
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
    const cur = await this.#client.run(['inspect', name, '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.browser-with" }}|{{.Config.Image}}|{{ index .Config.Labels "hatchabot.browser-memory" }}|{{.HostConfig.Memory}}|{{ index .Config.Labels "hatchabot.browser-logins" }}|{{ index .Config.Labels "hatchabot.browser-fence" }}']);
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
      const removed = await this.#client.run(['rm', '-f', name]);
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
    const run = await this.#client.run([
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
    const ready = await this.#client.run(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, name, 'sh', '-c',
      `n=0; until [ -f ${BROWSER_READY_FILE} ]; do n=$((n+1)); [ "$n" -lt 100 ] || exit 1; sleep 0.1; done; echo READY`,
    ], 15_000);
    if (spec.stillWanted && !spec.stillWanted()) { await this.stopBrowser(agent); current(); }
    if (ready.code !== 0 || !/^READY$/m.test(ready.stdout)) {
      await this.#client.run(['rm', '-f', name]);
      throw new ProviderError('browser fence failed: startup did not confirm the fence and privilege drop', "Could not confirm that the agent's browser is ready and fenced off private addresses.");
    }
    return 'started';
  }
  async stopBrowser(agentContainer: string): Promise<void> {
    await this.#closeKeptBrowser(agentContainer);
    const r = await this.#client.run(['rm', '-f', this.#browserName(agentContainer)]);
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
    const r = await this.#client.run(['ps', '-a', '--filter', 'label=hatchabot.role=browser', '--format', '{{.Names}}|{{ .Label "hatchabot.browser-of" }}|{{.State}}|{{ .Label "hatchabot.browser-prefix" }}|{{ .Label "hatchabot.browser-logins" }}']);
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
    const r = await this.#client.run(['volume', 'ls', '--filter', `label=hatchabot.role=${BROWSER_LOGINS_ROLE}`, '--filter', `label=hatchabot.browser-prefix=${this.prefix}`,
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
    const seen = await this.#client.run(['volume', 'inspect', '--format', '{{json .Labels}}', volume]);
    if (seen.code !== 0) return /no such volume/i.test(seen.stderr) ? { removed: true } : { removed: false, failed: seen.stderr || 'no answer' };
    if (!this.#ownsBrowserProfile(seen.stdout, volume)) return { removed: false };
    const r = await this.#client.run(['volume', 'rm', volume]);
    return r.code === 0 || /no such volume/i.test(r.stderr) ? { removed: true } : { removed: false, failed: r.stderr || 'no answer' };
  }
  async browserProfileBytes(agentContainer: string): Promise<number | undefined> {
    const r = await this.#client.run(['exec', '--user', `${BROWSER_UID}:${BROWSER_UID}`, this.#browserName(agentContainer), 'du', '-sk', '/profile'], 30_000);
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
    if ((await this.#client.run(['image', 'inspect', '--format', '{{.Id}}', spec.doorImage])).code !== 0) {
      throw new ProviderError(`runtime image ${spec.doorImage} is not on the runner`, 'That machine does not have the runtime image yet: Settings → Hosts → Check, then Install image.');
    }
    const base = EMBED_MODEL_BASENAME(spec.modelPath);
    const want = spec.modelSha256 ?? createHash('sha256').update(readFileSync(spec.modelPath)).digest('hex');
    const have = await this.#client.run(['run', '--rm', '--network', 'none', '--user', '0', '-v', `${this.#embedModelVolume()}:/v:ro`, '--entrypoint', 'sha256sum', spec.doorImage, `/v/${base}`], IO_TIMEOUT_MS);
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
    return await this.#reportedDaemonCpus() ?? 4;
  }
  async #reportedDaemonCpus(): Promise<number | undefined> {
    const r = await this.#client.run(['info', '--format', '{{.NCPU}}']);
    const n = Number(r.stdout.trim());
    return r.code === 0 && Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  async #containerState(name: string): Promise<'running' | 'stopped' | 'absent'> {
    const r = await this.#client.run(['inspect', '--format', '{{.State.Running}}', name]);
    if (r.code !== 0) return 'absent';
    return r.stdout.trim() === 'true' ? 'running' : 'stopped';
  }
  async embedderStatus(): Promise<import('../embedder/embedder.js').EmbedderStatus> {
    // The engine's state and the limit it runs on in the one look the health
    // loop already takes: a runner's engine, which no boot start visits, took
    // a new limit only when it fell over (HB-1021).
    const [engine, door] = await Promise.all([
      this.#client.run(['inspect', '--format', '{{.State.Running}}|{{ index .Config.Labels "hatchabot.embed-memory" }}|{{.HostConfig.Memory}}', this.#embedderName()]),
      this.#containerState(this.#embedDoorName()),
    ]);
    const [running = '', asked = '', held = ''] = engine.stdout.trim().split('|');
    const embedder = engine.code !== 0 ? 'absent' : running === 'true' ? 'running' : 'stopped';
    let doorAddress: string | undefined;
    if (door === 'running') {
      const p = await this.#client.run(['port', this.#embedDoorName()]);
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
    if ((await this.#client.run(['network', 'inspect', net])).code !== 0) {
      // Internal: neither container has a way out; the door is published by port below.
      const made = await this.#client.run(['network', 'create', '--driver', 'bridge', '--internal', '--label', 'hatchabot.role=embed', net]);
      if (made.code !== 0 && (await this.#client.run(['network', 'inspect', net])).code !== 0) {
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
      const look = () => this.#client.run(['inspect', embedder, '--format', '{{ index .Config.Labels "hatchabot.embed-key" }}|{{ index .Config.Labels "hatchabot.embed-memory" }}|{{.HostConfig.Memory}}']);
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
        const removed = await this.#client.run(['rm', '-f', embedder]);
        if (removed.code !== 0 && !NO_SUCH_CONTAINER.test(removed.stderr)) {
          throw untouched(new ProviderError(`embedder removal failed: ${removed.stderr.slice(-300)}`, "Couldn't replace the memory search engine to start it on its new settings. Try again in a moment."));
        }
        replaced = true;
      }
    }
    if ((await this.#containerState(embedder)) === 'absent') {
      if (!imageToRunOk(spec.image)) throw new ProviderError(`bad embedder image ${spec.image}`, 'The embedding service image name is not valid.');
      const run = await this.#client.run([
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
      await this.#client.must(['start', embedder], 'Could not start the embedding service.');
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
      const worn = await this.#client.run(['inspect', door, '--format', '{{ index .Config.Labels "hatchabot.embed-door" }}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}']);
      const [wornHash = '', wornNets = ''] = worn.stdout.trim().split('|');
      keepDoor = worn.code === 0 && wornHash === doorHash;
      // A door kept is not thereby on the server's network: a start cut off
      // between its run and its connect left one that never joined, and the
      // health check timed out on every start after (HB-0330).
      doorJoined = keepDoor && wornNets.split(',').includes(net);
      if (!keepDoor) await this.#client.run(['rm', '-f', door]);
      else if (doorState === 'stopped') await this.#client.must(['start', door], "Could not start the embedding service's door.");
    }
    // Docker publishes no port for a container whose only network is
    // internal: the door starts on the bridge (where its port is published,
    // on the one address asked for) and is then connected to the internal
    // network, where the server is — as the doorman does with its jail.
    const run = keepDoor ? { code: 0, stdout: '', stderr: '' } : await this.#client.run([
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
    const joined = doorJoined ? { code: 0, stdout: '', stderr: '' } : await this.#client.run(['network', 'connect', net, door]);
    if (joined.code !== 0) throw new ProviderError(`embed door network connect failed: ${joined.stderr.slice(-500)}`, "Could not connect the embedding service's door to its server.");
    // Loading the model takes a few seconds; the door's /health answers for the server.
    // A runner's door is on that machine's own addresses, out of reach from
    // here: it is asked from inside its container instead. Either way with
    // the server's key: the door answers /health to no one without a key (HB-0040).
    const deadline = Date.now() + 90_000;
    const serverKey = () => { try { return readFileSync(spec.serverKeyFile, 'utf8').trim(); } catch { return ''; } };
    while (Date.now() < deadline) {
      const ok = this.remote
        ? (await this.#client.run(['exec', door, 'node', '-e', 'let k="";try{k=require("fs").readFileSync(process.env.EMBED_SERVER_KEY_FILE,"utf8").trim()}catch{}fetch("http://127.0.0.1:8093/health",{headers:{authorization:"Bearer "+k}}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))'])).code === 0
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
      const r = await this.#client.run(['rm', '-f', name]);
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
      const r = await this.#client.run(['volume', 'rm', '-f', v]);
      if (r.code !== 0 && !/no such volume/i.test(r.stderr)) {
        throw new ProviderError(`docker volume rm ${v}: ${r.stderr.slice(-300)}`, "Couldn't remove the memory search service's files on that machine.");
      }
    }
    const n = await this.#client.run(['network', 'rm', this.#embedNetwork()]);
    if (n.code !== 0 && !/not found|no such network/i.test(n.stderr)) {
      throw new ProviderError(`docker network rm: ${n.stderr.slice(-300)}`, "Couldn't remove the memory search service's network on that machine.");
    }
  }

  async containerIp(runtimeRef: string): Promise<string | undefined> {
    const { container } = this.#names(runtimeRef);
    const res = await this.#client.run(['inspect', container, '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}']);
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
    const ask = () => this.#client.run(['network', 'inspect', net, '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}']);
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
      if ((await this.#client.run(['network', 'inspect', name])).code !== 0) {
        const made = await this.#client.run([
          'network', 'create', '--driver', 'bridge',
          '-o', 'com.docker.network.bridge.enable_icc=false',
          '--label', 'hatchabot.role=agents', name,
        ]);
        // Another provision may have created it a moment ago: fine if it now exists.
        if (made.code !== 0 && (await this.#client.run(['network', 'inspect', name])).code !== 0) {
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
   * afterwards. Never on the client's command line: `-e NAME=value` arguments
   * were readable by every user of the machine in /proc/<pid>/cmdline (#203).
   * Never in the client's own environment either (HB-1729): a value an env
   * file cannot hold as it is (a line break: a PEM, a pretty-printed JSON
   * credential) went as a bare `-e NAME`, which the client fills from its own
   * environment, so the agent's name sat among the client's own settings
   * (HB-1727 kept out the names it reads: DOCKER_HOST, GODEBUG, HOME). Such a
   * value now rides in the file base64-encoded, and `fn` is given the
   * container's command with the decoding in front of it (`command`,
   * envLines.ts); refusing it failed the rebuild after the old container was
   * already removed (regression review, 2026-09-28). The client runs in this
   * process's settings (serviceEnvironment(): the pinned context, HB-1724),
   * nothing added. A name no variable can have, a NUL, or a carrier's own
   * name is left out, and `owner`'s trail says so.
   */
  async #withEnvFile<T>(env: Record<string, string>, fn: (flag: string[], command: (argv: string[]) => string[]) => Promise<T>, owner?: VolumeOwner): Promise<T> {
    const plan = envFilePlan(env);
    if (plan.left.length && owner) this.#volumeEvent('runtime.env_left_out', { ...owner, names: plan.left.join(', ') });
    const command = (argv: string[]) => decodedCommand(argv, plan.decodes);
    if (!plan.lines.length) return fn([], command);
    const dir = await mkdtemp(join(tmpdir(), 'hatchabot-env-'));
    const file = join(dir, 'env');
    try {
      await writeFile(file, plan.lines.join('\n') + '\n', { mode: 0o600 });
      return await fn(['--env-file', file], command);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Run a docker command, piping `data` to its stdin (for tar-over-stdin on a
   * remote daemon, where bind mounts of this box's paths aren't possible).
   * `args` as a function of a one-shot's flags: a named one-shot, made here.
   * `writes`: the volume it writes, listed as this process's own from its
   * start until all after its end is done (see IN_FLIGHT).
   */
  async #runStdin(args: string[] | ((flags: string[]) => string[]), data: Buffer | { file: string }, writes?: string, seedMarkers?: SeedMarkers): Promise<ExecResult> {
    if (!(await this.reachable())) throw this.#unreachableError();
    const one = typeof args === 'function' ? this.#oneShot('vx') : undefined;
    const argv = typeof args === 'function' ? args(one!.flags) : args;
    const oneShot = one?.name;
    const volume = one ? writes : undefined;
    currentShutdown()?.deadlineSignal.throwIfAborted();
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
      try { child = spawn(this.docker, this.#client.argv(argv), { env: serviceEnvironment() }); }
      catch (err) { letGo(); reject(this.#client.notStarted(err)); return; }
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
      const capture = (stream: Readable, markers?: SeedMarkers) => {
        if (seedMarkers) return captureSeedOutput(stream, markers);
        let output = '';
        stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
        return () => output;
      };
      const stdout = capture(child.stdout), stderr = capture(child.stderr, seedMarkers);
      child.stdout.on('error', abandon);
      child.stderr.on('error', abandon);
      child.on('error', (err) => {
        dropInput();
        if (abandoned) return;
        abandoned = true;
        clearTimeout(timer);
        // Started, then lost: it may write on. Never started: nothing to note.
        if (child.pid !== undefined) this.#gaveUpOn(volume);
        letGo();
        reject(child.pid === undefined ? this.#client.notStarted(err) : err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        dropInput();
        if (abandoned) return;
        const r = seedMarkers && cutOff({ code })
          ? { code: code ?? 1, incomplete: true, stdout: '', stderr: '' }
          : { code: code ?? 1, stdout: stdout(), stderr: stderr() };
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
  const out = new Set<string>(spec.seedRedactions);
  const KEY = /token|secret|password|passphrase|api[_-]?key|key$/i;
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') { if (KEY.test(key) && v.length > 0) out.add(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, k);
  };
  const identities = spec.workspace.configPatch.console;
  if (identities) {
    for (const value of [identities.ownerIdentity, ...identities.guestIdentities]) if (value) out.add(value);
  }
  walk(spec.workspace.configPatch, '');
  walk(spec.env ?? {}, '');
  return [...out];
}

/** Mask secret values and console identities together before selecting the diagnostic tail. */
export function redact(text: string, secrets: string[]): string {
  return redactConsoleIdentities(text, secrets);
}

/**
 * The seed's failure, worded from what it wrote: the step named by the trap
 * first, then the last of stderr and stdout — OpenClaw puts many of its
 * errors on stdout, which the stderr-only tail used to drop.
 */
export function seedFailure(res: { stdout: string; stderr: string }, secrets: string[] = [], validatedStep?: string): string {
  res = { stdout: redact(res.stdout, secrets), stderr: redact(res.stderr, secrets) };
  const marks = res.stderr.split('\n').filter((l) => l.startsWith(SEED_STEP_MARK));
  const step = validatedStep === undefined ? marks.at(-1)?.slice(SEED_STEP_MARK.length).trim() : redact(validatedStep, secrets);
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
/**
 * What a docker client says when it could not reach or use its daemon, as
 * opposed to an answer of the daemon's: down, a permission error (a user
 * briefly out of the docker group after a reboot), a TLS, context or connect
 * misconfiguration. Docker 29 says "failed to connect to the docker API at …"
 * (HB-1718). `status()` reads it as "unknown", `hostGatewayAddress` as "did
 * not answer", `info()` as `dockerDown`, but where the way to a runner failed
 * (WAY_FAILED).
 */
const DAEMON_UNREACHED = /cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker|permission denied|denied while trying to connect|error during connect|cannot connect|no such host|context .* not found/i;
/**
 * The way to a runner failed, and nothing is known of its Docker (HB-2148): ssh's own failure, which is its exit status
 * 255 (its key refused, a changed host key, no route), or a tcp:// one's network error. "Start Docker there" was said
 * of a runner whose key was refused, while Docker ran and its agents answered. A Docker that is not running there says
 * so through ssh with another status, or refuses the connection.
 */
const WAY_FAILED = /exited with exit status 255|no such host|no route to host|network is unreachable|host is down|i\/o timeout/i;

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
 * is not probed (undefined): a connect from here says nothing of it, and its calls wait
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
export function sshReachProbe(endpoint: string, ssh = 'ssh'): (host: string, port: number, timeoutMs: number) => Promise<boolean | undefined> {
  let last: SshRoute | undefined;
  return async (host, port, timeoutMs) => {
    const route = (await sshRoute(endpoint, ssh)) ?? last;
    last = route;
    if (route === 'through') return undefined;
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

/**
 * A forward of one local socket to the runner's loopback — nothing else. The
 * socket is ssh's to make, in a folder of this process's (HB-0525), and only
 * this user may connect to it (StreamLocalBindMask, its default made sure of).
 *
 * The forward is this ssh's own, in the process group its watch ends
 * (`SSH_UNDER_WATCH`), whatever the user's ssh config says (an option given
 * here wins over the config files): it never shares another ssh's connection
 * nor becomes the master others share (ControlMaster, ControlPath; a master
 * outside the group would hold the forward on), and with `noFork` (an ssh
 * that knows the option, `sshNoForkArgs`) it never goes to the background
 * after it connects, leaving the group (HB-1979 review).
 */
export function sshTunnelArgs(t: { dest: string; port?: string }, localSocket: string, remote: number, { noFork = false }: { noFork?: boolean } = {}): string[] {
  return [
    '-N', '-T',
    '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-o', 'StreamLocalBindMask=0177',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    ...(noFork ? ['-o', 'ForkAfterAuthentication=no'] : []),
    ...(t.port ? ['-p', t.port] : []),
    '-L', `${localSocket}:127.0.0.1:${remote}`,
    t.dest,
  ];
}

/**
 * Where a tunnel's socket folder is made: the system's temp folder, unless its
 * path would make the socket's too long for a socket (about 100 bytes, counted
 * in bytes, as the kernel counts it) or holds what ssh's -L reads as a
 * separator or an escape (":", "\\", "[").
 */
export function tunnelFolderBase(base = tmpdir()): string {
  return /^\/[^:\\[\]]*$/.test(base) && Buffer.byteLength(join(base, tunnelParentName(), `hb-tunnel-${process.pid}-XXXXXX`, 'gw')) <= 100 ? base : '/tmp';
}

/** The folder of this user's tunnel socket folders, in the temp folder. */
function tunnelParentName(): string {
  return `hatchabot-tunnels-${process.getuid?.() ?? 'user'}`;
}

/**
 * Where tunnel socket folders are made: `base`'s folder of this user's own
 * (`own`: made 0700, and checked to be this user's directory, not a link),
 * so a start looks for what an earlier one left there alone, never through a
 * temp folder that may hold a million names. If another user holds that name,
 * `base` itself, and nothing is looked for.
 */
function tunnelParent(base: string): { dir: string; own: boolean } {
  const dir = join(base, tunnelParentName());
  try { mkdirSync(dir, { mode: 0o700 }); } catch { /* there already, or cannot be made */ }
  try {
    const st = lstatSync(dir);
    const uid = process.getuid?.();
    if (st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o077) === 0) return { dir, own: true };
  } catch { /* none */ }
  return { dir: base, own: false };
}

/**
 * Remove the tunnel socket folders in `base` (this user's own folder of them)
 * that a process that has ended left (killed, crashed: its exit cleanup never ran), as their names say
 * (`hb-tunnel-<its pid>-…`). Never one of a process still running, this one's
 * or another Hatchabot's, nor one that is not this user's own folder
 * (HB-0525 review). Its ssh ended with that process (`SSH_UNDER_WATCH`).
 */
export function reclaimTunnelFolders(base: string): void {
  let names: string[];
  try { names = readdirSync(base); } catch { return; }
  const uid = process.getuid?.();
  for (const name of names) {
    const m = /^hb-tunnel-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
    if (!m || Number(m[1]) === process.pid || processAlive(Number(m[1]))) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch { /* gone, or not ours to remove */ }
  }
}

/**
 * Whether this machine's ssh takes `-o ForkAfterAuthentication=no`, asked of
 * it: `-V` ends it once the options before it are read, 0 when it knows the
 * option, 255 when it does not. OpenSSH 8.7 and later know it, and a config
 * file of theirs can make ssh go to the background once it connects; an older
 * ssh refuses the name, and nothing but `-f` (never passed) makes it fork, so
 * it is left out there (HB-1979 review). Asked at each opening: an ssh
 * changed meanwhile is answered for as it is.
 */
export function sshKnowsNoFork(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile('ssh', ['-o', 'ForkAfterAuthentication=no', '-V'], { env: serviceEnvironment(), timeout: 5_000, killSignal: 'SIGKILL' }, (err) => resolve(!err));
    } catch { resolve(false); }
  });
}

/** Whether a socket is at that path. */
function isSocket(path: string): boolean {
  try { return lstatSync(path).isSocket(); } catch { return false; }
}

/**
 * How a tunnel's ssh runs (`sh -c` this, then ssh and its arguments), spawned
 * detached: the shell leads a process group of its own. A watch starts first:
 * it reads its stdin, a pipe whose other end only Hatchabot's process holds,
 * to its end, and when that closes (the service ends however it ends, a crash
 * or SIGKILL included, or it closes the tunnel) it ends the whole group with
 * TERM, ssh's children with it. Then the shell becomes ssh (exec), its stdin
 * from /dev/null: a TERM for the tunnel's process is ssh's own, and its exit
 * is ssh's.
 *
 * The end of the pipe ends the watch's loop, never the watch: a shell started
 * with errexit (bash, as an unprivileged macOS Bash 3.2 /bin/sh is, takes it
 * from an exported SHELLOPTS) would end on a `read` that fails at the end,
 * with no TERM sent, and ssh would outlive the service (HB-1979 review).
 *
 * No moment leaves ssh unwatched (HB-1979): the watch runs before ssh does,
 * and a TERM that reaches the shell before it becomes ssh ends it there, with
 * no ssh started. ssh started in the background with the trap and the watch
 * set up after it left a moment in which a TERM ended the shell and not ssh;
 * nor would a trap set before it do, as the child forked to run ssh keeps the
 * shell's handler until it execs, and a TERM sent to it then is lost.
 * Without a watch a killed service left ssh running, holding the forward
 * (HB-0525 review).
 */
export const SSH_UNDER_WATCH = [
  'exec 3<&0 0</dev/null',
  '( while read -r _ <&3; do :; done; kill -s TERM -- "-$$" 2>/dev/null ) &',
  'exec 3<&-',
  'exec "$@"',
].join('\n');

/** What an ssh before OpenSSH 6.7 says of a forward to a socket, or of StreamLocalBindMask. */
const SSH_TOO_OLD = /Bad configuration option:\s*StreamLocalBindMask|Bad local forwarding specification/i;

/** Whether the forward's socket accepts a connection yet. */
function canConnectPath(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ path });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(500, () => done(false));
  });
}

interface TunnelFront { port: number; close(): void }

/**
 * The port a runner console's tunnel is handed out on (HB-0525): opened here,
 * the kernel's pick (listen(0)), and held by this process until the tunnel
 * closes, so no other process can take it in between; each connection to it
 * is passed on to the ssh forward's socket. Never keeps the process alive, as
 * its ssh does not.
 */
function openTunnelFront(socket: string): Promise<TunnelFront> {
  const conns = new Set<Socket>();
  const keep = (c: Socket) => { conns.add(c); c.once('close', () => conns.delete(c)); c.unref(); };
  const server = createServer((s) => {
    const up = connect({ path: socket });
    keep(s);
    keep(up);
    s.on('error', () => up.destroy());
    up.on('error', () => s.destroy());
    s.once('close', () => up.destroy());
    up.once('close', () => s.end());
    s.pipe(up);
    up.pipe(s);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      server.unref();
      const close = () => {
        server.close();
        for (const c of conns) c.destroy();
        conns.clear();
      };
      resolve({ port: (server.address() as AddressInfo).port, close });
    });
  });
}
