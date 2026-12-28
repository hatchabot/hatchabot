import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { gzipSync, gunzipSync } from 'node:zlib';
import { exportAgent, exportImage, ImageDecisionNeeded, importAgent, TransferError } from '../src/orchestrator/transfer/transfer.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { createRuntimeImages, LOCAL_TAGS_WAIT_MS } from '../src/orchestrator/machines/runtimeImages.js';
import { recipeStamp } from '../src/orchestrator/machines/derivedImage.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { imageTagTurn } from '../src/orchestrator/machines/imageRecipe.js';
import { formatBuildInputs, type BuildInputs } from '../src/orchestrator/machines/buildInputs.js';
import { finishDerivedRow, setDerivedStatusRow, upsertDerivedRow } from '../src/store/derivedImageReads.js';
import { INTERRUPTED_REBUILD } from '../src/domain/types.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { makeWorld, restartWorld, seedRunningAgent, as, type World } from './support/world.js';

/**
 * A derived image's record names the machine of its own build (HB-1572):
 * this machine ('here'), a runner, or none known. Only its own build writes
 * it; an import onto any other machine builds a copy there, stamped as the
 * record, and an image of its name there is judged as a copy. Design:
 * S100-runner-recipes (stream R1), the owner's decision of 2026-12-23
 * (a Rebuild here of a runner's record builds here and writes the record
 * only as it succeeds).
 */

const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;
const BASE = 'hatchabot-runtime:2026.7.1-2';
const TAG = 'hatchabot-runtime:derived-media';
const L1 = 'RUN apt-get update && apt-get install -y ffmpeg';
const L2 = 'RUN apt-get update && apt-get install -y ffmpeg sox';
const OWNER = 'o';

/** This machine: its local host row (h1), an AI source, and a Docker of its own. */
async function installation(o: { local?: boolean } = {}) {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  if (o.local !== false) store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'sk-test');
  const deps = { store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {} };
  return { store, secrets, provider, deps };
}
type Dst = Awaited<ReturnType<typeof installation>>;

/** A runner of this machine, by its row: its own Docker, the base published to it. */
function runnerOf(dst: Dst, id = 'runner', name = 'Shed'): MockProvider {
  const runner = new MockProvider();
  runner.publishedBases.add(BASE);
  dst.store.insertHost({ id, ownerId: OWNER, kind: 'cloud', provider: `mock-${id}`, name, settings: {}, createdAt: 'now' });
  return runner;
}

/** A web-only agent pinned to the derived image of `lines` (on BASE), downloaded from another installation. */
async function fileOf(lines: string, basePackages: string[] = []): Promise<Buffer> {
  const src = await installation();
  src.store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
  const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
  src.store.setAgentRuntimeRef('a1', runtimeRef);
  src.store.setAgentState('a1', 'RUNNING');
  src.provider.stateStore.set(runtimeRef, Buffer.from('the-volume'));
  src.store.setAgentImage('a1', TAG);
  src.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, basePackages, dockerfile: lines, createdBy: OWNER, machine: 'here' });
  src.store.setDerivedImageStatus('media', 'READY');
  return (await exportAgent(src.deps as never, 'a1')).data;
}

/** The same file under another agent's slug and name. */
function renamed(data: Buffer, slug: string): Buffer {
  const m = JSON.parse(gunzipSync(data).toString('utf8'));
  m.agent.slug = slug;
  m.agent.name = slug;
  return gzipSync(Buffer.from(JSON.stringify(m)));
}

/** This machine's record of the image, as a build of `machine` left it. */
function record(dst: Dst, o: { machine: string | null; lines?: string; status?: 'READY' | 'FAILED'; basePackages?: string[] }) {
  dst.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, basePackages: o.basePackages ?? [], dockerfile: o.lines ?? L1, createdBy: OWNER, machine: o.machine });
  dst.store.setDerivedImageStatus('media', o.status ?? 'READY', o.status === 'FAILED' ? 'apt failed' : null);
  return dst.store.getDerivedImage('media')!;
}

const importOnto = (dst: Dst, target: MockProvider, hostId: string, file: Buffer, o: Record<string, unknown> = {}) =>
  importAgent({ ...dst.deps, provider: target } as never, file, {
    ownerId: OWNER, afterStart() {}, mayBuild: true, ...(hostId === 'h1' ? {} : { hostId, localImageProvider: () => dst.provider }), ...o,
  } as never);

const failure = (p: Promise<unknown>) => p.then(() => undefined, (err: unknown) => err);

/** An agent row on `hostId` pinned to the image, for an export to read its recipe on that machine. */
function agentOn(dst: Dst, hostId: string, id: string) {
  dst.store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  dst.store.setAgentImage(id, TAG);
  return dst.store.getAgent(id)!;
}

/** The runtime images service of this machine, building with `buildImage`. */
function imagesOf(dst: Dst, buildImage: Parameters<typeof createRuntimeImages>[0]['buildImage'], notices: string[] = [], told: string[] = []) {
  return createRuntimeImages({ ...dst.deps, providerFor: () => dst.provider, defaultBase: BASE, dataDir: ':unused:',
    log: { info() {}, error() {} }, notify: async (owner: string, body: string) => { told.push(owner); notices.push(body); }, buildImage } as never);
}

/** The record's writes, by name, in order. */
function spyWrites(store: Store): string[] {
  const writes: string[] = [];
  for (const m of ['upsertDerivedImage', 'setDerivedImageStatus', 'finishDerivedBuild', 'deleteDerivedImage'] as const) {
    const real = (store[m] as (...a: unknown[]) => unknown).bind(store);
    vi.spyOn(store, m).mockImplementation(((...args: unknown[]) => { writes.push(m); return real(...args); }) as never);
  }
  return writes;
}

