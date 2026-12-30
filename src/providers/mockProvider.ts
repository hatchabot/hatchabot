import type { GatewayHealthCredential } from './provider.js';
import type {
  AgentBrowsers,
  AgentContainers,
  ContainerResources,
  EmbedderHost,
  ExecResult,
  HostAddresses,
  ImageBuilds,
  ImageTagInfo,
  OneShots,
  OpsJails,
  PortableCopyConfig,
  PortableStateInspection,
  RunnerMachine,
  RuntimeInfo,
  RuntimeProvider,
  RuntimeSpec,
  RuntimeStatus,
  VolumeFiles,
} from './provider.js';
import { readFile, writeFile } from 'node:fs/promises';
import { mockPortableState } from './mockPortableState.js';
import { createGunzip, gzipSync } from 'node:zlib';
import { dockerNames } from '../domain/dockerNames.js';
import { imageToRunOk } from './dockerImages.js';
import { createHash } from 'node:crypto';
import { ProviderError, VOLUME_GONE, VolumeGoneError, VolumeUntouchedError, type ImageFacts } from './provider.js';
import type { CompressedSwap } from '../domain/swap.js';
import { PassThrough, Readable } from 'node:stream';

import { findShellOperation, type MockShellOperation, type MockWebChatTurn } from './mockShellOperations.js';
export { importsTook, noSendTook } from './mockShellOperations.js';

const EMPTY_VOLUME = gzipSync(Buffer.alloc(1024));

interface MockRuntime {
  instanceRef?: string;
  spec: RuntimeSpec;
  /** Docker's own states: `restarting` is a gateway that keeps quitting, which Docker starts again and again. */
  phase: 'absent' | 'stopped' | 'running' | 'restarting' | 'paused' | 'dead';
  purged: boolean;
  runningGateway?: { mode: 'password' | 'token'; value?: string };
}

// Operations whose callers can use an empty reply in a mock world. A test
// that needs command output supplies it through execResponses.
const EMPTY_REPLY_COMMANDS = [
  'agent --agent', 'agents set-identity', 'config get', 'config set', 'config unset',
  'cron add', 'cron disable', 'cron edit', 'cron enable', 'cron rm', 'cron run', 'cron runs',
  'devices approve', 'devices list', 'doctor --lint', 'health', 'infer web search',
  'gateway call config.get', 'gateway call config.patch', 'gateway call cron.update',
  'gateway call sessions.create', 'gateway call sessions.list', 'gateway call sessions.patch',
  'gateway call skills.status', 'gateway call talk.catalog', 'gateway call users.list', 'gateway call users.setRole',
  'memory index', 'memory status', 'message send', 'models list', 'models set',
  'pairing approve', 'pairing list', 'sessions compact', 'sessions list', 'skills check',
].map((command) => command.split(' '));

/**
 * In-memory provider used to exercise the full tap-+ → first-reply loop with
 * zero cloud cost. It is also where we test failure handling: set
 * `failOn` to make a step throw and watch the orchestrator roll back (§11.3).
 */
export class MockProvider implements RuntimeProvider {
  readonly key = 'mock';
  /** The default image; tests set another repository to see a fleet named otherwise. */
  image = 'hatchabot-runtime:latest';
  readonly runtimes = new Map<string, MockRuntime>();
  /** OpenClaw argv prefixes and exact shell calls ('sh ', 'stdin ', or 'sh-volume '
   * followed by the complete script). A legacy 'sh' or 'sh-volume' reply applies
   * only after the script has matched a recording. */
  readonly execResponses = new Map<string, ExecResult>();
  readonly execLog: string[][] = [];

  // Its capabilities (provider.ts, HB-1629): its own methods, as the real
  // provider's are. A test takes one away by setting it undefined, or gives
  // one it lacks (it has no one-shots, jails, host addresses or container
  // names) as an object of its own.
  files: VolumeFiles | undefined = this;
  images: ImageBuilds | undefined = this;
  async agentCpuLimit(_agentId: string, _runtimeRef: string): Promise<number | null> { return null; }
  resources: ContainerResources | undefined = this;
  embedding: EmbedderHost | undefined = this;
  agentBrowsers: AgentBrowsers | undefined = this;
  runner: RunnerMachine | undefined = this;
  oneShots?: OneShots;
  opsJails?: OpsJails;
  hostAddresses?: HostAddresses;
  containers?: AgentContainers;

  constructor(
    private readonly opts: {
      failOn?: 'provision' | 'start';
      /** Number of status() calls before the runtime reports healthy. */
      healthyAfter?: number;
      /** Daemon identity — two instances sharing a value model one daemon
       *  reached two ways (the move aliased-daemon case). Defaults unique. */
      daemonId?: string;
    } = {},
  ) {}

  #daemonId?: string;
  async daemonId(): Promise<string> {
    if (!this.awake) throw new ProviderError('mock runner unreachable', "Its machine isn't answering.");
    // Unique per instance unless the test pins one (the same-daemon case).
    return (this.#daemonId ??=
      this.opts.daemonId ?? `mock-daemon-${Math.random().toString(36).slice(2)}`);
  }

  #healthChecks = 0;
  #generation = 0;

  /** The most recent spec provisioned — lets tests assert what docker would see. */
  lastSpec?: RuntimeSpec;

  runtimeRefFor(spec: { agentId: string; slug: string }): string { return `mock://${spec.agentId}`; }

