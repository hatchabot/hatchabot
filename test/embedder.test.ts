import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';
import { bootStartEmbedder, EmbedderService, scheduleEmbedderBoot, embedKeyHash, fileMode, sha256File, EMBED_MODEL_FILE } from '../src/embedder/embedder.js';
import { processAlive } from '../src/domain/processAlive.js';

// Whether a part file's maker still runs is the test's to say, for made-up process ids: no real process is asked.
vi.mock(import('../src/domain/processAlive.js'), async (original) => {
  const real = await original();
  return { ...real, processAlive: vi.fn(real.processAlive) };
});

/**
 * The machine's embedding service: model file, keys file, start/stop, and
 * the health loop that brings an enabled service back.
 */

/** A temp folder of the test's own, removed once it has finished: most of this file's were left behind (HB-1770). */
function ownTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const OWNER = 'o';
function world() {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  const provider = new MockProvider();
  const secrets = new MemSecrets();
  const dataDir = ownTempDir('hb-embed-');
  const events: Array<[string, Record<string, unknown>]> = [];
  const svc = new EmbedderService({
    provider: () => provider, secrets, store, dataDir, runtimeImage: 'hatchabot-runtime:latest',
    doorScript: 'noop', doorBind: async () => '172.17.0.1', log: (e, d) => events.push([e, d]),
    modelSha256: 'set-below',
  });
  return { store, provider, secrets, dataDir, svc, events };
}

/** A stand-in model file and the checksum the service must demand. */
async function withModel(w: ReturnType<typeof world>, where: 'data' | 'image') {
  const content = 'copied-model';
  if (where === 'data') {
    mkdirSync(join(w.dataDir, 'models'), { recursive: true });
    writeFileSync(join(w.dataDir, 'models', EMBED_MODEL_FILE), content);
  } else {
    w.provider.copyFromImageWorks = true;
  }
  const tmp = join(w.dataDir, 'ref');
  writeFileSync(tmp, content);
  (w.svc as unknown as { '#o': unknown }); // (private) — pass the checksum through a fresh service instead
  return sha256File(tmp);
}

