import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { createImageInstalls, type ImageInstalls } from '../src/orchestrator/machines/imageInstalls.js';
import { formatBuildInputs } from '../src/orchestrator/machines/buildInputs.js';
import { createImagePromotion } from '../src/orchestrator/machines/runtimeImages.js';
import { imageTagsOf, type TagKey } from '../src/orchestrator/machines/imageTagTurns.js';
import type { Host } from '../src/domain/types.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';

/**
 * Install image by the image's id (design S91 §3.6, test 3; HB-2032), end to
 * end through the real copy: imageInstalls.ts, runnerSetup.ts
 * installRuntimeImage and src/providers/imageCopy.ts run as they do, and
 * their docker is a stand-in (`docker` below) for two daemons, this machine's
 * ("here") and a runner's ("there"), kept in one JSON file. The providers the
 * service asks are the same two daemons read from that file. Nothing reaches
 * a real Docker. What happens while a copy is slow (a Promote here, an agent
 * there moving on) is written by the stand-in's `docker save` itself, before
 * it reads the name it was given (`meanwhile`): no test waits for a time.
 * Made-up data only.
 */

// The real copy, with the stand-in for its docker (the service names none: it runs `docker` from PATH).
const shim = vi.hoisted(() => ({ docker: '' }));
vi.mock('../src/orchestrator/machines/runnerSetup.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/machines/runnerSetup.js')>();
  return { ...real, installRuntimeImage: (endpoint: string, opts: Parameters<typeof real.installRuntimeImage>[1]) => real.installRuntimeImage(endpoint, { ...opts, docker: shim.docker }) };
});
// No release manifest is fetched: one is asked for only to pull on a runner of another CPU, and answers what the test sets.
const manifest = vi.hoisted(() => ({ answer: undefined as undefined | { ref: string; openclawVersion: string; pinned: boolean } }));
vi.mock('../src/providers/releaseManifest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/providers/releaseManifest.js')>()),
  publishedRuntimeImage: async () => manifest.answer ?? { problem: 'No release manifest in this test.' },
}));

const OWNER = 'user-owner';
const BASE = 'hatchabot-runtime:latest';
const VERSION_LABEL = 'org.agentclaw.openclaw-version';
const id = (c: string) => `sha256:${c.repeat(64)}`;
const NEW = id('9');      // here: 2026.9.8, the image checked
const OLD = id('7');      // here: 2026.7.1-2
const RUNNER = id('6');   // there: 2026.9.6, its default before
const RUNNER_OLD = id('5'); // there: its own 2026.7.1-2

type Img = { labels: Record<string, string>; user: string; arch: string };
interface Daemon { arch: string; tags: Record<string, string>; refs?: Record<string, string>; images: Record<string, Img> }
interface State {
  daemons: { here: Daemon; there: Daemon };
  /** Each container's OpenClaw, by daemon and runtime ref. */
  containers: Record<'here' | 'there', Record<string, string>>;
  /** A load there gives these ids, as a daemon with another image store may (the copy's id there is its own). */
  loadAs?: Record<string, string>;
  /** What a load there sets over the image's: labels merged, its user, its CPU (a copy that is not the image read here). */
  loadImg?: { labels?: Record<string, string>; user?: string; arch?: string };
  /** Written by the next `docker save`, before it reads its name: what changed while the copy was slow to start (tags here and there, containers). */
  meanwhile?: { here?: Record<string, string>; there?: Record<string, string>; containers?: Partial<State['containers']> };
  /** The published images a pull finds, by reference. */
  registry?: Record<string, Img>;
}

const img = (version: string, o: Partial<Img> = {}): Img => ({ labels: { [VERSION_LABEL]: version, 'org.hatchabot.build-inputs': `v1;openclaw=${version}` }, user: 'node', arch: 'amd64', ...o });

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * The stand-in for the docker CLI: `-H <endpoint>` first is the runner's
 * daemon, else this machine's. What the copy runs (info, image inspect, save,
 * load, tag, pull, build, rmi) on the daemons in the state file, each call
 * logged. `save` first writes the state's `meanwhile` (once), then reads the
 * name it was given. A bare repository saves every tag of it, as docker's
 * does.
 */