describe("a derived image's record names the machine of its own build (HB-1572)", () => {
  it('1. a new name imported onto a runner: the record is the runner\'s, and holds back no tag of its base\'s name here', async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    dst.provider.tags.push({ tag: BASE, imageId: 'local-base' });
    const agent = await importOnto(dst, runner, 'runner', await fileOf(L1), { image: 'build' });
    expect(dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'runner', image: TAG });
    expect(runner.built).toHaveLength(1);
    expect(dst.provider.built).toEqual([]);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: BASE, dockerfile: L1, machine: 'runner' });
    // This machine's tag of that name is not what the runner's record is built on: deletable.
    const images = imagesOf(dst, undefined);
    const localHost = dst.store.getHost('h1');
    const blockers = images.imageBlockers(BASE, OWNER, localHost, await dst.provider.imagesInUse());
    expect(blockers.filter((b) => b.kind === 'derived')).toEqual([]);
  });

  it("2. this machine's READY record and an import onto a runner: the record is left as it was, the runner's copy stamped as the record; a failed build there leaves it READY", async () => {
    const file = await fileOf(L1, ['jq']);
    const setup = async () => {
      const dst = await installation();
      const runner = runnerOf(dst);
      // The runner's base has jq already: nothing is laid on it, and a rewrite took the record's jq away.
      runner.tags.push({ tag: BASE, imageId: 'runner-base', extraPackages: ['jq'] });
      dst.provider.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: TAG, imageId: 'local-media', derived: 'media', recipe: recipeStamp(BASE, L1, ['jq']) });
      const before = record(dst, { machine: 'here', basePackages: ['jq'] });
      return { dst, runner, before };
    };
    const built = await setup();
    const statuses: string[] = [];
    const setStatus = built.dst.store.setDerivedImageStatus.bind(built.dst.store);
    vi.spyOn(built.dst.store, 'setDerivedImageStatus').mockImplementation((...args) => { statuses.push(args[1]); return setStatus(...args); });
    const agent = await importOnto(built.dst, built.runner, 'runner', file, { image: 'build' });
    expect(built.dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'runner', image: TAG });
    expect(built.dst.store.getDerivedImage('media')).toEqual(built.before);
    expect(statuses).toEqual([]);
    expect(built.runner.built).toHaveLength(1);
    expect(built.runner.built[0]!.labels['org.hatchabot.recipe']).toBe(recipeStamp(built.before.base, built.before.dockerfile, ['jq']));

    const failing = await setup();
    failing.runner.buildFails = true;
    const e = await failure(importOnto(failing.dst, failing.runner, 'runner', file, { image: 'build' }));
    expect(e).toBeInstanceOf(TransferError);
    expect(failing.dst.store.getDerivedImage('media')).toEqual(failing.before);
    expect(failing.dst.store.listAllActiveAgents()).toEqual([]);
  });

  it("3. a runner's record whose last build failed is repaired by a build of its recipe here, which makes it this machine's, and both agents' exports carry its lines", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    dst.provider.publishedBases.add(BASE);
    record(dst, { machine: 'runner', status: 'FAILED' });
    const onRunner = agentOn(dst, 'runner', 'shed-agent');
    const agent = await importOnto(dst, dst.provider, 'h1', await fileOf(L1), { image: 'build' });
    expect(dst.provider.built).toHaveLength(1);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'here', base: BASE, dockerfile: L1 });
    const mine = await exportImage({ provider: dst.provider, store: dst.store } as never, dst.store.getAgent(agent.id)!);
    expect(mine?.recipe?.lines).toBe(L1);
    const theirs = await exportImage({ provider: runner, store: dst.store } as never, onRunner);
    expect(theirs?.recipe?.lines).toBe(L1);
  });

  it('4. a record whose machine is not known, built on one runner: an import onto another leaves it as it was; a move there over an older image of its name builds it again', async () => {
    const dst = await installation();
    const one = runnerOf(dst, 'r1', 'Shed');
    const two = runnerOf(dst, 'r2', 'Attic');
    one.tags.push({ tag: TAG, imageId: 'r1-media', derived: 'media', recipe: recipeStamp(BASE, L1, []) });
    const before = record(dst, { machine: null });
    expect(before.machine).toBeNull();
    const agent = await importOnto(dst, two, 'r2', await fileOf(L1), { image: 'build' });
    expect(dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'r2', image: TAG });
    expect(two.built).toHaveLength(1);
    expect(dst.store.getDerivedImage('media')).toEqual(before);
  });

  it("5. a Rebuild here of a runner's record that fails, or that a restart cuts off, leaves the record the runner's and READY, its lines still in the runner's agent's export", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    const before = record(dst, { machine: 'runner' });
    const onRunner = agentOn(dst, 'runner', 'shed-agent');
    const notices: string[] = [];
    const failing = imagesOf(dst, async () => ({ ok: false, error: `The base ${BASE} could not be read, so nothing was built.` }), notices);
    const id = failing.buildDerived({ name: 'media', tag: TAG, base: before.base, dockerfile: before.dockerfile, createdBy: OWNER });
    await until('the failed build to be told', () => notices.length);
    expect(notices[0]).toContain('FAILED to build');
    // Its status, lines, base and machine as they were; how the Rebuild ended is in its error alone (HB-1572, stream R2).
    expect(dst.store.getDerivedImage('media')).toEqual({ ...before, error: `The base ${BASE} could not be read, so nothing was built.` });
    expect(failing.pendingBuild('media')).toEqual({ id, status: 'FAILED', error: `The base ${BASE} could not be read, so nothing was built.` });
    expect((await exportImage({ provider: runner, store: dst.store } as never, onRunner))?.recipe?.lines).toBe(L1);

    // Cut off by a restart: the stop ends the build, failed, and writes nothing
    // more; the start marks what was BUILDING failed, and this record never was:
    // what its Rebuild's start wrote in its error alone says it was cut off (stream R2).
    let started = false;
    const cutNotices: string[] = [];
    const cutOff = imagesOf(dst, (opts) => { started = true; return new Promise((resolve) => opts.signal!.addEventListener('abort', () => resolve({ ok: false, error: 'stopped' }))); }, cutNotices);
    cutOff.buildDerived({ name: 'media', tag: TAG, base: before.base, dockerfile: L2, createdBy: OWNER });
    await until('the build to start', () => started);
    cutOff.stop();
    await until('the stopped build to end', () => !cutOff.isBuilding('media'));
    expect(cutNotices).toEqual([]);
    dst.store.failInterruptedImageBuilds();
    expect(dst.store.getDerivedImage('media')).toEqual({ ...before, error: INTERRUPTED_REBUILD });
    expect((await exportImage({ provider: runner, store: dst.store } as never, onRunner))?.recipe?.lines).toBe(L1);
    // Built again since by its own build (an import onto the runner): the failure here no longer speaks for it.
    await until('the clock to pass the record\'s build time', () => new Date().toISOString() !== before.builtAt);
    expect(dst.store.finishDerivedBuild('media', { base: BASE, basePackages: [], machine: 'runner' })).toBe(true);
    expect(failing.pendingBuild('media')).toBeUndefined();
  });

  it("5. a Rebuild here of a runner's record that succeeds makes it this machine's, in one write with its lines and build", async () => {
    const dst = await installation();
    record(dst, { machine: 'runner', basePackages: ['jq'] });
    let finish!: () => void;
    const images = imagesOf(dst, (opts) => new Promise((resolve) => { finish = () => { opts.onOutcome?.({ ok: true }); resolve({ ok: true }); }; }));
    const writes = spyWrites(dst.store);
    const id = images.buildDerived({ name: 'media', tag: TAG, base: 'hatchabot-runtime:2026.9.8', dockerfile: L2, createdBy: OWNER, basePackages: [] });
    await until('the build to start', () => finish);
    // Building: the record is still the runner's.
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'runner', dockerfile: L1, basePackages: ['jq'] });
    expect(images.pendingBuild('media')).toEqual({ id, status: 'BUILDING', error: null });
    finish();
    await until('the build to end', () => !images.isBuilding('media'));
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'here', base: 'hatchabot-runtime:2026.9.8', dockerfile: L2, basePackages: [], buildId: id });
    expect(images.pendingBuild('media')).toBeUndefined();
    expect(writes).toEqual(['finishDerivedBuild']);
  });

  it("5. the build's log follows a Rebuild here of a runner's record by its build id, to its end, as the CLI follows one", async () => {
    const dst = await installation();
    record(dst, { machine: 'runner' });
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    let fail!: () => void;
    await register({ buildImage: () => new Promise((resolve) => { fail = () => resolve({ ok: false, error: 'E: Unable to locate package sox' }); }) });
    const headers = { 'x-hatchabot-owner': OWNER };
    try {
      const started = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers, payload: {} });
      expect(started.statusCode, started.body).toBe(202);
      const build = started.json().build as string;
      await until('the build to start', () => fail);
      const during = (await f.inject({ method: 'GET', url: `/v1/images/media/log?build=${build}&after=0`, headers })).json();
      expect(during).toMatchObject({ build, status: 'BUILDING', done: false });
      expect((await f.inject({ method: 'GET', url: '/v1/images/media/log', headers })).json()).toMatchObject({ status: 'BUILDING' });
      fail();
      await until('the build to end', async () => (await f.inject({ method: 'GET', url: `/v1/images/media/log?build=${build}&after=0`, headers })).json().status === 'FAILED');
      expect((await f.inject({ method: 'GET', url: `/v1/images/media/log?build=${build}&after=0`, headers })).json())
        .toMatchObject({ build, status: 'FAILED', error: 'E: Unable to locate package sox', done: true });
      expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'runner', dockerfile: L1 });
    } finally { fail?.(); await f.close(); }
  });

  it("6. a write as v2.210.0 makes it (new lines, no machine_rev) makes the record's machine unknown; an import of the new lines onto the runner builds them again, never taking the runner's image of the old", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    // The runner's own build of L1, stamped as an import there stamps it.
    runner.tags.push({ tag: BASE, imageId: 'runner-base' }, { tag: TAG, imageId: 'runner-media', derived: 'media', recipe: recipeStamp(BASE, L1, []) });
    record(dst, { machine: 'runner' });
    const db = (dst.store as any).db as Database.Database;
    // v2.210.0's derive of new lines, then its build's READY (src/store/store.ts at 60f254169).
    db.prepare(`INSERT INTO derived_images (name, build_id, tag, base, base_packages, dockerfile, status, error, created_by, created_at, built_at)
      VALUES (@name, @buildId, @tag, @base, COALESCE(@basePackages, ''), @dockerfile, 'BUILDING', NULL, @createdBy, @now, NULL)
      ON CONFLICT(name) DO UPDATE SET build_id = excluded.build_id, tag = excluded.tag, base = excluded.base, dockerfile = excluded.dockerfile,
        base_packages = COALESCE(@basePackages, derived_images.base_packages), status = 'BUILDING', error = NULL`)
      .run({ name: 'media', buildId: null, tag: TAG, base: BASE, basePackages: null, dockerfile: L2, createdBy: OWNER, now: 'later' });
    db.prepare(`UPDATE derived_images SET status = @status, error = @error, build_id = CASE WHEN @status = 'BUILDING' THEN NULL ELSE build_id END,
      built_at = CASE WHEN @status = 'READY' THEN @now ELSE built_at END WHERE name = @name AND (@expectedBuild IS NULL OR build_id = @expectedBuild)`)
      .run({ status: 'READY', error: null, now: 'later', name: 'media', expectedBuild: null });
    expect(dst.store.getDerivedImage('media')).toMatchObject({ dockerfile: L2, status: 'READY', machine: null });
    const file = await fileOf(L2);
    const asked = await failure(importOnto(dst, runner, 'runner', file));
    expect(asked).toBeInstanceOf(ImageDecisionNeeded);
    expect([(asked as ImageDecisionNeeded).problem, (asked as ImageDecisionNeeded).mayBuild]).toEqual([undefined, true]);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
    const agent = await importOnto(dst, runner, 'runner', file, { image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(runner.built.map((b) => b.dockerfile)).toEqual([`FROM ${BASE}\nUSER root\n${L2}\nUSER node\n`]);
    // Its status-only writes keep the machine: v2.210.0's FAILED leaves a known record known.
    record(dst, { machine: 'runner' });
    db.prepare(`UPDATE derived_images SET status = 'FAILED', error = 'apt failed' WHERE name = 'media'`).run();
    expect(dst.store.getDerivedImage('media')?.machine).toBe('runner');
  });

  it("7. a runner asleep is never asked: restoring a Download here is decided on this machine's images alone", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    const asked: string[] = [];
    for (const m of ['listImageTags', 'currentImageInfo', 'inspectImage', 'ensureBaseImage', 'buildImage'] as const) {
      vi.spyOn(runner, m).mockImplementation(async () => { asked.push(m); throw new Error('the runner is asleep'); });
    }
    record(dst, { machine: 'runner' });
    dst.provider.publishedBases.add(BASE);
    const { f, register, providers } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    providers.set('mock-runner', runner);
    await register();
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/agents/import?wait=1&image=build',
        headers: { 'x-hatchabot-owner': OWNER, 'content-type': 'application/octet-stream' }, payload: await fileOf(L1) });
      expect(res.statusCode, res.body).toBe(201);
      expect(asked).toEqual([]);
      expect(dst.provider.built).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('8. with no local host, an import onto one runner holds the new name while it builds: an import onto another is refused, and nothing is named there', async () => {
    const dst = await installation({ local: false });
    const one = runnerOf(dst, 'r1', 'Shed');
    const two = runnerOf(dst, 'r2', 'Attic');
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const build = one.buildImage.bind(one);
    vi.spyOn(one, 'buildImage').mockImplementationOnce(async (...args) => { await gate; return build(...args); });
    const onR1 = (file: Buffer) => importAgent({ ...dst.deps, provider: one } as never, file, { ownerId: OWNER, hostId: 'r1', afterStart() {}, mayBuild: true, image: 'build' });
    const onR2 = (file: Buffer) => importAgent({ ...dst.deps, provider: two } as never, file, { ownerId: OWNER, hostId: 'r2', afterStart() {}, mayBuild: true, image: 'build' });
    const file = await fileOf(L1);
    const first = onR1(file);
    try {
      await until('the first build to reach Docker', () => vi.mocked(one.buildImage).mock.calls.length);
      expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'BUILDING', machine: 'r1' });
      const e = await failure(onR2(renamed(file, 'pantry')));
      expect(e).toMatchObject({ statusCode: 409, message: `The image ${TAG} is already building. Wait for it to finish, then import again.` });
      expect([two.built, two.tagged]).toEqual([[], []]);
    } finally { go(); }
    await first;
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'r1' });
  });

  it("9. a copy on a runner stamped from the record's older lines is not pinned: a build is offered, which builds it again as the record", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    runner.tags.push({ tag: BASE, imageId: 'runner-base' }, { tag: TAG, imageId: 'old-copy', derived: 'media', recipe: recipeStamp(BASE, L1, []) });
    const before = record(dst, { machine: 'here', lines: L2 });
    const file = await fileOf(L2);
    const asked = await failure(importOnto(dst, runner, 'runner', file));
    expect(asked).toBeInstanceOf(ImageDecisionNeeded);
    expect([(asked as ImageDecisionNeeded).problem, (asked as ImageDecisionNeeded).has]).toEqual([undefined, 'other']);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
    const agent = await importOnto(dst, runner, 'runner', file, { image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(runner.built.map((b) => b.labels['org.hatchabot.recipe'])).toEqual([recipeStamp(BASE, L2, [])]);
    expect(runner.tags.find((t) => t.tag === TAG)?.imageId).not.toBe('old-copy');
    expect(dst.store.getDerivedImage('media')).toEqual(before);
  });

  it('10. an older copy with no stamp is still pinned by a READY record, as before', async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    runner.tags.push({ tag: TAG, imageId: 'unstamped-copy' });
    record(dst, { machine: 'here' });
    const agent = await importOnto(dst, runner, 'runner', await fileOf(L1));
    expect(dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'runner', image: TAG });
    expect(runner.built).toEqual([]);
  });

  it('11. a leftover of the name on a runner, with no record: asked about, never pinned by its name, and not built over', async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    runner.tags.push({ tag: TAG, imageId: 'leftover' });
    const file = await fileOf(L1);
    for (const image of [undefined, 'build']) {
      const asked = await failure(importOnto(dst, runner, 'runner', file, image ? { image } : {}));
      expect(asked, image).toBeInstanceOf(ImageDecisionNeeded);
      expect((asked as ImageDecisionNeeded).problem).toBe(`an image on Shed already has the name ${TAG}, and nothing here says it is this one`);
    }
    expect(dst.store.listAllActiveAgents()).toEqual([]);
    expect([runner.built, runner.tagged]).toEqual([[], []]);
    expect(dst.store.getDerivedImage('media')).toBeUndefined();
  });

  it("12. a runner removed: its records name no machine; an import here of the record's lines, with a copy here stamped as the record, is pinned", async () => {
    const dst = await installation();
    runnerOf(dst);
    record(dst, { machine: 'runner' });
    dst.store.upsertDerivedImage({ name: 'other', tag: 'hatchabot-runtime:derived-other', base: BASE, dockerfile: L2, createdBy: OWNER, machine: 'here' });
    dst.store.deleteHost('runner');
    expect(dst.store.getDerivedImage('media')?.machine).toBeNull();
    expect(dst.store.getDerivedImage('other')?.machine).toBe('here');
    dst.provider.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: TAG, imageId: 'moved-back', derived: 'media', recipe: recipeStamp(BASE, L1, []) });
    const agent = await importOnto(dst, dst.provider, 'h1', await fileOf(L1));
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(dst.provider.built).toEqual([]);
  });

  it('13. an own build ends in one write of its record: base, packages, machine and READY together', async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    const writes: string[] = [];
    for (const m of ['upsertDerivedImage', 'setDerivedImageStatus', 'finishDerivedBuild', 'deleteDerivedImage'] as const) {
      const real = (dst.store[m] as (...a: unknown[]) => unknown).bind(dst.store);
      vi.spyOn(dst.store, m).mockImplementation(((...args: unknown[]) => { writes.push(m); return real(...args); }) as never);
    }
    const build = runner.buildImage.bind(runner);
    vi.spyOn(runner, 'buildImage').mockImplementation(async (...args) => { writes.push('docker build'); return build(...args); });
    await importOnto(dst, runner, 'runner', await fileOf(L1), { image: 'build' });
    expect(writes).toEqual(['upsertDerivedImage', 'docker build', 'finishDerivedBuild']);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'runner', base: BASE, basePackages: [] });
  });

  it("13. every statement that writes a derived image's base, packages, lines or build time bumps machine_rev (a source scan)", () => {
    const files = readdirSync('src/store').filter((f) => f.endsWith('.ts') && f !== 'schemaVersion.ts').map((f) => join('src/store', f));
    const statements = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/`([^`]*)`/g)].map((m) => ({ file, sql: m[1]! })))
      .filter(({ sql }) => /\b(?:UPDATE\s+derived_images|INTO\s+derived_images)\b/.test(sql));
    expect(statements.length).toBeGreaterThanOrEqual(5);
    const writing = statements.filter(({ sql }) => /\b(?:UPDATE\s+derived_images\s+SET|DO\s+UPDATE\s+SET)\b[\s\S]*\b(?:base|base_packages|dockerfile|built_at)\s*=/.test(sql));
    expect(writing.length).toBeGreaterThanOrEqual(3);
    for (const { file, sql } of writing) expect(sql, file).toMatch(/machine_rev\s*=\s*(?:derived_images\.)?machine_rev\s*\+\s*1/);
  });

  it("14. a move from the runner of a record's own build back here builds again a copy here stamped from older lines; a move to that runner takes its image as the record's", async () => {
    const w = await makeWorld();
    const runner = new MockProvider();
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Laptop', settings: {}, createdAt: 'now' });
    const here = w.providers.get('mock') as MockProvider;
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, TAG);
    w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: w.owner, machine: 'h2' });
    w.store.setDerivedImageStatus('media', 'READY');
    // The runner's own build of the record, stamped by another release's rule: on its machine it is the record's.
    runner.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'x' }, { tag: BASE, imageId: 'runner-base' },
      { tag: TAG, imageId: 'runner-own', derived: 'media', recipe: recipeStamp('hatchabot-runtime:elsewhere', L2, []) }] as any;
    // This machine's copy was built from the record's older lines.
    here.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: TAG, imageId: 'stale-copy', derived: 'media', recipe: recipeStamp(BASE, L1, []) } as any);
    const move = (hostId: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId } });
    const there = await move('h2');
    expect(there.statusCode, there.body).toBe(200);
    expect(runner.built).toEqual([]);
    expect(w.store.getAgent(id)?.hostId).toBe('h2');
    const back = await move('h1');
    expect(back.statusCode, back.body).toBe(200);
    expect(here.built.map((b) => b.labels['org.hatchabot.recipe'])).toEqual([recipeStamp(BASE, L2, [])]);
    expect(here.tags.find((t) => t.tag === TAG)?.imageId).not.toBe('stale-copy');
    expect(w.store.getDerivedImage('media')).toMatchObject({ machine: 'h2', dockerfile: L2, status: 'READY' });
  });

  it.each(['not known from the start', 'made not known by a write of v2.210.0'])("4 and 6. a move to a runner whose image of the name is of other lines, the record's machine %s: built again, never taken", async (how) => {
    const w = await makeWorld();
    const runner = new MockProvider();
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Laptop', settings: {}, createdAt: 'now' });
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, TAG);
    if (how.startsWith('not known')) w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: w.owner });
    else {
      w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L1, createdBy: w.owner, machine: 'h2' });
      ((w.store as any).db as Database.Database).prepare(`UPDATE derived_images SET dockerfile = ? WHERE name = 'media'`).run(L2);
    }
    w.store.setDerivedImageStatus('media', 'READY');
    expect(w.store.getDerivedImage('media')).toMatchObject({ dockerfile: L2, machine: null });
    (w.providers.get('mock') as MockProvider).tags.push({ tag: BASE, imageId: 'local-base' }, { tag: TAG, imageId: 'local-media', derived: 'media', recipe: recipeStamp(BASE, L2, []) } as any);
    runner.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'x' }, { tag: BASE, imageId: 'runner-base' },
      { tag: TAG, imageId: 'runner-l1', derived: 'media', recipe: recipeStamp(BASE, L1, []) }] as any;
    const moved = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2' } });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(runner.built.map((b) => b.labels['org.hatchabot.recipe'])).toEqual([recipeStamp(BASE, L2, [])]);
    expect(runner.tags.find((t) => t.tag === TAG)?.imageId).not.toBe('runner-l1');
    expect(w.store.getDerivedImage('media')).toMatchObject({ machine: null, dockerfile: L2, status: 'READY' });
  });

  it('15. a derived image with no record exports no recipe without its lines: it says why', async () => {
    const dst = await installation();
    dst.provider.tags.push({ tag: TAG, imageId: 'orphan', openclawVersion: '2026.7.1-2', derived: 'media' } as any);
    const agent = agentOn(dst, 'h1', 'kitchen');
    expect(await exportImage({ provider: dst.provider, store: dst.store } as never, agent))
      .toEqual({ tag: TAG, problem: `${TAG}'s record is gone, so its lines are not known` });
  });
});