describe('the embedding service', () => {
  afterEach(() => { delete process.env.HATCHABOT_EMBED_URL; });

  it('starts: model out of the runtime image, a keys file only this user can read, both containers up', async () => {
    const w = world();
    const sha = await withModel(w, 'image');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'hatchabot-runtime:latest',
      doorScript: 'noop', doorBind: async () => '172.17.0.1', log: (e, d) => w.events.push([e, d]), modelSha256: sha,
    });
    expect((await svc.status())).toMatchObject({ enabled: false, embedder: 'absent', modelPresent: false });
    const v = await svc.start();
    expect(v).toMatchObject({ enabled: true, embedder: 'running', door: 'running', doorAddress: '172.17.0.1:8093', modelPresent: true });
    expect(w.events.map((e) => e[0])).toContain('embedder.model_copied');
    expect(fileMode(svc.keysFile)).toBe(0o600);
    expect(JSON.parse(readFileSync(svc.keysFile, 'utf8'))).toEqual({});
    const spec = w.provider.embedderSpecs[0]!;
    expect(spec.key).toBe(await w.secrets.get('embedder/key')); // the server's key, kept as a secret
    expect(spec.modelPath).toBe(join(w.dataDir, 'models', EMBED_MODEL_FILE));
    expect(spec.doorBind).toBe('172.17.0.1');
    // A second start reuses everything: same key, no second copy.
    await svc.start();
    expect(w.provider.embedderSpecs[1]!.key).toBe(spec.key);
    expect(w.events.filter((e) => e[0] === 'embedder.model_copied')).toHaveLength(1);
  });

  it('the keys file carries only live agents, and stop turns it off', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha,
    });
    const agent = (id: string, state: string) => w.store.insertAgent({
      id, ownerId: OWNER, name: id, slug: id, state, aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now',
    } as never);
    agent('live', 'RUNNING'); agent('parked', 'STOPPED'); agent('building', 'REBUILDING'); agent('gone', 'ARCHIVED');
    for (const id of ['live', 'parked', 'building', 'gone']) w.store.setEmbedToken(id, embedKeyHash(`${id}-key`));
    await svc.start();
    // A stopped agent keeps its key (it will be started without a rebuild); an archived one does not.
    expect(JSON.parse(readFileSync(svc.keysFile, 'utf8'))).toEqual({
      [embedKeyHash('live-key')]: 'live',
      [embedKeyHash('parked-key')]: 'parked',
      [embedKeyHash('building-key')]: 'building',
    });
    // A rebuild's new key joins the old one until the build is accepted.
    w.store.setEmbedToken('live', embedKeyHash('live-key-2'));
    svc.syncKeys();
    let keys = JSON.parse(readFileSync(svc.keysFile, 'utf8'));
    expect(keys[embedKeyHash('live-key')]).toBe('live');
    expect(keys[embedKeyHash('live-key-2')]).toBe('live');
    w.store.commitEmbedToken('live');
    svc.syncKeys();
    keys = JSON.parse(readFileSync(svc.keysFile, 'utf8'));
    expect(keys[embedKeyHash('live-key')]).toBeUndefined();
    expect(keys[embedKeyHash('live-key-2')]).toBe('live');
    expect(fileMode(svc.serverKeyFile)).toBe(0o600);
    expect(w.provider.embedderSpecs.at(-1)!.serverKeyFile).toBe(svc.serverKeyFile);
    w.store.deleteEmbedToken('live');
    svc.syncKeys();
    expect(Object.values(JSON.parse(readFileSync(svc.keysFile, 'utf8'))).sort()).toEqual(['building', 'parked']);
    const off = await svc.stop();
    expect(off).toMatchObject({ enabled: false, embedder: 'absent', door: 'absent' });
    expect(existsSync(svc.enabledFile)).toBe(false);
  });

  it('the health loop brings an enabled service back, and leaves a stopped one alone', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha, log: (e, d) => w.events.push([e, d]),
    });
    expect(await svc.healthTick()).toBe('off');
    await svc.start();
    expect(await svc.healthTick()).toBe('ok');
    w.provider.embedder = { embedder: 'stopped', door: 'running' }; // fell over
    expect(await svc.healthTick()).toBe('restarted');
    expect(w.provider.embedder.embedder).toBe('running');
    expect(w.events.some((e) => e[0] === 'embedder.unhealthy')).toBe(true);
    await svc.stop();
    w.provider.embedder = { embedder: 'stopped', door: 'stopped' };
    expect(await svc.healthTick()).toBe('off');
    expect(w.provider.embedder.embedder).toBe('stopped');
  });

  it('an engine on another memory limit than the one asked for now is started again, door kept, once (HB-1021)', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha, log: (e, d) => w.events.push([e, d]),
    });
    await svc.start();
    const starts = w.provider.embedderSpecs.length;
    let stops = 0;
    const stop = w.provider.stopEmbedder.bind(w.provider);
    w.provider.stopEmbedder = async () => { stops++; await stop(); };
    // A runner's engine, or this machine's after a Restart Docker refused: up, on the old limit.
    w.provider.embedder = { ...w.provider.embedder, engineMemoryOff: true };
    expect(await svc.healthTick()).toBe('restarted');
    expect(w.provider.embedderSpecs.length).toBe(starts + 1);
    expect(stops).toBe(0);
    expect(w.events.some((e) => e[0] === 'embedder.limit_restart')).toBe(true);
    // On its limit now: left alone.
    expect(await svc.healthTick()).toBe('ok');
    expect(w.provider.embedderSpecs.length).toBe(starts + 1);
  });

  it('an idle engine sitting near its memory cap is restarted; a busy or lean one is left alone', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha, log: (e, d) => w.events.push([e, d]),
    });
    await svc.start();
    const G = 1024 ** 3;
    w.provider.embedderStatsRow = { name: 'mock-embedder', cpuPct: 0, memBytes: 0.5 * G, memLimitBytes: 2 * G, pids: 3 };
    expect(await svc.healthTick()).toBe('ok');
    w.provider.embedderStatsRow = { name: 'mock-embedder', cpuPct: 60, memBytes: 1.9 * G, memLimitBytes: 2 * G, pids: 3 };
    expect(await svc.healthTick()).toBe('ok'); // busy: not now
    w.provider.embedderStatsRow = { name: 'mock-embedder', cpuPct: 0, memBytes: 1.9 * G, memLimitBytes: 2 * G, pids: 3 };
    expect(await svc.healthTick()).toBe('restarted');
    expect(w.events.some((e) => e[0] === 'embedder.memory_restart')).toBe(true);
    expect(w.provider.embedder.embedder).toBe('running');
  });

  it('a model file that fails its checksum is replaced, never used', async () => {
    const w = world();
    mkdirSync(join(w.dataDir, 'models'), { recursive: true });
    writeFileSync(join(w.dataDir, 'models', EMBED_MODEL_FILE), 'corrupt');
    w.provider.copyFromImageWorks = true; // the image's copy is good
    const ref = join(w.dataDir, 'ref'); writeFileSync(ref, 'copied-model');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: await sha256File(ref),
    });
    await svc.ensureModel();
    expect(readFileSync(join(w.dataDir, 'models', EMBED_MODEL_FILE), 'utf8')).toBe('copied-model');
  });

  it('with an external server configured, there is nothing to start', async () => {
    const w = world();
    process.env.HATCHABOT_EMBED_URL = 'http://ollama.local:11434/v1';
    await expect(w.svc.start()).rejects.toThrow(/external/);
    expect((await w.svc.status()).external).toBe('http://ollama.local:11434/v1');
  });
});