  async provision(spec: RuntimeSpec): Promise<{ runtimeRef: string; instanceRef?: string }> {
    this.lastSpec = spec;
    // As the real one: a name Docker could not run is refused before anything is made.
    const image = spec.image ?? this.image;
    if (!imageToRunOk(image)) throw new ProviderError(`bad image ref ${image}`, 'That image name is not valid.');
    const runtimeRef = spec.previousRef ?? this.runtimeRefFor(spec);
    if (spec.memory) {
      const b = (v: string | undefined) => { const m = /^(\d+(?:\.\d+)?)([mg])$/.exec(v ?? ''); return m ? Math.round(Number(m[1]) * (m[2] === 'g' ? 1024 ** 3 : 1024 ** 2)) : 0; };
      const mem = b(spec.memory), sw = spec.memorySwap && this.swapState.compressed ? Math.min(b(spec.memorySwap), mem) : 0;
      this.dockerLimits.set(runtimeRef, { memory: mem, memorySwap: mem + sw });
      this.cgroupLimits.delete(runtimeRef);
    }
    if (this.opts.failOn === 'provision') {
      throw new ProviderError(
        'mock provision failure',
        "Couldn't reach your cloud account — reconnect?",
      );
    }
    // Idempotent: the ref is derived from the agent id, so a retry after a
    // partial failure reuses the same runtime instead of orphaning one.
    if (this.goneVolumes.delete(runtimeRef)) this.#clearVolume(runtimeRef);
    const existing = this.runtimes.get(runtimeRef);
    if (existing && existing.phase !== 'absent' && spec.predecessorRef !== undefined && spec.predecessorRef !== existing.instanceRef) {
      throw new Error('The container at this name changed.');
    }
    const instanceRef = runtimeRef + '#' + ++this.#generation;
    this.runtimes.set(runtimeRef, { spec, phase: 'stopped', purged: false, instanceRef });
    return { runtimeRef, ...(spec.buildRevision ? { instanceRef } : {}) };
  }

  async start(runtimeRef: string): Promise<void> {
    if (this.opts.failOn === 'start') {
      throw new ProviderError('mock start failure', 'The agent could not start. Try again?');
    }
    const rt = this.#require(runtimeRef);
    // A runtime made from a bare spec (many test worlds) has no workspace: no gateway key to load.
    const patch = rt.spec.workspace?.configPatch;
    rt.runningGateway = { mode: patch?.console ? 'password' : 'token', value: patch?.gatewayToken };
    rt.phase = 'running';
  }

