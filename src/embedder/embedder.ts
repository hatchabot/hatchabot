/**
 * One embedding service per machine, for every agent's semantic memory
 * search, instead of an engine baked into each agent (~290 MiB each;
 * docs/embedder-and-openclaw-port-design.md). Two containers:
 *
 *   agent ── POST /v1/embeddings (Bearer: its embed key) ──► embed door
 *                                                              │ keys, limits
 *                                                              ▼
 *                                              embedder (llama.cpp + EmbeddingGemma)
 *
 * Both sit on an internal docker network; only the door is published, on the
 * address agents reach this machine at. The door is its own process so the
 * control plane can restart (every deploy) without memory search pausing.
 * Hatchabot's part: the model file, the server's key, the door's key file
 * (one hash per live agent), and a health loop that restarts what fell over.
 *
 * Nothing uses the service until an agent is switched to it (step 2).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { EmbedderUntouchedError, type RuntimeProvider } from '../providers/provider.js';
import type { SecretStore } from '../secrets/secretStore.js';
import type { Store } from '../store/store.js';
import { processAlive } from '../domain/processAlive.js';
import { keyedLock, revisions, underWay } from '../util/queues.js';

/** llama.cpp's server image, by digest (proven 2026-09-18 on arm64 and amd64). */
export const EMBEDDER_IMAGE = 'ghcr.io/ggml-org/llama.cpp:server@sha256:f26a6403915b6131b903717458aeeadd2527d2a6b8bf64bc9264bc6d16a40474';
/** The same EmbeddingGemma file the runtime images bake: 768-dimension vectors. */
export const EMBED_MODEL_FILE = 'embeddinggemma-300m-qat-Q8_0.gguf';
export const EMBED_MODEL_URL = 'https://huggingface.co/ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/resolve/main/embeddinggemma-300m-qat-Q8_0.gguf';
export const EMBED_MODEL_SHA256 = '6fa0c02a9c302be6f977521d399b4de3a46310a4f2621ee0063747881b673f67';
/** Where the runtime image keeps its copy (docker/Dockerfile.runtime). */
export const EMBED_MODEL_IN_IMAGE = `/opt/agentclaw/models/${EMBED_MODEL_FILE}`;
export const EMBED_MODEL_ALIAS = 'embeddinggemma';
/** The server's own key: a machine secret, known to Hatchabot and the door. */
export const EMBEDDER_KEY_REF = 'embedder/key';

export interface EmbedderSpec {
  image: string;
  /** Host path of the model file, mounted read-only. */
  modelPath: string;
  modelAlias: string;
  /** The server's key (llama-server --api-key). */
  key: string;
  /** The door: the runtime image's node, this script, and where it listens. */
  doorImage: string;
  doorScript: string;
  doorPort: number;
  /** Host address the door is published on — where agents reach this machine. */
  doorBind: string;
  /** Host path of the keys file (sha256 → agent id), mounted read-only. */
  keysFile: string;
  /** Host path of the file holding the server's key (0600, beside keysFile). */
  serverKeyFile: string;
  perMin: number;
  /** Request bodies a minute, per key, in MB (HB-0026). */
  mbPerMin: number;
  /** Run the door as this user so it can read the 0600 keys file. */
  uid: number;
  gid: number;
  /** The model's checksum, so a runner's copy is compared without hashing this one again. */
  modelSha256?: string;
}

/** What a runner's copy of the key files needs: the files, an image with a shell to write them, their owner. */
export type EmbedKeyFiles = Pick<EmbedderSpec, 'keysFile' | 'serverKeyFile' | 'doorImage' | 'uid' | 'gid'>;

export type ContainerState = 'running' | 'stopped' | 'absent';
export interface EmbedderStatus {
  embedder: ContainerState;
  door: ContainerState;
  /** `host:port` agents call, when the door is published. */
  doorAddress?: string;
  /**
   * The engine runs on another memory limit than the one asked for now (a
   * limit changed since it started): the health loop starts it again, and the
   * start replaces it (HB-1021).
   */
  engineMemoryOff?: boolean;
  /** From a start: it replaced the engine (on another key or memory limit). */
  engineReplaced?: boolean;
}