describe('what provisioning is handed', () => {
  // Put back as it was, not deleted: without HATCHABOT_DB a later test's routes kept their files in the checkout's data/ (HB-1550).
  const db = process.env.HATCHABOT_DB;
  afterEach(() => { delete process.env.HATCHABOT_EMBED_URL; delete process.env.HATCHABOT_EMBED_KEY; delete process.env.HATCHABOT_EMBED_MODEL; process.env.HATCHABOT_DB = db; });
  async function app() {
    // The service keeps its files beside the database: a scratch one, never the checkout's data/.
    process.env.HATCHABOT_DB = join(ownTempDir('hb-embed-app-'), 'hatchabot.sqlite');
    const { store, provider, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'a1', slug: 'a1', state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const routes = await register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never });
    const adapter = routes.services.memorySearch.forProvision;
    const svc = routes.services.memorySearch.local;
    return { store, provider, adapter, svc };
  }

  it('an external server: its address, key and model as given, nothing started, no key minted', async () => {
    process.env.HATCHABOT_EMBED_URL = 'http://ollama.lan:11434/v1/';
    process.env.HATCHABOT_EMBED_KEY = 'ollama-key';
    process.env.HATCHABOT_EMBED_MODEL = 'nomic-embed-text';
    const w = await app();
    expect(await w.adapter.credentialsFor('a1')).toEqual({ baseUrl: 'http://ollama.lan:11434/v1', token: 'ollama-key', model: 'nomic-embed-text' });
    expect(w.provider.embedder.embedder).toBe('absent');
    expect(w.store.listEmbedTokens()).toEqual([]);
  });

  it('the machine\'s own service, already on: a key minted and written for the door; loopback becomes host.docker.internal', async () => {
    const w = await app();
    Object.defineProperty(w.svc, 'enabled', { value: true });
    w.svc.status = async () => ({ embedder: 'running', door: 'running', doorAddress: '127.0.0.1:8093', enabled: true, modelPresent: true });
    w.svc.syncKeys = () => { mkdirSync(w.svc.dir, { recursive: true }); writeFileSync(w.svc.keysFile, JSON.stringify(Object.fromEntries(w.store.listEmbedTokens().map((t) => [t.tokenHash, t.agentId])))); };
    const creds = await w.adapter.credentialsFor('a1');
    expect(creds.baseUrl).toBe('http://host.docker.internal:8093/v1');
    expect(creds.model).toBe('embeddinggemma');
    expect(w.store.listEmbedTokens().map((t) => t.agentId)).toEqual(['a1']);
    expect(JSON.parse(readFileSync(w.svc.keysFile, 'utf8'))).toEqual({ [embedKeyHash(creds.token)]: 'a1' });
  });

  it('the service off: nothing is started on another agent owner\'s behalf', async () => {
    const w = await app();
    w.store.insertAgent({ id: 'a2', ownerId: 'someone-else', name: 'a2', slug: 'a2', state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    await expect(w.adapter.credentialsFor('a2')).rejects.toThrow(/turned on/);
    expect(w.provider.embedder.embedder).toBe('absent');
    expect(w.store.listEmbedTokens()).toEqual([]);
  });

  it('the service untouched: the machine owner\'s own agent turns it on (a fresh install\'s first agent); stopped on purpose stays stopped', async () => {
    const w = await app();
    // Start itself (model, keys, containers) is covered above; here it is a stand-in that leaves the service on.
    let started = 0;
    w.svc.start = async () => { started++; mkdirSync(w.svc.dir, { recursive: true }); writeFileSync(w.svc.enabledFile, 'now\n'); rmSync(w.svc.stoppedFile, { force: true }); w.svc.status = async () => ({ embedder: 'running', door: 'running', doorAddress: '127.0.0.1:8093', enabled: true, modelPresent: true }); return w.svc.status(); };
    w.svc.syncKeys = () => {};
    const creds = await w.adapter.credentialsFor('a1');
    expect(started).toBe(1);
    expect(creds.baseUrl).toBe('http://host.docker.internal:8093/v1');
    expect(w.store.listEmbedTokens().map((t) => t.agentId)).toEqual(['a1']);
    // The owner stops it: even their own agent is refused now, and says why.
    await w.svc.stop();
    expect(w.svc.stoppedByOwner).toBe(true);
    await expect(w.adapter.credentialsFor('a1')).rejects.toThrow(/stopped by the machine's owner/);
    expect(started).toBe(1);
  });
});

describe('guest keys: other Hatchabots on the host share this engine', () => {
  it('a guest key lands in the keys file under guest:<name>, a re-add rotates it, removal drops it', async () => {
    const w = world();
    const key = w.svc.addGuest('t2');
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const keys = () => JSON.parse(readFileSync(w.svc.keysFile, 'utf8')) as Record<string, string>;
    expect(keys()[embedKeyHash(key)]).toBe('guest:t2');
    expect(fileMode(w.svc.guestsFile)).toBe(0o600);
    expect(w.svc.listGuests().map((g) => g.name)).toEqual(['t2']);
    const again = w.svc.addGuest('t2');
    expect(again).not.toBe(key);
    expect(keys()[embedKeyHash(key)]).toBeUndefined();
    expect(keys()[embedKeyHash(again)]).toBe('guest:t2');
    expect(() => w.svc.addGuest('Not A Name')).toThrow(/guest name/);
    expect(w.svc.removeGuest('t2')).toBe(true);
    expect(w.svc.removeGuest('t2')).toBe(false);
    expect(keys()[embedKeyHash(again)]).toBeUndefined();
  });
});

describe('over the API', () => {
  it('anyone signed in sees the status; only the machine owner starts or stops it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-embed-guests-'));
    vi.stubEnv('HATCHABOT_DB', join(dir, 'hatchabot.sqlite'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });
    const { store, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    const routes = await register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never });
    const svc = routes.services.memorySearch.local;
    expect(svc.guestsFile).toBe(join(dir, 'embed', 'guests.json'));
    expect(svc.keysFile).toBe(join(dir, 'embed', 'keys.json'));
    const st = await f.inject({ method: 'GET', url: '/v1/embedder', headers: { 'x-hatchabot-owner': 'member' } });
    expect(st.json()).toMatchObject({ enabled: false, embedder: 'absent', door: 'absent' });
    expect((await f.inject({ method: 'POST', url: '/v1/embedder/start', headers: { 'x-hatchabot-owner': 'member' }, payload: {} })).statusCode).toBe(403);
    // Guest keys: the owner mints one and sees it once, with the .env lines for the other Hatchabot; a member may not.
    expect((await f.inject({ method: 'POST', url: '/v1/embedder/guests', headers: { 'x-hatchabot-owner': 'member' }, payload: { name: 't2' } })).statusCode).toBe(403);
    const made = await f.inject({ method: 'POST', url: '/v1/embedder/guests', headers: { 'x-hatchabot-owner': OWNER }, payload: { name: 't2' } });
    expect(made.statusCode).toBe(201);
    expect(JSON.parse(readFileSync(join(dir, 'embed', 'keys.json'), 'utf8'))).toEqual({ [embedKeyHash(made.json().key)]: 'guest:t2' });
    expect(made.json().env).toMatch(/^HATCHABOT_EMBED_URL=http:\/\/[\w.]+:8093\/v1\nHATCHABOT_EMBED_KEY=[A-Za-z0-9_-]{32}\nHATCHABOT_EMBED_MODEL=embeddinggemma$/);
    expect((await f.inject({ method: 'GET', url: '/v1/embedder/guests', headers: { 'x-hatchabot-owner': OWNER } })).json().guests.map((g: { name: string }) => g.name)).toEqual(['t2']);
    expect((await f.inject({ method: 'POST', url: '/v1/embedder/guests', headers: { 'x-hatchabot-owner': OWNER }, payload: { name: 'bad name' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'DELETE', url: '/v1/embedder/guests/t2', headers: { 'x-hatchabot-owner': OWNER } })).json()).toEqual({ removed: 't2' });
    expect((await f.inject({ method: 'DELETE', url: '/v1/embedder/guests/t2', headers: { 'x-hatchabot-owner': OWNER } })).statusCode).toBe(404);
  });
});