  async stop(runtimeRef: string): Promise<void> {
    const rt = this.#require(runtimeRef);
    // As Docker: it refuses a paused one, and a dead one has nothing to stop and stays dead.
    if (rt.phase === 'paused') throw new ProviderError('cannot stop container: container is paused, unpause it first', 'The agent could not be stopped.');
    if (rt.phase !== 'dead') rt.phase = 'stopped';
    this.#closeKept(runtimeRef.split('#')[0]!.replace(/^mock:\/\//, ''));
  }
  /** As the real one: a browser that keeps logins is closed (it writes its profile), then it is not running. */
  #closeKept(agentContainer: string): void {
    if (!this.browsers.get(agentContainer) || !this.browserLoginsOf.get(agentContainer)) return;
    this.browserCloses.push(agentContainer);
    this.browsers.set(agentContainer, false);
  }

  async destroy(runtimeRef: string, opts?: { purge?: boolean }): Promise<void> {
    if (!this.awake) throw new ProviderError('mock runner unreachable', "Its machine isn't answering.");
    const rt = this.runtimes.get(runtimeRef);
    if (rt) rt.phase = 'absent';
    if (opts?.purge) {
      if (rt) rt.purged = true;
      this.#clearVolume(runtimeRef);
    }
  }

  #clearVolume(runtimeRef: string): void {
    this.stateStore.delete(runtimeRef);
    for (const key of this.workspaceStore.keys()) {
      if (key.startsWith(runtimeRef + ':')) this.workspaceStore.delete(key);
    }
  }

  /** Models a daemon whose inspection cannot say whether a container exists. */
  statusUnavailable = false;
  #runtime(runtimeRef: string): MockRuntime | undefined {
    const [name, id] = runtimeRef.split('#');
    const rt = this.runtimes.get(name!);
    return id && rt?.instanceRef !== runtimeRef ? undefined : rt;
  }

  async status(runtimeRef: string, identify = false, credential?: GatewayHealthCredential): Promise<RuntimeStatus> {
    if (!this.awake || this.statusUnavailable) return { phase: 'unknown' };
    const rt = this.#runtime(runtimeRef);
    if (!rt || rt.phase === 'absent') return { phase: 'absent' };
    const identity = { ...(identify && rt.instanceRef ? { instanceRef: rt.instanceRef } : {}), ...(rt.spec?.buildRevision ? { buildRevision: rt.spec.buildRevision } : {}) };
    if (rt.phase === 'stopped') return { phase: 'stopped', ...identity };
    if (rt.phase === 'restarting') return { phase: 'starting', ...identity };
    if (rt.phase !== 'running') return { phase: 'error', message: `container state: ${rt.phase}`, ...identity };
    const threshold = this.opts.healthyAfter ?? 0;
    const healthy = this.#healthChecks++ >= threshold;
    if (credential) {
      const accepts = credential.instanceRef === rt.instanceRef && credential.value === rt.runningGateway?.value
        && credential.mode === rt.runningGateway?.mode;
      return { phase: 'running', healthy: healthy && accepts, ...(accepts ? { gatewayAuthenticated: true } : {}), ...identity };
    }
    return { phase: 'running', healthy, ...identity };
  }

  /** The docker context a test says this Docker is on (a hold names it, HB-1739). */
  context?: string;
  dockerEndpoint(): string { return this.context ?? this.key; }
  dockerContext(): string | undefined { return this.context; }
  /** As the Docker provider names it for a `docker://` ref (`dockerNames`); `<name>-vol` for its own. */
  volumeName(runtimeRef: string): string {
    return runtimeRef.startsWith('docker://') ? dockerNames(runtimeRef).volume : `${runtimeRef.replace(/^\w+:\/\//, '')}-vol`;
  }

  async volumesThere(runtimeRefs: string[]): Promise<Set<string>> {
    if (!this.awake || this.statusUnavailable) throw new ProviderError('mock volume listing unavailable', "Couldn't ask Docker for its volumes.");
    return new Set(runtimeRefs.filter((ref) => !this.#volumeMissing(ref)));
  }

  /**
   * Containers that are not Hatchabot's on a runtime's volume, by its ref: a
   * copy made by hand, as a test says (HB-1743). A name alone is one running
   * with the volume read-write; listed only while one can still write, as
   * the local provider does (S14 review 1 #2).
   */
  readonly othersOn = new Map<string, Array<string | { name: string; state?: string; readOnly?: boolean }>>();
  async othersOnVolume(runtimeRef: string): Promise<string[]> {
    if (!this.awake || this.statusUnavailable) throw new ProviderError('mock container listing unavailable', "Couldn't ask Docker which containers have its volume.");
    return (this.othersOn.get(runtimeRef) ?? []).flatMap((c) => {
      const { name, state = 'running', readOnly = false } = typeof c === 'string' ? { name: c } : c;
      return ['created', 'running', 'paused', 'restarting'].includes(state) && !readOnly ? [name] : [];
    });
  }

  #execUnavailable(runtimeRef: string): ExecResult | undefined {
    const phase = this.#runtime(runtimeRef)?.phase;
    if (phase === 'running') return undefined;
    return { code: 1, stdout: '', stderr: !phase || phase === 'absent' ? 'No such container' : phase === 'restarting' || phase === 'paused' ? `container is ${phase}` : 'container is not running' };
  }

  /** Per-call exec options seen, in order (tests assert the timeouts long turns ask for). */
  execOpts: Array<{ timeoutMs?: number } | undefined> = [];
  async exec(runtimeRef: string, openclawArgv: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    this.execOpts.push(opts);
    this.execLog.push(openclawArgv);
    const unavailable = this.#execUnavailable(runtimeRef);
    if (unavailable) return unavailable;
    // Longest-prefix match lets tests program `pairing list` and
    // `pairing approve` independently.
    for (let n = openclawArgv.length; n > 0; n--) {
      const key = openclawArgv.slice(0, n).join(' ');
      // These keys belong to execShell and execShellOnVolume.
      if (/^(?:sh|stdin|sh-volume)(?: |$)/.test(key)) break;
      const canned = this.execResponses.get(key);
      if (canned) return canned;
    }
    // A gateway with no tasks answers an empty list, not nothing: a template
    // export refuses a task list it cannot read (#81).
    if (openclawArgv[0] === 'cron' && openclawArgv[1] === 'list') return { code: 0, stdout: '{"jobs":[]}', stderr: '' };
    if (EMPTY_REPLY_COMMANDS.some((command) => command.every((word, i) => openclawArgv[i] === word))) {
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'Unknown OpenClaw command in MockProvider' };
  }

  /**
   * What the usage reader (orchestrator/usage/usage.ts) finds in each container's
   * transcripts, keyed by runtimeRef ('*' for any): tests set per-call usage
   * here. A value that is an ExecResult is answered as-is (a failed read).
   */
  usage = new Map<string, unknown>();
  /**
   * What each web chat session holds (orchestrator/conversation/webChat.ts), keyed by the
   * store key agent:<slug>:web:<hex>: the messages the history reader would
   * print, raw (prefix and all). An ExecResult answers as-is (a failed read).
   */
  webChatSessions = new Map<string, unknown>();
  /**
   * Web chat turns (orchestrator/conversation/webChat.ts turnScript): each request as the
   * in-container client would get it, in order — and what it answers:
   * `webChatReply` (an ExecResult as-is, or a function of the request),
   * else the reply "ok".
   */
  webChatTurns: MockWebChatTurn[] = [];
  webChatReply: ExecResult | ((req: MockProvider['webChatTurns'][number]) => ExecResult | Promise<ExecResult>) | undefined;
  webChatTurnOpts: Array<{ timeoutMs?: number } | undefined> = [];
  /** Scripts (or the console membership operation name) sent with `secret` (over stdin in the real provider), in order. */
  secretShells: string[] = [];
  async execShell(runtimeRef: string, script: string, opts?: { timeoutMs?: number; secret?: boolean }): Promise<ExecResult> {
    return this.#shellAnswer(runtimeRef.split('#')[0]!, script, 'container', opts, this.#execUnavailable(runtimeRef));
  }

  /** A result or provider rejection for one recorded shell operation on this instance. */
  readonly shellAnswers = new Map<MockShellOperation, ExecResult | Error>();

  #shellAnswer(ref: string, script: string, scope: 'container' | 'volume', opts?: { timeoutMs?: number; secret?: boolean }, unavailable?: ExecResult) {
    const key = scope === 'volume' ? 'sh-volume' : 'sh';
    const op = findShellOperation(script, scope);
    const logEntry = op?.name === 'consoleConfigBatch' ? op.name : script;
    if (opts?.secret) this.secretShells.push(logEntry);
    if (unavailable) {
      this.execLog.push([key, logEntry]);
      return unavailable;
    }
    const exact = this.execResponses.get((opts?.secret ? 'stdin' : key) + ' ' + script);
    const override = exact ?? (op && this.shellAnswers.get(op.name));
    if (override instanceof Error) {
      this.execLog.push([key, logEntry]);
      throw override;
    }
    if (op?.recordsCall) return op.answer(this, script, ref, opts, override);
    this.execLog.push([key, logEntry]);
    if (override) return override;
    if (!op) return { code: 1, stdout: '', stderr: `Unknown shell operation in MockProvider (${scope}). Register an exact script answer or add a recording.` };
    return this.execResponses.get(key) ?? op.answer(this, script, ref, opts);
  }

  /** Refs whose volume is gone from the machine: every use of it says so (HB-0373). */
  readonly goneVolumes = new Set<string>();
  #volumeMissing(runtimeRef: string): boolean {
    const rt = this.#runtime(runtimeRef);
    return this.goneVolumes.has(runtimeRef) || (!this.stateStore.has(runtimeRef) && (!rt || rt.purged));
  }
  #gone(runtimeRef: string): ExecResult | undefined {
    return this.#volumeMissing(runtimeRef) ? { code: 1, stdout: '', stderr: VOLUME_GONE, volumeMissing: true } : undefined;
  }

  async execShellOnVolume(runtimeRef: string, script: string, _opts?: { readOnly?: boolean }): Promise<ExecResult> {
    const gone = this.#gone(runtimeRef);
    if (gone) return gone;
    return this.#shellAnswer(runtimeRef, script, 'volume');
  }

  /** What a volume stream would carry (tests set it); the argv is logged like a shell. */
  streamBytes: Buffer | undefined = undefined;
  streamFromVolume(runtimeRef: string, argv: string[]) {
    if (this.#volumeMissing(runtimeRef)) { const dead = new PassThrough(); queueMicrotask(() => dead.destroy(new VolumeGoneError('volume gone'))); return dead; }
    this.execLog.push(['stream', argv.join(' ')]);
    return Readable.from(this.streamBytes ? [this.streamBytes] : []);
  }

  /** Uploads as the mock saw them: the argv and the bytes; `writeFails` = the exit code to answer. */
  written: Array<{ argv: string[]; bytes: Buffer }> = [];
  writeFails = 0;
  async writeToVolume(runtimeRef: string, argv: string[], input: Buffer) {
    const gone = this.#gone(runtimeRef);
    if (gone) return gone;
    this.written.push({ argv, bytes: input });
    return { code: this.writeFails, stdout: '', stderr: this.writeFails ? 'refused' : '' };
  }

  /** Per-runtime overrides of what info() reports (containerGen, onAgentNetwork…). */
  /** Live cap changes, as docker update would see them. */
  /** `swap` is the allowance docker would actually get: withheld (absent) when the host has no compressed swap. */
  memoryUpdates: Array<{ runtimeRef: string; cap: string; swap?: string }> = [];
  async updateMemory(runtimeRef: string, cap: string, swap: string | undefined): Promise<void> {
    this.#require(runtimeRef);
    const given = swap && this.swapState.compressed ? swap : undefined;
    this.memoryUpdates.push(given ? { runtimeRef, cap, swap: given } : { runtimeRef, cap });
    // What docker update does: its record and the cgroup both take the new values.
    const b = (v: string) => { const m = /^(\d+(?:\.\d+)?)([mg])$/.exec(v); return m ? Math.round(Number(m[1]) * (m[2] === 'g' ? 1024 ** 3 : 1024 ** 2)) : 0; };
    const mem = b(cap), sw = given ? Math.min(b(given), mem) : 0;
    this.dockerLimits.set(runtimeRef, { memory: mem, memorySwap: mem + sw });
    if (!this.cgroupStuck.has(runtimeRef)) this.cgroupLimits.set(runtimeRef, { memoryMax: mem, swapMax: sw });
  }
  /** docker's record per runtime (set by provision and updateMemory; tests may set it). */
  dockerLimits = new Map<string, { memory: number; memorySwap: number }>();
  /** The cgroup's own values per runtime; tests set them to model a systemd reload (swapMax null = "max"). */
  cgroupLimits = new Map<string, { memoryMax: number | null; swapMax: number | null }>();
  /** Runtimes whose cgroup a docker update does not fix (to model a reassert that fails). */
  cgroupStuck = new Set<string>();
  /** Every memoryLimitsLive call's refs, in order (tests). */
  liveReads: string[][] = [];
  async memoryLimitsLive(runtimeRefs: string[], opts: { missing?: Set<string> } = {}) {
    this.liveReads.push([...runtimeRefs]);
    const out = new Map<string, import('./provider.js').LiveMemoryLimits>();
    for (const ref of runtimeRefs) {
      const rt = this.runtimes.get(ref);
      if (!rt || rt.phase === 'absent') { opts.missing?.add(ref); continue; }
      const d = this.dockerLimits.get(ref) ?? { memory: 3 * 1024 ** 3, memorySwap: 3 * 1024 ** 3 };
      const c = this.cgroupLimits.get(ref);
      out.set(ref, { running: rt.phase === 'running', dockerMemory: d.memory, dockerMemorySwap: d.memorySwap, ...(c ? { cgroup: c } : {}) });
    }
    return out;
  }
  /** What the host's swap looks like (tests set it); no swap by default. */
  swapState: CompressedSwap = { kind: 'none', compressed: false, why: 'This machine has no swap: agents get none until zswap (with a swap file) or zram is on.', swapDevices: [] };
  swapProbes = 0;
  async compressedSwap(): Promise<CompressedSwap> { this.swapProbes++; return this.swapState; }

  infoOverride = new Map<string, Partial<RuntimeInfo>>();
  async info(runtimeRef?: string): Promise<RuntimeInfo> {
    const timeZone = runtimeRef && this.runtimes.get(runtimeRef)?.spec.env?.TZ;
    return { imageId: 'mock-image', openclawVersion: 'mock', ...(timeZone ? { timeZone } : {}), ...(runtimeRef && (!runtimeRef.includes('#') || this.#runtime(runtimeRef)) ? this.infoOverride.get(runtimeRef.split('#')[0]!) : {}) };
  }
  /** One listing for many: counted, so a test can see a menu load did not inspect each. */
  versionListings = 0;
  async openclawVersions(runtimeRefs: string[]): Promise<Map<string, string>> {
    this.versionListings++;
    return new Map(runtimeRefs.map((ref) => [ref, this.infoOverride.get(ref)?.openclawVersion ?? 'mock'] as const));
  }

  /** What the mock image claims to carry; tests narrow it to check the "image lacks it" path. */
  imageChannels: string[] = ['slack', 'discord'];
  /** What the mock image says about its memory search engine (label embed-engine). */
  imageEmbedEngine: 'baked' | 'none' = 'baked';
  /** Other plugins the mock image bakes (label org.hatchabot.plugins). */
  imagePlugins: string[] = [];
  /** How the mock image says channel plugins are installed (label plugin-install). */
  imagePluginInstall: 'link' | 'npm' = 'link';
  /** What the mock image claims to run; tests set a 2026.8+ version to see the port paths. */
  imageOpenclawVersion = 'mock';
  /** The CPU its Docker runs on and its images are built for; tests set another for a runner. */
  platform = 'linux/amd64';
  async daemonPlatform() { return this.platform; }
  async currentImageInfo(image?: string): Promise<RuntimeInfo> {
    // A named tag answers with that tag's id from `tags` (tests set them), and none named is
    // the provider's image, as the real providers read it (HB-1557); one not in `tags` answers 'mock-image'.
    const ref = image ?? this.image;
    if (this.notHere.has(ref)) return {};
    const known = this.tags.find((t) => t.tag === ref) ?? this.tags.find((t) => t.imageId === ref && t.openclawVersion) ?? this.tags.find((t) => t.imageId === ref);
    return { platform: this.platform, imageId: known?.imageId ?? 'mock-image', buildInputs: known?.buildInputs, openclawVersion: known?.openclawVersion ?? this.imageOpenclawVersion, channels: this.imageChannels, embedEngine: this.imageEmbedEngine, plugins: this.imagePlugins, pluginInstall: this.imagePluginInstall };
  }

  tags: ImageTagInfo[] = [{ tag: 'hatchabot-runtime:latest', imageId: 'mock-image' }];
  /** Plain base tags a pull would find in the published registry. */
  publishedBases = new Set<string>();
  /** What a published base carries once pulled (its labels and layers), by tag; tests set it. */
  publishedInfo = new Map<string, Partial<ImageTagInfo>>();
  pulled: string[] = [];
  /** Images this daemon does not have (a new runner's): nothing is read of one until it is pulled, which works for a published one. */
  notHere = new Set<string>();
  async pullIfMissing(image = this.image, onPull?: (image: string) => void): Promise<{ image: string; pulled: boolean; problem?: string; unanswered?: boolean }> {
    if (!this.notHere.has(image)) return { image, pulled: false };
    onPull?.(image);
    if (!this.publishedBases.has(image)) return { image, pulled: false, problem: `pull access denied for ${image}` };
    this.pulled.push(image);
    this.tags = [...this.tags.filter((t) => t.tag !== image), { tag: image, imageId: `pulled-${image}`, ...this.publishedInfo.get(image) }];
    this.notHere.delete(image);
    return { image, pulled: true };
  }
  built: Array<{ tag: string; dockerfile: string; labels: Record<string, string> }> = [];
  buildFails = false;
  /** The user the images it builds run as (a test sets "root" for a line that hid the USER node). */
  buildRunsAs = 'node';
  /** The layers the images it builds have, when a test says (one not built on its base); else its base's and one more. */
  buildLayers: string[] | undefined = undefined;
  /** Labels a line in the lines sets, as a LABEL hidden in an escape would (a test sets Hatchabot's own); the build's own --label ones go over them, as docker does. */
  buildLabels: Record<string, string> = {};
  /** Each image's whole layer chain, user and labels, as docker would say (inspectImage), apart from what its listing shows. */
  #facts = new Map<string, { layers: string[]; user: string; labels: Record<string, string> }>();
  #factsOf(t: ImageTagInfo): { layers: string[]; user: string; labels: Record<string, string> } {
    return this.#facts.get(t.tag) ?? {
      layers: t.layers ?? [`sha256:${createHash('sha256').update(t.imageId).digest('hex')}`], user: 'node',
      // The labels its listing was read from.
      labels: {
        ...(t.buildInputs !== undefined ? { 'org.hatchabot.build-inputs': t.buildInputs } : {}),
        ...(t.extraPackages !== undefined ? { 'org.hatchabot.extra-packages': t.extraPackages.join(' ') } : {}),
        ...(t.derived !== undefined ? { 'org.hatchabot.derived': t.derived } : {}),
        ...(t.recipe !== undefined ? { 'org.hatchabot.recipe': t.recipe } : {}),
      },
    };
  }
  async inspectImage(ref: string): Promise<ImageFacts> {
    const t = this.tags.find((x) => x.tag === ref);
    if (!t) throw new ProviderError(`no such image ${ref}`, `Docker could not say what ${ref} is: No such image`);
    return { id: t.imageId, ...this.#factsOf(t) };
  }
  async ensureBaseImage(tag: string): Promise<boolean> {
    if (this.tags.some((t) => t.tag === tag)) return true;
    if (!this.publishedBases.has(tag)) return false;
    this.pulled.push(tag);
    this.tags.push({ tag, imageId: `pulled-${tag}`, ...this.publishedInfo.get(tag) });
    return true;
  }
  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>) {
    if (this.buildFails) return { ok: false, error: 'E: Unable to locate package' };
    this.built.push({ tag, dockerfile, labels });
    // As docker builds it: the base's labels and layers, its own labels over
    // them, and one layer more.
    const from = this.tags.find((t) => t.tag === /^FROM (\S+)/m.exec(dockerfile)?.[1]);
    const extra = labels['org.hatchabot.extra-packages'];
    const own = `sha256:${Buffer.from(tag).toString('hex').padEnd(64, '0').slice(0, 64)}`;
    this.#facts.set(tag, { layers: this.buildLayers ?? [...(from ? this.#factsOf(from).layers : []), own], user: this.buildRunsAs, labels: { ...(from ? this.#factsOf(from).labels : {}), ...this.buildLabels, ...labels } });
    this.tags = this.tags.filter((t) => t.tag !== tag);
    this.tags.push({
      tag, imageId: `built-${tag}`,
      ...(from?.buildInputs ? { buildInputs: from.buildInputs } : {}),
      ...(from?.layers ? { layers: [...from.layers, own] } : {}),
      // How it runs: the base's, as a recipe's build (its lines end USER node) leaves it.
      ...(from?.config ? { config: from.config } : {}),
      ...(extra !== undefined ? { extraPackages: extra.split(' ').filter(Boolean) } : {}),
      ...(labels['org.hatchabot.derived'] ? { derived: labels['org.hatchabot.derived'] } : {}),
      ...(labels['org.hatchabot.recipe'] ? { recipe: labels['org.hatchabot.recipe'] } : {}),
    });
    return { ok: true };
  }
  tagged: [string, string][] = [];
  async listImageTags() { return this.tags; }
  /** What docker stats would say; tests set it. */
  statsRows: import('./provider.js').ContainerStats[] = [];
  async stats() { return this.statsRows; }

  /** The embedding service, as tests see it: a status the test can set, and what start/stop did. */
  embedder: import('../embedder/embedder.js').EmbedderStatus = { embedder: 'absent', door: 'absent' };
  embedderSpecs: Array<import('../embedder/embedder.js').EmbedderSpec> = [];
  copyFromImageWorks = false;
  async copyFromImage(_image: string, _src: string, dest: string) {
    if (!this.copyFromImageWorks) return false;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(dest, 'copied-model');
    return true;
  }
  async ensureEmbedder(spec: import('../embedder/embedder.js').EmbedderSpec) {
    this.embedderSpecs.push(spec);
    // An engine on another memory limit is replaced, as the real one's is.
    const replaced = !!this.embedder.engineMemoryOff && this.embedder.embedder !== 'absent';
    this.embedder = { embedder: 'running', door: 'running', doorAddress: `${spec.doorBind}:${spec.doorPort}` };
    return replaced ? { ...this.embedder, engineReplaced: true } : this.embedder;
  }
  async embedderStatus() { return this.embedder; }
  /** Each agent's browser, as tests see it: agent container → running. */
  browsers = new Map<string, boolean>();
  browserSpecs: Array<import('./browserContainer.js').BrowserSpec> = [];
  /** The kept profile each browser runs on (Keep its logins), the volumes of them, and the browsers closed before they went. */
  browserLoginsOf = new Map<string, string>();
  loginVolumes = new Map<string, { agentContainer: string; agentId?: string; logins: string }>();
  browserCloses: string[] = [];
  profileBytes = new Map<string, number>();
  async ensureBrowser(spec: import('./browserContainer.js').BrowserSpec) {
    this.browserSpecs.push(spec);
    const same = (this.browserLoginsOf.get(spec.agentContainer) ?? '') === (spec.logins ?? '');
    if (this.browsers.get(spec.agentContainer) && same) return 'running' as const;
    this.browsers.set(spec.agentContainer, true);
    if (spec.logins) {
      this.browserLoginsOf.set(spec.agentContainer, spec.logins);
      const { browserLoginsVolume } = await import('./browserContainer.js');
      const v = browserLoginsVolume(spec.agentContainer, spec.logins);
      if (!this.loginVolumes.has(v)) this.loginVolumes.set(v, { agentContainer: spec.agentContainer, ...(spec.agentId ? { agentId: spec.agentId } : {}), logins: spec.logins });
    } else this.browserLoginsOf.delete(spec.agentContainer);
    return 'started' as const;
  }
  async stopBrowser(agentContainer: string) { this.#closeKept(agentContainer); this.browsers.delete(agentContainer); this.browserLoginsOf.delete(agentContainer); }
  async listBrowsers() {
    return [...this.browsers].map(([agentContainer, running]) => {
      const logins = this.browserLoginsOf.get(agentContainer);
      return { name: `${agentContainer}-browser`, agentContainer, running, ...(logins ? { logins } : {}) };
    });
  }
  async listBrowserLogins() { return [...this.loginVolumes].map(([name, v]) => ({ name, ...v })); }
  /** Refused, as Docker does, while a browser runs on it. */
  async removeBrowserLogins(volume: string) {
    const v = this.loginVolumes.get(volume);
    if (!v) return true;
    if (this.browsers.has(v.agentContainer) && this.browserLoginsOf.get(v.agentContainer) === v.logins) return false;
    this.loginVolumes.delete(volume);
    return true;
  }
  async browserProfileBytes(agentContainer: string) { return this.browsers.get(agentContainer) ? this.profileBytes.get(agentContainer) ?? 31 * 1024 * 1024 : undefined; }
  /** Its Chromium cannot be asked: as a browser that does not say. */
  async browserVersion(_agentContainer: string): Promise<string | undefined> { return undefined; }
  /** Each sign-in panel's relay, as tests drive it: what was sent to it, and a way to answer or end it. */
  panelRelays: Array<{ agentContainer: string; sent: Array<{ id: number; method: string; params?: Record<string, unknown> }>; emit: (m: Record<string, unknown>) => void; end: (detail?: string) => void; closed: boolean }> = [];
  openBrowserPanel(agentContainer: string): import('./browserPanelRelay.js').BrowserPanelChannel {
    let onMessage: (m: Record<string, unknown>) => void = () => {};
    let onClose: (detail: string) => void = () => {};
    const r = {
      agentContainer, sent: [] as Array<{ id: number; method: string; params?: Record<string, unknown> }>, closed: false,
      emit: (m: Record<string, unknown>) => { if (!r.closed) onMessage(m); },
      end: (detail = '') => { if (r.closed) return; r.closed = true; onClose(detail); },
    };
    this.panelRelays.push(r);
    return {
      send: (msg) => { if (!r.closed) r.sent.push(msg); },
      onMessage: (fn) => { onMessage = fn; },
      onClose: (fn) => { onClose = fn; },
      close: () => r.end(''),
    };
  }
  /** A runner's key-file copies: the keys file's contents at each copy. */
  pushedKeys: string[] = [];
  async pushEmbedKeys(files: import('../embedder/embedder.js').EmbedKeyFiles) {
    const { readFileSync } = await import('node:fs');
    this.pushedKeys.push(readFileSync(files.keysFile, 'utf8'));
  }
  /** Tests: a runner asleep. */
  awake = true;
  async reachable() { return this.awake; }
  /** Tests: one reached through another machine, whose own address nothing here can test. */
  untested = false;
  async takesConnections() { return this.untested ? undefined : this.awake; }
  /** Its host removed: it holds nothing for the process. */
  dispose(): void {}
  /** Tests: a Stop docker refuses (a hung daemon). */
  failStopEmbedder = false;
  async stopEmbedder() {
    if (this.failStopEmbedder) throw new Error('mock: docker would not stop the service');
    this.embedder = { embedder: 'absent', door: 'absent' };
  }
  /** Tests: the service removed for good (its volumes and network too). */
  embedderRemoved = false;
  async removeEmbedder() {
    await this.stopEmbedder();
    this.embedderRemoved = true;
  }
  /** What docker stats would say about the engine (tests set it). */
  embedderStatsRow: import('./provider.js').ContainerStats | undefined = undefined;
  async embedderStats() { return this.embedderStatsRow; }
  async tagImage(from: string, to: string) {
    this.tagged.push([from, to]);
    // As docker does: `to` now names the image `from` names (a name, or an image's id).
    const src = this.tags.find((t) => t.tag === from) ?? this.tags.find((t) => t.imageId === from);
    if (!src) return;
    const facts = this.#facts.get(src.tag);
    if (facts) this.#facts.set(to, facts); else this.#facts.delete(to);
    this.tags = [...this.tags.filter((t) => t.tag !== to), { ...src, tag: to }];
  }
  removed: string[] = [];
  async imageHistory() { return [{ step: 'RUN npm i -g openclaw@mock', size: '100MB' }]; }
  /** Containers on images, as `docker ps -a` has them; imagesInUseFails makes that many calls throw. */
  imageContainers: { name: string; imageId: string; state: string }[] = [];
  imagesInUseFails = 0;
  async imagesInUse() {
    if (this.imagesInUseFails > 0) { this.imagesInUseFails--; throw new ProviderError('docker did not answer', 'Docker did not answer.'); }
    return { containers: this.imageContainers, tags: this.tags.map((t) => ({ tag: t.tag, imageId: t.imageId })) };
  }
  async removeImageTag(ref: string) {
    // As Docker does: a name it does not have is refused, and a container
    // holds an image's last tag, not one of several.
    if (!this.tags.some((t) => t.tag === ref)) throw new ProviderError(`rmi failed: Error response from daemon: No such image: ${ref}`, `Couldn't remove ${ref}.`);
    const id = this.tags.find((t) => t.tag === ref)?.imageId;
    if (this.imageContainers.some((c) => c.imageId === id) && this.tags.filter((t) => t.imageId === id).length === 1) {
      throw new ProviderError(`rmi failed: conflict on ${ref}`, 'A container (possibly stopped or archived) still runs on that image.');
    }
    this.removed.push(ref); this.tags = this.tags.filter((t) => t.tag !== ref); this.#facts.delete(ref);
  }

  modelCallLines = '';
  async modelCallLog(): Promise<string> { return this.modelCallLines; }

  async logs(): Promise<string> {
    return '';
  }

  /** In-memory "volumes" so transfer round-trips are testable. */
  readonly stateStore = new Map<string, Buffer>();

  /**
   * A volume on this Docker for an agent a test put in the store with its
   * runtime already, as an earlier setup left it: empty, as a new one is. A
   * setup's or rebuild's first look finds it, as the real Docker would
   * (HB-1739); one never made here is missing.
   */
  seedVolume(runtimeRef: string): void {
    this.goneVolumes.delete(runtimeRef);
    if (!this.stateStore.has(runtimeRef)) this.stateStore.set(runtimeRef, gzipSync(Buffer.alloc(1024)));
  }

  async inspectPortableState(runtimeRef: string, portable: PortableCopyConfig, options?: { skipSize?: boolean; signal?: AbortSignal }): Promise<PortableStateInspection> {
    const data = this.#savedState(runtimeRef);
    if (!this.#archivedVolume(data)) return { bytes: data.length, omittedEnv: [] };
    return JSON.parse((await mockPortableState(data, portable, options?.skipSize ? 'inspect' : true, options?.signal)).toString());
  }

  async exportState(runtimeRef: string, portable?: PortableCopyConfig): Promise<Buffer> {
    const data = this.#savedState(runtimeRef);
    return portable && this.#archivedVolume(data) ? mockPortableState(data, portable, false) : Buffer.from(data);
  }

  #archivedVolume(data: Buffer): boolean {
    // Older tests use opaque memory bytes. Docker snapshots are gzip archives.
    return data[0] === 0x1f && data[1] === 0x8b && data[2] === 8 && !data.equals(EMPTY_VOLUME);
  }

  #savedState(runtimeRef: string): Buffer {
    if (this.#volumeMissing(runtimeRef)) throw new VolumeGoneError(`volume of ${runtimeRef} does not exist`);
    const saved = this.stateStore.get(runtimeRef);
    return saved ?? EMPTY_VOLUME;
  }

  /** Through exportState, so a test that replaces it decides this too. */
  async exportStateToFile(runtimeRef: string, file: string, portable?: PortableCopyConfig, signal?: AbortSignal): Promise<void> {
    await writeFile(file, await this.exportState(runtimeRef, portable), { mode: 0o600, signal });
  }

  async importState(runtimeRef: string, data: Buffer): Promise<void> {
    // Existing mock callers also store opaque fixture bytes. For a gzip
    // snapshot, consume the complete stream before replacing any state: its
    // trailer is where a truncated transfer or checksum error is reported.
    if (data[0] === 0x1f && data[1] === 0x8b && data[2] === 8) {
      const unpack = createGunzip();
      unpack.end(data);
      try {
        for await (const _chunk of unpack) { /* validate without retaining the expanded copy */ }
      } catch {
        throw new VolumeUntouchedError('invalid gzip archive', 'The archive is damaged. The previous state is intact.');
      }
    }
    // Docker's restore mounts a named volume, creating it even before the agent container exists.
    if (this.goneVolumes.delete(runtimeRef)) this.#clearVolume(runtimeRef);
    const rt = this.#runtime(runtimeRef);
    if (rt) rt.purged = false;
    this.stateStore.set(runtimeRef, Buffer.from(data));
  }

  /** Through importState, likewise. What the last call said about its source (tests). */
  lastImportOwnCopy: boolean | undefined = undefined;
  async importStateFromFile(runtimeRef: string, file: string, opts?: { ownCopy?: boolean }): Promise<void> {
    this.lastImportOwnCopy = opts?.ownCopy;
    await this.importState(runtimeRef, await readFile(file));
  }

  readonly workspaceStore = new Map<string, Buffer>();

  async importWorkspace(runtimeRef: string, slug: string, data: Buffer): Promise<void> {
    if (this.#volumeMissing(runtimeRef)) throw new VolumeGoneError(`volume of ${runtimeRef} does not exist`);
    this.workspaceStore.set(`${runtimeRef}:${slug}`, data);
  }

  #require(runtimeRef: string): MockRuntime {
    const rt = this.#runtime(runtimeRef);
    if (!rt || rt.phase === 'absent') {
      throw new ProviderError(`unknown runtime ${runtimeRef}`, 'That agent is no longer available.');
    }
    return rt;
  }
}
