import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { markBusy, clearBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation, newBootForTests, oweStart } from '../src/orchestrator/coordination/operations.js';
import { createMachines, type Machines } from '../src/orchestrator/machines/machines.js';
import { createImageInstalls } from '../src/orchestrator/machines/imageInstalls.js';
import { registerMachineRoutes } from '../src/api/machine/machineRoutes.js';
import { blockedMessage, cleanPackages } from '../src/orchestrator/machines/runtimeImages.js';
import { imageTagsOf, ImageTurnsStopped } from '../src/orchestrator/machines/imageTagTurns.js';
import { SETUP_PURGED } from '../src/orchestrator/coordination/dockerHold.js';
import { sameEndpoint } from '../src/orchestrator/machines/hosts.js';
import { dockerNames } from '../src/domain/dockerNames.js';
import type { Agent, Host } from '../src/domain/types.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { envSettings } from '../src/config/envCatalog.js';
import { clearLiveSettings, setLiveSetting } from '../src/config/liveSettings.js';

// Install image's copy, held by the test: nothing is saved or loaded. Released ok, its stage is on the
// runner (`land`, set by world()), as a real copy leaves it for Install to check and name (HB-2032).
const copies = vi.hoisted(() => ({
  calls: [] as string[], opts: [] as Array<Record<string, unknown>>,
  release: undefined as undefined | ((r: { ok: boolean; error?: string; pulled?: string; differs?: string }) => void),
  land: undefined as undefined | ((stage: string, pulled: boolean) => void),
}));
// The runner's ssh block on this machine: no ~/.ssh/config is read or written. Each call is noted, and
// answers what the test sets: what to move by hand, or a failure to read it.
const sshBlocks = vi.hoisted(() => ({ setUp: [] as string[], checked: [] as string[], advice: undefined as string | undefined, fails: undefined as string | undefined }));
vi.mock('../src/orchestrator/machines/runnerSetup.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/machines/runnerSetup.js')>();
  return {
    ...real,
    ensureRunnerKey: async () => 'ssh-ed25519 made-up',
    ensureSshConfigBlock: async (endpoint: string) => {
      sshBlocks.setUp.push(endpoint);
      if (sshBlocks.fails) throw new Error(sshBlocks.fails);
      return sshBlocks.advice;
    },
    checkSshConfigBlock: async (endpoint: string) => { sshBlocks.checked.push(endpoint); return sshBlocks.advice; },
    installRuntimeImage: (dockerHost: string, opts: Record<string, unknown> = {}) => {
      copies.calls.push(dockerHost);
      copies.opts.push(opts);
      return new Promise((resolve) => {
        copies.release = (r) => { if (r.ok) copies.land?.(String(opts.stage), !!r.pulled); resolve(r); };
        // As the real one ends when it is stopped (its docker killed; test/runnerSetup.test.ts).
        const signal = opts.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => resolve({ ok: false, stopped: true, error: `Stopped: ${String(signal.reason)}` } as never), { once: true });
      });
    },
  };
});

// A runner's probe answers what the test says, and never runs docker; held while `hold` is set.
const pings = vi.hoisted(() => ({ calls: [] as string[], images: [] as Array<string | undefined>, hold: false, held: [] as Array<() => void>, answers: false }));
vi.mock('../src/providers/resolveProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/providers/resolveProvider.js')>()),
  pingRunner: async (dockerHost: string, opts: { image?: string } = {}) => {
    pings.calls.push(dockerHost);
    pings.images.push(opts.image);
    if (pings.hold) await new Promise<void>((r) => { pings.held.push(r); });
    return pings.answers ? { ok: true, version: '29.0.0', hasImage: false } : { ok: false, error: 'not reached in this test' };
  },
}));

// The line a base build's end puts on its log is the real one, written as it is (not waited on by the
// service): each call is kept with its write, so a test waits for the writes, not for a time (HB-1631).
const logLines = vi.hoisted(() => ({ calls: [] as Array<{ line: string; done: Promise<void> }> }));
vi.mock('../src/orchestrator/machines/derivedImage.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/machines/derivedImage.js')>();
  return {
    ...real,
    appendBuildLogLine: (path: string, line: string) => {
      const done = real.appendBuildLogLine(path, line);
      logLines.calls.push({ line, done });
      return done;
    },
  };
});

// No release manifest is fetched: Install image asks for one only to pull on a runner of another CPU.
vi.mock('../src/providers/releaseManifest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/providers/releaseManifest.js')>()),
  publishedRuntimeImage: async () => ({ problem: 'No release manifest in this test.' }),
}));

/**
 * The machines, runners and images service (HB-0808): this machine and its
 * runners, Install image, live CPU and memory, and the runtime images,
 * driven as the routes drive them but with no HTTP server. A real store on
 * an in-memory database; runtime providers that are plain objects answering
 * from what each test sets; builds that are functions the test resolves.
 * Made-up data only.
 */
const OWNER = 'user-owner';
const MEMBER = 'user-member';
const BASE = 'hatchabot-runtime:latest';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A machine as the service sees it: what each provider call answers. */
interface FakeMachine {
  reachable?: boolean;
  /** What a quick connect answers, when not at once (a slow probe). */
  reachableAnswer?: () => Promise<boolean>;
  daemon?: string;
  browsers?: Array<{ name: string; agentContainer: string }>;
  stopped: string[];
  /** What a stop answers, when not at once (a slow stop). */
  stopAnswer?: (ref: string) => Promise<void>;
  inUse?: { containers: Array<{ name: string; imageId: string; state: string }>; tags: Array<{ tag: string; imageId: string }> };
  statsCalls: number;
  /** What a docker stats sample answers, when not at once with nothing. */
  statsAnswer?: () => Promise<never[]>;
  /** Its image tags, as listImageTags answers. */
  tags?: Array<{ tag: string; imageId: string; size?: string; extraPackages?: string[]; buildInputs?: string }>;
  /** Its image listing fails, as a `docker images` that timed out does. */
  listFails?: boolean;
  /** The OpenClaw its default image runs, and each container's. */
  defaultRuns?: string;
  /** The memory search engine its images carry, as currentImageInfo answers. */
  imageEngine?: 'baked' | 'none';
  runs?: Record<string, string>;
  /**
   * How many more times inspecting each container fails, as a busy Docker's does (HB-2031): it answers
   * nothing ({}), as the Docker provider's inspect does for any failure, or rejects with `infoRejects`.
   */
  infoFails?: Record<string, number>;
  infoRejects?: boolean;
  /** The containers Docker says are gone (status absent), and the volumes that are gone too. */
  gone?: string[];
  noVolume?: string[];
  /** Its volume listing fails, as a Docker that does not answer does. */
  volumesFail?: boolean;
  /** The container a ref names, where it is not the ref's own name (a legacy ref). */
  names?: Record<string, string>;
  /** Tags moved (from, to); `tagFails` makes docker refuse. */
  tagged?: Array<[string, string]>;
  tagFails?: boolean;
  /**
   * Its image names (name → id), as `docker image inspect` answers them: made from `tags` when first
   * asked (this machine has the default image too), then as tagImage and removeImageTag write them.
   */
  named?: Record<string, string>;
  /** The labels of each image copied here (an Install's stage), as they were on this machine (HB-2032). */
  copied?: Record<string, Record<string, string>>;
  /** Inspecting an image fails, as a Docker that does not answer does. */
  inspectFails?: boolean;
}

interface World {
  store: Store;
  svc: Machines;
  machines: Record<string, FakeMachine>;
  traced: string[];
  told: Array<{ ownerId: string; body: string }>;
  disowned: string[];
  removing: Set<string>;
  forgotten: string[];
  embedRemoved: Array<{ hostId: string; onMachine: boolean }>;
  derived: Array<{ name: string; finish: (r: { ok: boolean; error?: string }) => void }>;
  base: Array<{ opts: Record<string, unknown>; finish: (r: { ok: boolean; error?: string }) => void }>;
  distReads: number;
  /** Whether the shared memory search service is on (unset: on). */
  searchOn?: boolean;
  /** What npm answers, when not at once (a slow read). */
  distAnswer?: () => Promise<Record<string, string>>;
}