function standIn(dir: string): string {
  const bin = join(dir, 'docker');
  const state = join(dir, 'state.json');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'); const zlib = require('zlib'); const crypto = require('crypto');
const STATE = ${JSON.stringify(state)};
const argv = process.argv.slice(2);
const side = argv[0] === '-H' ? 'there' : 'here';
const a = side === 'there' ? argv.slice(2) : argv;
fs.appendFileSync(STATE + '.calls', side + ' ' + a.join(' ') + '\\n');
const read = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const write = (s) => { fs.writeFileSync(STATE + '.' + process.pid, JSON.stringify(s)); fs.renameSync(STATE + '.' + process.pid, STATE); };
const canon = (ref) => (/:[^:/]*$/.test(ref) || ref.includes('@') ? ref : ref + ':latest');
const find = (d, ref) => d.tags[canon(ref)] || (d.refs || {})[ref] || (d.images[ref] ? ref : undefined);
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };
const kernel = { amd64: 'x86_64', arm64: 'aarch64' };
let s = read(); let d = s.daemons[side];
const op = a[0];
if (op === 'info') console.log(kernel[d.arch] || d.arch);
else if (op === 'image' && a[1] === 'inspect') {
  const fmt = a[3], ref = a[4]; const at = find(d, ref);
  if (!at) fail('Error response from daemon: No such image: ' + ref);
  const i = d.images[at];
  if (fmt === '{{.Architecture}}') console.log(i.arch);
  else console.log([...fmt.matchAll(/index \\.Config\\.Labels "([^"]+)"/g)].map((m) => i.labels[m[1]] ?? '<no value>').join('|'));
} else if (op === 'save') {
  const ref = a[1];
  if (s.meanwhile) {
    Object.assign(s.daemons.here.tags, s.meanwhile.here || {});
    Object.assign(s.daemons.there.tags, s.meanwhile.there || {});
    for (const k of ['here', 'there']) Object.assign(s.containers[k], (s.meanwhile.containers || {})[k] || {});
    delete s.meanwhile; write(s); d = s.daemons[side];
  }
  const names = /:[^:/]*$/.test(ref) ? [ref] : Object.keys(d.tags).filter((t) => t.slice(0, t.lastIndexOf(':')) === ref);
  if (!names.length || names.some((n) => !d.tags[n])) fail('Error response from daemon: No such image: ' + ref);
  const out = { tags: {}, images: {} };
  for (const n of names) { out.tags[n] = d.tags[n]; out.images[d.tags[n]] = d.images[d.tags[n]]; }
  process.stdout.write(JSON.stringify(out));
} else if (op === 'load') {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString());
    s = read(); d = s.daemons[side];
    for (const [was, i] of Object.entries(body.images)) {
      const mine = (s.loadAs || {})[was] || was;
      const over = s.loadImg || {};
      d.images[mine] = { ...i, ...(over.user !== undefined ? { user: over.user } : {}), ...(over.arch ? { arch: over.arch } : {}), labels: { ...i.labels, ...(over.labels || {}) } };
      for (const [n, at] of Object.entries(body.tags)) if (at === was) d.tags[n] = mine;
    }
    write(s);
  });
} else if (op === 'tag') {
  const at = find(d, a[1]); if (!at) fail('Error response from daemon: No such image: ' + a[1]);
  d.tags[canon(a[2])] = at; write(s);
} else if (op === 'pull') {
  const ref = a[a.length - 1]; const pub = (s.registry || {})[ref]; if (!pub) fail('pull access denied for ' + ref);
  const at = 'sha256:' + crypto.createHash('sha256').update(ref + d.arch).digest('hex');
  d.images[at] = { ...pub, arch: d.arch }; (d.refs = d.refs || {})[ref] = at; write(s);
} else if (op === 'build') {
  const tag = a[2]; const dir = a[a.length - 1]; const labels = {};
  for (let i = 3; i < a.length - 1; i++) if (a[i] === '--label') { const [k, ...v] = a[++i].split('='); labels[k] = v.join('='); }
  const from = /^FROM (\\S+)/m.exec(fs.readFileSync(dir + '/Dockerfile', 'utf8'))[1];
  const base = find(d, from); if (!base) fail('no such base ' + from);
  const at = 'sha256:' + crypto.createHash('sha256').update(base + JSON.stringify(labels)).digest('hex');
  d.images[at] = { ...d.images[base], labels: { ...d.images[base].labels, ...labels }, user: 'node' };
  d.tags[canon(tag)] = at; write(s);
} else if (op === 'rmi') {
  const n = canon(a[1]); if (!d.tags[n]) fail('Error response from daemon: No such image: ' + a[1]);
  const at = d.tags[n]; delete d.tags[n];
  if (!Object.values(d.tags).includes(at) && !Object.values(d.refs || {}).includes(at)) delete d.images[at];
  write(s);
} else fail('the stand-in does not know: ' + a.join(' '));
`, { mode: 0o755 });
  return bin;
}

/** One machine's daemon, as its provider answers, read from and written to the state file; `hooks` are told what it is asked. */
function daemonOf(state: string, side: 'here' | 'there', daemonId: string, defaultBase: string, hooks: Hooks): RuntimeProvider {
  const read = (): State => JSON.parse(readFileSync(state, 'utf8'));
  const write = (s: State) => { writeFileSync(`${state}.test`, JSON.stringify(s)); renameSync(`${state}.test`, state); };
  const canon = (ref: string) => (/:[^:/]*$/.test(ref) || ref.includes('@') ? ref : `${ref}:latest`);
  const find = (d: Daemon, ref: string) => d.tags[canon(ref)] ?? d.refs?.[ref] ?? (d.images[ref] ? ref : undefined);
  const noSuch = (ref: string) => Object.assign(new Error(`image inspect failed: Error response from daemon: No such image: ${ref}`), { userMessage: `Docker could not say what ${ref} is: No such image` });
  const facts = (ref: string) => {
    const d = read().daemons[side];
    const at = find(d, ref);
    if (!at) throw noSuch(ref);
    return { id: at, ...d.images[at]! };
  };
  return {
    key: side,
    daemonId: async () => daemonId,
    images: { inspectImage: async (ref: string) => { hooks.inspect?.(side, ref); const f = facts(ref); return { id: f.id, user: f.user, layers: [id('a')], labels: { ...f.labels } }; } },
    imagesInUse: async () => {
      const d = read().daemons[side];
      return { containers: (hooks.usedImages?.[side] ?? []).map((at, i) => ({ name: `c${i}`, imageId: at.slice(7, 19), state: 'running' })), tags: Object.entries(d.tags).map(([tag, at]) => ({ tag, imageId: at.slice(7, 19) })) };
    },
    currentImageInfo: async (ref?: string) => {
      try { const f = facts(ref ?? defaultBase); return { imageId: f.id, openclawVersion: f.labels[VERSION_LABEL], platform: `linux/${f.arch}`, buildInputs: f.labels['org.hatchabot.build-inputs'] }; } catch { return {}; }
    },
    daemonPlatform: async () => { hooks.platform?.(side); return `linux/${read().daemons[side].arch}`; },
    // Its layers stand for its content: a copy's are the same whatever id a daemon gives it, another build's are others.
    listImageTags: async () => {
      const d = read().daemons[side];
      return Object.entries(d.tags).map(([tag, at]) => ({
        tag, imageId: at.slice(7, 19), fullImageId: at, size: '2GB', openclawVersion: d.images[at]!.labels[VERSION_LABEL], extraPackages: (d.images[at]!.labels['org.hatchabot.extra-packages'] ?? '').split(' ').filter(Boolean),
        buildInputs: d.images[at]!.labels['org.hatchabot.build-inputs'],
        layers: [`sha256:${createHash('sha256').update(JSON.stringify(d.images[at])).digest('hex')}`],
      }));
    },
    tagImage: async (from: string, to: string) => {
      await hooks.tag?.(side, from, to);
      const s = read(); const d = s.daemons[side]; const at = find(d, from);
      if (!at) throw noSuch(from);
      d.tags[canon(to)] = at; write(s);
    },
    removeImageTag: async (ref: string) => {
      await hooks.untag?.(side, ref);
      const s = read(); const d = s.daemons[side]; const n = canon(ref);
      if (!d.tags[n]) throw Object.assign(new Error(`rmi failed: Error response from daemon: No such image: ${ref}`), { userMessage: "Couldn't remove that image tag." });
      const at = d.tags[n]!; delete d.tags[n];
      if (!Object.values(d.tags).includes(at)) delete d.images[at];
      write(s);
    },
    info: async (ref: string) => { const v = read().containers[side][ref]; return v ? { openclawVersion: v } : {}; },
    status: async (ref: string) => (read().containers[side][ref] ? { phase: 'running', healthy: true } : { phase: 'absent' }),
    volumesThere: async (refs: string[]) => new Set(refs),
  } as unknown as RuntimeProvider;
}

/**
 * What a test is told as the daemons are asked: the CPU asked (as the copy there is checked), a name written, a name
 * inspected, a name removed (awaited: a test can hold it); and the images containers use on each machine.
 */
interface Hooks {
  platform?: (side: 'here' | 'there') => void;
  tag?: (side: 'here' | 'there', from: string, to: string) => void | Promise<void>;
  inspect?: (side: 'here' | 'there', ref: string) => void;
  untag?: (side: 'here' | 'there', ref: string) => void | Promise<void>;
  usedImages?: Partial<Record<'here' | 'there', string[]>>;
}

interface World {
  store: Store; installs: ImageInstalls; runner: Host; state: string; hooks: Hooks;
  read(): State; write(s: State): void; calls(): string[];
  here: RuntimeProvider; there: RuntimeProvider;
}

/**
 * This machine (h1) and a runner (h2), their daemons as `daemons` says, and Install image over them. `asleep`: a
 * third row (h3, Spare runner) whose Docker has not answered since the start. `twin`: the runner's row again at
 * another address (h4), on the same Docker.
 */
function world(daemons: State['daemons'], o: { defaultBase?: string; containers?: State['containers']; asleep?: boolean; twin?: boolean } = {}): World {
  const dir = mkdtempSync(join(tmpdir(), 'hb-install-by-id-'));
  dirs.push(dir);
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ daemons, containers: o.containers ?? { here: {}, there: {} } }));
  shim.docker = standIn(dir);
  const defaultBase = o.defaultBase ?? BASE;
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'Laptop runner', settings: { dockerHost: 'ssh://runner@10.0.0.9' }, createdAt: 'now' });
  // The runner added a second time, at another address: the same Docker.
  if (o.twin) store.insertHost({ id: 'h4', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'Laptop runner (VPN)', settings: { dockerHost: 'ssh://runner@100.64.0.9' }, createdAt: 'now' });
  if (o.asleep) store.insertHost({ id: 'h3', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'Spare runner', settings: { dockerHost: 'ssh://runner@10.0.0.10' }, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const hooks: Hooks = {};
  // A laptop asleep: its Docker does not answer, so which daemon it is stays unknown.
  const asleep = { key: 'h3', daemonId: async () => { throw new Error('ssh: connect to host 10.0.0.10 port 22: No route to host'); } } as unknown as RuntimeProvider;
  const here = daemonOf(state, 'here', 'daemon-here', defaultBase, hooks);
  const there = daemonOf(state, 'there', 'daemon-there', defaultBase, hooks);
  const providerFor = (hostId: string) => (hostId === 'h1' ? here : hostId === 'h2' || (hostId === 'h4' && o.twin) ? there : hostId === 'h3' && o.asleep ? asleep : (() => { throw new Error(`no host ${hostId}`); })());
  const installs = createImageInstalls({ store, operations: quietOperations(store), providerFor, trace: () => () => {}, defaultBase });
  return {
    store, installs, runner: store.getHost('h2')!, state, hooks, here, there,
    read: () => JSON.parse(readFileSync(state, 'utf8')),
    write: (s) => { writeFileSync(`${state}.test`, JSON.stringify(s)); renameSync(`${state}.test`, state); },
    calls: () => (existsSync(`${state}.calls`) ? readFileSync(`${state}.calls`, 'utf8').trim().split('\n') : []),
  };
}

/** A runner agent following its default (no pin), its container on `runs` (on h2; on another row, nothing answers for it). */
function follower(w: World, agentId: string, runs: string, image?: string, hostId = 'h2') {
  w.store.insertAgent({
    id: agentId, ownerId: OWNER, name: `Garden Notes ${agentId}`, slug: agentId, state: 'RUNNING', aiProfileId: 'p1', hostId,
    persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now', runtimeRef: `mock://${agentId}`,
  } as never);
  if (image) w.store.setAgentImage(agentId, image);
  // Rows of the runner's Docker (h2, and its twin h4) have their containers there; nothing answers for another.
  if (hostId !== 'h2' && hostId !== 'h4') return;
  const s = w.read();
  s.containers.there[`mock://${agentId}`] = runs;
  w.write(s);
}