export interface EmbedderServiceOpts {
  /** The host's provider (lazily: hosts are resolved per request). */
  provider: () => RuntimeProvider;
  /**
   * A runner's service: its own state directory, only its own agents' keys,
   * and the key files copied over to it whenever they change. Absent: this
   * machine's service (guests and an external server are this machine's only).
   */
  hostId?: string;
  /** This machine's host id: its service also holds keys minted before keys named a host. */
  localHostId?: () => string | undefined;
  secrets: SecretStore;
  store: Store;
  dataDir: string;
  /** Today's runtime image — the model is copied out of it, so nothing downloads. */
  runtimeImage: string;
  doorScript: string;
  /** Where agents reach this machine (the docker bridge gateway; loopback on Docker Desktop). */
  doorBind: () => Promise<string>;
  log?: (event: string, detail: Record<string, unknown>) => void;
  /** Tests: the checksum of their stand-in model file. */
  modelSha256?: string;
  modelUrl?: string;
}

export interface EmbedderView extends EmbedderStatus {
  /** The owner turned it on; the health loop keeps it up. */
  enabled: boolean;
  modelPresent: boolean;
  /** An external server (HATCHABOT_EMBED_URL) is used instead of a container. */
  external?: string;
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

/**
 * The model fetch under way for each model file. This machine's service and
 * every runner's share one file (models/ in the data folder): two starting
 * at once removed each other's half-made copy (HB-0346). One fetch per file
 * at a time; the next finds it there and checked.
 */
const modelTurns = keyedLock();

/**
 * Half-made copies of `dest` whose maker is gone: a restart during a copy
 * or a 30-minute download left one (up to the model's size) for good. The
 * caller holds the file's turn, so none of this process's is under way; a
 * live process's is left alone.
 */
function clearStaleParts(dest: string): void {
  const dir = join(dest, '..'), base = basename(dest);
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (n === `${base}.part`) { rmSync(join(dir, n), { force: true }); continue; }
    if (!n.startsWith(`${base}.`) || !n.endsWith('.part')) continue;
    const pid = Number(/^\.(\d+)\.[0-9a-f]+\.part$/.exec(n.slice(base.length))?.[1]);
    if (!pid) continue;
    // This process's own is left over: the caller holds the file's turn.
    if (pid === process.pid || !processAlive(pid)) rmSync(join(dir, n), { force: true });
  }
}