describe('the 30th audit: a Stop is final, and a failed build keeps the running key', () => {
  it('a restart or a builder\'s start after a Stop does not bring the service back', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha, log: (e, d) => w.events.push([e, d]),
    });
    await svc.start();
    expect(w.provider.embedder.embedder).toBe('running');
    await svc.stop();
    // The health loop's memory restart, or the owner's Restart, landing after the Stop:
    expect((await svc.restart()).enabled).toBe(false);
    expect(w.provider.embedder.embedder).not.toBe('running');
    // …and a build's "bring an enabled one back" (start with onlyIfEnabled) leaves it too.
    expect((await svc.start({ onlyIfEnabled: true })).enabled).toBe(false);
    expect(w.provider.embedder.embedder).not.toBe('running');
    // A plain start (the owner) does.
    expect((await svc.start()).enabled).toBe(true);
    // A Stop that docker refuses keeps the record honest: still enabled.
    w.provider.failStopEmbedder = true;
    await expect(svc.stop()).rejects.toThrow();
    expect(svc.enabled).toBe(true);
    w.provider.failStopEmbedder = false;
  });

  it('two failed rebuilds in a row keep the ACCEPTED key valid, not the first failed build\'s', () => {
    const w = world();
    w.store.insertAgent({ id: 'k1', ownerId: 'o1', name: 'K', slug: 'k', state: 'RUNNING', aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const hashes = () => w.store.listEmbedTokens().filter((t) => t.agentId === 'k1').map((t) => t.tokenHash).sort();
    w.store.setEmbedToken('k1', 'K0'); w.store.commitEmbedToken('k1');
    w.store.setEmbedToken('k1', 'K1'); // build 1, fails
    expect(hashes()).toEqual(['K0', 'K1']);
    w.store.setEmbedToken('k1', 'K2'); // build 2, fails too
    expect(hashes()).toEqual(['K0', 'K2']); // the running container's K0 is still in
    w.store.setEmbedToken('k1', 'K3'); w.store.commitEmbedToken('k1'); // accepted
    expect(hashes()).toEqual(['K3']);
  });
});