/** The stage names (`<repo>-check:<uuid>`) left on a daemon. */
const stagesOn = (d: Daemon) => Object.keys(d.tags).filter((t) => /-check:/.test(t));

/** What the next `docker save` writes before it reads its name (State.meanwhile). */
function meanwhile(w: World, m: NonNullable<State['meanwhile']>) {
  const s = w.read();
  s.meanwhile = m;
  w.write(s);
}

const twoTagsHere = (): Daemon => ({ arch: 'amd64', tags: { [BASE]: NEW, 'hatchabot-runtime:2026.7.1-2': OLD }, images: { [NEW]: img('2026.9.8'), [OLD]: img('2026.7.1-2') } });

describe('Install image copies the image checked, by its id (HB-2032, design S91 test 3)', () => {
  beforeEach(() => { shim.docker = ''; manifest.answer = undefined; });

  it('a Promote here while the copy waits to start changes nothing of what goes there: the runner gets the image checked, judged on the copy there', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    follower(w, 'r1', '2026.9.6');
    // Promote's write here lands after the image was read and before the copy reads anything: the default names the 2026.7 image now.
    meanwhile(w, { here: { [BASE]: OLD } });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(w.read().daemons.here.tags[BASE]).toBe(OLD);
    expect(job, job.error).toMatchObject({ done: true, ok: true });
    const there = w.read().daemons.there;
    // The runner's default is the 2026.9.8 image read and checked here, not the one Promote named meanwhile
    // (copied by its name, it got 2026.7 over an agent already on 2026.9, whose next rebuild could not read its data).
    expect(there.images[there.tags[BASE]!]!.labels[VERSION_LABEL]).toBe('2026.9.8');
    expect(there.tags[BASE]).toBe(NEW);
    // What was saved is the stage, one name; the default's name was never handed to docker save.
    const saved = w.calls().filter((c) => c.startsWith('here save '));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^here save hatchabot-runtime-check:[0-9a-f-]{36}$/);
    // Its stages are gone, here and there, and its record says so.
    expect(stagesOn(w.read().daemons.here)).toEqual([]);
    expect(stagesOn(there)).toEqual([]);
    const op = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')!;
    expect(op).toMatchObject({ status: 'succeeded', params: { image: BASE, host: 'Laptop runner', stageRemoved: true } });
    expect(op.params.stage).toMatch(/^hatchabot-runtime-check:[0-9a-f-]{36}$/);
  });

  it('a bare HATCHABOT_IMAGE with two tags: one image goes, under the runner\'s one name; the runner\'s other tag of that repository stays its own', async () => {
    const w = world({
      here: twoTagsHere(),
      there: { arch: 'amd64', tags: { [BASE]: RUNNER, 'hatchabot-runtime:2026.7.1-2': RUNNER_OLD }, images: { [RUNNER]: img('2026.9.6'), [RUNNER_OLD]: img('2026.7.1-2') } },
    }, { defaultBase: 'hatchabot-runtime' });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ done: true, ok: true });
    const there = w.read().daemons.there;
    expect(there.tags[BASE]).toBe(NEW);
    // `docker save hatchabot-runtime` took every tag of it, and the load put this machine's 2026.7 image over the runner's own.
    expect(there.tags['hatchabot-runtime:2026.7.1-2']).toBe(RUNNER_OLD);
    expect(Object.keys(there.tags).sort()).toEqual(['hatchabot-runtime:2026.7.1-2', BASE]);
    expect(w.calls().filter((c) => c.startsWith('here save '))).toEqual([expect.stringMatching(/^here save hatchabot-runtime-check:[0-9a-f-]{36}$/)]);
  });

  it('the copy is judged as it is named: an agent there past the image by then refuses it, by name, and the runner keeps its image', async () => {
    const w = world({
      here: { arch: 'amd64', tags: { [BASE]: OLD }, images: { [OLD]: img('2026.7.1-2') } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER_OLD }, images: { [RUNNER_OLD]: img('2026.7.1-2') } },
    });
    follower(w, 'r1', '2026.7.1-2');
    // While it copies, r1's data moves past 2026.8 (its container rebuilt on a newer image, its pin then taken off).
    meanwhile(w, { containers: { there: { 'mock://r1': '2026.9.6' } } });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false });
    expect(job.error).toBe("This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer that would run it as hatchabot-runtime:latest on Laptop runner's Docker (on Laptop runner: Garden Notes r1). Installed as that runner's default, their next rebuild would fail: make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it.");
    const there = w.read().daemons.there;
    expect(there.tags[BASE]).toBe(RUNNER_OLD);
    // The copy is gone from there: the runner is as it was.
    expect(stagesOn(there)).toEqual([]);
    expect(Object.keys(there.images)).toEqual([RUNNER_OLD]);
    expect(w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')).toMatchObject({ status: 'failed', outcome: job.error });
  });

  it('the copy there is checked against what was read here before it is named: one that says another OpenClaw is not installed', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    const s = w.read();
    s.loadImg = { labels: { [VERSION_LABEL]: '2026.7.1-2' } };
    w.write(s);
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false });
    expect(job.error).toBe('The copy on Laptop runner could not be confirmed as the image checked here (it runs OpenClaw 2026.7.1-2, not 2026.9.8), so it was not installed: Laptop runner keeps its image. Install it again.');
    const there = w.read().daemons.there;
    expect(there.tags[BASE]).toBe(RUNNER);
    expect(stagesOn(there)).toEqual([]);
  });

  it('a copy there with an id of its own (a daemon with another image store) is named by that id, not this machine\'s', async () => {
    const theirs = id('c');
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    const s = w.read();
    s.loadAs = { [NEW]: theirs };
    w.write(s);
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ done: true, ok: true });
    expect(w.read().daemons.there.tags[BASE]).toBe(theirs);
  });

  it('the runner\'s name is claimed for the whole copy: today a second Install to the same Docker, through the runner\'s other row, is refused at once, nothing copied; a pin of that name is not refused while the Install holds it (D1)', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } }, { twin: true });
    const tags = imageTagsOf(w.store);
    const [key] = await tags.publishKeys([{ hostId: 'h2', provider: w.there, tag: BASE }]) as [TagKey];
    // While the first holds the claim (its stage being named here), the second asks through the other row.
    let second: Awaited<ReturnType<ImageInstalls['start']>['finished']> | undefined;
    const seen: Array<{ claim: unknown; pin: unknown }> = [];
    w.hooks.tag = async (side, _from, to) => {
      if (side !== 'here' || !/-check:/.test(to) || second) return;
      second = await w.installs.start(w.store.getHost('h4')!, 'ssh://runner@100.64.0.9', OWNER).finished;
    };
    w.hooks.platform = (side) => { if (side === 'there') seen.push({ claim: tags.claimOn(key), pin: tags.pinRefusal(key) }); };
    const first = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(first, first.error).toMatchObject({ ok: true });
    expect(second).toMatchObject({ done: true, ok: false, error: expect.stringMatching(/^hatchabot-runtime:latest is being made on Laptop runner \(VPN\) just now \(Install image from this machine, since .+\), so nothing was copied\. Install it again once that is done\.$/) });
    // One copy only: the first's.
    expect(w.calls().filter((c) => / save /.test(` ${c}`))).toHaveLength(1);
    // Held to the end (asked as the copy there is checked, after the copy): what holds it, and its stage; a pin of the name is let through.
    expect(seen).toEqual([{ claim: expect.objectContaining({ what: 'Install image from this machine', hostId: 'h2', tag: BASE, refusesPins: false, stage: expect.stringMatching(/^hatchabot-runtime-check:/) }), pin: undefined }]);
    expect(tags.claimOn(key)).toBeUndefined();
  });

  it('stages a restart left behind (named in an ended Install\'s record) go at the next Install to that runner, here and there', async () => {
    const left = 'hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d';
    const w = world({
      here: { ...twoTagsHere(), tags: { ...twoTagsHere().tags, [left]: NEW } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER, [left]: id('d') }, images: { [RUNNER]: img('2026.9.6'), [id('d')]: img('2026.9.8') } },
    });
    // The record of an Install a restart cut off after its load.
    const before = beginOperation(quietOperations(w.store), 'install-image', null, { image: BASE, host: 'Laptop runner', stage: left }, { hostId: 'h2', requestedBy: OWNER });
    before.fail('The image copy was interrupted by a restart — install it again.');
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ ok: true });
    expect(stagesOn(w.read().daemons.here)).toEqual([]);
    expect(stagesOn(w.read().daemons.there)).toEqual([]);
    // The copy it left there, which nothing else named, is gone with its name.
    expect(w.read().daemons.there.images[id('d')]).toBeUndefined();
    expect(w.store.getOperation(before.id)?.params).toMatchObject({ stage: left, stageRemoved: true });
  });

  it('stopped once its stage is made (Remove anyway): nothing is copied or named there, and its stage here is gone', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    let stopped: Promise<void> | undefined;
    w.hooks.tag = (side, _from, to) => {
      if (side === 'here' && /-check:/.test(to)) stopped ??= w.installs.stop('h2', 'Remove anyway was chosen for Laptop runner while its image was being installed.');
    };
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    await stopped;
    expect(job).toMatchObject({ done: true, ok: false, error: 'Stopped: Remove anyway was chosen for Laptop runner while its image was being installed.' });
    expect(w.calls().filter((c) => /^(here save|there )/.test(c))).toEqual([]);
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER);
    expect(stagesOn(w.read().daemons.here)).toEqual([]);
  });

  it('an agent on another runner whose Docker has not answered (it may be the same Docker) refuses the Install before anything is copied, naming that machine', async () => {
    const w = world({
      here: { arch: 'amd64', tags: { [BASE]: OLD }, images: { [OLD]: img('2026.7.1-2') } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER_OLD }, images: { [RUNNER_OLD]: img('2026.7.1-2') } },
    }, { asleep: true });
    // On the laptop asleep, following its default: if that laptop is this runner under another address, it runs what is installed here.
    follower(w, 'r3', '2026.9.6', undefined, 'h3');
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false });
    expect(job.error).toBe("This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer, and the OpenClaw version of Garden Notes r3 on Spare runner could not be read: Spare runner's Docker has not answered since Hatchabot started, so it may be the Docker Laptop runner is on. Nothing was installed: Laptop runner keeps its image. Install it again once Spare runner answers (Settings → Hosts → Check), or pin Garden Notes r3 to an image of its own.");
    // Asked before any byte moved: nothing saved, loaded or made there (it was asked only after the copy, a multi-GB copy for nothing).
    expect(w.calls().filter((c) => /^here save|^there /.test(c))).toEqual([]);
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER_OLD);
    expect(stagesOn(w.read().daemons.here)).toEqual([]);
    expect(w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')).toMatchObject({ status: 'failed', outcome: job.error });
  });

  it('the agents an older image would strand are each named under their own machine: one on the runner\'s other row of the same Docker is not said to be the runner\'s', async () => {
    const w = world({
      here: { arch: 'amd64', tags: { [BASE]: OLD }, images: { [OLD]: img('2026.7.1-2') } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER_OLD }, images: { [RUNNER_OLD]: img('2026.7.1-2') } },
    }, { twin: true });
    follower(w, 'r1', '2026.9.6');
    follower(w, 't1', '2026.9.6', undefined, 'h4');
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false });
    expect(job.error).toBe("This machine's image runs OpenClaw 2026.7.1-2, which cannot read the data of agents already on 2026.8 or newer that would run it as hatchabot-runtime:latest on Laptop runner's Docker (on Laptop runner: Garden Notes r1; on Laptop runner (VPN): Garden Notes t1). Installed as that runner's default, their next rebuild would fail: make this machine's default 2026.8 or newer first (Settings → Advanced → Runtime images), then install it.");
    expect(w.calls().filter((c) => /^here save|^there /.test(c))).toEqual([]);
  });

  it('as the copy is named, an agent past it by then on the runner\'s other row is named under that row', async () => {
    const w = world({
      here: { arch: 'amd64', tags: { [BASE]: OLD }, images: { [OLD]: img('2026.7.1-2') } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER_OLD }, images: { [RUNNER_OLD]: img('2026.7.1-2') } },
    }, { twin: true });
    follower(w, 't1', '2026.7.1-2', undefined, 'h4');
    meanwhile(w, { containers: { there: { 'mock://t1': '2026.9.6' } } });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false, error: expect.stringContaining("would run it as hatchabot-runtime:latest on Laptop runner's Docker (on Laptop runner (VPN): Garden Notes t1)") });
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER_OLD);
  });

  it('its end: the stages\' removal is started before the page is told it ended, and the claim is held until it has; the next Install waits for it, not refused', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    const tags = imageTagsOf(w.store);
    const [key] = await tags.publishKeys([{ hostId: 'h2', provider: w.there, tag: BASE }]) as [TagKey];
    // A copy that is not the image checked: refused once it is there. Its removal there is held.
    const s = w.read();
    s.loadImg = { labels: { [VERSION_LABEL]: '2026.7.1-2' } };
    w.write(s);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held = 0;
    w.hooks.untag = async (side, ref) => { if (side === 'there' && /-check:/.test(ref) && held++ === 0) await gate; };
    const first = w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER);
    // The failure shows at once, not "copying" while the runner is slow to take the stage off.
    await until('the first Install to say it failed', () => first.job.done);
    expect(first.job).toMatchObject({ ok: false, error: expect.stringMatching(/^The copy on Laptop runner could not be confirmed/) });
    expect(w.installs.status('h2')).toMatchObject({ done: true, ok: false });
    expect(w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')).toMatchObject({ status: 'failed' });
    expect(tags.claimOn(key)).toMatchObject({ what: 'Install image from this machine' });
    // Install again meanwhile: a new job, which waits for the claim instead of being refused by it.
    const s2 = w.read();
    delete s2.loadImg;
    w.write(s2);
    const second = w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER);
    expect(second).not.toBe(first);
    expect(second.job.done).toBe(false);
    expect(w.calls().filter((c) => c.startsWith('here save '))).toHaveLength(1);
    release();
    expect(await first.finished).toBe(first.job);
    const job = await second.finished;
    expect(job, job.error).toMatchObject({ done: true, ok: true });
    expect(w.read().daemons.there.tags[BASE]).toBe(NEW);
    expect(stagesOn(w.read().daemons.there)).toEqual([]);
    expect(tags.claimOn(key)).toBeUndefined();
  });

  it('Remove anyway during the removal of stages an earlier Install left: this machine\'s image is not read, nor the runner\'s name', async () => {
    const left = 'hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d';
    const w = world({
      here: twoTagsHere(),
      there: { arch: 'amd64', tags: { [BASE]: RUNNER, [left]: id('d') }, images: { [RUNNER]: img('2026.9.6'), [id('d')]: img('2026.9.8') } },
    });
    const before = beginOperation(quietOperations(w.store), 'install-image', null, { image: BASE, host: 'Laptop runner', stage: left }, { hostId: 'h2', requestedBy: OWNER });
    before.fail('The image copy was interrupted by a restart — install it again.');
    let stopped: Promise<void> | undefined;
    w.hooks.untag = (side, ref) => { if (side === 'there' && ref === left) stopped ??= w.installs.stop('h2', 'Remove anyway was chosen for Laptop runner while its image was being installed.'); };
    const inspected: string[] = [];
    w.hooks.inspect = (side, ref) => { inspected.push(`${side} ${ref}`); };
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    await stopped;
    expect(job).toMatchObject({ done: true, ok: false, error: 'Stopped: Remove anyway was chosen for Laptop runner while its image was being installed.' });
    expect(inspected).toEqual([]);
    expect(stagesOn(w.read().daemons.here)).toEqual([]);
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER);
  });

  it('this machine\'s image is named for the copy by the id read, not by its name: a Promote between the read and the stage changes nothing', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    w.hooks.tag = (side, _from, to) => {
      if (side !== 'here' || !/-check:/.test(to)) return;
      const s = w.read();
      s.daemons.here.tags[BASE] = OLD;
      w.write(s);
    };
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ ok: true });
    expect(w.read().daemons.there.tags[BASE]).toBe(NEW);
  });

  it('the runner\'s name is read before the copy: one that something else changes during it refuses the publication, and the runner keeps the image put there', async () => {
    const w = world({
      here: twoTagsHere(),
      there: { arch: 'amd64', tags: { [BASE]: RUNNER, 'hatchabot-runtime:2026.9.6-b': RUNNER_OLD }, images: { [RUNNER]: img('2026.9.6'), [RUNNER_OLD]: img('2026.9.6') } },
    });
    meanwhile(w, { there: { [BASE]: RUNNER_OLD } });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false, error: "hatchabot-runtime:latest on Laptop runner was changed by something else while the copy was made, so the copy was not installed: Laptop runner keeps the image it has now. Install it again if this machine's image should go there." });
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER_OLD);
    expect(stagesOn(w.read().daemons.there)).toEqual([]);
  });

  it.each([
    ['extra packages', { labels: { 'org.hatchabot.extra-packages': 'jq' } }, 'its extra packages are jq, not none'],
    ['the user it runs as', { user: 'root' }, 'it runs as root, not node'],
    ['what it is built from', { labels: { 'org.hatchabot.build-inputs': 'v1;openclaw=2026.9.8;node=20' } }, "it is not built from what this machine's image is built from"],
    ['the CPU it is built for', { arch: 'arm64' }, 'it is built for linux/arm64, and Laptop runner runs linux/amd64'],
  ])('a copy there that differs in %s is not installed', async (_what, loadImg, why) => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    const s = w.read();
    s.loadImg = loadImg;
    w.write(s);
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ done: true, ok: false, error: `The copy on Laptop runner could not be confirmed as the image checked here (${why}), so it was not installed: Laptop runner keeps its image. Install it again.` });
    expect(w.read().daemons.there.tags[BASE]).toBe(RUNNER);
    expect(stagesOn(w.read().daemons.there)).toEqual([]);
  });

  it('a runner of another CPU pulls the published image and has this machine\'s extra packages built onto it as the stage, checked, then named', async () => {
    const ref = `registry.example.org/runtime@${id('f')}`;
    const mine = img('2026.9.8', { arch: 'arm64' });
    mine.labels['org.hatchabot.extra-packages'] = 'jq';
    const w = world({
      here: { arch: 'arm64', tags: { [BASE]: NEW }, images: { [NEW]: mine } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } },
    });
    manifest.answer = { ref, openclawVersion: '2026.9.8', pinned: true };
    const s = w.read();
    s.registry = { [ref]: img('2026.9.8') };
    w.write(s);
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ done: true, ok: true, pulled: ref });
    expect(w.calls().filter((c) => c.startsWith('here save '))).toEqual([]);
    expect(w.calls()).toContainEqual(expect.stringMatching(/^there build -t hatchabot-runtime-check:[0-9a-f-]{36} --label org\.hatchabot\.extra-packages=jq /));
    const there = w.read().daemons.there;
    const named = there.images[there.tags[BASE]!]!;
    expect(named).toMatchObject({ arch: 'amd64', user: 'node' });
    expect(named.labels).toMatchObject({ [VERSION_LABEL]: '2026.9.8', 'org.hatchabot.extra-packages': 'jq' });
    expect(stagesOn(there)).toEqual([]);
  });

  it('its own record is never taken for a stage an earlier Install left: it is not marked removed before its stage exists', async () => {
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } });
    let seen: Record<string, unknown> | undefined;
    w.hooks.tag = (side, _from, to) => {
      if (side === 'here' && /-check:/.test(to)) seen = w.store.listMachineOperations(['h2'], 5).find((o) => o.kind === 'install-image')?.params;
    };
    expect(await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished).toMatchObject({ ok: true });
    expect(seen).toMatchObject({ stage: expect.stringMatching(/-check:/) });
    expect(seen).not.toHaveProperty('stageRemoved');
    expect(seen).not.toHaveProperty('stageTries');
  });

  it('a stage the runner refuses to remove is tried at three Installs, then left; this machine\'s idle stages go at any Install, but none an image in use or an Install under way holds', async () => {
    const left = 'hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d';
    const idle = 'hatchabot-runtime-check:1c8f3d5b-2e4a-4b6c-9d7e-0f1a2b3c4d5e';
    const busy = 'hatchabot-runtime-check:2d9a4e6c-3f5b-4c7d-8e9f-1a2b3c4d5e6f';
    const w = world({
      here: { ...twoTagsHere(), tags: { ...twoTagsHere().tags, [idle]: OLD, [busy]: id('b') }, images: { ...twoTagsHere().images, [id('b')]: img('2026.9.6') } },
      there: { arch: 'amd64', tags: { [BASE]: RUNNER, [left]: id('d') }, images: { [RUNNER]: img('2026.9.6'), [id('d')]: img('2026.9.8') } },
    });
    // A container here runs the image the busy stage names.
    w.hooks.usedImages = { here: [id('b')] };
    const before = beginOperation(quietOperations(w.store), 'install-image', null, { image: BASE, host: 'Laptop runner', stage: left }, { hostId: 'h2', requestedBy: OWNER });
    before.fail('The image copy was interrupted by a restart — install it again.');
    // The runner refuses to take that name off (a container there uses it).
    const asked: string[] = [];
    w.hooks.untag = (side, ref) => {
      asked.push(`${side} ${ref}`);
      if (side === 'there' && ref === left) throw new Error('Error response from daemon: conflict: unable to remove repository reference (must force) - container 1a2b is using its referenced image');
    };
    for (let i = 0; i < 4; i++) expect(await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished).toMatchObject({ ok: true });
    expect(asked.filter((a) => a === `there ${left}`)).toHaveLength(3);
    expect(w.store.getOperation(before.id)?.params).toMatchObject({ stage: left, stageTries: 3 });
    expect(w.read().daemons.there.tags[left]).toBe(id('d'));
    // This machine: the idle one went at the first Install, the busy one stays, never asked.
    expect(asked.filter((a) => a === `here ${idle}`)).toHaveLength(1);
    expect(asked).not.toContain(`here ${busy}`);
    expect(stagesOn(w.read().daemons.here)).toEqual([busy]);
  });

  it('a default named by its digest is refused, saying how a runner gets it; nothing is copied', async () => {
    const digest = `registry.example.org/runtime@${id('e')}`;
    const w = world({ here: twoTagsHere(), there: { arch: 'amd64', tags: { [BASE]: RUNNER }, images: { [RUNNER]: img('2026.9.6') } } }, { defaultBase: digest });
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job).toMatchObject({ ok: false, error: `This machine's default image is named by its digest (${digest}), and a copy cannot be given that name on Laptop runner: a digest names only an image pulled from its registry. Nothing was installed. Laptop runner pulls that image itself when an agent there is made; or pull it there by hand (docker pull ${digest}).` });
    expect(w.calls()).toEqual([]);
  });

  /** The same OpenClaw as two releases built it: the runner has the older one's before the Install. */
  const builtFor = (release: string, arch = 'amd64') => img('2026.9.8', { arch, labels: {
    [VERSION_LABEL]: '2026.9.8',
    'org.hatchabot.build-inputs': formatBuildInputs({
      openclaw: '2026.9.8', engine: 'none', packages: [], node: 'node:24', channels: ['discord', 'slack'], channelPlugins: '2026.9.8',
      plugins: [], pluginInstall: 'npm', embedPlugin: '', claudeCode: '', byHand: [], release,
    }),
  } });
  it.each([
    ['whose Docker gives the copy an id of its own', 'amd64', (s: State) => { s.loadAs = { [NEW]: id('4') }; }],
    ['on another CPU, which pulls the published image', 'arm64', (s: State) => { s.registry = { [`registry.example.org/runtime@${id('f')}`]: builtFor('2.211.1') }; }],
  ])("a runner %s reads as having this machine's default once Install image is done, and not before (HB-2130)", async (_which, arch, sets) => {
    const w = world({
      here: { arch: 'amd64', tags: { [BASE]: NEW }, images: { [NEW]: builtFor('2.211.1') } },
      there: { arch, tags: { [BASE]: RUNNER }, images: { [RUNNER]: builtFor('2.207.0', arch) } },
    });
    manifest.answer = { ref: `registry.example.org/runtime@${id('f')}`, openclawVersion: '2026.9.8', pinned: true };
    const s = w.read(); sets(s); w.write(s);
    // What the Runtime images page and `hatchabot image tags` ask, over the same two Dockers.
    const promotion = createImagePromotion(w.store, (hostId) => (hostId === 'h1' ? w.here : w.there), BASE, w.installs);
    const shown = async () => {
      const row = (await w.here.listImageTags()).find((t) => t.tag === BASE)!;
      return promotion.runnerDefaults({ ...row, platform: (await w.here.currentImageInfo(NEW)).platform });
    };
    expect(await shown()).toEqual([{ id: 'h2', name: 'Laptop runner', status: 'behind' }]);
    const job = await w.installs.start(w.runner, 'ssh://runner@10.0.0.9', OWNER).finished;
    expect(job, job.error).toMatchObject({ done: true, ok: true });
    expect(w.read().daemons.there.tags[BASE]).not.toBe(NEW);
    expect(await shown()).toEqual([{ id: 'h2', name: 'Laptop runner', status: 'current' }]);
  });
});