/** `defaultBase`: the image agents run on (HATCHABOT_IMAGE); BASE unless a test pins it. */
function world(o: { defaultBase?: string } = {}): World {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'Laptop runner', settings: { dockerHost: 'ssh://runner@10.0.0.9' }, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const w = {
    store, machines: { h1: { daemon: 'daemon-one', stopped: [], statsCalls: 0 }, h2: { daemon: 'daemon-two', stopped: [], statsCalls: 0 } },
    traced: [], told: [], disowned: [], removing: new Set(), forgotten: [], embedRemoved: [], derived: [], base: [], distReads: 0,
  } as unknown as World;
  const defaultBase = o.defaultBase ?? BASE;
  const canon = (ref: string) => (/:[^:/]*$/.test(ref) || ref.includes('@') ? ref : `${ref}:latest`);
  /** A machine's image names, made when first asked. */
  const namesOf = (m: FakeMachine, hostId: string): Record<string, string> => {
    if (!m.named) {
      m.named = Object.fromEntries((m.tags ?? []).map((t) => [canon(t.tag), t.imageId]));
      if (hostId === 'h1' && !m.named[canon(defaultBase)]) m.named[canon(defaultBase)] = 'img-default';
    }
    return m.named;
  };
  /** An image's labels: one copied here keeps its own; else its OpenClaw (`defaultRuns`), and its row's extra packages and build inputs. */
  const labelsOf = (m: FakeMachine, id: string): Record<string, string> => {
    if (m.copied?.[id]) return { ...m.copied[id] };
    const row = m.tags?.find((t) => t.imageId === id);
    return {
      ...(m.defaultRuns ? { 'org.agentclaw.openclaw-version': m.defaultRuns } : {}),
      ...(row?.extraPackages?.length ? { 'org.hatchabot.extra-packages': row.extraPackages.join(' ') } : {}),
      ...(row?.buildInputs ? { 'org.hatchabot.build-inputs': row.buildInputs } : {}),
    };
  };
  const noSuch = (ref: string) => new Error(`image inspect failed: Error response from daemon: No such image: ${ref}`);
  const idOf = (m: FakeMachine, hostId: string, ref: string): string | undefined => {
    const names = namesOf(m, hostId);
    return names[canon(ref)] ?? (Object.values(names).includes(ref) ? ref : undefined);
  };
  // A copy released ok leaves its stage on the runner: the image named so here, with its labels as they are here.
  copies.land = (stage) => {
    const id = namesOf(w.machines.h1!, 'h1')[stage];
    const runner = w.machines.h2;
    if (!id || !runner) return;
    namesOf(runner, 'h2')[stage] = id;
    (runner.copied ??= {})[id] = labelsOf(w.machines.h1!, id);
  };
  const providerFor = (hostId: string) => {
    const m = w.machines[hostId];
    if (!m) throw new Error(`no host ${hostId}`);
    return {
      key: hostId,
      runner: { reachable: async () => (m.reachableAnswer ? m.reachableAnswer() : m.reachable ?? true), dispose: () => {}, pushEmbedKeys: async () => {} },
      daemonId: async () => m.daemon,
      agentBrowsers: {
        listBrowsers: async () => m.browsers ?? [],
        stopBrowser: async (c: string) => { m.stopped.push(`browser:${c}`); },
      },
      oneShots: { sweepOneShots: async () => {}, stopVolumeWriters: async () => undefined, forgetVolumeWriters: () => {} },
      stop: async (ref: string) => { m.stopped.push(ref); if (m.stopAnswer) await m.stopAnswer(ref); },
      imagesInUse: async () => m.inUse ?? { containers: [], tags: [] },
      containers: { containerName: (ref: string) => m.names?.[ref] ?? ref.replace(/^mock:\/\//, '') },
      listImageTags: async () => { if (m.listFails) throw new Error('docker images: context deadline exceeded'); return m.tags ?? []; },
      currentImageInfo: async () => ({ ...(m.defaultRuns ? { openclawVersion: m.defaultRuns } : {}), ...(m.imageEngine ? { embedEngine: m.imageEngine } : {}), platform: 'linux/amd64' }),
      daemonPlatform: async () => 'linux/amd64',
      images: {
        inspectImage: async (ref: string) => {
          if (m.inspectFails) throw new Error('image inspect failed: context deadline exceeded');
          const id = idOf(m, hostId, ref);
          if (!id) throw noSuch(ref);
          return { id, user: 'node', layers: [], labels: labelsOf(m, id) };
        },
      },
      removeImageTag: async (ref: string) => {
        const names = namesOf(m, hostId);
        if (!names[canon(ref)]) throw new Error(`rmi failed: Error response from daemon: No such image: ${ref}`);
        delete names[canon(ref)];
      },
      info: async (ref: string) => {
        if (m.infoFails?.[ref]) {
          m.infoFails[ref]--;
          if (m.infoRejects) throw new Error('docker inspect: context deadline exceeded');
          return {};
        }
        return m.runs?.[ref] && !m.gone?.includes(ref) ? { openclawVersion: m.runs[ref] } : {};
      },
      status: async (ref: string) => (m.gone?.includes(ref) ? { phase: 'absent' } : m.runs?.[ref] ? { phase: 'running', healthy: true } : { phase: 'unknown' }),
      volumesThere: async (refs: string[]) => {
        if (m.volumesFail) throw new Error('volume ls failed: context deadline exceeded');
        return new Set(refs.filter((r) => !m.noVolume?.includes(r)));
      },
      resources: { stats: async () => { m.statsCalls++; return m.statsAnswer ? m.statsAnswer() : []; }, compressedSwap: async () => undefined },
      tagImage: async (from: string, to: string) => {
        if (m.tagFails) throw new Error('No such image');
        (m.tagged ??= []).push([from, to]);
        const id = idOf(m, hostId, from);
        if (id) namesOf(m, hostId)[canon(to)] = id;
      },
    } as never;
  };
  const data = mkdtempSync(join(tmpdir(), 'hb-machines-'));
  dirs.push(data);
  w.svc = createMachines({
    store, operations: quietOperations(store), providerFor,
    trace: () => (event) => { w.traced.push(event); },
    disownPauseOnStop: (id) => { w.disowned.push(id); },
    beginRemoval: (id) => { if (w.removing.has(id)) return undefined; w.removing.add(id); return () => { w.removing.delete(id); }; },
    embedderOf: (hostId) => ({ remove: async (onMachine) => { w.embedRemoved.push({ hostId, onMachine }); return {}; } }),
    forgetEmbedder: (id) => { w.forgotten.push(`embedder:${id}`); },
    forgetProviders: (id) => { w.forgotten.push(`providers:${id}`); },
    defaultBase: o.defaultBase ?? BASE,
    dataDir: data,
    sharedMemorySearchOn: () => w.searchOn !== false,
    notify: async (ownerId, body) => { w.told.push({ ownerId, body }); },
    log: { info: () => {}, error: () => {} },
    buildImage: ((o: { name: string }) => new Promise((finish) => { w.derived.push({ name: o.name, finish: finish as never }); })) as never,
    buildBase: (opts) => new Promise((finish) => { w.base.push({ opts, finish }); }),
    openclawDistTags: async () => { w.distReads++; return (w.distAnswer ? await w.distAnswer() : { latest: '2026.9.8' }) as never; },
  });
  return w;
}

function agent(w: World, id: string, o: { ownerId?: string; state?: Agent['state']; hostId?: string; image?: string } = {}): Agent {
  const state = o.state ?? 'RUNNING';
  w.store.insertAgent({
    id, ownerId: o.ownerId ?? OWNER, name: `Agent ${id}`, slug: id, state, aiProfileId: 'p1', hostId: o.hostId ?? 'h1',
    persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now', ...(state === 'RUNNING' ? { runtimeRef: `mock://${id}` } : {}),
  } as never);
  if (o.image) w.store.setAgentImage(id, o.image);
  return w.store.getAgent(id)!;
}

const host = (w: World, id: string): Host => w.store.getHost(id)!;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('the machines', () => {
  it('the machine owner counts every agent and sees each row\'s settings; a member counts their own and sees none of the owner\'s', async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h2' });
    agent(w, 'a2', { hostId: 'h2', ownerId: MEMBER });
    const owner = await w.svc.hosts.list(OWNER, true);
    const runner = owner.find((h) => h.id === 'h2')!;
    expect(runner).toMatchObject({ agentCount: 2, settings: { dockerHost: 'ssh://runner@10.0.0.9' }, reachable: true });
    expect(owner.find((h) => h.id === 'h1')).toHaveProperty('hostname');
    const member = await w.svc.hosts.list(MEMBER, false);
    // The member is listed the owner's rows as Store lists them, never with their settings.
    for (const h of member) expect(h).not.toHaveProperty('settings');
  });

  it('an address that cannot sign in, or one already added (written another way), is refused before anything is saved', () => {
    const w = world();
    expect(w.svc.hosts.addProblem(OWNER, 'ssh://runner@[fd00::1]')).toMatchObject({ invalid: expect.stringContaining('IPv6') });
    expect(w.svc.hosts.addProblem(OWNER, 'tcp://runner.example:2376')).toHaveProperty('invalid');
    expect(w.svc.hosts.addProblem(OWNER, 'SSH://runner@10.0.0.9/')).toMatchObject({ already: { id: 'h2' } });
    expect(w.svc.hosts.addProblem(OWNER, 'ssh://runner@10.0.0.8')).toBeUndefined();
    // ssh reads a user or host starting with "-" as an option, and refuses it: no console could open there (HB-1258).
    for (const a of ['ssh://-oProxyCommand=x', 'ssh://runner@-box', 'ssh://-runner@fixture-box']) {
      expect(w.svc.hosts.addProblem(OWNER, a), a).toEqual({ invalid: 'A user or host that starts with "-" cannot be reached over ssh: ssh takes it for an option and refuses it, so neither Docker nor an agent\'s console could reach that runner. Use the machine\'s own name or address.' });
    }
    expect(w.svc.hosts.addProblem(OWNER, 'ssh://runner@.box')).toBeUndefined();
    expect(sameEndpoint(' ssh://A@b/ ', 'ssh://a@b')).toBe(true);
    expect(sameEndpoint('', '')).toBe(false);
  });

  it('a runner is saved whether its probe answered or not, owned by whoever added it', async () => {
    const w = world();
    const r = await w.svc.hosts.add({ ownerId: OWNER, name: 'Spare', dockerHost: 'ssh://spare.invalid' });
    if (!('host' in r)) throw new Error('not added');
    const { host: added, ping } = r;
    expect(ping.ok).toBe(false);
    expect(w.store.getHost(added.id)).toMatchObject({ name: 'Spare', ownerId: OWNER, kind: 'cloud', settings: { dockerHost: 'ssh://spare.invalid' } });
  });

  it('Add and Check look on the runner for the image its agents run, HATCHABOT_IMAGE, not hatchabot-runtime:latest (HB-1108)', async () => {
    const custom = 'registry.example:5000/family/runtime:2026.9.8';
    const w = world({ defaultBase: custom });
    pings.images.length = 0;
    const r = await w.svc.hosts.add({ ownerId: OWNER, name: 'Spare', dockerHost: 'ssh://spare.invalid' });
    expect(r).toHaveProperty('host');
    const app = Fastify();
    registerMachineRoutes(app, {
      store: w.store, providerFor: () => ({}), ownedAgent: () => undefined, ownsLocalHost: () => true, holdOnce: () => true,
      hostBeingRemoved: () => false, machines: w.svc,
    } as never);
    try {
      const check = await app.inject({ method: 'GET', url: '/v1/hosts/h2/ping' });
      expect(check.statusCode, check.body).toBe(200);
      expect(pings.images).toEqual([custom, custom]);
      // An ordinary install looks for what it always did.
      pings.images.length = 0;
      await world().svc.hosts.add({ ownerId: OWNER, name: 'Spare', dockerHost: 'ssh://spare.invalid' });
      expect(pings.images).toEqual([BASE]);
    } finally { await app.close(); }
  });

  it('Add and Check say what is wrong with the runner\'s ssh block on this machine, whether or not it answers, and that a step failed; Check only reads it (HB-0371)', async () => {
    const w = world();
    const app = Fastify();
    registerMachineRoutes(app, {
      store: w.store, providerFor: () => ({}), ownedAgent: () => undefined, ownsLocalHost: () => true, holdOnce: () => true,
      hostBeingRemoved: () => false, machines: w.svc,
    } as never);
    const ADVICE = 'The made-up words of what to move by hand.';
    sshBlocks.setUp.length = 0; sshBlocks.checked.length = 0;
    try {
      // Nothing to say: nothing said.
      expect((await app.inject({ method: 'GET', url: '/v1/hosts/h2/ping' })).json()).not.toHaveProperty('setupWarning');
      sshBlocks.advice = ADVICE;
      for (const answers of [false, true]) {
        // A block that sends it to an old port can reach another daemon, which answers: said all the same.
        pings.answers = answers;
        const check = (await app.inject({ method: 'GET', url: '/v1/hosts/h2/ping' })).json();
        expect(check).toMatchObject({ reachable: answers, setupWarning: ADVICE });
        if (!answers) expect(check.error).toBe('not reached in this test'); // the probe's own words, apart
        const added = await w.svc.hosts.add({ ownerId: OWNER, name: `Spare ${answers}`, dockerHost: `ssh://spare-${answers}.invalid` });
        expect(added).toMatchObject({ ping: { ok: answers }, setupWarning: ADVICE });
      }
      // Check asks for a look only; Add sets the block up. This machine has no ssh side.
      expect(sshBlocks.checked).toEqual(Array(3).fill('ssh://runner@10.0.0.9'));
      expect(sshBlocks.setUp).toEqual(['ssh://spare-false.invalid', 'ssh://spare-true.invalid']);
      expect((await app.inject({ method: 'GET', url: '/v1/hosts/h1/ping' })).json()).not.toHaveProperty('setupWarning');
      expect(sshBlocks.checked).toHaveLength(3);
      // A config Add could not read or write is said, not swallowed.
      sshBlocks.fails = "EACCES: permission denied, open '/made-up/.ssh/config'";
      expect(await w.svc.hosts.add({ ownerId: OWNER, name: 'Locked', dockerHost: 'ssh://locked.invalid' })).toMatchObject({
        setupWarning: "Could not set this machine up to sign in to the runner over ssh: EACCES: permission denied, open '/made-up/.ssh/config'",
      });
      // A tcp runner has no ssh side to fail.
      expect(await w.svc.hosts.add({ ownerId: OWNER, name: 'Tls', dockerHost: 'tcp://tls.invalid:2376' })).not.toHaveProperty('setupWarning');
      // And the route sends it with the new row.
      sshBlocks.fails = undefined;
      const posted = await app.inject({ method: 'POST', url: '/v1/hosts', payload: { name: 'Shed', dockerHost: 'ssh://shed.invalid' } });
      expect([posted.statusCode, posted.json().setupWarning]).toEqual([201, ADVICE]);
    } finally { sshBlocks.advice = undefined; sshBlocks.fails = undefined; pings.answers = false; await app.close(); }
  });

  it('two adds of one address written two ways at once make one row: the second finds the first when its probe answers (HB-1119)', async () => {
    const w = world();
    pings.hold = true;
    try {
      const first = w.svc.hosts.add({ ownerId: OWNER, name: 'Spare', dockerHost: 'ssh://spare@10.0.0.7' });
      const second = w.svc.hosts.add({ ownerId: OWNER, name: 'Spare again', dockerHost: 'ssh://Spare@10.0.0.7/' });
      for (let i = 0; i < 20 && pings.held.length < 2; i++) await settle();
      expect(pings.held).toHaveLength(2);
      for (const go of pings.held.splice(0)) go();
      const [a, b] = await Promise.all([first, second]);
      expect(a).toHaveProperty('host');
      expect(b).toEqual({ already: expect.objectContaining({ name: 'Spare' }) });
      expect(w.store.listHosts(OWNER).filter((h) => sameEndpoint(h.settings?.dockerHost, 'ssh://spare@10.0.0.7'))).toHaveLength(1);
    } finally { pings.hold = false; for (const go of pings.held.splice(0)) go(); }
  });

  it('drain stops the running agents on the host and names the busy one it skipped', async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h2' });
    agent(w, 'a2', { hostId: 'h2' });
    agent(w, 'a3', { hostId: 'h1' });
    markBusy('a2');
    try {
      const r = await w.svc.hosts.drain(host(w, 'h2'));
      expect(r).toEqual({ stopped: 1, skipped: ['Agent a2'] });
    } finally { clearBusy('a2'); }
    expect(w.machines.h2!.stopped).toEqual(['mock://a1']);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.getAgent('a3')!.state).toBe('RUNNING');
    expect(w.disowned).toEqual(['a1']);
  });

  it('drain stops an agent as it is when its turn comes: one moved away meanwhile is left running where it is now (HB-0904)', async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h2' });
    agent(w, 'a2', { hostId: 'h2' });
    agent(w, 'a3', { hostId: 'h2' });
    // a1's stop is slow; meanwhile a2 moves to this machine (its old copy left
    // on the runner), and a3 is rebuilt there under a new container.
    let stopped!: () => void;
    w.machines.h2!.stopAnswer = (ref) => (ref === 'mock://a1' ? new Promise((r) => { stopped = r; }) : Promise.resolve());
    const draining = w.svc.hosts.drain(host(w, 'h2'));
    for (let i = 0; i < 20 && !stopped; i++) await settle();
    w.store.setAgentHost('a2', 'h1');
    w.store.setAgentRuntimeRef('a2', 'mock://a2-moved');
    w.store.setAgentRuntimeRef('a3', 'mock://a3-rebuilt');
    stopped();
    expect(await draining).toEqual({ stopped: 2, skipped: [] });
    expect(w.machines.h2!.stopped).toEqual(['mock://a1', 'mock://a3-rebuilt']);
    expect(w.machines.h1!.stopped).toEqual([]);
    expect(w.store.getAgent('a2')).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
    expect(w.disowned).toEqual(['a1', 'a3']);
  });

  it('drain cancels recovery starts on stopped agents, keeping busy agents and other hosts untouched (HB-1571)', async () => {
    const w = world();
    for (const id of ['a1', 'a2', 'a3']) {
      agent(w, id, { hostId: id === 'a3' ? 'h1' : 'h2', state: 'STOPPED' });
      const op = beginOperation(quietOperations(w.store), 'adopt-workspace', id, {});
      oweStart(w.store, op.id);
      op.done('Adopted.');
      w.store.setAgentHold(id, 'download-stop', JSON.stringify({ runtimeRef: `mock://${id}` }));
      w.store.setAgentHold(id, 'ops-tools-restart', JSON.stringify({ runtimeRef: `mock://${id}` }));
    }
    markBusy('a2');
    try {
      expect(await w.svc.hosts.drain(host(w, 'h2'))).toEqual({ stopped: 0, skipped: ['Agent a2'] });
    } finally { clearBusy('a2'); }
    newBootForTests();
    expect(w.store.operationsOwingStart().map((op) => op.agentId).sort()).toEqual(['a2', 'a3']);
    expect(w.store.agentHold('a1', 'download-stop')).toBeUndefined();
    expect(w.store.agentHold('a1', 'ops-tools-restart')).toBeUndefined();
    expect(w.store.agentHold('a2', 'download-stop')).toBeDefined();
    expect(w.store.agentHold('a3', 'ops-tools-restart')).toBeDefined();
    expect(w.machines.h2!.stopped).toEqual([]);
    expect(w.disowned).toEqual(['a1']);
  });

  it('a host is not removed while an agent runs on it, a move to or from it is not over, or another removal holds it', async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h2' });
    expect(await w.svc.hosts.remove(host(w, 'h2'))).toEqual({ refused: { error: '1 agent still run on this host — move or delete them first.' } });
    const m = world();
    const mover = agent(m, 'a2', { hostId: 'h1' });
    const op = beginOperation(quietOperations(m.store), 'move-host', mover.id, { from: 'h1', to: 'h2' });
    const refused = await m.svc.hosts.remove(host(m, 'h2'));
    expect(refused).toMatchObject({ refused: { operation: op.id, error: expect.stringContaining('Agent a2') } });
    op.done('moved');
    m.removing.add('h2');
    expect(await m.svc.hosts.remove(host(m, 'h2'))).toEqual({ going: true });
    expect(m.store.getHost('h2')).toBeDefined();
    expect(m.removing.has('h2')).toBe(true); // the other removal's hold is not let go
  });

  it('a removed runner takes what Hatchabot ran there with it, and lets go of its hold', async () => {
    const w = world();
    w.machines.h2!.browsers = [{ name: 'b1', agentContainer: 'hatchabot-gone' }];
    const r = await w.svc.hosts.remove(host(w, 'h2'));
    expect(r).toEqual({ ok: true });
    expect(w.store.getHost('h2')).toBeUndefined();
    expect(w.machines.h2!.stopped).toEqual(['browser:hatchabot-gone']);
    expect(w.embedRemoved).toEqual([{ hostId: 'h2', onMachine: true }]);
    expect(w.forgotten).toEqual(['embedder:h2', 'providers:h2']);
    expect(w.removing.size).toBe(0);
    expect(w.traced).toContain('host.removed');
  });

  it('a runner that does not answer, or reports this machine\'s Docker, is removed here only, and the owner is told what is left', async () => {
    const w = world();
    w.machines.h2!.reachable = false;
    const away = await w.svc.hosts.remove(host(w, 'h2'));
    expect(away).toMatchObject({ ok: true, warning: expect.stringContaining('did not answer') });
    expect(w.machines.h2!.stopped).toEqual([]);
    expect(w.embedRemoved).toEqual([{ hostId: 'h2', onMachine: false }]);

    const same = world();
    same.machines.h2!.daemon = 'daemon-one';
    same.machines.h2!.browsers = [{ name: 'b1', agentContainer: 'hatchabot-here' }];
    const r = await same.svc.hosts.remove(host(same, 'h2'));
    expect(r).toMatchObject({ ok: true, warning: expect.stringContaining('reports the same Docker as "This machine"') });
    expect(same.machines.h2!.stopped).toEqual([]);
  });

  it('what is left on a runner is named with HATCHABOT_PREFIX as it is at the removal; unset or empty, hatchabot; spaces kept (HB-1650)', async () => {
    try {
      for (const [raw, prefix] of [[undefined, 'hatchabot'], ['house', 'house'], ['', 'hatchabot'], [' house ', ' house ']] as const) {
        const w = world();
        w.machines.h2!.reachable = false;
        // Set while the service runs, after it was made.
        vi.stubEnv('HATCHABOT_PREFIX', raw);
        const r = await w.svc.hosts.remove(host(w, 'h2'));
        expect(r, JSON.stringify(raw)).toMatchObject({ ok: true, warning: expect.stringContaining(`remove the containers and volumes named ${prefix}-embed…`) });
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('the removal takes a missing prefix from the catalogue, and a live one over the inherited one (HB-1650)', async () => {
    const was = envSettings.prefix.default;
    const removedWith = async () => {
      const w = world();
      w.machines.h2!.reachable = false;
      const r = await w.svc.hosts.remove(host(w, 'h2'));
      return 'warning' in r ? r.warning : undefined;
    };
    try {
      vi.stubEnv('HATCHABOT_PREFIX', undefined);
      envSettings.prefix.default = 'example-default';
      expect(await removedWith()).toContain('named example-default-embed…');
      envSettings.prefix.default = was;
      vi.stubEnv('HATCHABOT_PREFIX', 'inherited');
      setLiveSetting('HATCHABOT_PREFIX', 'live');
      expect(await removedWith()).toContain('named live-embed…');
    } finally {
      envSettings.prefix.default = was;
      vi.unstubAllEnvs();
    }
  });
});

describe('Install image', () => {
  // A test that fails midway leaves no copy behind for the next one.
  beforeEach(() => { copies.calls.length = 0; copies.opts.length = 0; copies.release = undefined; });
  it('one copy per runner: a second ask while it runs gets the same one; afterwards a new one starts', async () => {
    const w = world();
    expect(w.svc.installs.status('h2')).toEqual({ idle: true });
    const first = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    const again = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    expect(again).toBe(first);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.calls).toEqual(['ssh://runner@10.0.0.9']);
    expect(w.svc.installs.status('h2')).toMatchObject({ done: false, bytes: 0 });
    copies.release!({ ok: false, error: 'made-up failure' });
    const done = await first.finished;
    expect(done).toMatchObject({ done: true, ok: false, error: 'Image install failed: made-up failure' });
    expect(w.traced).toContain('host.image_copy_failed');
    const next = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    expect(next).not.toBe(first);
    await until('the second copy to start', () => copies.calls.length > 1);
    copies.release!({ ok: true });
    expect(await next.finished).toMatchObject({ ok: true });
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  it('an image that cannot read the data of the runner\'s agents already past it is not installed as its default (HB-1061)', async () => {
    const w = world();
    w.machines.h1!.defaultRuns = '2026.7.1-2';
    agent(w, 'r1', { hostId: 'h2' });                                   // follows the runner's default, on 2026.9
    agent(w, 'r2', { hostId: 'h2' }); w.store.setAgentState('r2', 'STOPPED'); w.store.setAgentState('r2', 'ARCHIVED'); // archived: a restore runs the default
    agent(w, 'r3', { hostId: 'h2', image: 'hatchabot-runtime:2026.9.6' }); // pinned: keeps its own image
    agent(w, 'l1', { hostId: 'h1' });                                   // this machine's: not the runner's default
    w.machines.h2!.runs = { 'mock://r1': '2026.9.6', 'mock://r2': '2026.9.8', 'mock://r3': '2026.9.6' };
    w.machines.h1!.runs = { 'mock://l1': '2026.9.8' };
    const refused = await w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(refused).toMatchObject({ done: true, ok: false });
    expect(refused.error).toBe("This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer that would run it as hatchabot-runtime:latest on Laptop runner's Docker (on Laptop runner: Agent r1, Agent r2). Installed as that runner's default, their next rebuild would fail: make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it.");
    expect(copies.calls).toEqual([]);
    expect(w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')).toMatchObject({ status: 'failed', outcome: refused.error });
    // Upward is the normal path: a 2026.9 image goes in over them.
    w.machines.h1!.defaultRuns = '2026.9.8';
    const up = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.calls).toEqual(['ssh://runner@10.0.0.9']);
    expect(copies.opts[0]).toMatchObject({ unpublished: 'No release manifest in this test.' });
    copies.release!({ ok: true });
    expect(await up.finished).toMatchObject({ ok: true });
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  /** One Install to the laptop runner, let finish if its copy starts: how it ended, and whether it copied. */
  const installOnce = async (w: World) => {
    copies.calls.length = 0;
    copies.opts.length = 0;
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start or the install to end', () => copies.calls.length > 0 || copy.job.done);
    const copied = copies.calls.length > 0;
    if (copied) copies.release!({ ok: true });
    const job = await copy.finished;
    copies.calls.length = 0;
    copies.opts.length = 0;
    return { job, copied };
  };

  it('an image older than 2026.8 is not installed while a follower\'s OpenClaw version cannot be read: the runner keeps its image, and the answer names the agent (HB-2031)', async () => {
    const w = world();
    w.machines.h1!.defaultRuns = '2026.7.1-2';
    agent(w, 'r1', { hostId: 'h2' });                                   // follows the runner's default, already on 2026.9
    w.machines.h2!.runs = { 'mock://r1': '2026.9.6' };
    // Docker there busy once: its inspect answers nothing, as the Docker provider's does for any failure.
    w.machines.h2!.infoFails = { 'mock://r1': 1 };
    const unread = "This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer, and the OpenClaw version of Agent r1 on Laptop runner could not be read. Nothing was installed: Laptop runner keeps its image. Install it again once Docker there answers for that agent's container; if this repeats while it answers, rebuild that agent first, or pin it to an image of its own.";
    // Taken as safe, the copy went in over an agent already migrated past it.
    expect(await installOnce(w)).toMatchObject({ copied: false, job: { done: true, ok: false, error: unread } });
    // The API's answer (GET /v1/hosts/:id/install-image) and the Activity record say it, with Install again.
    expect(w.svc.installs.status('h2')).toMatchObject({ done: true, ok: false, error: unread });
    expect(w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')).toMatchObject({ status: 'failed', outcome: unread, recovery: { recommended: 'install-again' } });
    expect(w.traced).toContain('host.image_copy_failed');
    // An inspect that rejects is the same.
    w.machines.h2!.infoFails = { 'mock://r1': 1 };
    w.machines.h2!.infoRejects = true;
    expect(await installOnce(w)).toMatchObject({ copied: false, job: { error: unread } });
    // Read the next time: it is one the image would strand, and said so.
    const again = await installOnce(w);
    expect(again.copied).toBe(false);
    expect(again.job.error).toContain("cannot read the data of agents already on 2026.8 or newer that would run it as hatchabot-runtime:latest on Laptop runner's Docker (on Laptop runner: Agent r1)");
    // A label that reads but is no complete release still compares: 2026.9 is past 2026.8, and named as stranded.
    w.machines.h2!.runs = { 'mock://r1': '2026.9' };
    expect((await installOnce(w)).job.error).toContain('(on Laptop runner: Agent r1)');
    // Upward is the normal path: a 2026.9 image needs no follower's version, and goes in.
    w.machines.h1!.defaultRuns = '2026.9.8';
    w.machines.h2!.infoFails = { 'mock://r1': 1 };
    w.machines.h2!.infoRejects = false;
    expect(await installOnce(w)).toMatchObject({ copied: true, job: { ok: true } });
  });

  it('Install asks for every follower\'s version when the image\'s label compares as older than 2026.8, a complete release or not; an image whose label does not compare is judged as before (HB-2031)', async () => {
    const w = world();
    agent(w, 'r1', { hostId: 'h2' });
    w.machines.h2!.runs = { 'mock://r1': '2026.9.6' };
    for (const older of ['2026.7', '2026.7.1+local', '2026.7.1-2']) {
      w.machines.h1!.defaultRuns = older;
      w.machines.h2!.infoFails = { 'mock://r1': 1 };
      const r = await installOnce(w);
      expect(r.copied, older).toBe(false);
      expect(r.job.error, older).toContain(`runs OpenClaw ${older}, which cannot read the data of agents already on 2026.8 or newer, and the OpenClaw version of Agent r1 on Laptop runner could not be read`);
    }
    // No year and month to compare (the mock provider's "mock"): an unread follower is no refusal, installed as on main.
    // Install asks twice (before the copy, and as the copy is named, HB-2032): unread both times.
    w.machines.h1!.defaultRuns = 'mock';
    w.machines.h2!.infoFails = { 'mock://r1': 2 };
    { const r = await installOnce(w); expect(r, r.job.error).toMatchObject({ copied: true, job: { ok: true } }); }
  });

  it('Install over a follower with no container: none and no volume (a runner whose Docker was wiped) goes in as before; its data still there is refused, and Retry or a 2026.8 default is the way on (HB-2031)', async () => {
    const w = world();
    w.machines.h1!.defaultRuns = '2026.7.1-2';
    agent(w, 'r1', { hostId: 'h2' });
    agent(w, 'r2', { hostId: 'h2' }); w.store.setAgentState('r2', 'STOPPED');
    // The runner's Docker reinstalled: no containers, no volumes (and no image). Nothing of theirs to strand:
    // installed, as on main, and their Retry starts them afresh.
    w.machines.h2!.gone = ['mock://r1', 'mock://r2'];
    w.machines.h2!.noVolume = ['mock://r1', 'mock://r2'];
    expect(await installOnce(w)).toMatchObject({ copied: true, job: { ok: true } });
    // Its containers pruned and its volumes kept (docker system prune -a): what r2 last ran is not known.
    w.machines.h2!.noVolume = ['mock://r1'];
    const words = "This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer, and Agent r2 on Laptop runner has no container while its data is still there, so the OpenClaw it last ran is not known. Nothing was installed: Laptop runner keeps its image. Make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it. Or, while Laptop runner still has an image, Retry that agent so that its container is made again (restore it first if it is archived), or delete it, then install again.";
    expect(await installOnce(w)).toMatchObject({ copied: false, job: { ok: false, error: words } });
    // Docker not answering for the volumes is no answer, for r1's too: refused as unread.
    w.machines.h2!.volumesFail = true;
    expect((await installOnce(w)).job.error).toContain('and the OpenClaw version of Agent r1 on Laptop runner could not be read.');
    w.machines.h2!.volumesFail = false;
    // The ways on it gives. Retried, its container is made again on the runner's image and read: installed.
    w.machines.h2!.gone = ['mock://r1'];
    w.machines.h2!.runs = { 'mock://r2': '2026.7.1-2' };
    expect(await installOnce(w)).toMatchObject({ copied: true, job: { ok: true } });
    // Retried onto 2026.9 data, it is one the image would strand: refused by name, as it should be.
    w.machines.h2!.runs = { 'mock://r2': '2026.9.6' };
    expect((await installOnce(w)).job.error).toContain('(on Laptop runner: Agent r2)');
    // Gone again, with this machine's default made 2026.8 or newer: installed whatever its data is.
    w.machines.h2!.gone = ['mock://r1', 'mock://r2'];
    w.machines.h2!.runs = {};
    w.machines.h1!.defaultRuns = '2026.9.8';
    expect(await installOnce(w)).toMatchObject({ copied: true, job: { ok: true } });
    // Deleted (being deleted): nothing of it to strand.
    w.machines.h1!.defaultRuns = '2026.7.1-2';
    w.store.setAgentState('r2', 'DELETING');
    expect(await installOnce(w)).toMatchObject({ copied: true, job: { ok: true } });
  });

  it('with HATCHABOT_IMAGE pinned to a version tag, a runner agent pinned to that tag is asked too: the copy replaces what it runs (HB-1187)', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = 'hatchabot-runtime:2026.9.4';
    try {
      const w = world({ defaultBase: 'hatchabot-runtime:2026.9.4' });
      w.machines.h1!.defaultRuns = '2026.7.1-2';
      agent(w, 'r1', { hostId: 'h2', image: 'hatchabot-runtime:2026.9.4' });
      w.machines.h2!.runs = { 'mock://r1': '2026.9.6' };
      const refused = await w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER).finished;
      expect(refused).toMatchObject({ done: true, ok: false, error: expect.stringContaining('as hatchabot-runtime:2026.9.4 on Laptop runner\'s Docker (on Laptop runner: Agent r1)') });
      expect(copies.calls).toEqual([]);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });

  it('copies the fleet\'s default image as the service was made with it: a later HATCHABOT_IMAGE, inherited or live, is not followed (HB-1650)', async () => {
    /** One copy to the laptop runner, let finish: the image it installed. */
    const copied = async (w: World) => {
      copies.calls.length = 0;
      copies.opts.length = 0;
      const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
      await until('the copy to start', () => copies.calls.length > 0);
      const image = copies.opts[0]?.image;
      copies.release!({ ok: true });
      await copy.finished;
      return image;
    };
    try {
      for (const base of [BASE, 'registry.example.org/house/runtime:2026.9.8']) {
        clearLiveSettings();
        vi.stubEnv('HATCHABOT_IMAGE', base);
        const w = world({ defaultBase: base });
        expect(await copied(w)).toBe(base);
        // Changed while the service runs: the next copy still installs what it was made with.
        vi.stubEnv('HATCHABOT_IMAGE', 'registry.example.org/later/runtime:latest');
        expect(await copied(w)).toBe(base);
        setLiveSetting('HATCHABOT_IMAGE', 'registry.example.org/live/runtime:latest');
        expect(await copied(w)).toBe(base);
      }
    } finally {
      vi.unstubAllEnvs();
      copies.calls.length = 0;
      copies.opts.length = 0;
    }
  });

  it('this machine\'s extra packages go with the image, for a runner on another CPU to build them on (HB-1062), and the image pulled is said after a restart (HB-1451)', async () => {
    const w = world();
    w.machines.h1!.tags = [{ tag: BASE, imageId: 'img1', size: '2GB', extraPackages: ['jq', 'ripgrep'] }];
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.opts[0]).toMatchObject({ image: BASE, total: 2e9, extraPackages: ['jq', 'ripgrep'] });
    copies.release!({ ok: true, pulled: 'registry.example.org/runtime:2026.9.8' });
    await copy.finished;
    const op = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')!;
    expect(op.outcome).toBe("Laptop runner pulled the published image registry.example.org/runtime:2026.9.8, with this machine's extra packages (jq, ripgrep) built onto it.");
    // The image pulled is said after a restart too, as the job said it (HB-1451).
    expect(w.svc.installs.status('h2')).toMatchObject({ done: true, ok: true, pulled: 'registry.example.org/runtime:2026.9.8' });
    const restarted = createImageInstalls({ store: w.store, operations: quietOperations(w.store), providerFor: () => { throw new Error('nothing is asked'); }, trace: () => () => {}, defaultBase: BASE });
    expect(restarted.status('h2')).toMatchObject({ done: true, ok: true, pulled: 'registry.example.org/runtime:2026.9.8' });
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  it('what this machine\'s image was built from goes too, and how the published image differs is said in the record and the job (HB-1189)', async () => {
    const w = world();
    w.machines.h1!.tags = [{ tag: BASE, imageId: 'img1', extraPackages: ['jq'], buildInputs: 'v1;made-up-label' }];
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.opts[0]).toMatchObject({ extraPackages: ['jq'], buildInputs: 'v1;made-up-label' });
    copies.release!({ ok: true, pulled: 'registry.example.org/runtime:2026.9.8', differs: "the published image has its own memory search engine, and this machine's image is engine-free" });
    const job = await copy.finished;
    const said = "It is not built quite as this machine's image is: the published image has its own memory search engine, and this machine's image is engine-free. Only extra packages can be built again on a runner of another CPU; agents there run it as it is.";
    expect(job).toMatchObject({ done: true, ok: true, differs: said });
    const op = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')!;
    expect(op.outcome).toBe(`Laptop runner pulled the published image registry.example.org/runtime:2026.9.8, with this machine's extra packages (jq) built onto it. ${said}`);
    // After a restart the job in memory is gone, and the record says it too (HB-1189 review).
    const restarted = createImageInstalls({ store: w.store, operations: quietOperations(w.store), providerFor: () => { throw new Error('nothing is asked'); }, trace: () => () => {}, defaultBase: BASE });
    expect(restarted.status('h2')).toMatchObject({ done: true, ok: true, differs: said });
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  it('a runner is not removed while an image is being installed on it, nor when a copy began while it was asked; once the copy ends it is (HB-1025)', async () => {
    const w = world();
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.calls).toEqual(['ssh://runner@10.0.0.9']);
    const busy = 'The runtime image is being installed on this host — wait for Install image to finish (its row shows how far it has come), then remove it.';
    expect(await w.svc.hosts.remove(host(w, 'h2'))).toEqual({ refused: { error: busy, code: 'image_copy' } });
    expect(w.store.getHost('h2')).toBeDefined();
    expect(w.removing.size).toBe(0);
    copies.release!({ ok: true });
    await copy.finished;
    // A copy that began while the runner was asked (its probe slow) holds it too.
    let answer!: (v: boolean) => void;
    w.machines.h2!.reachableAnswer = () => new Promise((r) => { answer = r; });
    const going = w.svc.hosts.remove(host(w, 'h2'));
    for (let i = 0; i < 20 && !answer; i++) await settle();
    const late = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    answer(true);
    expect(await going).toEqual({ refused: { error: busy, code: 'image_copy' } });
    expect(w.store.getHost('h2')).toBeDefined();
    expect(w.forgotten).toEqual([]);
    await until('the second copy to start', () => copies.calls.length > 1);
    copies.release!({ ok: true });
    await late.finished;
    w.machines.h2!.reachableAnswer = undefined;
    expect(await w.svc.hosts.remove(host(w, 'h2'))).toEqual({ ok: true });
    expect(w.store.getHost('h2')).toBeUndefined();
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  it('Remove anyway stops an image copy under way: its install is told to stop, its operation fails "Stopped: …" with no Install again, and the runner is removed; agents there still refuse, and the copy goes on (HB-1254)', async () => {
    const w = world();
    const app = Fastify();
    registerMachineRoutes(app, {
      store: w.store, providerFor: () => { throw new Error('unused'); }, ownedAgent: () => undefined, ownsLocalHost: () => true, holdOnce: () => true,
      hostBeingRemoved: (id: string) => w.removing.has(id), machines: w.svc,
    } as never);
    try {
      const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
      await until('the copy to start', () => copies.calls.length > 0);
      expect(copies.calls).toEqual(['ssh://runner@10.0.0.9']);
      const signal = copies.opts[0]!.signal as AbortSignal;
      expect(signal.aborted).toBe(false);
      const busy = 'The runtime image is being installed on this host — wait for Install image to finish (its row shows how far it has come), then remove it.';
      // Asked plainly: refused, with the code the page offers Remove anyway for.
      const plain = await app.inject({ method: 'DELETE', url: '/v1/hosts/h2' });
      expect(plain.statusCode).toBe(409);
      expect(plain.json()).toEqual({ error: busy, code: 'image_copy' });
      // An agent there still refuses Remove anyway, and the copy is left alone.
      agent(w, 'a9', { hostId: 'h2' });
      const agents = await app.inject({ method: 'DELETE', url: '/v1/hosts/h2', payload: { stopImageCopy: true } });
      expect(agents.statusCode).toBe(409);
      expect(agents.json()).toEqual({ error: '1 agent still run on this host — move or delete them first.' });
      expect(signal.aborted).toBe(false);
      expect(w.svc.installs.underWay('h2')).toBe(true);
      w.store.setAgentHost('a9', 'h1');
      // Remove anyway: the copy stopped, waited for, and the runner removed.
      const anyway = await app.inject({ method: 'DELETE', url: '/v1/hosts/h2', payload: { stopImageCopy: true } });
      expect(anyway.statusCode, anyway.body).toBe(200);
      expect(anyway.json()).toEqual({ ok: true });
      expect(signal.aborted).toBe(true);
      const why = 'Stopped: Remove anyway was chosen for Laptop runner while its image was being installed.';
      expect(await copy.finished).toMatchObject({ done: true, ok: false, error: why });
      const op = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')!;
      expect(op).toMatchObject({ status: 'failed', outcome: why });
      expect(op.recovery?.actions ?? []).toEqual([]);
      expect(w.traced).toContain('host.image_copy_failed');
      expect(w.store.getHost('h2')).toBeUndefined();
      expect(w.removing.size).toBe(0);
      // A flag that is not a boolean is refused, as any other body.
      w.store.insertHost({ id: 'h3', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'Spare runner', settings: { dockerHost: 'ssh://runner@10.0.0.10' }, createdAt: 'now' });
      w.machines.h3 = { daemon: 'daemon-three', stopped: [], statsCalls: 0 } as never;
      expect((await app.inject({ method: 'DELETE', url: '/v1/hosts/h3', payload: { stopImageCopy: 'yes' } })).statusCode).toBe(400);
      expect(w.store.getHost('h3')).toBeDefined();
    } finally {
      await app.close();
      copies.calls.length = 0;
      copies.opts.length = 0;
    }
  });

  it('Install image is refused onto a runner whose removal is under way, and nothing is copied (HB-1025)', async () => {
    const w = world();
    // The routes, over this service: the machine's owner asks.
    const app = Fastify();
    registerMachineRoutes(app, {
      store: w.store, providerFor: () => { throw new Error('unused'); }, ownedAgent: () => undefined, ownsLocalHost: () => true, holdOnce: () => true,
      hostBeingRemoved: (id: string) => w.removing.has(id), machines: w.svc,
    } as never);
    let answer!: (v: boolean) => void;
    w.machines.h2!.reachableAnswer = () => new Promise((r) => { answer = r; });
    const going = w.svc.hosts.remove(host(w, 'h2'));
    for (let i = 0; i < 20 && !answer; i++) await settle();
    const install = await app.inject({ method: 'POST', url: '/v1/hosts/h2/install-image', payload: {} });
    expect(install.statusCode).toBe(409);
    expect(install.json()).toEqual({ error: 'That host is being removed.' });
    answer(true);
    expect(await going).toEqual({ ok: true });
    for (let i = 0; i < 20; i++) await settle();
    expect(copies.calls).toEqual([]);
    expect(w.store.listMachineOperations(['h2'], 5).some((o) => o.kind === 'install-image')).toBe(false);
    await app.close();
  });

  it('the extra packages are read from the image itself, by its id: a listing that could not be read takes none of them away, and an image that cannot be read is not copied (HB-1062, HB-2032)', async () => {
    const w = world();
    w.machines.h1!.tags = [{ tag: BASE, imageId: 'img1', size: '2GB', extraPackages: ['jq'] }];
    // The listing of this machine's images fails, as a `docker images` that timed out does: only its size is not known.
    w.machines.h1!.listFails = true;
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    expect(copies.opts[0]).toMatchObject({ image: BASE, extraPackages: ['jq'], stage: expect.stringMatching(/^hatchabot-runtime-check:[0-9a-f-]{36}$/) });
    expect(copies.opts[0]).not.toHaveProperty('extrasUnread');
    expect(copies.opts[0]!.total).toBeUndefined();
    copies.release!({ ok: false, error: 'refused' });
    await copy.finished;
    // The image cannot be read at all: nothing is copied, and the copy's stage is never made.
    w.machines.h1!.listFails = false;
    w.machines.h1!.inspectFails = true;
    const { job, copied } = await installOnce(w);
    expect(copied).toBe(false);
    expect(job).toMatchObject({ ok: false, error: 'Docker on this machine did not say what hatchabot-runtime:latest is just now, so nothing was copied. Try again in a moment.' });
    expect(Object.keys(w.machines.h1!.named ?? {}).filter((n) => n.includes('-check:'))).toEqual([]);
    copies.calls.length = 0;
    copies.opts.length = 0;
  });

  it('copies the image by its id under a stage of its own, names it on the runner only once checked there, and leaves no stage on either machine (HB-2032)', async () => {
    const w = world();
    w.machines.h1!.defaultRuns = '2026.9.8';
    w.machines.h1!.tags = [{ tag: BASE, imageId: 'img-new', size: '2GB' }, { tag: 'hatchabot-runtime:2026.7.1-2', imageId: 'img-old' }];
    const copy = w.svc.installs.start(host(w, 'h2'), 'ssh://runner@10.0.0.9', OWNER);
    await until('the copy to start', () => copies.calls.length > 0);
    const stage = String(copies.opts[0]!.stage);
    expect(stage).toMatch(/^hatchabot-runtime-check:[0-9a-f-]{36}$/);
    // The stage names the image read here, by its id; the runner's name is not written while it copies.
    expect(w.machines.h1!.named![stage]).toBe('img-new');
    expect(w.machines.h2!.named?.[BASE]).toBeUndefined();
    // Promote here meanwhile: the runner still gets the image read.
    w.machines.h1!.named![BASE] = 'img-old';
    copies.release!({ ok: true });
    expect(await copy.finished).toMatchObject({ ok: true });
    expect(w.machines.h2!.named).toEqual({ [BASE]: 'img-new' });
    expect(Object.keys(w.machines.h1!.named!).filter((n) => n.includes('-check:'))).toEqual([]);
    const op = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')!;
    expect(op.params).toMatchObject({ stage, stageRemoved: true });
    copies.calls.length = 0;
    copies.opts.length = 0;
  });
});

describe('the resources', () => {
  it('a reading below the cap-hit baseline is a new container counting from zero; one from the same container counts from the baseline', () => {
    const w = world();
    const a = { ...agent(w, 'a1'), memoryCapBaseline: 5 } as Agent;
    expect(w.svc.resources.capHitsSince(a, 8)).toBe(3);
    expect(w.svc.resources.capHitsSince(a, 2)).toBe(2);
    expect(w.svc.resources.capHitsSince(a, undefined)).toBeUndefined();
    expect(w.svc.resources.peakSinceClear(a, 900, 100)).toBe(900);
  });

  it('an agent on a legacy runtime ref is counted under the container its machine names, and Clear keeps its cap hits as they stand (HB-1117)', async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h1' });
    const legacy = 'docker://0f1e2d3c4b5a69788796a5b4c3d2e1f0';
    w.store.setAgentRuntimeRef('a1', legacy);
    // Docker's rule for such a ref (dockerNames), as the real provider names it.
    expect(dockerNames(legacy).container).toBe('agentclaw-0f1e2d3c4b5a');
    w.machines.h1!.names = { [legacy]: 'agentclaw-0f1e2d3c4b5a' };
    w.machines.h1!.statsAnswer = async () => [{ name: 'agentclaw-0f1e2d3c4b5a', cpuPct: 5, memBytes: 100, memLimitBytes: 1000, pids: 3, memCapHits: 9, startedAt: '2026-11-01T00:00:00Z' }] as never;
    const f = await w.svc.resources.fleet(OWNER, true);
    const here = (f.hosts as Array<{ id: string; containers: Array<Record<string, unknown>>; totals?: { memBytes: number } }>).find((h) => h.id === 'h1')!;
    expect(here.containers).toEqual([expect.objectContaining({ agentId: 'a1', memCapHits: 9 })]);
    expect(here.totals!.memBytes).toBe(100);
    expect(await w.svc.resources.clearPeaksOf([w.store.getAgent('a1')!])).toBe(1);
    expect(w.store.getAgent('a1')!.memoryCapBaseline).toBe(9);
  });

  it("an agent's old copy left on its previous machine is not counted as that agent there, nor read into its peak and cap hits (HB-1259)", async () => {
    const w = world();
    agent(w, 'a1', { hostId: 'h2' }); // moved to the runner
    const row = (memBytes: number, memCapHits: number, startedAt: string) => ({ name: 'a1', cpuPct: 5, memBytes, memLimitBytes: 4000, pids: 3, memCapHits, startedAt });
    // Its container on the runner, and the copy the move left on this machine (larger, with more cap hits).
    w.machines.h2!.statsAnswer = async () => [row(100, 1, '2026-11-02T00:00:00Z')] as never;
    w.machines.h1!.statsAnswer = async () => [row(3000, 40, '2026-11-01T00:00:00Z')] as never;
    await w.svc.resources.clearPeaksOf([w.store.getAgent('a1')!]); // its peaks count from a clear: the readings are kept
    const f = await w.svc.resources.fleet(OWNER, true);
    const on = (id: string) => (f.hosts as Array<{ id: string; containers: Array<Record<string, unknown>>; totals?: { memBytes: number } }>).find((h) => h.id === id)!;
    expect(on('h2').containers).toEqual([expect.objectContaining({ agentId: 'a1', memBytes: 100, memPeakBytes: 100, memCapHits: 0 })]);
    expect(on('h1').containers).toEqual([]);
    expect(on('h1').totals!.memBytes).toBe(0);
    expect(w.store.getAgent('a1')!.memoryPeakSince).toBe(100);
    expect(w.store.getAgent('a1')!.memoryCapBaseline).toBe(1);
  });

  it('one docker stats sample per machine serves every viewer for three seconds', async () => {
    const w = world();
    await w.svc.resources.fleet(OWNER, true);
    await w.svc.resources.fleet(OWNER, true);
    expect(w.machines.h1!.statsCalls).toBe(1);
    expect(w.machines.h2!.statsCalls).toBe(1);
  });

  it('a slow sample is shared until it answers, then for three seconds from its answer; a failed one is taken again (HB-0880)', async () => {
    const w = world();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const m = w.machines.h1!;
      let answer!: (rows: never[]) => void;
      m.statsAnswer = () => new Promise((r) => { answer = r; });
      const first = w.svc.resources.fleet(OWNER, true);
      await settle(); await settle();
      expect(m.statsCalls).toBe(1);
      // Docker takes longer than three seconds: the viewers polling meanwhile
      // wait for the same sample, never start another.
      now += 3_001;
      const second = w.svc.resources.fleet(OWNER, true);
      now += 3_001;
      const third = w.svc.resources.fleet(OWNER, true);
      await settle(); await settle();
      expect(m.statsCalls).toBe(1);
      answer([]);
      await Promise.all([first, second, third]);
      // Fresh for three seconds from its answer, not from its start.
      now += 2_000;
      await w.svc.resources.fleet(OWNER, true);
      expect(m.statsCalls).toBe(1);
      now += 1_001;
      m.statsAnswer = () => Promise.reject(new Error('made-up docker failure'));
      const failed = await w.svc.resources.fleet(OWNER, true);
      expect(m.statsCalls).toBe(2);
      expect((failed.hosts as Array<{ id: string; error?: string }>).find((h) => h.id === 'h1')!.error).toBeTruthy();
      // A failure is not kept: the next look takes a new sample.
      m.statsAnswer = undefined;
      await w.svc.resources.fleet(OWNER, true);
      expect(m.statsCalls).toBe(3);
    } finally { clock.mockRestore(); }
  });
});

describe('the images', () => {
  it('its stop refuses every wait for one of its install\'s image tag claims or turns, and every later take; built again on its store, it takes them (design S91)', async () => {
    const w = world();
    const tags = imageTagsOf(w.store);
    const T = { daemon: 'daemon-house', tag: 'hatchabot-runtime:latest', hostId: 'h1' };
    let open!: () => void;
    const building = new Promise<void>((r) => { open = r; });
    const held = Promise.all([tags.inTurns([T], () => building), tags.claimImage(T, { what: 'a base build', until: Date.now() + 60_000, rebuild: true }, () => building)]);
    await until('the turn and the claim to be held', () => tags.turnBusy(T) && tags.claimOn(T) !== undefined);
    const waiter = tags.inTurns([T], async () => 'never');
    const claimWaiter = tags.claimImageWhenFree(T, { what: 'a recipe build', until: Date.now() + 60_000, rebuild: false }, async () => 'never');
    await until('both to wait', () => tags.turnWaiting(T) === 1 && tags.claimWaiting(T) === 1);
    w.svc.stop();
    await expect(waiter).rejects.toBeInstanceOf(ImageTurnsStopped);
    await expect(claimWaiter).rejects.toThrow('Hatchabot is stopping; nothing changed.');
    await expect(tags.inTurns([{ ...T, tag: 'hatchabot-runtime:2026.9.8' }], async () => 'never')).rejects.toBeInstanceOf(ImageTurnsStopped);
    open();
    await held;
    createMachines({
      store: w.store, operations: quietOperations(w.store), providerFor: () => { throw new Error('unused'); }, trace: () => () => {}, disownPauseOnStop: () => {},
      beginRemoval: () => () => {}, embedderOf: () => ({ remove: async () => ({}) }), forgetEmbedder: () => {}, forgetProviders: () => {},
      defaultBase: BASE, dataDir: tmpdir(), notify: async () => {}, log: { info: () => {}, error: () => {} },
    });
    expect(await tags.inTurns([T], async () => 'taken again')).toBe('taken again');
  });

  it('two installs in one process (a peer move\'s two apps): one\'s stop refuses none of the other\'s image tag waits or takes', async () => {
    const source = world(), destination = world();
    const T = { daemon: 'daemon-house', tag: 'hatchabot-runtime:latest', hostId: 'h1' };
    const mine = imageTagsOf(source.store), theirs = imageTagsOf(destination.store);
    let open!: () => void;
    const importing = new Promise<void>((r) => { open = r; });
    const held = theirs.inTurns([T], () => importing);
    await until('the destination\'s import to hold its turn', () => theirs.turnBusy(T));
    const next = theirs.inTurns([T], async () => 'the destination\'s pin');
    await until('its pin to wait', () => theirs.turnWaiting(T) === 1);
    source.svc.stop();
    await expect(mine.inTurns([T], async () => 'never')).rejects.toBeInstanceOf(ImageTurnsStopped);
    expect(theirs.turnWaiting(T)).toBe(1);
    expect(await theirs.inTurns([{ ...T, tag: 'hatchabot-runtime:2026.9.8' }], async () => 'taken')).toBe('taken');
    open();
    await held;
    expect(await next).toBe('the destination\'s pin');
    destination.svc.stop();
  });

  it('a derived build cut off by a restart is failed as the service is built', () => {
    const store = new Store(new Database(':memory:'));
    store.upsertDerivedImage({ name: 'tools', tag: 'hatchabot-runtime:derived-tools', base: BASE, dockerfile: 'RUN true', createdBy: OWNER });
    expect(store.getDerivedImage('tools')!.status).toBe('BUILDING');
    createMachines({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('unused'); }, trace: () => () => {}, disownPauseOnStop: () => {},
      beginRemoval: () => () => {}, embedderOf: () => ({ remove: async () => ({}) }), forgetEmbedder: () => {}, forgetProviders: () => {},
      defaultBase: BASE, dataDir: tmpdir(), notify: async () => {}, log: { info: () => {}, error: () => {} },
    });
    expect(store.getDerivedImage('tools')!.status).toBe('FAILED');
  });

  it('a derived image builds once at a time, and its owner is told how it ended', async () => {
    const w = world();
    w.store.upsertDerivedImage({ name: 'tools', tag: 'hatchabot-runtime:derived-tools', base: BASE, dockerfile: 'RUN true', createdBy: OWNER });
    w.svc.images.kickImageBuild('tools');
    w.svc.images.kickImageBuild('tools');
    // The build starts in its tag's turn (imageTagTurn), a tick later; the second kick never does.
    await settle();
    expect(w.derived).toHaveLength(1);
    expect(w.svc.images.isBuilding('tools')).toBe(true);
    w.derived[0]!.finish({ ok: true });
    await settle(); await settle();
    expect(w.svc.images.isBuilding('tools')).toBe(false);
    expect(w.store.getDerivedImage('tools')!.status).toBe('READY');
    expect(w.told).toEqual([{ ownerId: OWNER, body: expect.stringContaining('finished building') }]);
  });

  it('the base build runs in the background and says how it ended', async () => {
    const w = world();
    expect(w.svc.images.baseBuildNow()).toEqual({ running: false, candidate: true });
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: true, packages: 'jq', forOwner: OWNER });
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: true, version: '2026.9.8', candidate: true });
    expect(w.base[0]!.opts).toMatchObject({ version: '2026.9.8', candidate: true, packages: 'jq', logPath: expect.stringContaining('_base') });
    w.base[0]!.finish({ ok: false, error: 'made-up failure' });
    await settle();
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: false, ok: false, error: 'made-up failure' });
    expect(w.told[0]!.body).toContain('base image candidate for OpenClaw 2026.9.8 with jq FAILED to build');
    w.svc.stop();
  });

  it('a default base build is made the default as it ends, only if no follower would be stranded then, and its owner is told which (HB-1187)', async () => {
    const w = world();
    agent(w, 'l1', { hostId: 'h1' });
    w.machines.h1!.runs = { 'mock://l1': '2026.7.1-2' };
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.7.1-2', latest: BASE, version: '2026.7.1-2' };
    const build = () => w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER, makeDefault });
    build();
    expect(w.base[0]!.opts).toMatchObject({ candidate: true }); // the script leaves the default alone
    w.machines.h1!.runs = { 'mock://l1': '2026.9.8' };              // l1 moved on while it built
    w.base[0]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: false, ok: false, error: expect.stringContaining('(Agent l1)') });
    expect(w.machines.h1!.tagged).toBeUndefined();
    expect(w.told.at(-1)!.body).toBe('The base image default for OpenClaw 2026.7.1-2 finished building, but was not made the default: OpenClaw 2026.7.1-2 cannot read the data of agents that reached 2026.8 or newer while it built (Agent l1). It is kept as hatchabot-runtime:2026.7.1-2: pin those agents to their current image, then promote it.');
    // Docker refusing the tag is said too (l1's container and volume removed by hand: nothing of it to strand, HB-2031).
    w.machines.h1!.runs = {};
    w.machines.h1!.gone = ['mock://l1'];
    w.machines.h1!.noVolume = ['mock://l1'];
    w.machines.h1!.tagFails = true;
    build();
    w.base[1]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.svc.images.baseBuildNow().error).toBe('Built, but not made the default: docker could not tag it as hatchabot-runtime:latest (No such image). It is kept as hatchabot-runtime:2026.7.1-2.');
    w.machines.h1!.tagFails = false;
    build();
    w.base[2]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: false, ok: true });
    expect(w.machines.h1!.tagged).toEqual([['hatchabot-runtime:2026.7.1-2', BASE]]);
    expect(w.told.at(-1)!.body).toBe("The base image default for OpenClaw 2026.7.1-2 finished building and is now the fleet default. Nothing restarts by itself: agents on this machine without a pin move onto it when they are rebuilt; agents on runners keep their runner's image.");
    // A candidate is never made the default.
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: true, forOwner: OWNER, makeDefault });
    w.base[3]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.machines.h1!.tagged).toHaveLength(1);
    expect(w.told.at(-1)!.body).toBe('The base image candidate for OpenClaw 2026.7.1-2 finished building. Nothing changes for any agent until it is tried on one and promoted.');
    // Its tag or OpenClaw unknown here (no makeDefault), the script makes it the default itself: said so, not "until it is promoted" (review, L3).
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER });
    expect(w.base[4]!.opts).toMatchObject({ candidate: false });
    w.base[4]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.told.at(-1)!.body).toBe("The base image default for OpenClaw 2026.7.1-2 finished building and is now the fleet default. Nothing restarts by itself: agents on this machine without a pin move onto it when they are rebuilt; agents on runners keep their runner's image.");
    w.svc.stop();
  });

  it('a default build older than 2026.8 is not made the default while a follower\'s OpenClaw version cannot be read: the default stays, and the owner is told which agent (HB-2031)', async () => {
    const w = world();
    agent(w, 'l1', { hostId: 'h1' });
    w.machines.h1!.runs = { 'mock://l1': '2026.9.8' };              // already migrated past 2026.8
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.7.1-2', latest: BASE, version: '2026.7.1-2' };
    const build = async (o: { version: string; makeDefault: typeof makeDefault }) => {
      w.svc.images.startBaseBuild({ version: o.version, candidate: false, forOwner: OWNER, makeDefault: o.makeDefault });
      w.base.at(-1)!.finish({ ok: true });
      await until('the base build to end', () => !w.svc.images.baseBuildNow().running);
    };
    // Docker busy as it ends: l1's inspect fails once.
    w.machines.h1!.infoFails = { 'mock://l1': 1 };
    await build({ version: '2026.7.1-2', makeDefault });
    const unread = 'the OpenClaw version of Agent l1 could not be read, and OpenClaw 2026.7.1-2 cannot read the data of agents already on 2026.8 or newer. It is kept as hatchabot-runtime:2026.7.1-2: check that Agent l1\'s container answers, or pin it to its current image, then promote it.';
    expect(w.machines.h1!.tagged).toBeUndefined();
    // GET /v1/runtime/build's answer, which the page shows, and the owner's message.
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: false, ok: false, error: `Built, but not made the default: ${unread}` });
    expect(w.told.at(-1)!.body).toBe(`The base image default for OpenClaw 2026.7.1-2 finished building, but was not made the default: ${unread}`);
    // Read the next time: one the image would strand, and kept for that.
    await build({ version: '2026.7.1-2', makeDefault });
    expect(w.svc.images.baseBuildNow().error).toContain('reached 2026.8 or newer while it built (Agent l1)');
    expect(w.machines.h1!.tagged).toBeUndefined();
    // Upward needs no follower's version: a 2026.9 default is made the default.
    w.machines.h1!.infoFails = { 'mock://l1': 1 };
    await build({ version: '2026.9.9', makeDefault: { ...makeDefault, tag: 'hatchabot-runtime:2026.9.9', version: '2026.9.9' } });
    expect(w.svc.images.baseBuildNow()).toMatchObject({ running: false, ok: true });
    expect(w.machines.h1!.tagged).toEqual([['hatchabot-runtime:2026.9.9', BASE]]);
    w.svc.stop();
  });

  it('a default build over a follower with no container: a failed first setup\'s purge or no volume strands nothing; its data still there keeps the default, and its Retry is the way on (HB-2031)', async () => {
    const w = world();
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.7.1-2', latest: BASE, version: '2026.7.1-2' };
    const build = async () => {
      w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER, makeDefault });
      w.base.at(-1)!.finish({ ok: true });
      await until('the base build to end', () => !w.svc.images.baseBuildNow().running);
      return w.svc.images.baseBuildNow();
    };
    // l1's first setup failed at its health check: its container and volume purged, the mark kept, its ref too.
    agent(w, 'l1', { hostId: 'h1' }); w.store.setAgentState('l1', 'FAILED', 'made-up setup failure');
    w.store.setAgentHold('l1', SETUP_PURGED, 'now');
    w.machines.h1!.gone = ['mock://l1'];
    w.machines.h1!.noVolume = ['mock://l1'];
    expect(await build()).toMatchObject({ running: false, ok: true });
    expect(w.machines.h1!.tagged).toEqual([['hatchabot-runtime:2026.7.1-2', BASE]]);
    // l2's container removed by hand, its volume kept: what it last ran is not known, and the default stays.
    agent(w, 'l2', { hostId: 'h1' });
    w.machines.h1!.gone = ['mock://l1', 'mock://l2'];
    const words = "Agent l2 has no container while its data is still there, so the OpenClaw it last ran is not known, and OpenClaw 2026.7.1-2 cannot read the data of agents already on 2026.8 or newer. It is kept as hatchabot-runtime:2026.7.1-2: Retry Agent l2 so that its container is made again (restore it first if it is archived), or delete it, then promote it.";
    expect(await build()).toMatchObject({ running: false, ok: false, error: `Built, but not made the default: ${words}` });
    expect(w.told.at(-1)!.body).toBe(`The base image default for OpenClaw 2026.7.1-2 finished building, but was not made the default: ${words}`);
    expect(w.machines.h1!.tagged).toHaveLength(1);
    // Retried, its container is made again on the current default and read: on 2026.7, it is made the default.
    w.machines.h1!.gone = ['mock://l1'];
    w.machines.h1!.runs = { 'mock://l2': '2026.7.1-2' };
    expect(await build()).toMatchObject({ running: false, ok: true });
    expect(w.machines.h1!.tagged).toHaveLength(2);
    // An image whose label compares as older but is no complete release is held the same (2026.7.1+local).
    w.machines.h1!.infoFails = { 'mock://l2': 1 };
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER, makeDefault: { ...makeDefault, version: '2026.7.1+local' } });
    w.base.at(-1)!.finish({ ok: true });
    await until('the base build to end', () => !w.svc.images.baseBuildNow().running);
    expect(w.svc.images.baseBuildNow().error).toContain('the OpenClaw version of Agent l2 could not be read, and OpenClaw 2026.7.1+local cannot read');
    expect(w.machines.h1!.tagged).toHaveLength(2);
    w.svc.stop();
  });

  it('with HATCHABOT_IMAGE pinned to a version tag, a default build moves :latest, as the script does, never the pin; the agents that run :latest are the ones asked (HB-1187)', async () => {
    const pin = 'hatchabot-runtime:2026.9.4';
    const w = world({ defaultBase: pin });
    agent(w, 'p1', { hostId: 'h1', image: pin });  // pinned to the tag HATCHABOT_IMAGE names, on 2026.9 data
    agent(w, 'u1', { hostId: 'h1' });              // unpinned: runs the pin too
    w.machines.h1!.runs = { 'mock://p1': '2026.9.6', 'mock://u1': '2026.9.6' };
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.7.1-2', latest: BASE, version: '2026.7.1-2' };
    const finish = async () => { w.base.at(-1)!.finish({ ok: true }); await until('the base build to end', () => !w.svc.images.baseBuildNow().running); };
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER, makeDefault });
    await finish();
    expect(w.machines.h1!.tagged).toEqual([['hatchabot-runtime:2026.7.1-2', BASE]]);
    expect(w.svc.images.baseBuildNow()).toMatchObject({ ok: true });
    // Not "default": the default is the pin (HB-1256).
    expect(w.told.at(-1)!.body).toBe(`The base image for OpenClaw 2026.7.1-2 finished building and is now ${BASE}. The fleet default stays ${pin}, as HATCHABOT_IMAGE pins it: only agents pinned to ${BASE} move onto it when they are rebuilt. To make it the fleet default, set HATCHABOT_IMAGE in .env to hatchabot-runtime:2026.7.1-2 and restart Hatchabot.`);
    // One pinned to :latest runs what moves: it is asked, and told of as one pinned to :latest, with no Promote (it would retag the pin).
    agent(w, 'l1', { hostId: 'h1', image: BASE });
    w.machines.h1!.runs = { ...w.machines.h1!.runs, 'mock://l1': '2026.9.8' };
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, forOwner: OWNER, makeDefault });
    await finish();
    const stranded = `OpenClaw 2026.7.1-2 cannot read the data of agents pinned to ${BASE} that reached 2026.8 or newer while it built (Agent l1). It is kept as hatchabot-runtime:2026.7.1-2: pin those agents to a version tag, then build it again to move ${BASE}.`;
    expect(w.svc.images.baseBuildNow()).toMatchObject({ ok: false, error: `Built, but ${BASE} was not moved to it: ${stranded}` });
    expect(w.told.at(-1)!.body).toBe(`The base image for OpenClaw 2026.7.1-2 finished building, but ${BASE} was not moved to it: ${stranded}`);
    expect(w.machines.h1!.tagged).toHaveLength(1);
    // An image with no memory search engine while the shared service is off: the same tag named, no Promote.
    w.machines.h1!.imageEngine = 'none';
    w.searchOn = false;
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, engine: 'none', forOwner: OWNER, makeDefault: { ...makeDefault, tag: 'hatchabot-runtime:2026.7.1-2-lite' } });
    await finish();
    expect(w.svc.images.baseBuildNow().error).toBe(`Built, but ${BASE} was not moved to it: it has no memory search engine of its own and the shared service is off, so no agent could be built on it. It is kept as hatchabot-runtime:2026.7.1-2-lite: turn the service on (Settings → Hosts), then build it again to move ${BASE}.`);
    // Review (L3): a candidate under the pin cannot be promoted, and the words say what makes it the default.
    w.machines.h1!.imageEngine = undefined;
    w.svc.images.startBaseBuild({ version: '2026.9.9', candidate: true, forOwner: OWNER });
    await finish();
    expect(w.told.at(-1)!.body).toBe(`The base image candidate for OpenClaw 2026.9.9 finished building. Nothing changes for any agent until it is tried on one. Promote is off while HATCHABOT_IMAGE pins the fleet default to ${pin}: to make it the default, set HATCHABOT_IMAGE in .env to its tag and restart Hatchabot.`);
    // A build that is no candidate, its tag unknown here (no makeDefault): the script moves :latest itself, and the words say so.
    w.svc.images.startBaseBuild({ version: '2026.9.9', candidate: false, forOwner: OWNER });
    await finish();
    expect(w.base.at(-1)!.opts).toMatchObject({ candidate: false });
    expect(w.told.at(-1)!.body).toBe(`The base image for OpenClaw 2026.9.9 finished building and is now ${BASE}. The fleet default stays ${pin}, as HATCHABOT_IMAGE pins it: only agents pinned to ${BASE} move onto it when they are rebuilt. To make it the fleet default, set HATCHABOT_IMAGE in .env to its tag and restart Hatchabot.`);
    expect(w.machines.h1!.tagged).toHaveLength(1);
    w.svc.stop();
  });

  it("the base build's log ends with what was done with a default build once its script ended, not the script's \"candidate\" (HB-1508)", async () => {
    // The script builds it as a candidate and says so as it ends; the fake writes that line, as the script would.
    const said = (tag: string) => `Built ${tag} (candidate — :latest untouched)\n`;
    const logOf = (w: World) => (w.base.at(-1)!.opts as { logPath: string }).logPath;
    // The build's end and the line it puts on the log are one step (runtimeImages.ts, startBaseBuild): once
    // the build is no longer running, every line it will put there has been asked for, and `written` waits
    // for those writes themselves (logLines, above), so a line that should not be there is seen however
    // slowly the disk takes it (HB-1631).
    const ended = async (w: World, ok = true) => {
      writeFileSync(logOf(w), said('hatchabot-runtime:2026.9.8'));
      w.base.at(-1)!.finish(ok ? { ok: true } : { ok: false, error: 'made-up failure' });
      await until('the base build to end', () => !w.svc.images.baseBuildNow().running);
    };
    const written = async () => { await Promise.all(logLines.calls.map((c) => c.done)); };
    const lastLine = async (w: World) => { await written(); return readFileSync(logOf(w), 'utf8'); };
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.9.8', latest: BASE, version: '2026.9.8' };
    const w = world();
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    await ended(w);
    const made = `Then Hatchabot made it the fleet default: ${BASE} names hatchabot-runtime:2026.9.8 now.`;
    expect(await lastLine(w)).toBe(said('hatchabot-runtime:2026.9.8') + `${made}\n`);
    // Not made the default: why, after the script's line.
    w.machines.h1!.tagFails = true;
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    await ended(w);
    const notMade = `Then Hatchabot did not make it the fleet default: docker could not tag it as ${BASE} (No such image). It is kept as hatchabot-runtime:2026.9.8.`;
    expect(await lastLine(w)).toBe(said('hatchabot-runtime:2026.9.8') + `${notMade}\n`);
    w.machines.h1!.tagFails = false;
    // A candidate, and a build that failed: the script's own last line is the log's.
    const before = logLines.calls.length;
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: true, forOwner: OWNER, makeDefault });
    await ended(w);
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    await ended(w, false);
    expect(logLines.calls.slice(before), 'a candidate, and a failed build, put no line of their own on the log').toEqual([]);
    expect(await lastLine(w)).toBe(said('hatchabot-runtime:2026.9.8'));
    // A log that is gone is not made again.
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    rmSync(logOf(w));
    w.base.at(-1)!.finish({ ok: true });
    await until('the base build to end', () => !w.svc.images.baseBuildNow().running);
    expect(logLines.calls.at(-1)!.line).toBe(made);  // it was said, to a log that is gone
    await written();
    expect(existsSync(logOf(w))).toBe(false);
    w.svc.stop();
    // Under a HATCHABOT_IMAGE pinned to a version tag: :latest moved, and the fleet default stays the pin.
    const pin = 'hatchabot-runtime:2026.9.4';
    const p = world({ defaultBase: pin });
    p.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    await ended(p);
    const moved = `Then Hatchabot moved ${BASE} to it: ${BASE} names hatchabot-runtime:2026.9.8 now. The fleet default stays ${pin}, as HATCHABOT_IMAGE pins it.`;
    expect(await lastLine(p)).toBe(said('hatchabot-runtime:2026.9.8') + `${moved}\n`);
    p.svc.stop();
  });

  it('a default base build a restart cut off is said at the next start, with how to make its candidate the default (HB-1255)', async () => {
    // It builds as a candidate and takes the default's tag only as it ends:
    // cut off by a restart, it was left a candidate and nobody was told, its
    // log ending "(candidate — :latest untouched)".
    const w = world();
    /** The service as a restart builds it again, over the same database: what it says of the build before. `ids`: the images docker has then, by name. */
    const restart = (ids: Record<string, string> = {}) => {
      newBootForTests();
      const inspectImage = async (ref: string) => { if (!ids[ref]) throw new Error('No such image'); return { id: ids[ref], user: 'node', layers: [], labels: {} }; };
      return createMachines({
        store: w.store, operations: quietOperations(w.store), providerFor: () => ({ images: { inspectImage } }) as never, trace: () => () => {}, disownPauseOnStop: () => {},
        beginRemoval: () => () => {}, embedderOf: () => ({ remove: async () => ({}) }), forgetEmbedder: () => {}, forgetProviders: () => {},
        defaultBase: BASE, dataDir: tmpdir(), notify: async () => {}, log: { info: () => {}, error: () => {} },
      });
    };
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.9.8', latest: BASE, version: '2026.9.8' };
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    expect(w.base).toHaveLength(1);
    expect(w.store.listMachineOperations(['h1']).find((o) => o.kind === 'base-build')).toMatchObject({ status: 'running', requestedBy: OWNER });
    // The service restarts in the middle of the build.
    const after = restart({ 'hatchabot-runtime:2026.9.8': 'sha256:new', [BASE]: 'sha256:old' });
    const said = 'The default base image build for OpenClaw 2026.9.8 was cut off by a restart, so it was not made the fleet default. If it got to its end, it is kept as hatchabot-runtime:2026.9.8 (Settings → Advanced → Runtime images): try it on an agent, then promote it. If it is not there, build it again.';
    expect(after.images.baseBuildNow()).toMatchObject({ running: false, ok: false, error: said, version: '2026.9.8' });
    // On the Activity list: a machine's operation, failed with those words once docker has said the default is another image.
    const ops = () => w.store.listMachineOperations(['h1']).filter((o) => o.kind === 'base-build');
    for (let i = 0; i < 20 && ops()[0]!.status === 'running'; i++) await settle();
    expect(ops()[0]).toMatchObject({ status: 'failed', outcome: said });
    // Said once: the start after that has nothing to say of it.
    expect(restart().images.baseBuildNow()).toEqual({ running: false, candidate: true });
    after.stop();
    // Cut off after the default's tag moved: the default names the candidate, and it is said so.
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    const moved = restart({ 'hatchabot-runtime:2026.9.8': 'sha256:new', [BASE]: 'sha256:new' });
    for (let i = 0; i < 20 && ops()[0]!.status === 'running'; i++) await settle();
    expect(ops()[0]).toMatchObject({ status: 'succeeded', outcome: `The default base image build for OpenClaw 2026.9.8 was cut off by a restart, but ${BASE} names hatchabot-runtime:2026.9.8 now, so it is the fleet default.` });
    expect(moved.images.baseBuildNow()).toMatchObject({ running: false, ok: true, error: undefined });
    moved.stop();
    // Docker cannot say: said as cut off, as it may be.
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    const blind = restart();
    for (let i = 0; i < 20 && ops()[0]!.status === 'running'; i++) await settle();
    expect(ops()[0]).toMatchObject({ status: 'failed', outcome: said });
    blind.stop();
    // A default build that ends is recorded as it ended; a candidate is not recorded at all.
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    w.base.at(-1)!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(ops()[0]).toMatchObject({ status: 'succeeded', outcome: 'Built hatchabot-runtime:2026.9.8; it is the fleet default now.' });
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: OWNER, makeDefault });
    w.base.at(-1)!.finish({ ok: false, error: 'made-up failure' });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(ops()[0]).toMatchObject({ status: 'failed', outcome: 'made-up failure' });
    w.svc.images.startBaseBuild({ version: '2026.9.8', candidate: true, forOwner: OWNER, makeDefault });
    w.base.at(-1)!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(ops()).toHaveLength(5);
    w.svc.stop();
  });

  it('a default build of an image with no memory search engine is not made the default while the shared service is off, as Promote holds it (HB-1187)', async () => {
    const w = world();
    w.machines.h1!.imageEngine = 'none';
    w.searchOn = false;
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.7.1-2-lite', latest: BASE, version: '2026.7.1-2' };
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, engine: 'none', forOwner: OWNER, makeDefault });
    w.base[0]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.svc.images.baseBuildNow().error).toBe('Built, but not made the default: it has no memory search engine of its own and the shared service is off, so no agent could be built on it. It is kept as hatchabot-runtime:2026.7.1-2-lite: turn the service on (Settings → Hosts), then promote it.');
    expect(w.machines.h1!.tagged).toBeUndefined();
    // With the service on, it is.
    w.searchOn = true;
    w.svc.images.startBaseBuild({ version: '2026.7.1-2', candidate: false, engine: 'none', forOwner: OWNER, makeDefault });
    w.base[1]!.finish({ ok: true });
    for (let i = 0; i < 20 && w.svc.images.baseBuildNow().running; i++) await settle();
    expect(w.machines.h1!.tagged).toEqual([['hatchabot-runtime:2026.7.1-2-lite', BASE]]);
    w.svc.stop();
  });

  it('npm is asked once an hour', async () => {
    const w = world();
    await w.svc.images.distTags();
    expect((await w.svc.images.distTags()).latest).toBe('2026.9.8');
    expect(w.distReads).toBe(1);
  });

  it('viewers asking while npm is slow share its one read, fresh for an hour from its answer; a failed read is asked again (HB-0905)', async () => {
    const w = world();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let answer!: (tags: Record<string, string>) => void;
      w.distAnswer = () => new Promise((r) => { answer = r; });
      const asks = Array.from({ length: 8 }, () => w.svc.images.distTags());
      for (let i = 0; i < 20 && !answer; i++) await settle();
      expect(w.distReads).toBe(1);
      now += 3_600_000; // npm took an hour to answer
      answer({ latest: '2026.9.8' });
      for (const t of await Promise.all(asks)) expect(t.latest).toBe('2026.9.8');
      w.distAnswer = undefined;
      now += 3_600_000;
      await w.svc.images.distTags();
      expect(w.distReads).toBe(1);
      now += 1;
      w.distAnswer = () => Promise.reject(new Error('made-up npm failure'));
      await expect(w.svc.images.distTags()).rejects.toThrow('made-up npm failure');
      w.distAnswer = undefined;
      expect((await w.svc.images.distTags()).latest).toBe('2026.9.8');
      expect(w.distReads).toBe(3);
    } finally { clock.mockRestore(); }
  });

  it('an npm read that came back empty (a timeout, a refusal) is kept five minutes, not the hour (HB-0905)', async () => {
    const w = world();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      w.distAnswer = async () => ({});
      expect((await w.svc.images.distTags()).latest).toBeUndefined();
      now += 4 * 60_000;
      await w.svc.images.distTags();
      expect(w.distReads).toBe(1);
      now += 60_001;
      w.distAnswer = undefined;
      expect((await w.svc.images.distTags()).latest).toBe('2026.9.8');
      expect(w.distReads).toBe(2);
      now += 59 * 60_000;
      await w.svc.images.distTags();
      expect(w.distReads).toBe(2);
    } finally { clock.mockRestore(); }
  });

  it('what stops a tag being deleted: a pin, a class, a derived image on it, and a container only on the image\'s last tag', () => {
    const w = world();
    const tag = 'hatchabot-runtime:2026.9.8';
    agent(w, 'a1', { image: tag });
    agent(w, 'a2', { ownerId: MEMBER, image: tag, hostId: 'h2' });
    w.store.upsertAgentClass({ id: 'c1', ownerId: OWNER, name: 'Helpers', image: tag });
    w.store.upsertDerivedImage({ name: 'tools', tag: 'hatchabot-runtime:derived-tools', base: tag, dockerfile: 'RUN true', createdBy: OWNER, machine: 'here' });
    agent(w, 'a3');
    const local = host(w, 'h1');
    const inUse = { tags: [{ tag, imageId: 'img1' }], containers: [{ name: 'a3', imageId: 'img1', state: 'running' }, { name: 'a1', imageId: 'img1', state: 'running' }, { name: 'stray', imageId: 'img1', state: 'exited' }] };
    const b = w.svc.images.imageBlockers(tag, OWNER, local, inUse);
    expect(b.map((x) => [x.kind, x.name, x.mine])).toEqual([
      ['pin', 'Agent a1', true], ['pin', 'Agent a2', false], ['class', 'Helpers', true], ['derived', 'tools', true],
      ['container', 'Agent a3', true], ['container', 'stray', true],
    ]);
    expect(b[1]!.label).toBe('pinned, on Laptop runner, another account');
    // Another tag on the same image: Docker takes the name only, so no container holds it.
    const twoTags = { ...inUse, tags: [...inUse.tags, { tag: 'hatchabot-runtime:other', imageId: 'img1' }] };
    expect(w.svc.images.imageBlockers(tag, OWNER, local, twoTags).some((x) => x.kind === 'container')).toBe(false);
    // The name a build of it left is not another tag: Delete removes that too, so the containers still hold it (HB-1032).
    const leftover = { ...inUse, tags: [...inUse.tags, { tag: 'hatchabot-runtime-check:2026.9.8', imageId: 'img1' }] };
    expect(w.svc.images.imageBlockers(tag, OWNER, local, leftover).filter((x) => x.kind === 'container').map((x) => x.name)).toEqual(['Agent a3', 'stray']);
    expect(w.svc.images.imageBlockers('hatchabot-runtime:unused', OWNER, local, null)).toEqual([]);
    expect(blockedMessage(tag, b.slice(2, 3))).toBe(`${tag} is still in use. Helpers (class): Change the class's image.`);
    // A record built on a runner is not built on this machine's tag of that name (HB-1572);
    // one whose machine is not known is, only while its image is on this machine.
    w.store.upsertDerivedImage({ name: 'shed', tag: 'hatchabot-runtime:derived-shed', base: tag, dockerfile: 'RUN true', createdBy: OWNER, machine: 'h2' });
    w.store.upsertDerivedImage({ name: 'older', tag: 'hatchabot-runtime:derived-older', base: tag, dockerfile: 'RUN true', createdBy: OWNER });
    const derivedOf = (u: typeof inUse) => w.svc.images.imageBlockers(tag, OWNER, local, u).filter((x) => x.kind === 'derived').map((x) => x.name);
    expect(derivedOf(inUse)).toEqual(['tools']);
    expect(derivedOf({ ...inUse, tags: [...inUse.tags, { tag: 'hatchabot-runtime:derived-older', imageId: 'img2' }, { tag: 'hatchabot-runtime:derived-shed', imageId: 'img3' }] })).toEqual(['older', 'tools']);
  });

  it('extra packages are apt names, eight at most', () => {
    expect(cleanPackages(undefined)).toEqual({ ok: true });
    expect(cleanPackages('jq, ripgrep  JQ')).toEqual({ ok: true, value: 'jq ripgrep jq' });
    expect(cleanPackages(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])).toMatchObject({ ok: false });
    expect(cleanPackages('jq; rm -rf /')).toEqual({ ok: false, error: '"jq;" is not a package name.' });
  });

  it('an extra package ending in "-" is refused: apt reads it as "remove" (HB-0972)', () => {
    for (const p of ['curl-', 'jq git-', ['git-']]) {
      expect(cleanPackages(p), String(p)).toMatchObject({ ok: false, error: expect.stringContaining('tells apt to remove it') });
    }
    // A "+" at the end, or a "-" inside, is part of real names.
    expect(cleanPackages('g++ libstdc++6 build-essential')).toEqual({ ok: true, value: 'g++ libstdc++6 build-essential' });
    expect(cleanPackages('x'.repeat(64))).toMatchObject({ ok: true });
    expect(cleanPackages('x'.repeat(65))).toMatchObject({ ok: false });
  });
});