describe('the 30th audit: the boot auto-start', () => {
  it('starts an untouched service when the image has no engine; leaves a stopped one, an external one, an engine-carrying image; restarts an enabled one', async () => {
    const w = world();
    const sha = await withModel(w, 'data');
    const svc = new EmbedderService({
      provider: () => w.provider, secrets: w.secrets, store: w.store, dataDir: w.dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: sha, log: (e, d) => w.events.push([e, d]),
    });
    const boot = (engine: string | undefined, host: string | null = 'h1') =>
      bootStartEmbedder({ embedder: svc, localHostId: () => host ?? undefined, imageInfo: async () => ({ embedEngine: engine }), log: (e, d) => w.events.push([e, d]) });
    expect(await boot('llama-cpp')).toBe('image-has-engine');
    expect(svc.enabled).toBe(false);
    expect(await boot('none', null)).toBe('no-host');
    expect(await boot('none')).toBe('started');
    expect(svc.enabled).toBe(true);
    expect(w.events.some((e) => e[0] === 'embed.auto_started')).toBe(true);
    // Enabled and fell over: the boot brings it back.
    w.provider.embedder = { embedder: 'stopped', door: 'stopped' };
    expect(await boot('none')).toBe('started');
    expect(w.provider.embedder.embedder).toBe('running');
    // The owner's Stop is final, at boot too.
    await svc.stop();
    expect(await boot('none')).toBe('stopped-by-owner');
    expect(w.provider.embedder.embedder).not.toBe('running');
  });
});