describe('guards around the record of a runner build (HB-1572)', () => {
  it("an agent imported onto a runner travels again with its image's lines: its export there, imported here, builds them", async () => {
    const dst = await installation();
    const runner = runnerOf(dst);
    dst.provider.publishedBases.add(BASE);
    const onRunner = await importOnto(dst, runner, 'runner', await fileOf(L1), { image: 'build' });
    const again = await exportImage({ provider: runner, store: dst.store } as never, dst.store.getAgent(onRunner.id)!);
    expect(again?.recipe?.lines).toBe(L1);
    const home = await installation();
    home.provider.publishedBases.add(BASE);
    const file = (await exportAgent({ ...dst.deps, provider: runner } as never, onRunner.id)).data;
    const agent = await importOnto(home, home.provider, 'h1', file, { image: 'build' });
    expect(home.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(home.provider.built[0]!.dockerfile).toContain(L1);
  });

  it('other lines under the name are refused, one after the other and at once (S41 review, 5 and 6)', async () => {
    const dst = await installation();
    const one = runnerOf(dst, 'r1', 'Shed');
    const two = runnerOf(dst, 'r2', 'Attic');
    await importOnto(dst, one, 'r1', await fileOf(L1), { image: 'build' });
    const after = await failure(importOnto(dst, two, 'r2', renamed(await fileOf(L2), 'pantry'), { image: 'build' }));
    expect(after).toBeInstanceOf(ImageDecisionNeeded);
    expect((after as ImageDecisionNeeded).problem).toContain('kept here for a different derived image');
    expect(two.built).toEqual([]);

    const fresh = await installation();
    const a = runnerOf(fresh, 'r1', 'Shed');
    const b = runnerOf(fresh, 'r2', 'Attic');
    const both = await Promise.allSettled([
      importOnto(fresh, a, 'r1', await fileOf(L1), { image: 'build' }),
      importOnto(fresh, b, 'r2', renamed(await fileOf(L2), 'pantry'), { image: 'build' }),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rec = fresh.store.getDerivedImage('media')!;
    expect(rec.status).toBe('READY');
    expect([...a.built, ...b.built].map((x) => x.dockerfile)).toEqual([`FROM ${BASE}\nUSER root\n${rec.dockerfile}\nUSER node\n`]);
  });

  it("schema 159 to 161: a record from before reads its machine as not known; this release's writes name one and keep it, an older release's write of its lines makes it unknown again", () => {
    const older = new Database(':memory:');
    // The table as v2.210.0 has it, with a record it wrote.
    older.exec(`CREATE TABLE derived_images (name TEXT PRIMARY KEY, tag TEXT NOT NULL, base TEXT NOT NULL, dockerfile TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'BUILDING', error TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, built_at TEXT,
      base_packages TEXT NOT NULL DEFAULT '', build_id TEXT)`);
    older.prepare(`INSERT INTO derived_images (name, tag, base, dockerfile, status, created_by, created_at) VALUES ('media', ?, ?, ?, 'READY', ?, 'then')`).run(TAG, BASE, L1, OWNER);
    for (const step of SCHEMA_STEPS.filter((s) => s.n >= 159 && s.n <= 161)) older.exec(step.sql);
    const machine = () => older.prepare(`SELECT machine FROM derived_images WHERE name = 'media'`).pluck().get();
    expect(older.prepare(`SELECT machine, machine_rev FROM derived_images`).get()).toEqual({ machine: null, machine_rev: 0 });
    upsertDerivedRow(older, { name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: OWNER, machine: 'here' });
    expect(machine()).toBe('here');
    expect(finishDerivedRow(older, 'media', { base: 'hatchabot-runtime:2026.9.8', basePackages: ['jq'], machine: 'r1' })).toBe(true);
    expect(machine()).toBe('r1');
    setDerivedStatusRow(older, 'media', 'READY');
    expect(machine()).toBe('r1');
    older.prepare(`UPDATE derived_images SET dockerfile = ? WHERE name = 'media'`).run(L1);
    expect(machine()).toBeNull();
    // A database this release makes has the trigger, as one migrated from before has it.
    const fresh = new Database(':memory:');
    void new Store(fresh);
    expect(fresh.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'derived_images'`).pluck().all()).toEqual(['derived_images_machine_unknown']);
  });
});

describe('review 1 of stream S111 (HB-1572)', () => {
  const B2 = 'hatchabot-runtime:2026.9.8';

  /** This machine and a runner (h2), an agent pinned to the image, the record the runner's own build of L1 on BASE. */
  async function homeAndRunner(buildImage?: unknown) {
    const w = await makeWorld(undefined, 0, (buildImage ? { buildImage } : {}) as never);
    const runner = new MockProvider();
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Laptop', settings: {}, createdAt: 'now' });
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, TAG);
    return { w, runner, here: w.provider, id };
  }
  const moveTo = (w: World, id: string, hostId: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(w.owner), payload: { hostId } });

  it("1. a move here while a Rebuild here of the runner's record runs is decided once that build has ended, by the record it wrote: the build's image is taken, never built over with the record's recipe from before it", async () => {
    let finish!: () => void;
    let here!: MockProvider;
    const { w, runner, id, here: local } = await homeAndRunner((opts: { onOutcome?: (r: { ok: boolean }) => void }) => new Promise((resolve) => {
      finish = () => {
        here.tags.push({ tag: TAG, imageId: 'rebuilt-here', derived: 'media', recipe: recipeStamp(B2, L1, []) } as any);
        opts.onOutcome?.({ ok: true });
        resolve({ ok: true });
      };
    }));
    here = local;
    w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L1, createdBy: w.owner, machine: 'h2' });
    w.store.setDerivedImageStatus('media', 'READY');
    runner.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'x' }, { tag: BASE, imageId: 'runner-base' },
      { tag: TAG, imageId: 'runner-own', derived: 'media', recipe: recipeStamp(BASE, L1, []) }] as any;
    here.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: B2, imageId: 'local-b2' });
    here.publishedBases.add(BASE);
    expect((await moveTo(w, id, 'h2')).statusCode).toBe(200);
    try {
      const rebuild = await w.f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: as(w.owner), payload: { base: B2 } });
      expect(rebuild.statusCode, rebuild.body).toBe(202);
      await until('the Rebuild to start', () => finish);
      const back = moveTo(w, id, 'h1');
      await until('the move to wait for the Rebuild', () => imageTagTurn(here, TAG).waiting() > 0);
      finish();
      const moved = await back;
      expect(moved.statusCode, moved.body).toBe(200);
    } finally { finish?.(); }
    expect(here.built).toEqual([]);
    expect(here.tags.find((t) => t.tag === TAG)?.imageId).toBe('rebuilt-here');
    expect(w.store.getDerivedImage('media')).toMatchObject({ machine: 'here', base: B2, dockerfile: L1, status: 'READY' });
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', image: TAG });
  });

  it('2. a Rebuild here of a record built elsewhere shows as building what it builds, to every reader, and holds back the base it builds on, until it ends', async () => {
    const dst = await installation();
    runnerOf(dst);
    record(dst, { machine: 'runner', basePackages: ['jq'] });
    dst.provider.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: B2, imageId: 'local-b2' }, { tag: TAG, imageId: 'copy-here', derived: 'media' } as any);
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    let fail!: () => void;
    await register({ buildImage: () => new Promise((resolve) => { fail = () => resolve({ ok: false, error: 'E: Unable to locate package sox' }); }) });
    const headers = { 'x-hatchabot-owner': OWNER };
    const media = async () => (await f.inject({ method: 'GET', url: '/v1/images', headers })).json().images.find((i: { name: string }) => i.name === 'media');
    const runtime = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers })).json().tags as Array<{ tag: string; derived: { status: string; base: string } | null; blockers: Array<{ kind: string; name: string }> }>;
    const derivedOn = (tags: Awaited<ReturnType<typeof runtime>>, tag: string) => tags.find((t) => t.tag === tag)!.blockers.filter((b) => b.kind === 'derived').map((b) => b.name);
    try {
      const started = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers, payload: { base: B2 } });
      expect(started.statusCode, started.body).toBe(202);
      // Its answer says it builds here, which the CLI says (review 1).
      expect(started.json()).toMatchObject({ building: true, rebuildingHere: true });
      await until('the build to start', () => fail);
      // GET /v1/images is what the page (which follows a BUILDING row after a reload), the CLI's list and the management agent read.
      expect(await media()).toMatchObject({ status: 'BUILDING', base: B2, dockerfile: L1, basePackages: ['jq'], error: null });
      const during = await runtime();
      expect(during.find((t) => t.tag === TAG)!.derived).toMatchObject({ status: 'BUILDING', base: B2 });
      // Building this machine's own: not shown as a copy of Shed's while it runs (copyOf, HB-1572 review 1).
      expect(during.find((t) => t.tag === TAG)!.derived).not.toHaveProperty('copyOf');
      expect(derivedOn(during, B2)).toEqual(['media']);
      fail();
      await until('the build to end', async () => (await media()).status === 'READY');
      expect(await media()).toMatchObject({ status: 'READY', base: BASE, dockerfile: L1, machine: { name: 'Shed' }, error: 'E: Unable to locate package sox' });
      const after = await runtime();
      expect(derivedOn(after, B2)).toEqual([]);
      // Failed: this machine's image of it is Shed's copy again.
      expect(after.find((t) => t.tag === TAG)!.derived).toMatchObject({ copyOf: 'Shed' });
    } finally { fail?.(); await f.close(); }
  });

  it('3. a Rebuild here of a record whose machine is not known (every record from before the upgrade) writes it only as it succeeds', async () => {
    const dst = await installation();
    const before = record(dst, { machine: null });
    const told: string[] = [];
    const failing = imagesOf(dst, async () => ({ ok: false, error: 'apt failed' }), [], told);
    // A replace asked by another account of the household: the record's creator is told, as before.
    failing.buildDerived({ name: 'media', tag: TAG, base: B2, dockerfile: L2, createdBy: 'user-member' });
    await until('the failed build to end', () => failing.pendingBuild('media')?.status === 'FAILED');
    expect(dst.store.getDerivedImage('media')).toEqual({ ...before, error: 'apt failed' });
    await until('its creator to be told', () => told.length);
    expect(told).toEqual([OWNER]);
    const writes = spyWrites(dst.store);
    const building = imagesOf(dst, async (opts) => { opts.onOutcome?.({ ok: true }); return { ok: true }; });
    building.buildDerived({ name: 'media', tag: TAG, base: B2, dockerfile: L2, createdBy: OWNER });
    await until('the build to end', () => !building.isBuilding('media'));
    expect(dst.store.getDerivedImage('media')).toMatchObject({ machine: 'here', base: B2, dockerfile: L2, status: 'READY' });
    expect(writes).toEqual(['finishDerivedBuild']);
  });

  it("4. a build cut off by a restart: a runner's record is to be imported again; this machine's, or one whose machine is not known, Rebuilt", () => {
    const store = new Store(new Database(':memory:'));
    for (const [name, machine] of [['mine', 'here'], ['older', null], ['shed', 'r1']] as const) {
      store.upsertDerivedImage({ name, tag: `hatchabot-runtime:derived-${name}`, base: BASE, dockerfile: L1, createdBy: OWNER, machine });
    }
    expect(store.failInterruptedImageBuilds()).toBe(3);
    expect(Object.fromEntries(store.listDerivedImages().map((d) => [d.name, [d.status, d.error, d.machine]]))).toEqual({
      mine: ['FAILED', 'interrupted by a restart — press Rebuild', 'here'],
      older: ['FAILED', 'interrupted by a restart — press Rebuild', null],
      shed: ['FAILED', 'interrupted by a restart — import it again, or delete it', 'r1'],
    });
  });

  it('5. a move to a runner of an agent whose derived image has no record here never takes an image of its name there', async () => {
    const { w, runner, here, id } = await homeAndRunner();
    here.tags.push({ tag: TAG, imageId: 'local-media', derived: 'media' } as any);
    runner.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'x' }, { tag: TAG, imageId: 'leftover', derived: 'media' }] as any;
    const moved = await moveTo(w, id, 'h2');
    expect(moved.statusCode, moved.body).toBe(409);
    expect(moved.json()).toMatchObject({ code: 'pinned_image_missing' });
    expect(moved.json().error).toContain(`${TAG}'s record is gone, so its lines are not known`);
    expect(runner.built).toEqual([]);
    expect(w.store.getAgent(id)?.hostId).toBe('h1');
  });

  it('6. "Without base packages" on a record built elsewhere lets them go, and says so, only when its build succeeds', async () => {
    const dst = await installation();
    record(dst, { machine: 'runner', basePackages: ['jq'] });
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    let outcome!: (ok: boolean) => void;
    await register({ buildImage: (opts) => new Promise((resolve) => { outcome = (ok) => { if (ok) opts.onOutcome?.({ ok: true }); resolve(ok ? { ok: true } : { ok: false, error: 'apt failed' }); }; }) });
    const said = vi.spyOn(f.log, 'info');
    const dropped = () => said.mock.calls.filter((c) => c[1] === 'derived.base_packages_dropped').length;
    const headers = { 'x-hatchabot-owner': OWNER };
    const images = imagesFrom(f, headers);
    try {
      for (const ok of [false, true]) {
        outcome = undefined as never;
        const res = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers, payload: { withoutBasePackages: true } });
        expect(res.statusCode, res.body).toBe(202);
        expect(res.json()).not.toHaveProperty('droppedBasePackages');
        await until('the build to start', () => outcome);
        expect(dropped()).toBe(0);
        outcome(ok);
        await until('the build to end', async () => (await images()).status !== 'BUILDING');
        expect(dst.store.getDerivedImage('media')!.basePackages).toEqual(ok ? [] : ['jq']);
        expect(dropped()).toBe(ok ? 1 : 0);
      }
    } finally { outcome?.(false); await f.close(); }
  });

  it("7. a copy build onto a runner is not given the record's base to keep; a build of the record's own, on its machine, is", async () => {
    const L = (c: string) => `sha256:${c.repeat(64)}`;
    const B7: BuildInputs = {
      openclaw: '2026.7.1-2', engine: 'baked', packages: [], node: 'node:24-slim', channels: [], channelPlugins: '2026.7.1',
      plugins: [], pluginInstall: 'link', embedPlugin: '2026.7.1', claudeCode: '2.1.224', byHand: [], release: '2.190.0',
    };
    const inputs = formatBuildInputs(B7);
    const HOUSE = 'hatchabot-runtime:house-base';
    const src = await installation();
    src.provider.tags.push(
      { tag: BASE, imageId: 'b', openclawVersion: '2026.7.1-2', buildInputs: inputs, layers: [L('1')] },
      { tag: TAG, imageId: 'd', openclawVersion: '2026.7.1-2', buildInputs: inputs, layers: [L('1'), L('2')], derived: 'media' } as any,
    );
    src.store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
    src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
    const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    src.store.setAgentRuntimeRef('a1', runtimeRef);
    src.provider.stateStore.set(runtimeRef, Buffer.from('the-volume'));
    src.store.setAgentImage('a1', TAG);
    src.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L1, createdBy: OWNER, machine: 'here' });
    src.store.setDerivedImageStatus('media', 'READY');
    const file = (await exportAgent(src.deps as never, 'a1')).data;
    const fromLine = async (machine: string, status: 'READY' | 'FAILED') => {
      const dst = await installation();
      const runner = runnerOf(dst);
      // Two images there stand for the recipe's base: the published one, and one of the name the record's base has.
      runner.tags.push({ tag: BASE, imageId: 'rb', openclawVersion: '2026.7.1-2', buildInputs: inputs, layers: [L('a')] },
        { tag: HOUSE, imageId: 'rh', openclawVersion: '2026.7.1-2', buildInputs: inputs, layers: [L('a')] });
      dst.store.upsertDerivedImage({ name: 'media', tag: TAG, base: HOUSE, dockerfile: L1, createdBy: OWNER, machine });
      dst.store.setDerivedImageStatus('media', status, status === 'FAILED' ? 'apt failed' : null);
      await importOnto(dst, runner, 'runner', file, { image: 'build' });
      return runner.built[0]!.dockerfile.split('\n')[0];
    };
    expect(await fromLine('here', 'READY')).toBe(`FROM ${BASE}`);
    expect(await fromLine('runner', 'READY')).toBe(`FROM ${HOUSE}`);
  });
});