export class EmbedderService {
  readonly #o: EmbedderServiceOpts;
  #busy: Promise<unknown> = Promise.resolve();
  constructor(opts: EmbedderServiceOpts) { this.#o = opts; }

  get hostId(): string | undefined { return this.#o.hostId; }
  get dir(): string { return this.#o.hostId ? join(this.#o.dataDir, 'embed-hosts', this.#o.hostId) : join(this.#o.dataDir, 'embed'); }
  get enabledFile(): string { return join(this.dir, 'enabled'); }
  get keysFile(): string { return join(this.dir, 'keys.json'); }
  /**
   * Guests: named keys for callers that are not this Hatchabot's agents — the
   * other tenants of a shared host, each pointed at this machine's door with
   * HATCHABOT_EMBED_URL and its own key (one engine per host, docs/shared-host.md).
   * The door treats a guest like an agent: its key, its rate limit, its log line.
   */
  get guestsFile(): string { return join(this.dir, 'guests.json'); }
  #guests(): Record<string, { hash: string; addedAt: string }> {
    try { return JSON.parse(readFileSync(this.guestsFile, 'utf8')) as Record<string, { hash: string; addedAt: string }>; } catch { return {}; }
  }
  #writeGuests(g: Record<string, { hash: string; addedAt: string }>): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.guestsFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(g), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.guestsFile);
  }
  listGuests(): Array<{ name: string; addedAt: string }> {
    return Object.entries(this.#guests()).map(([name, g]) => ({ name, addedAt: g.addedAt })).sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Mint a guest's key: returned once, only its hash is kept. A name in use gets a NEW key (rotation). */
  addGuest(name: string): string {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new Error('A guest name is 1–32 lowercase letters, digits or dashes.');
    const key = randomBytes(24).toString('base64url');
    const g = this.#guests();
    g[name] = { hash: embedKeyHash(key), addedAt: new Date().toISOString() };
    this.#writeGuests(g);
    this.syncKeys();
    return key;
  }
  removeGuest(name: string): boolean {
    const g = this.#guests();
    if (!Object.hasOwn(g, name)) return false;
    delete g[name];
    this.#writeGuests(g);
    this.syncKeys();
    return true;
  }
  /** The server's key: a file, never an argument (argv is world-readable in /proc). */
  get serverKeyFile(): string { return join(this.dir, 'server-key'); }
  get modelPath(): string { return join(this.#o.dataDir, 'models', EMBED_MODEL_FILE); }
  get external(): string | undefined { return this.#o.hostId ? undefined : process.env.HATCHABOT_EMBED_URL?.trim() || undefined; }
  get enabled(): boolean { return existsSync(this.enabledFile); }
  /** Written by Stop: the machine owner turned the service off on purpose,
   *  as opposed to a fresh install where nobody has touched it yet. */
  get stoppedFile(): string { return join(this.dir, 'stopped'); }
  get stoppedByOwner(): boolean { return existsSync(this.stoppedFile); }
  get doorPort(): number { return Number(process.env.HATCHABOT_EMBED_PORT) || 8093; }

  /** One operation at a time: a health tick must not race a Stop. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#busy.then(fn, fn);
    this.#busy = next.catch(() => {});
    return next;
  }

  async status(): Promise<EmbedderView> {
    const embedding = this.#o.provider().embedding;
    const s = embedding ? await embedding.embedderStatus().catch(() => ({ embedder: 'absent', door: 'absent' } as EmbedderStatus)) : { embedder: 'absent' as const, door: 'absent' as const };
    return { ...s, enabled: this.enabled, modelPresent: existsSync(this.modelPath), external: this.external };
  }

  /** The model file: out of the runtime image if possible, else downloaded — checked either way. */
  ensureModel(): Promise<void> {
    const dest = this.modelPath;
    return modelTurns.run(dest, () => this.#ensureModelNow(dest));
  }
  async #ensureModelNow(dest: string): Promise<void> {
    const want = this.#o.modelSha256 ?? EMBED_MODEL_SHA256;
    mkdirSync(join(dest, '..'), { recursive: true });
    clearStaleParts(dest);
    if (existsSync(dest)) {
      if ((await sha256File(dest)) === want) return;
      rmSync(dest, { force: true }); // a refetch that fails must not leave it looking present
    }
    // Made under a name of its own and renamed into place once checked: the
    // file at `dest` is always whole, for a runner's start reading it to copy.
    const part = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.part`;
    try {
      const images = this.#o.provider().images;
      if (images && (await images.copyFromImage(this.#o.runtimeImage, EMBED_MODEL_IN_IMAGE, part).catch(() => false))) {
        if ((await sha256File(part).catch(() => '')) === want) {
          renameSync(part, dest);
          this.#o.log?.('embedder.model_copied', { from: this.#o.runtimeImage });
          return;
        }
        rmSync(part, { force: true });
      }
      const url = this.#o.modelUrl ?? EMBED_MODEL_URL;
      this.#o.log?.('embedder.model_download', { url });
      const res = await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) });
      if (!res.ok || !res.body) throw new Error(`model download failed: ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(part));
      const got = await sha256File(part);
      if (got !== want) throw new Error(`model checksum mismatch: ${got}`);
      renameSync(part, dest);
    } finally {
      rmSync(part, { force: true });
    }
  }

  /** The door's key file: every live agent's key hash. Rewritten whenever keys change. */
  syncKeys(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Every agent that still exists: a STOPPED one cannot call, and must find
    // its key valid when started again without a rebuild (27th audit). Only
    // archive and delete retire a key (setAgentState drops the row).
    const gone = new Set(['ARCHIVED', 'DELETING', 'DELETED']);
    // Only this machine's agents: a key is minted for the host the build is
    // for, and a runner's door must not open for an agent elsewhere.
    const local = this.#o.hostId ? undefined : this.#o.localHostId?.();
    const mine = (h: string | null | undefined) => (this.#o.hostId ? h === this.#o.hostId : !h || h === local);
    const keys: Record<string, string> = {};
    for (const t of this.#o.store.listEmbedTokens()) if (!gone.has(t.state) && mine(t.hostId)) keys[t.tokenHash] = t.agentId;
    if (!this.#o.hostId) for (const [name, g] of Object.entries(this.#guests())) keys[g.hash] = `guest:${name}`;
    const body = JSON.stringify(keys);
    if (body !== this.#written) { this.#written = body; this.#keyChanges.bump('keys'); }
    const tmp = `${this.keysFile}.tmp`;
    writeFileSync(tmp, body, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.keysFile); // atomic: the door never reads a half-written file
    if (this.#o.hostId && this.enabled && !this.#removing.has() && body !== this.#pushed) this.#pushLater = this.#pushKeys(body);
  }

  /**
   * What syncKeys last wrote, and its changes (one key, `keys`, bumped by
   * each): a start, one at a time (#serial), tells by its check whether keys
   * changed while it copied them.
   */
  #written: string | undefined;
  readonly #keyChanges = revisions();
  /** A runner's door reads its own copy: what was last copied there, and the copy under way. */
  #pushed: string | undefined;
  #pushLater: Promise<void> = Promise.resolve();
  /** Moved on by remove: a copy queued before it is not made after it (HB-0349). */
  #epoch = 0;
  /** Held while remove runs: a key change meanwhile queues no copy, which would land after the volumes went. */
  readonly #removing = underWay();
  #pushKeys(body: string): Promise<void> {
    const epoch = this.#epoch;
    const next = this.#pushLater.catch(() => {}).then(async () => {
      if (epoch !== this.#epoch || body === this.#pushed) return;
      await this.#o.provider().runner?.pushEmbedKeys(this.#keyFiles());
      if (epoch === this.#epoch) this.#pushed = body;
    });
    next.catch((err) => this.#o.log?.('embedder.keys_push_failed', { host: this.#o.hostId, error: String(err).slice(0, 200) }));
    return next;
  }
  /** The keys file written, and on a runner copied there: a build waits for its key to work. */
  async syncKeysNow(): Promise<void> {
    this.syncKeys();
    await this.#pushLater;
  }
  #keyFiles(): EmbedKeyFiles {
    return {
      keysFile: this.keysFile, serverKeyFile: this.serverKeyFile, doorImage: this.#o.runtimeImage,
      uid: typeof process.getuid === 'function' ? process.getuid() : 1000,
      gid: typeof process.getgid === 'function' ? process.getgid() : 1000,
    };
  }

  async #key(): Promise<string> {
    // A runner's engine has its own key: one machine's key opens no other's engine.
    const ref = this.#o.hostId ? `${EMBEDDER_KEY_REF}/${this.#o.hostId}` : EMBEDDER_KEY_REF;
    try { return await this.#o.secrets.get(ref); } catch { /* first start */ }
    const key = randomBytes(24).toString('base64url');
    await this.#o.secrets.put(ref, key);
    return key;
  }

  async #spec(): Promise<EmbedderSpec> {
    const key = await this.#key();
    writeFileSync(this.serverKeyFile, `${key}\n`, { mode: 0o600 });
    chmodSync(this.serverKeyFile, 0o600);
    return {
      image: process.env.HATCHABOT_EMBEDDER_IMAGE?.trim() || EMBEDDER_IMAGE,
      modelPath: this.modelPath,
      modelAlias: EMBED_MODEL_ALIAS,
      key,
      serverKeyFile: this.serverKeyFile,
      doorImage: this.#o.runtimeImage,
      doorScript: this.#o.doorScript,
      doorPort: this.doorPort,
      doorBind: (!this.#o.hostId && process.env.HATCHABOT_EMBED_BIND?.trim()) || (await this.#o.doorBind()),
      keysFile: this.keysFile,
      perMin: Number(process.env.HATCHABOT_EMBED_PER_MIN) || 600,
      mbPerMin: Number(process.env.HATCHABOT_EMBED_MB_PER_MIN) || 8,
      uid: typeof process.getuid === 'function' ? process.getuid() : 1000,
      gid: typeof process.getgid === 'function' ? process.getgid() : 1000,
      modelSha256: this.#o.modelSha256 ?? EMBED_MODEL_SHA256,
    };
  }

  /**
   * Bring both containers up (idempotent) and remember that they should stay
   * up. `onlyIfEnabled` (the health loop): a Stop that landed meanwhile wins.
   */
  start(opts: { onlyIfEnabled?: boolean } = {}): Promise<EmbedderView> {
    return this.#serial(() => this.#startLocked(opts));
  }
  /**
   * The start itself, for a caller that already holds the turn. `limit`: the
   * health loop's start of an engine off its memory limit, told whether the
   * engine was replaced.
   */
  async #startLocked(opts: { onlyIfEnabled?: boolean; limit?: { replaced?: boolean } } = {}): Promise<EmbedderView> {
    {
      if (opts.onlyIfEnabled && !this.enabled) return this.status();
      if (this.external) throw new Error(`An external embedding server is configured (HATCHABOT_EMBED_URL=${this.external}); nothing to start here.`);
      const embedding = this.#o.provider().embedding;
      if (!embedding) throw new Error('This host cannot run the embedding service.');
      await this.ensureModel();
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.syncKeys();
      const keyCheck = this.#keyChanges.begin('keys'), body = this.#written;
      const spec = await this.#spec();
      let s: EmbedderStatus;
      try {
        s = await embedding.ensureEmbedder(spec);
      } catch (err) {
        // Half up is worse than down: nothing would manage what was left running.
        // But the limit's start that failed before it changed anything (the old
        // engine Docker would not remove, a runner's files not copied) took a
        // service that was serving down, on its old limit (HB-1021 review):
        // left up instead, and the next tick tries again.
        if (!(opts.limit && err instanceof EmbedderUntouchedError)) await embedding.stopEmbedder().catch(() => {});
        throw err;
      }
      if (opts.limit) opts.limit.replaced = !!s.engineReplaced;
      writeFileSync(this.enabledFile, `${new Date().toISOString()}\n`);
      rmSync(this.stoppedFile, { force: true });
      // The start copied the key files to a runner as they stood. Keys that
      // changed meanwhile (a key retired while a first start ran, when
      // syncKeys does not push) were not taken as copied: the door kept a
      // retired key valid (B067). Which copy landed there last is then
      // unknown, so they are copied again, whatever was pushed since.
      const unchanged = keyCheck.current();
      keyCheck.end();
      if (this.#o.hostId) {
        if (unchanged) this.#pushed = body;
        else {
          this.#pushed = undefined;
          const next = this.#pushLater.catch(() => {}).then(async () => {
            const now = this.#written;
            await this.#o.provider().runner?.pushEmbedKeys(this.#keyFiles());
            this.#pushed = now;
          });
          this.#pushLater = next;
          await next.catch((err) => this.#o.log?.('embedder.keys_push_failed', { host: this.#o.hostId, error: String(err).slice(0, 200) }));
        }
      }
      this.#o.log?.('embedder.started', { door: s.doorAddress, ...(this.#o.hostId ? { host: this.#o.hostId } : {}) });
      return this.status();
    }
  }

  /** Stop, and remember it: the containers first, the record only once they are down (a hung daemon leaves the record honest). */
  stop(): Promise<EmbedderView> {
    return this.#serial(async () => {
      await this.#o.provider().embedding?.stopEmbedder();
      rmSync(this.enabledFile, { force: true });
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.stoppedFile, `${new Date().toISOString()}\n`);
      this.#o.log?.('embedder.stopped', {});
      return this.status();
    });
  }

  /**
   * A runner removed from this Hatchabot (2026-10-09): its containers,
   * volumes and network there when `onMachine` (it answers, and is not this
   * machine's Docker under another name), then its key and state here either
   * way. Deleting a runner used to leave all of it. Says what could not be
   * removed on the machine, if anything.
   */
  remove(onMachine: boolean): Promise<{ leftThere?: string }> {
    return this.#serial(async () => {
      if (!this.#o.hostId) throw new Error('This machine\'s own service is not removed.');
      // A key copy to the runner that is waiting is dropped, and the one under
      // way lands before the volumes go: it used to land after, and made the
      // runner's key volume again, holding the retired key (HB-0349). Nothing
      // goes there when the runner did not answer, so that removal does not
      // wait on a copy that may hang until its timeout.
      this.#epoch++;
      const removing = this.#removing.enter();
      let leftThere: string | undefined;
      try {
        if (onMachine) {
          await this.#pushLater.catch(() => {});
          try { await this.#o.provider().embedding?.removeEmbedder(); }
          catch (err) { leftThere = (err instanceof Error ? err.message : String(err)).slice(0, 200); }
        }
        await this.#o.secrets.delete(`${EMBEDDER_KEY_REF}/${this.#o.hostId}`).catch(() => {});
        rmSync(this.dir, { recursive: true, force: true });
      } finally {
        // Gone with the folder: its enabled file no longer asks for copies.
        removing();
      }
      this.#pushed = undefined;
      this.#o.log?.('embedder.removed', { host: this.#o.hostId, onMachine, ...(leftThere ? { leftThere } : {}) });
      return leftThere ? { leftThere } : {};
    });
  }

  /** Stop and start as ONE turn: a Stop that lands meanwhile is not undone by the start half (30th audit). */
  restart(): Promise<EmbedderView> {
    return this.#serial(async () => {
      await this.#o.provider().embedding?.stopEmbedder();
      if (!this.enabled) return this.status();
      return this.#startLocked({ onlyIfEnabled: true });
    });
  }

  /** The health loop: an enabled service that fell over comes back. */
  async healthTick(): Promise<'ok' | 'restarted' | 'off' | 'unreachable'> {
    if (!this.enabled || this.external) return 'off';
    // A runner asleep (a laptop) is not a service that fell over.
    const p = this.#o.provider();
    if (p.runner && !(await p.runner.reachable())) return 'unreachable';
    const s = await this.status();
    if (s.embedder === 'running' && s.door === 'running') {
      this.syncKeys(); // archive and delete rewrite the file at once (store.onEmbedKeyRetired); this catches any other change
      // On another memory limit than the one asked for now: a runner's engine
      // (no boot start visits one), or this machine's after a Restart Docker
      // refused, kept its old limit until it fell over (HB-1021). A start, not
      // a restart: it replaces the engine only, keeps the door, and finds
      // nothing to do where a Restart got there first.
      if (s.engineMemoryOff) {
        // At work (a re-index under way): left to it until a tick finds it
        // idle, as the memory restart below is, with no bound, as there. No
        // reading at all (stats Docker would not give) is not known busy, and
        // does not hold the new limit back.
        const busy = await this.#o.provider().embedding?.embedderStats().catch(() => undefined);
        if (busy && busy.cpuPct >= 5) return 'ok';
        const limit: { replaced?: boolean } = {};
        await this.#serial(() => this.#startLocked({ onlyIfEnabled: true, limit }));
        // Said as it went: a Stop or a Restart that landed between the look
        // and the start left nothing to replace.
        if (!limit.replaced) return this.enabled ? 'ok' : 'off';
        this.#o.log?.('embedder.limit_restart', {});
        return 'restarted';
      }
      // The engine grows under load and never gives the memory back: after
      // the fleet's overnight re-index it sat at its 2 GiB cap, idle, one big
      // request from being killed (2026-09-24; a restart returned it to
      // ~360 MiB). It holds nothing between calls, so when it is over 80 % of
      // its limit AND idle, restart it — a few seconds of 502s that the
      // re-index step already retries through.
      const st = await this.#o.provider().embedding?.embedderStats().catch(() => undefined);
      if (st && st.memLimitBytes > 0 && st.memBytes > 0.8 * st.memLimitBytes && st.cpuPct < 5) {
        this.#o.log?.('embedder.memory_restart', { memBytes: st.memBytes, memLimitBytes: st.memLimitBytes });
        await this.restart();
        return 'restarted';
      }
      return 'ok';
    }
    this.#o.log?.('embedder.unhealthy', { embedder: s.embedder, door: s.door });
    await this.start({ onlyIfEnabled: true });
    return this.enabled ? 'restarted' : 'off';
  }
}

/**
 * At boot: a machine whose runtime image carries no engine (every image since
 * 2026.9.6) needs the service for every agent, so an untouched service comes
 * up with Hatchabot instead of waiting for a rebuild to trip over it (Chris,
 * 2026-09-25: the tool comes up by itself). A service the owner stopped stays
 * stopped; an external server needs no start; an enabled one is started again
 * (idempotent: a door with the same configuration is kept, an engine wearing
 * an old key is replaced).
 */
export async function bootStartEmbedder(o: {
  embedder: EmbedderService;
  localHostId: () => string | undefined;
  imageInfo: (hostId: string) => Promise<{ embedEngine?: string } | undefined>;
  log?: (event: string, detail: Record<string, unknown>) => void;
}): Promise<'started' | 'stopped-by-owner' | 'external' | 'no-host' | 'image-has-engine'> {
  if (o.embedder.stoppedByOwner) return 'stopped-by-owner';
  if (o.embedder.external) return 'external';
  if (!o.embedder.enabled) {
    const local = o.localHostId();
    if (!local) return 'no-host';
    const info = await o.imageInfo(local).catch(() => undefined);
    if (info?.embedEngine !== 'none') return 'image-has-engine';
    o.log?.('embed.auto_started', { by: 'boot: the runtime image has no engine of its own' });
  }
  await o.embedder.start();
  return 'started';
}

/**
 * The timers the server sets at boot (off under test, src/api/routes.ts): the
 * boot start a moment after start-up, then the health loop over every
 * enabled service — this machine's, and each runner's that was turned on (an
 * asleep runner is skipped, and its service comes back when it wakes). Its
 * own function so a test can run it on fake timers (HB-0043). Returns a stop.
 */
export function scheduleEmbedderBoot(o: Parameters<typeof bootStartEmbedder>[0] & {
  services: () => EmbedderService[];
  warn: (detail: Record<string, unknown>, msg: string) => void;
  bootMs: number;
  healthMs: number;
}): () => void {
  const boot = setTimeout(() => {
    void bootStartEmbedder(o).catch((err) => o.warn({ err: String(err) }, 'embedder auto-start at boot failed'));
  }, o.bootMs);
  // An enabled service that fell over comes back; a fleet event says so.
  const healthTicks = () => {
    for (const svc of o.services()) {
      if (!svc.enabled) continue;
      void svc.healthTick().then((r) => { if (r === 'restarted') o.warn({ host: svc.hostId ?? 'local' }, 'embedder restarted by the health loop'); })
        .catch((err) => o.warn({ err, host: svc.hostId ?? 'local' }, 'embedder health tick failed'));
    }
  };
  const first = setTimeout(healthTicks, o.bootMs + 30_000);
  const every = setInterval(healthTicks, o.healthMs);
  for (const t of [boot, first, every]) t.unref();
  return () => { clearTimeout(boot); clearTimeout(first); clearInterval(every); };
}

/** Which engine a NEW agent gets: the fleet default (HATCHABOT_EMBED_DEFAULT), baked unless the owner flipped it. */
export function embedDefault(env: NodeJS.ProcessEnv = process.env): 'baked' | 'shared' {
  return env.HATCHABOT_EMBED_DEFAULT?.trim() === 'shared' ? 'shared' : 'baked';
}

/** Tests and the store use the same hashing as the door. */
export function embedKeyHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function fileMode(path: string): number { return statSync(path).mode & 0o777; }