describe('the boot timers the server sets (HB-0043: they sit behind !VITEST)', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** A stand-in service: what the boot start and the health loop read and call. */
  const fake = (o: { enabled: boolean; hostId?: string; tick?: () => Promise<string> }) => {
    const calls: string[] = [];
    return {
      calls, stoppedByOwner: false, external: undefined, hostId: o.hostId, enabled: o.enabled,
      async start() { calls.push('start'); this.enabled = true; },
      async healthTick() { calls.push('tick'); return o.tick ? o.tick() : 'ok'; },
    };
  };
  it('starts an untouched service on an engine-free image after the boot delay, then ticks every enabled service', async () => {
    vi.useFakeTimers();
    const local = fake({ enabled: false });
    const runnerOn = fake({ enabled: true, hostId: 'r1', tick: async () => 'restarted' });
    const runnerOff = fake({ enabled: false, hostId: 'r2' });
    const warned: string[] = [];
    const events: string[] = [];
    const stop = scheduleEmbedderBoot({
      embedder: local as never, localHostId: () => 'h1', imageInfo: async () => ({ embedEngine: 'none' }),
      log: (e) => events.push(e), services: () => [local, runnerOn, runnerOff] as never,
      warn: (_d, msg) => warned.push(msg), bootMs: 1000, healthMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(local.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(local.calls).toEqual(['start']);
    expect(events).toEqual(['embed.auto_started']);
    // The first health pass 30 s after the boot start: enabled services only.
    await vi.advanceTimersByTimeAsync(30_000);
    expect([local.calls, runnerOn.calls, runnerOff.calls]).toEqual([['start', 'tick'], ['tick'], []]);
    expect(warned).toEqual(['embedder restarted by the health loop']);
    // Then every healthMs, counted from start-up: 60 s, 120 s, …
    await vi.advanceTimersByTimeAsync(29_000);
    expect(runnerOn.calls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runnerOn.calls.length).toBe(3);
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runnerOn.calls.length).toBe(3);
  });
  it('a boot start that throws is logged, and the health loop still runs', async () => {
    vi.useFakeTimers();
    const local = fake({ enabled: false });
    local.start = async () => { throw new Error('docker is down'); };
    const warned: string[] = [];
    const stop = scheduleEmbedderBoot({
      embedder: local as never, localHostId: () => 'h1', imageInfo: async () => ({ embedEngine: 'none' }),
      services: () => [local] as never, warn: (_d, msg) => warned.push(msg), bootMs: 10, healthMs: 1_000_000,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(warned).toEqual(['embedder auto-start at boot failed']);
    stop();
  });
});

describe('HB-0346: services starting at once share one model fetch', () => {
  it('a second service waits for the first one\'s copy instead of removing it, and no half-made file is ever at the model\'s path', async () => {
    const dataDir = ownTempDir('hb-embed-model-');
    const content = Buffer.from('copied-model');
    const ref = join(dataDir, 'ref'); writeFileSync(ref, content);
    const want = await sha256File(ref);
    const dest = join(dataDir, 'models', EMBED_MODEL_FILE);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inCopy = new Promise<void>((r) => { entered = r; });
    const copies: string[] = [];
    const provider = {
      images: {
        copyFromImage: async (_image: string, _src: string, to: string) => {
          copies.push(to);
          writeFileSync(to, content.subarray(0, 4)); // half of it, then the gate
          entered();
          await gate;
          writeFileSync(to, content);
          return true;
        },
      },
    };
    const make = (hostId?: string) => new EmbedderService({
      provider: () => provider as never, hostId, secrets: new MemSecrets(), store: {} as never, dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: want,
    });
    const first = make().ensureModel();
    await inCopy;
    expect(existsSync(dest)).toBe(false); // the half-made copy is under a name of its own
    const second = make('runner-1').ensureModel();
    await new Promise((r) => setTimeout(r, 20));
    expect(copies).toHaveLength(1); // the second waits its turn
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(copies).toHaveLength(1); // and then finds the model there
    expect(readFileSync(dest)).toEqual(content);
    expect(copies[0]).not.toBe(dest);
    expect(existsSync(copies[0]!)).toBe(false);
  });

  it('a copy that fails its checksum leaves nothing behind', async () => {
    const dataDir = ownTempDir('hb-embed-model-');
    const ref = join(dataDir, 'ref'); writeFileSync(ref, 'copied-model');
    const svc = new EmbedderService({
      provider: () => ({ images: { copyFromImage: async (_i: string, _s: string, to: string) => { writeFileSync(to, 'wrong'); return true; } } }) as never,
      secrets: new MemSecrets(), store: {} as never, dataDir, runtimeImage: 'x:1', doorScript: 'noop', doorBind: async () => '127.0.0.1',
      modelSha256: await sha256File(ref), modelUrl: 'http://127.0.0.1:9/model.gguf',
    });
    await expect(svc.ensureModel()).rejects.toThrow();
    expect(readdirSync(join(dataDir, 'models'))).toEqual([]);
  });

  it('a model file that fails its checksum is removed even when the refetch fails, so the status does not call it present', async () => {
    const dataDir = ownTempDir('hb-embed-model-');
    const ref = join(dataDir, 'ref'); writeFileSync(ref, 'copied-model');
    const svc = new EmbedderService({
      provider: () => ({}) as never, secrets: new MemSecrets(), store: {} as never, dataDir, runtimeImage: 'x:1',
      doorScript: 'noop', doorBind: async () => '127.0.0.1', modelSha256: await sha256File(ref), modelUrl: 'http://127.0.0.1:9/model.gguf',
    });
    mkdirSync(join(dataDir, 'models'), { recursive: true });
    writeFileSync(svc.modelPath, 'copied-mo'); // cut short
    await expect(svc.ensureModel()).rejects.toThrow();
    expect(existsSync(svc.modelPath)).toBe(false);
    expect((await svc.status()).modelPresent).toBe(false);
  });

  it('a half-made copy left by a process that is gone is cleared at the next fetch; one of a live process is not', async () => {
    const dataDir = ownTempDir('hb-embed-model-');
    const content = Buffer.from('copied-model');
    const ref = join(dataDir, 'ref'); writeFileSync(ref, content);
    const models = join(dataDir, 'models');
    mkdirSync(models, { recursive: true });
    // Two made-up makers, one gone and one running, as the stub says: the runner's own processes (its parent, a
    // child that ended and whose id may be another's by now) decided it before (HB-1706).
    const GONE = process.pid + 1, RUNNING = process.pid + 2;
    const asked: number[] = [];
    vi.mocked(processAlive).mockImplementation((pid) => {
      asked.push(pid);
      if (pid === GONE) return false;
      if (pid === RUNNING) return true;
      throw new Error(`processAlive asked of ${pid}, a process this test did not make up`);
    });
    onTestFinished(() => { vi.mocked(processAlive).mockReset(); });
    // This process's own is left over too: the caller holds the file's turn, and nobody is asked of it.
    const stale = [`${EMBED_MODEL_FILE}.part`, `${EMBED_MODEL_FILE}.${GONE}.0a1b2c3d.part`, `${EMBED_MODEL_FILE}.${process.pid}.0a1b2c3d.part`];
    const live = `${EMBED_MODEL_FILE}.${RUNNING}.0a1b2c3d.part`;
    for (const f of [...stale, live, 'other.gguf.1.0a1b2c3d.part']) writeFileSync(join(models, f), 'half');
    const svc = new EmbedderService({
      provider: () => ({ images: { copyFromImage: async (_i: string, _s: string, to: string) => { writeFileSync(to, content); return true; } } }) as never,
      secrets: new MemSecrets(), store: {} as never, dataDir, runtimeImage: 'x:1', doorScript: 'noop', doorBind: async () => '127.0.0.1',
      modelSha256: await sha256File(ref),
    });
    await svc.ensureModel();
    expect(readdirSync(models).sort()).toEqual([EMBED_MODEL_FILE, live, 'other.gguf.1.0a1b2c3d.part'].sort());
    expect(asked.sort((a, b) => a - b)).toEqual([GONE, RUNNING]); // as numbers: 99999 sorts after 100000 as text
  });
});

/**
 * A runner's provider with only the key copy and the removal of interest: its
 * runner and embedding capabilities whole (provider.ts), the rest doing nothing.
 */
const runnerWith = (o: { pushEmbedKeys: (files: { serverKeyFile: string; keysFile: string }) => Promise<void>; removeEmbedder: () => Promise<void> }) => ({
  runner: { reachable: async () => true, dispose: () => {}, pushEmbedKeys: o.pushEmbedKeys },
  embedding: {
    removeEmbedder: o.removeEmbedder,
    ensureEmbedder: async () => { throw new Error('This host cannot run the embedding service.'); },
    embedderStatus: async () => ({ embedder: 'absent' as const, door: 'absent' as const }),
    stopEmbedder: async () => {},
    embedderStats: async () => undefined,
  },
});

describe('HB-0349: removing a runner\'s service waits out a key copy under way', () => {
  it('the copy under way lands before the volumes go, and one queued behind it is dropped', async () => {
    const dataDir = ownTempDir('hb-embed-remove-');
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inPush = new Promise<void>((r) => { entered = r; });
    let pushes = 0;
    const provider = runnerWith({
      pushEmbedKeys: async (files: { serverKeyFile: string; keysFile: string }) => {
        pushes++;
        readFileSync(files.serverKeyFile, 'utf8');
        entered();
        await gate;
        readFileSync(files.keysFile, 'utf8');
        order.push('pushed');
      },
      removeEmbedder: async () => { order.push('removed'); },
    });
    const secrets = new MemSecrets();
    await secrets.put('embedder/key/runner-1', 'made-up-engine-key');
    let tokens: Array<{ tokenHash: string; agentId: string; state: string; hostId: string }> = [];
    const svc = new EmbedderService({
      provider: () => provider as never, hostId: 'runner-1', secrets, store: { listEmbedTokens: () => tokens } as never,
      dataDir, runtimeImage: 'x:1', doorScript: 'noop', doorBind: async () => '127.0.0.1',
    });
    mkdirSync(svc.dir, { recursive: true });
    writeFileSync(svc.enabledFile, 'on');
    writeFileSync(svc.serverKeyFile, 'made-up-engine-key\n');
    const first = svc.syncKeysNow();
    await inPush;
    tokens = [{ tokenHash: 'a'.repeat(64), agentId: 'a1', state: 'RUNNING', hostId: 'runner-1' }];
    const queued = svc.syncKeysNow(); // a second copy, behind the first
    const removed = svc.remove(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]); // remove waits for the copy under way
    release();
    expect(await removed).toEqual({});
    await expect(Promise.all([first, queued])).resolves.toEqual([undefined, undefined]);
    expect(order).toEqual(['pushed', 'removed']);
    expect(pushes).toBe(1);
    expect(existsSync(svc.dir)).toBe(false);
  });

  it('a copy asked for while the removal waits is not made at all', async () => {
    const dataDir = ownTempDir('hb-embed-remove-');
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inPush = new Promise<void>((r) => { entered = r; });
    const provider = runnerWith({
      pushEmbedKeys: async () => { order.push('push'); entered(); await gate; order.push('pushed'); },
      removeEmbedder: async () => { order.push('remove-start'); await new Promise((r) => setTimeout(r, 10)); order.push('remove-end'); },
    });
    let tokens: Array<{ tokenHash: string; agentId: string; state: string; hostId: string }> = [];
    const svc = new EmbedderService({
      provider: () => provider as never, hostId: 'runner-1', secrets: new MemSecrets(), store: { listEmbedTokens: () => tokens } as never,
      dataDir, runtimeImage: 'x:1', doorScript: 'noop', doorBind: async () => '127.0.0.1',
    });
    mkdirSync(svc.dir, { recursive: true });
    writeFileSync(svc.enabledFile, 'on');
    const first = svc.syncKeysNow();
    await inPush;
    const removed = svc.remove(true);
    await new Promise((r) => setTimeout(r, 5));
    tokens = [{ tokenHash: 'b'.repeat(64), agentId: 'a2', state: 'RUNNING', hostId: 'runner-1' }];
    const late = svc.syncKeysNow(); // a key retired or minted while removal waits (store.embedKeyListeners)
    release();
    expect(await removed).toEqual({});
    await expect(Promise.all([first, late])).resolves.toEqual([undefined, undefined]);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['push', 'pushed', 'remove-start', 'remove-end']);
  });

  it('a runner that did not answer is removed at once, without waiting on a copy that hangs', async () => {
    const dataDir = ownTempDir('hb-embed-remove-');
    let entered!: () => void;
    const inPush = new Promise<void>((r) => { entered = r; });
    let removedThere = 0;
    const provider = runnerWith({
      pushEmbedKeys: () => { entered(); return new Promise<void>(() => {}); }, // the runner dropped off mid-copy
      removeEmbedder: async () => { removedThere++; },
    });
    const secrets = new MemSecrets();
    await secrets.put('embedder/key/runner-1', 'made-up-engine-key');
    const svc = new EmbedderService({
      provider: () => provider as never, hostId: 'runner-1', secrets,
      store: { listEmbedTokens: () => [{ tokenHash: 'c'.repeat(64), agentId: 'a3', state: 'RUNNING', hostId: 'runner-1' }] } as never,
      dataDir, runtimeImage: 'x:1', doorScript: 'noop', doorBind: async () => '127.0.0.1',
    });
    mkdirSync(svc.dir, { recursive: true });
    writeFileSync(svc.enabledFile, 'on');
    void svc.syncKeysNow();
    await inPush;
    const timeout = new Promise((r) => setTimeout(() => r('still waiting'), 500));
    expect(await Promise.race([svc.remove(false), timeout])).toEqual({});
    expect(removedThere).toBe(0);
    expect(existsSync(svc.dir)).toBe(false);
    await expect(secrets.get('embedder/key/runner-1')).rejects.toThrow();
  });
});