/** The media row of GET /v1/images. */
function imagesFrom(f: { inject: (o: object) => Promise<{ json: () => any }> }, headers: Record<string, string>) {
  return async () => (await f.inject({ method: 'GET', url: '/v1/images', headers })).json().images.find((i: { name: string }) => i.name === 'media');
}

/**
 * Design S100 stream R2, words and page (HB-1572): what an import onto a
 * runner, the image lists and the deletes say of the machine a derived
 * image's own build is on, and how a Rebuild here of a record built
 * elsewhere ended when it did not succeed.
 */
describe("the words and the page name the machine of a derived image's own build (HB-1572, stream R2)", () => {
  /** This machine and a runner (h2, Laptop), with the routes. */
  async function homeAndRunner() {
    const w = await makeWorld();
    const runner = new MockProvider();
    runner.publishedBases.add(BASE);
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Laptop', settings: {}, createdAt: 'now' });
    return { w, runner };
  }
  const upload = (w: World, file: Buffer, query: string) =>
    w.f.inject({ method: 'POST', url: `/v1/agents/import?wait=1${query}`, headers: { ...as(w.owner), 'content-type': 'application/octet-stream' }, payload: file });

  it("an import onto a runner asks of that runner: its 409 names it (`where`), and its words build it there, never \"here\"", async () => {
    const { w } = await homeAndRunner();
    const file = await fileOf(L1);
    const onRunner = await upload(w, file, '&hostId=h2');
    expect(onRunner.statusCode, onRunner.body).toBe(409);
    expect(onRunner.json()).toMatchObject({ code: 'image_decision', image: TAG, where: 'Laptop', mayBuild: true, has: 'none' });
    expect(onRunner.json().error).toBe(`This agent is pinned to the image ${TAG}, which Laptop does not have. Build it on Laptop from the recipe in the file, or run it on the default image.`);
    // Onto this machine, as before, and said so.
    const here = await upload(w, file, '');
    expect(here.statusCode, here.body).toBe(409);
    expect(here.json()).toMatchObject({ code: 'image_decision', where: 'this machine', mayBuild: true });
    expect(here.json().error).toBe(`This agent is pinned to the image ${TAG}, which this machine does not have. Build it here from the recipe in the file, or run it on the default image.`);
  });

  it("an import onto a runner says the runner's images, and its turn, where they said this machine's", async () => {
    // Another image of the name on the runner, not the record's lines.
    const other = await installation();
    const shed = runnerOf(other);
    shed.tags.push({ tag: TAG, imageId: 'shed-media', derived: 'media', recipe: recipeStamp(BASE, L1, []) } as any);
    record(other, { machine: 'here', lines: L1 });
    const asked = await failure(importOnto(other, shed, 'runner', await fileOf(L2)));
    expect(asked).toBeInstanceOf(ImageDecisionNeeded);
    expect((asked as ImageDecisionNeeded).problem).toBe(`a different image on Shed already has the name ${TAG}`);
    expect((asked as ImageDecisionNeeded).message).toBe(`This agent is pinned to the image ${TAG}, and Shed already has an image of that name. It can't be built on Shed (a different image on Shed already has the name ${TAG}), so it can only run on the default image.`);

    // The runner's images could not be read.
    const unread = await installation();
    const asleep = runnerOf(unread);
    asleep.listImageTags = async () => { throw new Error('the runner did not answer'); };
    record(unread, { machine: 'here', lines: L1 });
    const told = await failure(importOnto(unread, asleep, 'runner', await fileOf(L1)));
    expect(told).toBeInstanceOf(ImageDecisionNeeded);
    expect((told as ImageDecisionNeeded).problem).toBe("Shed's images could not be read just now — try again");
    expect((told as ImageDecisionNeeded).message).not.toMatch(/this machine|\bhere\b/);

    // The runner's turn of the tag taken: busy there, not on this machine.
    const busy = await installation();
    const taken = runnerOf(busy);
    let free!: () => void;
    const holding = imageTagTurn(taken, TAG).run(() => new Promise<void>((resolve) => { free = resolve; }));
    try {
      await until('the runner\'s turn to be taken', () => free);
      const refused = await failure(importOnto(busy, taken, 'runner', await fileOf(L1), { image: 'build' }));
      expect(refused).toBeInstanceOf(TransferError);
      expect((refused as Error).message).toBe(`The image ${TAG} is busy on Shed. Wait for it to finish, then import again.`);
    } finally { free?.(); await holding; }
  });

  it("GET /v1/images names the machine of each one's own build, for the page: here, a runner, one removed, or not known and whether it is on this machine", async () => {
    const dst = await installation();
    runnerOf(dst);
    for (const [name, machine] of [['mine', 'here'], ['shed', 'runner'], ['gone', 'r-gone'], ['older', null], ['away', null]] as const) {
      dst.store.upsertDerivedImage({ name, tag: `hatchabot-runtime:derived-${name}`, base: BASE, dockerfile: L1, createdBy: OWNER, machine });
      dst.store.setDerivedImageStatus(name, 'READY');
    }
    dst.provider.tags.push({ tag: 'hatchabot-runtime:derived-older', imageId: 'older-here', derived: 'older' } as any);
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    let fail!: () => void;
    await register({ buildImage: () => new Promise((resolve) => { fail = () => resolve({ ok: false, error: 'apt failed' }); }) });
    const headers = { 'x-hatchabot-owner': OWNER };
    const listed = async () => Object.fromEntries((await f.inject({ method: 'GET', url: '/v1/images', headers })).json().images
      .map((i: { name: string; machine: unknown; rebuildingHere?: boolean }) => [i.name, [i.machine, i.rebuildingHere ?? false]]));
    try {
      expect(await listed()).toEqual({
        mine: [{ here: true }, false],
        shed: [{ name: 'Shed' }, false],
        gone: [{ removed: true }, false],
        older: [{ unknown: true, onThisMachine: true }, false],
        away: [{ unknown: true, onThisMachine: false }, false],
      });
      // A Rebuild here of the runner's: building here, still the runner's until it succeeds.
      expect((await f.inject({ method: 'POST', url: '/v1/images/shed/rebuild', headers, payload: {} })).statusCode).toBe(202);
      await until('the build to start', () => fail);
      expect((await listed()).shed).toEqual([{ name: 'Shed' }, true]);
    } finally { fail?.(); await f.close(); }
  });

  it("Runtime images lists this machine's image of a runner's derived image as a copy, held back only by this machine's agents, and deletes it as a tag; this machine's own, and one not known, are deleted from Derived images as before", async () => {
    const dst = await installation();
    runnerOf(dst);
    record(dst, { machine: 'runner' });
    dst.provider.tags.push({ tag: TAG, imageId: 'copy-here', derived: 'media' } as any);
    agentOn(dst, 'runner', 'shed-agent');
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    await register({});
    const headers = { 'x-hatchabot-owner': OWNER };
    const row = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers })).json().tags.find((t: { tag: string }) => t.tag === TAG);
    const del = () => f.inject({ method: 'DELETE', url: `/v1/runtime/images/${encodeURIComponent(TAG)}`, headers });
    try {
      const copy = await row();
      // A copy, with the record's status and base kept for a page or a CLI from before, which read them (review 1).
      expect(copy.derived).toEqual({ name: 'media', status: 'READY', base: BASE, copyOf: 'Shed', summary: L1 });
      expect([copy.pinned, copy.blockers]).toEqual([[], []]);
      // An agent here on it holds it back.
      agentOn(dst, 'h1', 'home-agent');
      const held = await del();
      expect(held.statusCode, held.body).toBe(409);
      expect(held.json().error).toContain('home-agent (pinned)');
      expect(held.json().error).not.toContain('shed-agent');
      dst.store.setAgentImage('home-agent', null);
      const gone = await del();
      expect(gone.statusCode, gone.body).toBe(200);
      expect(dst.provider.tags.some((t) => t.tag === TAG)).toBe(false);
      // The record, and the runner's agent on it, as they were.
      expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: 'runner' });
      // Its record made this machine's while the Delete read Docker: refused in the tag's turn, as this machine's own is.
      dst.provider.tags.push({ tag: TAG, imageId: 'copy-here', derived: 'media' } as any);
      const read = dst.provider.imagesInUse.bind(dst.provider);
      dst.provider.imagesInUse = async () => {
        dst.provider.imagesInUse = read;
        expect(dst.store.finishDerivedBuild('media', { base: BASE, basePackages: [], machine: 'here' })).toBe(true);
        return read();
      };
      const raced = await del();
      expect(raced.statusCode, raced.body).toBe(409);
      expect(raced.json().error).toBe('"media" is a derived image: delete it under Settings → Advanced → Derived images, which also forgets its Dockerfile.');
      expect(dst.provider.tags.some((t) => t.tag === TAG)).toBe(true);
      dst.provider.tags = dst.provider.tags.filter((t) => t.tag !== TAG);
      // This machine's own, and one whose machine is not known: Derived images, as before.
      for (const machine of ['here', null]) {
        record(dst, { machine });
        dst.provider.tags.push({ tag: TAG, imageId: 'own-here', derived: 'media' } as any);
        expect((await row()).derived).toMatchObject({ name: 'media', status: 'READY', base: BASE });
        const refused = await del();
        expect(refused.statusCode, refused.body).toBe(400);
        expect(refused.json().error).toContain('delete it under Settings → Advanced → Derived images');
        dst.provider.tags = dst.provider.tags.filter((t) => t.tag !== TAG);
      }
    } finally { await f.close(); }
  });

  it("this machine's copy is held back by an agent of the runner moving here, from its image step through its move, and the move ends here (HB-1572 review 1)", async () => {
    const { w, runner } = await homeAndRunner();
    const here = w.providers.get('mock') as MockProvider;
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, TAG);
    w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L1, createdBy: w.owner, machine: 'h2' });
    w.store.setDerivedImageStatus('media', 'READY');
    runner.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'x' }, { tag: BASE, imageId: 'runner-base' },
      { tag: TAG, imageId: 'runner-own', derived: 'media', recipe: recipeStamp(BASE, L1, []) }] as any;
    // This machine's copy, stamped as the record: a move here takes it.
    here.tags.push({ tag: BASE, imageId: 'local-base' }, { tag: TAG, imageId: 'copy-here', derived: 'media', recipe: recipeStamp(BASE, L1, []) } as any);
    const move = (hostId: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(w.owner), payload: { hostId } });
    expect((await move('h2')).statusCode).toBe(200);
    const row = async () => (await w.f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as(w.owner) })).json().tags.find((t: { tag: string }) => t.tag === TAG);
    expect(await row()).toMatchObject({ derived: { copyOf: 'Laptop' }, pinned: [], blockers: [] });

    // The move back here, held in its export, which can take minutes: its pin holds the copy back.
    const exportOn = runner.exportStateToFile.bind(runner);
    let letGo!: () => void;
    runner.exportStateToFile = async (...args: Parameters<MockProvider['exportStateToFile']>) => {
      await new Promise<void>((resolve) => { letGo = resolve; });
      return exportOn(...args);
    };
    const back = move('h1');
    try {
      await until('the move to reach its export', () => letGo);
      expect(w.store.getAgent(id)?.hostId).toBe('h2');
      const during = await row();
      expect(during.pinned.map((a: { name: string }) => a.name)).toEqual(['Kitchen']);
      expect(during.blockers).toEqual([expect.objectContaining({ kind: 'pin', name: 'Kitchen', label: 'pinned, moving here from Laptop' })]);
      const refused = await w.f.inject({ method: 'DELETE', url: `/v1/runtime/images/${encodeURIComponent(TAG)}`, headers: as(w.owner) });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error).toContain('Kitchen (pinned, moving here from Laptop)');
      expect(here.tags.some((t) => t.tag === TAG)).toBe(true);
    } finally { letGo?.(); }
    const moved = await back;
    expect(moved.statusCode, moved.body).toBe(200);
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', image: TAG });
  });

  it("the move's marks before its operation is written hold the copy back too: its image step, and the move's own while it asks the machines", async () => {
    const dst = await installation();
    runnerOf(dst);
    record(dst, { machine: 'runner' });
    const agent = agentOn(dst, 'runner', 'shed-agent');
    const images = imagesOf(dst, undefined);
    const localHost = dst.store.getHost('h1');
    const held = () => images.imageBlockers(TAG, OWNER, localHost, null, false, { copy: true }).map((b) => `${b.name} (${b.label})`);
    expect(held()).toEqual([]);
    for (const purpose of ['move-image', 'move-host'] as const) {
      const release = markBusy(agent.id, purpose);
      try { expect(held(), purpose).toEqual(['shed-agent (pinned, moving here from Shed)']); } finally { release(); }
    }
    // Held for anything else (a rebuild on the runner), it runs the runner's own.
    const release = markBusy(agent.id, 'rebuild');
    try { expect(held()).toEqual([]); } finally { release(); }
  });

  it("GET /v1/images reads this machine's tags once for records whose machine is not known, keeps them until a build here ends, and never waits on a Docker that hangs (review 1)", async () => {
    const dst = await installation();
    record(dst, { machine: null });
    dst.provider.tags.push({ tag: TAG, imageId: 'media-here', derived: 'media' } as any);
    const reads = vi.spyOn(dst.provider, 'listImageTags');
    const images = imagesOf(dst, async (opts) => { opts.onOutcome?.({ ok: true }); return { ok: true }; });
    const media = async (s = images) => (await s.listDerived()).find((i) => i.name === 'media')!.machine;
    expect(await media()).toEqual({ unknown: true, onThisMachine: true });
    expect(await media()).toEqual({ unknown: true, onThisMachine: true });
    expect(reads).toHaveBeenCalledTimes(1);
    // A build here ends (another record's): read again, once.
    dst.store.upsertDerivedImage({ name: 'other', tag: 'hatchabot-runtime:derived-other', base: BASE, dockerfile: L1, createdBy: OWNER, machine: 'here' });
    images.buildDerived({ name: 'other', tag: 'hatchabot-runtime:derived-other', base: BASE, dockerfile: L1, createdBy: OWNER });
    await until('the build to end', () => !images.isBuilding('other'));
    dst.provider.tags = dst.provider.tags.filter((t) => t.tag !== TAG);
    expect(await media()).toEqual({ unknown: true, onThisMachine: false });
    expect(reads).toHaveBeenCalledTimes(2);
    // Docker hangs: the list is given at LOCAL_TAGS_WAIT_MS, without the words it could not read.
    const hung = imagesOf(dst, undefined);
    dst.provider.listImageTags = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let given = false;
      const listing = media(hung).finally(() => { given = true; });
      await vi.advanceTimersByTimeAsync(LOCAL_TAGS_WAIT_MS - 1);
      expect(given).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await listing).toEqual({ unknown: true });
    } finally { vi.useRealTimers(); }
  });

  it("Delete of a runner's record says its image stays there, and how to free it; one not known and not on this machine says it may; this machine's own says nothing more", async () => {
    const dst = await installation();
    const shed = runnerOf(dst);
    // The runner's own image of it, which no Delete here touches.
    shed.tags.push({ tag: TAG, imageId: 'shed-media', derived: 'media' } as any);
    const removedThere = vi.spyOn(shed, 'removeImageTag');
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    await register({ removeImage: async () => ({ ok: true }) });
    const headers = { 'x-hatchabot-owner': OWNER };
    try {
      const said: Record<string, unknown> = {};
      for (const [machine, key] of [['runner', 'runner'], [null, 'unknown'], ['here', 'here']] as const) {
        record(dst, { machine });
        const res = await f.inject({ method: 'DELETE', url: '/v1/images/media', headers });
        expect(res.statusCode, res.body).toBe(200);
        said[key] = res.json();
        expect(dst.store.getDerivedImage('media')).toBeUndefined();
      }
      expect(said).toEqual({
        runner: { deleted: true, note: `Its image stays on Shed: docker rmi ${TAG} there frees the space, once no container there uses it.` },
        unknown: { deleted: true, note: `It was not on this machine: if a runner built it, its image stays there, and docker rmi ${TAG} there frees the space.` },
        here: { deleted: true },
      });
      expect(removedThere).not.toHaveBeenCalled();
      expect(shed.tags.some((t) => t.tag === TAG)).toBe(true);
    } finally { await f.close(); }
  });

  it("a Rebuild here of a runner's record that fails after the record's own build has written it since leaves that build's record as it wrote it", async () => {
    const dst = await installation();
    const before = record(dst, { machine: 'runner' });
    let fail!: () => void;
    const images = imagesOf(dst, () => new Promise((resolve) => { fail = () => resolve({ ok: false, error: 'E: Unable to locate package sox' }); }));
    images.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: OWNER });
    await until('the build to start', () => fail);
    expect(dst.store.getDerivedImage('media')!.error).toBe(INTERRUPTED_REBUILD);
    // Its own build, on the runner, ends meanwhile (an import there of its lines): the record is that build's.
    await until('the clock to pass the record\'s build time', () => new Date().toISOString() !== before.builtAt);
    expect(dst.store.finishDerivedBuild('media', { base: BASE, basePackages: [], machine: 'runner' })).toBe(true);
    const rebuilt = dst.store.getDerivedImage('media')!;
    expect(rebuilt).toMatchObject({ status: 'READY', error: null, machine: 'runner' });
    fail();
    await until('the Rebuild here to end', () => !images.isBuilding('media'));
    // Not "its last Rebuild here did not finish" over a record its own build wrote since; its build no longer speaks for it.
    expect(images.pendingBuild('media')).toBeUndefined();
    expect(dst.store.getDerivedImage('media')).toEqual(rebuilt);
  });

  it('a Rebuild here of a record built elsewhere that fails says so in the lists, and one a restart cuts off says that, after the restart too; one that succeeds clears it', async () => {
    // A record from before the upgrade (no machine named), as every record of an install that upgraded is.
    const dst = await installation();
    record(dst, { machine: null });
    const media = async (images: ReturnType<typeof imagesOf>) => (await images.listDerived()).find((i) => i.name === 'media');
    const failing = imagesOf(dst, async () => ({ ok: false, error: 'E: Unable to locate package sox' }));
    failing.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: OWNER });
    await until('the failed build to end', () => failing.pendingBuild('media')?.status === 'FAILED');
    // Its lines and status as they were (its lines still travel), and why the Rebuild did not finish.
    expect(await media(failing)).toMatchObject({ status: 'READY', dockerfile: L1, error: 'E: Unable to locate package sox' });
    // Read by a service that never saw the build (the next start's): the same.
    expect(await media(imagesOf(dst, undefined))).toMatchObject({ status: 'READY', dockerfile: L1, error: 'E: Unable to locate package sox' });
    // One that succeeds clears it, and makes the record this machine's.
    const building = imagesOf(dst, async (opts) => { opts.onOutcome?.({ ok: true }); return { ok: true }; });
    building.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: L2, createdBy: OWNER });
    await until('the build to end', () => !building.isBuilding('media'));
    expect(await media(building)).toMatchObject({ status: 'READY', dockerfile: L2, error: null, machine: { here: true } });

    // Cut off by a restart: the page and the log say so after it.
    let started = false;
    const w = await makeWorld(undefined, 0, { buildImage: (opts: { signal?: AbortSignal }) => new Promise((resolve) => {
      started = true;
      opts.signal?.addEventListener('abort', () => resolve({ ok: false, error: 'stopped' }));
    }) } as never);
    w.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: L1, createdBy: w.owner });
    w.store.setDerivedImageStatus('media', 'READY');
    const shown = async (v: World) => (await v.f.inject({ method: 'GET', url: '/v1/images', headers: as(v.owner) })).json().images[0];
    const asked = await w.f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: as(w.owner), payload: { base: 'hatchabot-runtime:2026.9.8' } });
    expect(asked.statusCode, asked.body).toBe(202);
    const build: string = asked.json().build;
    await until('the build to start', () => started);
    expect(await shown(w)).toMatchObject({ status: 'BUILDING', error: null, base: 'hatchabot-runtime:2026.9.8' });
    const after = await restartWorld(w);
    try {
      expect(await shown(after)).toMatchObject({ status: 'READY', error: INTERRUPTED_REBUILD, base: BASE, dockerfile: L1, machine: { unknown: true } });
      expect((await after.f.inject({ method: 'GET', url: '/v1/images/media/log', headers: as(after.owner) })).json()).toMatchObject({ status: 'READY', error: INTERRUPTED_REBUILD });
      // Followed by its build id (as the CLI follows it): over, the record as it was, and why.
      expect((await after.f.inject({ method: 'GET', url: `/v1/images/media/log?build=${build}&after=0`, headers: as(after.owner) })).json())
        .toMatchObject({ status: 'READY', error: INTERRUPTED_REBUILD, done: true });
    } finally { await after.routes?.stop(); await after.f.close(); }
  });
});
