import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { gzipSync, gunzipSync } from 'node:zlib';
import { exportAgent, ImageDecisionNeeded, importAgent, TransferError } from '../src/orchestrator/transfer/transfer.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { chainId, formatBuildInputs, type BuildInputs } from '../src/orchestrator/machines/buildInputs.js';
import { buildRecipeInTurn, imageTagTurn, derivedByTag, ensureImageOn, recipeProblem } from '../src/orchestrator/machines/imageRecipe.js';
import { createRuntimeImages } from '../src/orchestrator/machines/runtimeImages.js';
import { testWorld } from './helpers/testWorld.js';
import { turnWatch } from './helpers/lockTurns.js';
import { until } from './helpers/until.js';
import { recipeStamp, removeBuildLogs } from '../src/orchestrator/machines/derivedImage.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { moveCopyFolder } from '../src/store/folderMark.js';

/**
 * A downloaded copy carries its pinned image as a RECIPE. The file is
 * untrusted: nothing is built without the machine owner's say-so, and a
 * recipe that could only have been crafted (a FROM of its own, a foreign
 * image name, shell in a package name) can never be built at all.
 */

vi.mock('../src/orchestrator/machines/derivedImage.js', async load => ({
  ...await load<typeof import('../src/orchestrator/machines/derivedImage.js')>(),
  removeBuildLogs: vi.fn(async () => {}),
}));

function isolatedBuildLogs() {
  const dir = mkdtempSync(join(tmpdir(), 'hatchabot-import-images-'));
  vi.stubEnv('HATCHABOT_DB', join(dir, 'store.sqlite'));
  vi.mocked(removeBuildLogs).mockClear();
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;
const BASE = 'hatchabot-runtime:2026.7.1-2';
const MEDIA_LINES = 'RUN apt-get update && apt-get install -y ffmpeg';

async function installation(owner = 'o') {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: owner, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'sk-test');
  const deps = { store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {} };
  return { store, secrets, provider, deps };
}

/** A web-only agent pinned to `image`, downloaded as a .hatchabot file. */
async function exported(image: string, setup: (src: Awaited<ReturnType<typeof installation>>) => void) {
  const src = await installation();
  src.store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
  const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
  src.store.setAgentRuntimeRef('a1', runtimeRef);
  src.store.setAgentState('a1', 'RUNNING');
  src.provider.stateStore.set(runtimeRef, Buffer.from('the-volume'));
  src.store.setAgentImage('a1', image);
  setup(src);
  return (await exportAgent(src.deps as never, 'a1')).data;
}

const derivedFile = () =>
  exported('hatchabot-runtime:derived-media', (src) => {
    src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: MEDIA_LINES, createdBy: 'o' });
    src.store.setDerivedImageStatus('media', 'READY');
  });

/**
 * The runner's record of the file's image: its own build is the runner's,
 * so the runner's image of the name is the record's (HB-1572). With none, a
 * runner's image of a derived name is a leftover, never pinned by its name.
 */
function runnerRecord(store: Store) {
  store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: MEDIA_LINES, createdBy: 'o', machine: 'runner' });
  store.setDerivedImageStatus('media', 'READY');
}

/** Rewrite the file's image section, as a hostile sender could. */
function tamper(data: Buffer, fn: (image: any) => void): Buffer {
  const m = JSON.parse(gunzipSync(data).toString('utf8'));
  fn(m.image);
  return gzipSync(Buffer.from(JSON.stringify(m)));
}

async function decision(p: Promise<unknown>): Promise<ImageDecisionNeeded> {
  const e = await p.then(() => undefined, (err) => err);
  expect(e).toBeInstanceOf(ImageDecisionNeeded);
  return e as ImageDecisionNeeded;
}

describe('a pinned image in a downloaded copy', () => {
  it('the file carries the recipe: base, packages, a derived image\'s lines', async () => {
    const d = JSON.parse(gunzipSync(await derivedFile()).toString('utf8'));
    expect(d.image).toEqual({ tag: 'hatchabot-runtime:derived-media', recipe: { base: BASE, packages: [], lines: 'RUN apt-get update && apt-get install -y ffmpeg', channels: [] } });

    const pkgs = JSON.parse(gunzipSync(await exported(`${BASE}-plus-traceroute`, (src) => {
      src.provider.tags.push({ tag: `${BASE}-plus-traceroute`, imageId: 'x', openclawVersion: '2026.7.1-2', extraPackages: ['traceroute'], channels: ['slack'] } as never);
    })).toString('utf8'));
    expect(pkgs.image.recipe).toEqual({ base: BASE, packages: ['traceroute'], channels: ['slack'] });
  });

  it('an image the source cannot describe still exports, saying why', async () => {
    const d = JSON.parse(gunzipSync(await exported(`${BASE}-plus-mystery`, () => {})).toString('utf8'));
    expect(d.image.tag).toBe(`${BASE}-plus-mystery`);
    expect(d.image.recipe).toBeUndefined();
    expect(d.image.problem).toMatch(/not on this machine/);
  });

  it('no decision yet: stops before creating anything, with the recipe to show', async () => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    const e = await decision(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(e.mayBuild).toBe(true);
    expect(e.problem).toBeUndefined();
    expect(e.recipe?.lines).toContain('ffmpeg');
    expect(dst.store.listAgents('me')).toEqual([]);
    expect(dst.provider.built).toEqual([]);
  });

  it.each(['ready', 'failed', 'threw'])('suppresses a late %s notice after the named build loses its row', async outcome => {
    const dst = await installation('me');
    const notices: string[] = [];
    let finish!: () => void;
    const images = createRuntimeImages({ ...dst.deps, providerFor: () => dst.provider, defaultBase: BASE, dataDir: ':unused:',
      log: { info() {}, error() {} }, notify: async (_owner, body) => { notices.push(body); },
      buildImage: opts => new Promise((resolve, reject) => {
        opts.onOutcome!({ ok: true });
        finish = () => outcome === 'threw' ? reject(new Error('late error')) : resolve({ ok: outcome === 'ready', error: 'late outcome' });
      }),
    });
    const tag = 'hatchabot-runtime:derived-media';
    const id = images.buildDerived({ name: 'media', tag, base: BASE, dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'me' });
    // The build starts in its tag's turn (imageTagTurn), a tick after buildDerived returns.
    await until('the build to say it is ready', () => dst.store.getDerivedImage('media')?.status === 'READY');
    expect(dst.store.getDerivedImage('media')).toMatchObject({ buildId: id, status: 'READY' });
    // A late completion may only notify for the build id it still owns.
    dst.store.setDerivedImageStatus('media', 'BUILDING');
    dst.store.setDerivedImageStatus('media', 'READY');
    finish();
    await until('old build to finish its log grace', () => !images.isBuilding('media'));
    expect(dst.store.getDerivedImage('media')?.status).toBe('READY');
    expect(notices).toEqual([]);
  });

  it('finishes Delete before an import claims the row and keeps it through the build (HB-1942)', async () => {
    const logDir = isolatedBuildLogs();
    const owner = 'user-owner';
    const dst = await installation(owner);
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider });
    const file = await derivedFile();
    const tag = 'hatchabot-runtime:derived-media';
    const url = '/v1/images/media';
    const headers = { 'x-hatchabot-owner': owner };
    dst.provider.publishedBases.add(BASE);
    let finishDelete!: () => void;
    const removing = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finishDelete = () => resolve({ ok: true }); }));
    await register({ removeImage: removing });
    dst.store.upsertDerivedImage({ name: 'media', tag, base: BASE, dockerfile: MEDIA_LINES, createdBy: owner });
    dst.store.setDerivedImageStatus('media', 'FAILED');
    const deleting = f.inject({ method: 'DELETE', url, headers }).then(response => response);
    await until('Delete to reach Docker', () => removing.mock.calls.length);
    let releaseBuild!: () => void;
    const held = new Promise<void>(resolve => { releaseBuild = resolve; });
    const build = dst.provider.buildImage.bind(dst.provider);
    const building = vi.spyOn(dst.provider, 'buildImage').mockImplementationOnce(async (...args) => { await held; return build(...args); });
    let importing: ReturnType<typeof importAgent> | undefined;
    let competing: ReturnType<typeof buildRecipeInTurn> | undefined;
    try {
      const rebuild = await f.inject({ method: 'POST', url: url + '/rebuild', headers, payload: {} });
      expect(rebuild.statusCode).toBe(409);
      expect(rebuild.json()).not.toHaveProperty('build');
      const replace = await f.inject({ method: 'POST', url: '/v1/images', headers, payload: { name: 'media', dockerfile: 'RUN true', replace: true } });
      expect(replace.statusCode).toBe(409);
      const onOperation = vi.fn();
      await expect(importAgent(dst.deps as never, file, { ownerId: owner, afterStart() {}, onOperation, mayBuild: true, image: 'build' }))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(onOperation).not.toHaveBeenCalled();
      expect(dst.store.getDerivedImage('media')?.status).toBe('FAILED');
      finishDelete();
      expect((await deleting).statusCode).toBe(200);
      expect(removeBuildLogs).toHaveBeenCalledWith('media', logDir);
      importing = importAgent(dst.deps as never, file, { ownerId: owner, afterStart() {}, mayBuild: true, image: 'build' });
      await until('import to reach Docker', () => building.mock.calls.length);
      expect(dst.store.getDerivedImage('media')?.status).toBe('BUILDING');
      const watch = turnWatch();
      const atEntry = vi.fn();
      competing = imageTagTurn(dst.provider, tag).run(async () => {
        atEntry(dst.store.getDerivedImage('media')?.status);
        return buildRecipeInTurn(dst.provider, { tag, base: BASE, packages: [], channels: [], lines: MEDIA_LINES }, {});
      });
      await watch.waitsOrEnds('competing recipe to queue behind the import', competing);
      expect(atEntry).not.toHaveBeenCalled();
      expect((await f.inject({ method: 'DELETE', url, headers })).statusCode).toBe(409);
      releaseBuild();
      expect((await importing).image).toBe(tag);
      expect(await competing).toMatchObject({ ok: true });
      expect(atEntry).toHaveBeenCalledWith('READY');
      expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', tag });
    } finally {
      finishDelete();
      releaseBuild();
      await Promise.allSettled([deleting, importing, competing]);
      await f.close();
    }
  });

  it('keeps the recipe available for retry if deleting its logs fails (HB-1942)', async () => {
    isolatedBuildLogs();
    const owner = 'user-owner', tag = 'hatchabot-runtime:derived-media';
    const dst = await installation(owner);
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider });
    await register({ removeImage: vi.fn(async () => ({ ok: true })) });
    dst.store.upsertDerivedImage({ name: 'media', tag, base: BASE, dockerfile: MEDIA_LINES, createdBy: owner });
    dst.store.setDerivedImageStatus('media', 'FAILED');
    let fail!: () => void;
    vi.mocked(removeBuildLogs).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new Error('cannot unlink the build log'));
    }));
    const req = { url: '/v1/images/media', headers: { 'x-hatchabot-owner': owner } };
    const deleting = f.inject({ ...req, method: 'DELETE' }).then(res => res);
    try {
      await until('Delete to reach the build log', () => fail);
      expect((await f.inject({ ...req, method: 'POST', url: req.url + '/rebuild', payload: {} })).statusCode).toBe(409);
      fail();
      expect((await deleting).statusCode).toBe(500);
      expect(dst.store.getDerivedImage('media')?.tag).toBe(tag);
      expect((await f.inject({ ...req, method: 'DELETE' })).statusCode).toBe(200);
      expect(dst.store.getDerivedImage('media')).toBeUndefined();
    } finally { fail?.(); await deleting; await f.close(); }
  });

  // Present on the runner, the import pins it: it waits for the Delete here
  // and is pinned after it, as one sent after the Delete is (HB-1962). Absent,
  // it builds it there: refused before its row, as an import that builds is.
  it.each([false, true])('a runner import while local Delete owns the shared recipe: one that builds is refused, one that pins waits for it (tag present: %s, HB-1942, HB-1962)', async present => {
    const logDir = isolatedBuildLogs();
    const owner = 'user-owner';
    const dst = await installation(owner);
    const { f, register, providers } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    const runner = new MockProvider();
    runner.publishedBases.add(BASE);
    if (present) runner.tags.push({ tag: 'hatchabot-runtime:derived-media', imageId: 'on-runner' });
    providers.set('mock-runner', runner);
    dst.store.insertHost({ id: 'runner', ownerId: owner, kind: 'cloud', provider: 'mock-runner', name: 'Runner', settings: {}, createdAt: 'now' });
    const file = await derivedFile();
    let finishDelete!: () => void;
    const removing = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finishDelete = () => resolve({ ok: true }); }));
    await register({ removeImage: removing });
    dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: MEDIA_LINES, createdBy: owner });
    dst.store.setDerivedImageStatus('media', 'READY');
    const deleting = f.inject({ method: 'DELETE', url: '/v1/images/media', headers: { 'x-hatchabot-owner': owner } }).then(response => response);
    await until('Delete to reach Docker', () => removing.mock.calls.length);
    try {
      const watch = turnWatch();
      const importing = f.inject({ method: 'POST', url: '/v1/agents/import?wait=1&hostId=runner&image=build',
        headers: { 'x-hatchabot-owner': owner, 'content-type': 'application/octet-stream' }, payload: file }).then(response => response);
      if (present) await watch.waitsOrEnds('the pin to wait for the Delete', importing);
      else {
        const remote = await importing;
        expect(remote.statusCode, remote.body).toBe(409);
        expect(remote.json().error).toContain('busy on this machine');
      }
      expect(runner.built).toEqual([]);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
      expect(dst.store.getDerivedImage('media')?.status).toBe('READY');
      finishDelete();
      expect((await deleting).statusCode).toBe(200);
      if (present) {
        // Its turn come, the runner's image of the name has no record left:
        // a leftover, never pinned by its name (HB-1572). Asked, not deadlocked.
        const remote = await importing;
        expect(remote.statusCode, remote.body).toBe(409);
        expect(remote.json()).toMatchObject({ code: 'image_decision', problem: 'an image on Runner already has the name hatchabot-runtime:derived-media, and nothing here says it is this one' });
        expect(dst.store.listAllActiveAgents()).toEqual([]);
        expect(runner.built).toEqual([]);
        expect(dst.store.getDerivedImage('media')).toBeUndefined();
      }
    } finally {
      finishDelete();
      await deleting;
      await f.close();
      expect(removeBuildLogs).toHaveBeenCalledWith('media', logDir);
    }
  });

  it('holds both image turns through the runner’s final reuse check and pin write (HB-1942)', async () => {
    const dst = await installation();
    const runner = new MockProvider();
    const tag = 'hatchabot-runtime:derived-media';
    dst.store.insertHost({ id: 'runner', ownerId: 'o', kind: 'cloud', provider: 'mock-runner', name: 'Runner', settings: {}, createdAt: 'now' });
    runner.tags.push({ tag, imageId: 'on-runner' });
    // The runner's image is its record's own build: pinned as that (HB-1572).
    runnerRecord(dst.store);
    const reserved = () => imageTagTurn(dst.provider, tag).busy() && imageTagTurn(runner, tag).busy();
    const list = runner.listImageTags.bind(runner);
    const checks: boolean[] = [];
    vi.spyOn(runner, 'listImageTags').mockImplementation(() => {
      checks.push(reserved());
      return list();
    });
    const pin = dst.store.setAgentImage.bind(dst.store);
    vi.spyOn(dst.store, 'setAgentImage').mockImplementation((...args) => {
      expect(checks).toContain(true);
      expect(reserved()).toBe(true);
      return pin(...args);
    });
    const agent = await importAgent({ ...dst.deps, provider: runner } as never, await derivedFile(), {
      ownerId: 'o', hostId: 'runner', localImageProvider: () => dst.provider, mayBuild: true, afterStart() {},
    });
    expect(dst.store.getAgent(agent.id)?.image).toBe(tag);
  });

  it('imports onto a second host row backed by the local provider (HB-1942)', async () => {
    const owner = 'user-owner';
    const dst = await installation(owner);
    dst.provider.publishedBases.add(BASE);
    dst.store.insertHost({ id: 'shared', ownerId: owner, kind: 'cloud', provider: 'mock', name: 'Shared', settings: {}, createdAt: 'now' });
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    await register();
    try {
      const result = await f.inject({ method: 'POST', url: '/v1/agents/import?wait=1&hostId=shared&image=build',
        headers: { 'x-hatchabot-owner': owner, 'content-type': 'application/octet-stream' }, payload: await derivedFile() });
      expect(result.statusCode, result.body).toBe(201);
      expect(dst.store.listAllActiveAgents()).toContainEqual(expect.objectContaining({ hostId: 'shared', image: 'hatchabot-runtime:derived-media' }));
      expect(dst.store.getDerivedImage('media')?.status).toBe('READY');
    } finally { await f.close(); }
  });

  it('the owner says build: built here, pinned, and listed among this machine\'s images', async () => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(agent.state).toBe('RUNNING');
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.pulled).toEqual([BASE]);
    expect(dst.provider.built[0]!.dockerfile).toBe(`FROM ${BASE}\nUSER root\nRUN apt-get update && apt-get install -y ffmpeg\nUSER node\n`);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', createdBy: 'me' });
  });

  it("a fleet whose repository is on a registry with a port keeps the derived image's record too, and its later builds (HB-1357 review)", async () => {
    const REPO = 'registry.example:5000/hatchabot-runtime';
    const dst = await installation('me');
    dst.provider.image = `${REPO}:latest`;
    dst.provider.publishedBases.add(`${REPO}:2026.7.1-2`);
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe(`${REPO}:derived-media`);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', tag: `${REPO}:derived-media`, base: `${REPO}:2026.7.1-2` });
    expect(dst.provider.built[0]!.labels['org.hatchabot.derived']).toBe('media');
  });

  it('someone who does not own the machine cannot build, even asking to', async () => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    const e = await decision(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: false, image: 'build' }));
    expect(e.mayBuild).toBe(false);
    expect(dst.provider.built).toEqual([]);
  });

  it('drop: the default image, nothing built', async () => {
    const dst = await installation('me');
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', image: 'drop' });
    expect(dst.store.getAgent(agent.id)?.image).toBeUndefined();
    expect(dst.provider.built).toEqual([]);
  });

  it('the same image already here: used as it is, no question asked', async () => {
    const dst = await installation('me');
    dst.provider.tags.push({ tag: 'hatchabot-runtime:derived-media', imageId: 'local' });
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.built).toEqual([]);
  });

  it('the same image here, imported by someone who is not the machine\'s owner: asked, never pinned (night review)', async () => {
    const dst = await installation('me');
    dst.provider.tags.push({ tag: 'hatchabot-runtime:derived-media', imageId: 'local' });
    await expect(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: false })).rejects.toThrow(/machine's owner/);
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: false, image: 'drop' });
    expect(dst.store.getAgent(agent.id)?.image ?? null).toBeNull();
  });

  it("the question says what is here: no image of that name, this machine's own, or another of that name (HB-1515)", async () => {
    const TAG = 'hatchabot-runtime:derived-media';
    const absent = await installation('me');
    absent.provider.publishedBases.add(BASE);
    expect((await decision(importAgent(absent.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).message)
      .toBe(`This agent is pinned to the image ${TAG}, which this machine does not have. Build it here from the recipe in the file, or run it on the default image.`);
    // This machine's own image of it, imported by someone who is not its owner. Was: "which this machine does not have".
    const own = await installation('me');
    own.provider.tags.push({ tag: TAG, imageId: 'local' });
    expect((await decision(importAgent(own.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: false }))).message)
      .toBe(`This agent is pinned to the image ${TAG}, which this machine has. It can't be pinned to it here (only this machine's owner can pin an agent to a particular image), so it can only run on the default image.`);
    // Another image of that name: a record here of other lines.
    const other = await installation('me');
    other.provider.tags.push({ tag: TAG, imageId: 'local' });
    other.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN false', createdBy: 'me' });
    other.store.setDerivedImageStatus('media', 'READY');
    expect((await decision(importAgent(other.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).message)
      .toBe(`This agent is pinned to the image ${TAG}, and this machine already has an image of that name. It can't be built here (a different image here already has the name ${TAG}), so it can only run on the default image.`);
    // That record and no image of that name: the record has the name (HB-1515 review). Was: "which this machine does not have. It can't be built here (a different image here already has the name …)".
    const kept = await installation('me');
    kept.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN false', createdBy: 'me' });
    kept.store.setDerivedImageStatus('media', 'FAILED');
    expect((await decision(importAgent(kept.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).message)
      .toBe(`This agent is pinned to the image ${TAG}, which this machine does not have. It can't be built here (the name ${TAG} is kept here for a different derived image, in Settings → Advanced → Runtime images), so it can only run on the default image.`);
  });

  it.each([
    ['its own FROM', (i: any) => { i.recipe.lines = 'FROM evil/image\nRUN true'; }, /own FROM/],
    ['a network flag split over a continued line', (i: any) => { i.recipe.lines = 'RUN --network\\\n=host curl http://127.0.0.1:11434/'; }, /--network/],
    ['a mount flag split over a continued line', (i: any) => { i.recipe.lines = 'RUN --mount \\\n=type=bind,source=/,target=/h cat /h/x'; }, /--mount/],
    ['a package name that removes', (i: any) => { i.tag = `${BASE}-plus-x`; i.recipe.lines = undefined; i.recipe.packages = ['curl-']; }, /package list/],
    ['a derived name the machine would not accept', (i: any) => { i.tag = 'hatchabot-runtime:derived-Foo.Bar'; }, /derived-image name/],
    ['a build-time mount', (i: any) => { i.recipe.lines = 'RUN --mount=type=bind,source=/,target=/h cat /h/etc/shadow'; }, /--mount/],
    ['a USER of its own', (i: any) => { i.recipe.lines = 'USER root'; }, /USER is managed/],
    ['a COPY of another image\'s files', (i: any) => { i.recipe.lines = 'COPY --from=registry.example/fixture-secrets:1 /app/.env /tmp/x'; }, /^COPY --from is not allowed in a derived image/],
    ['an ADD of a URL', (i: any) => { i.recipe.lines = 'ADD http://127.0.0.1:11434/api/tags /tmp/x'; }, /^ADD of a URL is not allowed in a derived image/],
    ['an ADD of a git address', (i: any) => { i.recipe.lines = 'ADD --keep-git-dir=true git@git.example:team/repo.git /opt/repo'; }, /^ADD of a URL is not allowed in a derived image/],
    ['a registry and port in its name', (i: any) => { i.tag = 'registry.example:5000/runtime:derived-media'; }, /not a runtime image name/],
    ['a name in capitals', (i: any) => { i.tag = 'Example-Runtime:derived-media'; }, /not a runtime image name/],
    ['a base from another fleet than its own name', (i: any) => { i.tag = 'example-runtime:derived-media'; i.recipe.base = 'other-runtime:2026.7.1-2'; }, /Base must be/],
    ['a foreign base', (i: any) => { i.recipe.base = 'ubuntu:24.04'; }, /Base must be/],
    ['a derived base', (i: any) => { i.recipe.base = 'hatchabot-runtime:derived-other'; }, /another derived image/],
    ['shell in a package name', (i: any) => { i.tag = `${BASE}-plus-x`; i.recipe.lines = undefined; i.recipe.packages = ['curl;rm', 'x']; }, /package list/],
    ['lines on a non-derived image', (i: any) => { i.tag = `${BASE}-plus-x`; }, /only a derived image/],
  ])('a crafted recipe with %s can never be built', async (_what, edit, why) => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    const file = tamper(await derivedFile(), edit);
    const e = await decision(importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }));
    expect(e.problem).toMatch(why);
    expect(dst.provider.built).toEqual([]);
    expect(dst.store.listAgents('me')).toEqual([]);
  });

  it("a copy from a fleet whose images have another name is built and pinned under this fleet's (HB-1183)", async () => {
    const theirs = await exported('example-runtime:derived-media', (src) => {
      src.provider.image = 'example-runtime:latest';
      src.store.upsertDerivedImage({ name: 'media', tag: 'example-runtime:derived-media', base: 'example-runtime:2026.7.1-2', dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    expect(JSON.parse(gunzipSync(theirs).toString('utf8')).image).toMatchObject({ tag: 'example-runtime:derived-media', recipe: { base: 'example-runtime:2026.7.1-2' } });
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    const asked = await decision(importAgent(dst.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(asked.image).toBe('hatchabot-runtime:derived-media');
    expect(asked.recipe).toMatchObject({ tag: 'hatchabot-runtime:derived-media', base: BASE });
    expect(asked.problem).toBeUndefined();
    const agent = await importAgent(dst.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.pulled).toEqual([BASE]);
    expect(dst.provider.built[0]).toMatchObject({ tag: 'hatchabot-runtime-check:derived-media', dockerfile: expect.stringMatching(new RegExp(`^FROM ${BASE}\n`)) });
    expect(dst.provider.tagged).toEqual([['built-hatchabot-runtime-check:derived-media', 'hatchabot-runtime:derived-media']]);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', tag: 'hatchabot-runtime:derived-media', base: BASE });

    // The other way round: a fleet named example-runtime reads ours in its names.
    const there = await installation('me');
    there.provider.image = 'example-runtime:latest';
    there.provider.publishedBases.add('example-runtime:2026.7.1-2');
    const moved = await importAgent(there.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(there.store.getAgent(moved.id)?.image).toBe('example-runtime:derived-media');
    expect(there.provider.pulled).toEqual(['example-runtime:2026.7.1-2']);

    // A plain version pin is the image of that name here: pinned, nothing built.
    const plain = await installation('me');
    plain.provider.tags.push({ tag: BASE, imageId: 'local' });
    const pinned = await importAgent(plain.deps as never, tamper(await derivedFile(), (i) => { i.tag = 'example-runtime:2026.7.1-2'; i.recipe = { base: 'example-runtime:2026.7.1-2', packages: [], channels: [] }; }), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(plain.store.getAgent(pinned.id)?.image).toBe(BASE);
    expect(plain.provider.built).toEqual([]);
    // One whose recipe lays something on it is not that image by its name: asked (HB-1183 review).
    for (const laid of [{ packages: ['jq'] }, { lines: 'RUN true' }]) {
      const other = await installation('me');
      other.provider.tags.push({ tag: BASE, imageId: 'local' });
      const file = tamper(await derivedFile(), (i) => { i.tag = 'example-runtime:2026.7.1-2'; i.recipe = { base: 'example-runtime:2026.7.1-2', packages: [], channels: [], ...laid }; });
      const e = await decision(importAgent(other.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
      expect(e.problem, JSON.stringify(laid)).toBe(`an image here already has the name ${BASE}, and nothing here says it is this one`);
    }

    // A name outside this fleet's repository is never pinned, even one this
    // mock lists (docker lists this fleet's repository alone): renamed, asked.
    const outside = await installation('me');
    outside.provider.tags.push({ tag: 'example-runtime:derived-media', imageId: 'local' });
    const renamed = await decision(importAgent(outside.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(renamed.image).toBe('hatchabot-runtime:derived-media');
    expect(outside.store.listAgents('me')).toEqual([]);
  });

  it('a different image here under the same name is not replaced', async () => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: 'RUN apt-get install -y imagemagick', createdBy: 'me' });
    dst.store.setDerivedImageStatus('media', 'FAILED', 'earlier failure');
    const e = await decision(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }));
    // Its record, no image of that name: the record has the name (HB-1515 review).
    expect(e.problem).toBe('the name hatchabot-runtime:derived-media is kept here for a different derived image, in Settings → Advanced → Runtime images');
    expect(dst.store.getDerivedImage('media')?.dockerfile).toContain('imagemagick');
  });

  it('a fleet whose default is pinned by digest names an import in its repository, never "<name>@sha256" (review of HB-1182)', async () => {
    const dst = await installation('me');
    dst.provider.image = `hatchabot-runtime@sha256:${'ab'.repeat(32)}`;
    dst.provider.publishedBases.add(BASE);
    const asked = await decision(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(asked.image).toBe('hatchabot-runtime:derived-media');
    expect(asked.recipe).toMatchObject({ tag: 'hatchabot-runtime:derived-media', base: BASE });
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.pulled).toEqual([BASE]);
    expect(dst.provider.tagged).toEqual([['built-hatchabot-runtime-check:derived-media', 'hatchabot-runtime:derived-media']]);
  });

  it("an image here of a file's image's name is pinned only when it is that image, renamed or not (HB-1183 review)", async () => {
    const theirs = await exported('example-runtime:derived-media', (src) => {
      src.provider.image = 'example-runtime:latest';
      src.store.upsertDerivedImage({ name: 'media', tag: 'example-runtime:derived-media', base: 'example-runtime:2026.7.1-2', dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    const machine = async (lines: string) => {
      const dst = await installation('me');
      dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: lines, createdBy: 'me' });
      dst.store.setDerivedImageStatus('media', 'READY');
      dst.provider.tags.push({ tag: BASE, imageId: 'base' }, { tag: 'hatchabot-runtime:derived-media', imageId: 'mine' });
      return dst;
    };
    // Renamed into a name here whose image has other lines (imagemagick, not ffmpeg): someone else's, never pinned.
    const other = await machine('RUN apt-get update && apt-get install -y imagemagick');
    const e = await decision(importAgent(other.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(e.image).toBe('hatchabot-runtime:derived-media');
    expect(e.problem).toBe('a different image here already has the name hatchabot-runtime:derived-media');
    // A file in this fleet's own names is held to the same check.
    const ours = await decision(importAgent(other.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(ours.problem).toBe('a different image here already has the name hatchabot-runtime:derived-media');
    expect(other.store.listAgents('me')).toEqual([]);
    expect(other.provider.built).toEqual([]);
    // The same lines on the same base: that image, pinned as it is.
    const same = await machine('RUN apt-get update && apt-get install -y ffmpeg');
    const agent = await importAgent(same.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(same.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(same.provider.built).toEqual([]);
  });

  it("a renamed name is pinned only when something here says the image of that name is the file's, recipe or none (HB-1183 review)", async () => {
    const theirs = await exported('example-runtime:derived-media', (src) => {
      src.provider.image = 'example-runtime:latest';
      src.store.upsertDerivedImage({ name: 'media', tag: 'example-runtime:derived-media', base: 'example-runtime:2026.7.1-2', dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    const NOTHING_SAYS = 'an image here already has the name hatchabot-runtime:derived-media, and nothing here says it is this one';
    const withMine = async () => {
      const dst = await installation('me');
      dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: 'RUN apt-get update && apt-get install -y imagemagick', createdBy: 'me' });
      dst.store.setDerivedImageStatus('media', 'READY');
      dst.provider.tags.push({ tag: BASE, imageId: 'base' }, { tag: 'hatchabot-runtime:derived-media', imageId: 'mine' });
      return dst;
    };
    const noRecipe = (file: Buffer) => tamper(file, (i) => { delete i.recipe; i.problem = 'its recipe was changed and has not built'; });
    // A file with no recipe (one its source could not make), onto someone else's image of that name: asked.
    const other = await withMine();
    expect((await decision(importAgent(other.deps as never, noRecipe(theirs), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).problem).toBe(NOTHING_SAYS);
    // A derived name with no record here, whatever its recipe lays on: asked.
    for (const lines of ['', 'RUN true']) {
      const leftover = await installation('me');
      leftover.provider.tags.push({ tag: 'hatchabot-runtime:derived-media', imageId: 'leftover' });
      const file = tamper(theirs, (i) => { i.recipe.lines = lines; i.recipe.packages = []; });
      expect((await decision(importAgent(leftover.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).problem, lines).toBe(NOTHING_SAYS);
    }
    expect(other.store.listAgents('me')).toEqual([]);
    // In this fleet's own names, a file with no recipe is pinned by name, as before.
    const own = await withMine();
    const kept = await importAgent(own.deps as never, noRecipe(await derivedFile()), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(own.store.getAgent(kept.id)?.image).toBe('hatchabot-runtime:derived-media');
  });

  it("this machine's own record of the file's lines, its last build failed: offered, and rebuilt, never pinned to the build before it (HB-1183 review)", async () => {
    const mine = async (status: 'FAILED' | 'BUILDING' | 'READY') => {
      const dst = await installation('me');
      // Changed to the file's lines (ffmpeg): until a build of them is READY, the tag names the build before it.
      dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'me' });
      dst.store.setDerivedImageStatus('media', status, status === 'FAILED' ? 'apt failed' : null);
      dst.provider.tags.push({ tag: BASE, imageId: 'base' }, { tag: 'hatchabot-runtime:derived-media', imageId: 'before' });
      return dst;
    };
    const file = await derivedFile();
    for (const status of ['FAILED', 'BUILDING'] as const) {
      const asked = await mine(status);
      const e = await decision(importAgent(asked.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
      expect([e.problem, e.recipe?.tag, e.mayBuild], status).toEqual([undefined, 'hatchabot-runtime:derived-media', true]);
      expect(asked.store.listAgents('me')).toEqual([]);
    }
    const failed = await mine('FAILED');
    const rebuilt = await importAgent(failed.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(failed.store.getAgent(rebuilt.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(failed.provider.built.length).toBe(1);
    expect(failed.store.getDerivedImage('media')?.status).toBe('READY');
    // Its last build is the image: pinned, nothing built.
    const ready = await mine('READY');
    const kept = await importAgent(ready.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(ready.store.getAgent(kept.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(ready.provider.built).toEqual([]);
  });

  it('a renamed pin from before the label is pinned by its name only as a version or latest, and never onto a derived image (HB-1183 review)', async () => {
    const pin = async (tag: string, here: { derived?: string } = {}) => {
      const dst = await installation('me');
      dst.provider.tags.push({ tag: `hatchabot-runtime:${tag}`, imageId: 'local', ...here });
      const file = tamper(await derivedFile(), (i) => { i.tag = `example-runtime:${tag}`; i.recipe = { base: `example-runtime:${tag}`, packages: [], channels: [] }; });
      const r = await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }).then((a) => dst.store.getAgent(a.id)?.image, (e: unknown) => (e instanceof ImageDecisionNeeded ? `asked: ${e.problem}` : e));
      return r;
    };
    const asked = (tag: string) => `asked: an image here already has the name hatchabot-runtime:${tag}, and nothing here says it is this one`;
    expect(await pin('latest')).toBe('hatchabot-runtime:latest');
    expect(await pin('2026.9.8')).toBe('hatchabot-runtime:2026.9.8');
    // Another name is someone's own image here, whatever it is.
    expect(await pin('mytool')).toBe(asked('mytool'));
    // A derived image under a version's name is not that version.
    expect(await pin('2026.9.8', { derived: 'media' })).toBe(asked('2026.9.8'));
  });

  it("a member's import of another fleet's :latest runs on this machine's default, unpinned, with no question; the owner is still asked (HB-1332)", async () => {
    const latestFile = async () => tamper(await derivedFile(), (i) => { i.tag = 'example-runtime:latest'; i.recipe = { base: 'example-runtime:2026.7.1-2', packages: [], channels: [] }; });
    const machine = async (has: boolean) => {
      const dst = await installation('me');
      // This machine's default is pinned to a version; its :latest, when there, is another image.
      dst.provider.image = 'hatchabot-runtime:2026.9.8';
      dst.provider.tags = [{ tag: 'hatchabot-runtime:2026.9.8', imageId: 'default' }, ...(has ? [{ tag: 'hatchabot-runtime:latest', imageId: 'older' }] : [])];
      dst.provider.publishedBases.add(BASE);
      return dst;
    };
    for (const has of [true, false]) {
      // Asked before: "only this machine's owner can pin…" with its :latest here, else told only the owner can build it.
      const member = await machine(has);
      const agent = await importAgent(member.deps as never, await latestFile(), { afterStart: () => {}, ownerId: 'me' });
      expect(member.store.getAgent(agent.id)?.image ?? null, `:latest here: ${has}`).toBeNull();
      expect(member.provider.built).toEqual([]);
    }
    // The owner is asked as before: a build with none here, the image of that name with one (pinned by it, HB-1183 review).
    const owner = await machine(false);
    expect((await decision(importAgent(owner.deps as never, await latestFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).image).toBe('hatchabot-runtime:latest');
    const ownerHas = await machine(true);
    const pinned = await importAgent(ownerHas.deps as never, await latestFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(ownerHas.store.getAgent(pinned.id)?.image).toBe('hatchabot-runtime:latest');
    // A member's import of this fleet's own :latest, not renamed, is asked as before.
    const own = await machine(true);
    const ours = tamper(await derivedFile(), (i) => { i.tag = 'hatchabot-runtime:latest'; i.recipe = { base: BASE, packages: [], channels: [] }; });
    expect((await decision(importAgent(own.deps as never, ours, { afterStart: () => {}, ownerId: 'me' }))).mayBuild).toBe(false);
  });

  it("the test machine's default image is the one its provider names, as a real machine's is (HB-1557)", async () => {
    // Asked for no tag, the made-up machine read hatchabot-runtime:latest whatever its default was,
    // so a test of a fleet pinned to another image read the wrong one.
    const p = new MockProvider();
    p.image = 'hatchabot-runtime:2026.9.8';
    p.tags = [{ tag: 'hatchabot-runtime:2026.9.8', imageId: 'pinned', openclawVersion: '2026.9.8' }, { tag: 'hatchabot-runtime:latest', imageId: 'older', openclawVersion: '2026.9.6' }];
    expect(await p.currentImageInfo()).toMatchObject({ imageId: 'pinned', openclawVersion: '2026.9.8' });
    expect(await p.currentImageInfo('hatchabot-runtime:latest')).toMatchObject({ imageId: 'older', openclawVersion: '2026.9.6' });
  });

  it("a file from before the label, of this machine's base and lines but other packages, is asked about, its base here or gone (HB-1513)", async () => {
    // By the base's name alone, a file with curl was pinned to this machine's image built with jq.
    const LINES = 'RUN apt-get update && apt-get install -y ffmpeg';
    const fileWith = async (packages: string[]) => tamper(await derivedFile(), (i) => { i.recipe.packages = packages; });
    const machine = async (o: { base: boolean; stamp?: string | null }) => {
      const dst = await installation('me');
      dst.provider.tags = [
        ...(o.base ? [{ tag: BASE, imageId: 'base' }] : []),
        { tag: 'hatchabot-runtime:derived-media', imageId: 'ours', derived: 'media', extraPackages: ['jq'], ...(o.stamp === null ? {} : { recipe: o.stamp ?? recipeStamp(BASE, LINES, ['jq']) }) },
      ];
      dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, basePackages: ['jq'], dockerfile: LINES, createdBy: 'me' });
      dst.store.setDerivedImageStatus('media', 'READY');
      return dst;
    };
    for (const base of [true, false]) {
      const dst = await machine({ base });
      const e = await decision(importAgent(dst.deps as never, await fileWith(['curl']), { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
      expect(e.problem, `base here: ${base}`).toBe('a different image here already has the name hatchabot-runtime:derived-media');
      expect(dst.provider.built).toEqual([]);
      // The same packages: this machine's image, as before.
      const same = await machine({ base });
      const agent = await importAgent(same.deps as never, await fileWith(['jq']), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
      expect(same.store.getAgent(agent.id)?.image, `base here: ${base}`).toBe('hatchabot-runtime:derived-media');
      expect(same.provider.built).toEqual([]);
    }
    // Its base gone: an image from before the stamp is taken by name, as before; one stamped from other lines is not.
    const unstamped = await machine({ base: false, stamp: null });
    const agent = await importAgent(unstamped.deps as never, await fileWith(['jq']), { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(unstamped.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    const other = await machine({ base: false, stamp: recipeStamp(BASE, 'RUN false', ['jq']) });
    expect((await decision(importAgent(other.deps as never, await fileWith(['jq']), { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).problem).toBe('a different image here already has the name hatchabot-runtime:derived-media');
  });

  it('a failed build rolls the whole import back', async () => {
    const dst = await installation('me');
    dst.provider.publishedBases.add(BASE);
    dst.provider.buildFails = true;
    await expect(importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow(TransferError);
    expect(dst.store.listAgents('me').filter((a) => a.state !== 'DELETED')).toEqual([]);
    expect(dst.store.getDerivedImage('media')).toBeUndefined(); // no record for an image that never existed
    // Nothing left holding the slug: importing again (on the default) works.
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart: () => {}, ownerId: 'me', image: 'drop' });
    expect(agent.slug).toBe('kitchen');
  });
});

describe("an imported image's base, found by what it was built from (HB-0986)", () => {
  const L = (c: string) => `sha256:${c.repeat(64)}`;
  const B7: BuildInputs = {
    openclaw: '2026.7.1-2', engine: 'baked', packages: [], node: 'node:24-slim', channels: [], channelPlugins: '2026.7.1',
    plugins: [], pluginInstall: 'link', embedPlugin: '2026.7.1', claudeCode: '2.1.224', byHand: [], release: '2.190.0',
  };
  const label = (o: Partial<BuildInputs> = {}) => formatBuildInputs({ ...B7, ...o });
  /** 7,988 characters of the owner's own lines: twelve short of their cap. */
  const LINES = 'RUN echo step\n'.repeat(570) + 'RUN true';
  const JQ_BASE = `${BASE}-plus-jq`;
  /** A derived image of LINES on a base built with jq, as its labels say. */
  const jqFile = () => exported('hatchabot-runtime:derived-media', (src) => {
    src.provider.tags.push(
      { tag: JQ_BASE, imageId: 'b', openclawVersion: '2026.7.1-2', buildInputs: label({ packages: ['jq'] }), extraPackages: ['jq'], layers: [L('1'), L('2')] },
      { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.7.1-2', buildInputs: label({ packages: ['jq'] }), extraPackages: ['jq'], layers: [L('1'), L('2'), L('3')], derived: 'media' },
    );
    src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: JQ_BASE, dockerfile: LINES, createdBy: 'o' });
    src.store.setDerivedImageStatus('media', 'READY');
  });
  /** A machine whose default image is that OpenClaw without jq, on another CPU (other layers). */
  const plainMachine = async () => {
    const dst = await installation('me');
    dst.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'mock-image', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('a')] }];
    return dst;
  };

  it("lays the base's jq on apart from the owner's lines, which keep their whole cap, and the image travels on again", async () => {
    expect(LINES.length).toBe(7988);
    const file = await jqFile();
    expect(JSON.parse(gunzipSync(file).toString('utf8')).image.recipe).toMatchObject({ base: JQ_BASE, packages: ['jq'], lines: LINES, inputs: label({ packages: ['jq'] }), layers: expect.stringMatching(/^sha256:/) });
    const dst = await plainMachine();
    const agent = await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.pulled).toEqual([]);
    expect(dst.provider.built.map((b) => b.dockerfile)).toEqual([`FROM hatchabot-runtime:latest\nUSER root\nRUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*\n${LINES}\nUSER node\n`]);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: 'hatchabot-runtime:latest', basePackages: ['jq'], dockerfile: LINES });

    // From there, to a third machine: the same lines, still under their cap.
    const again = (await exportAgent(dst.deps as never, agent.id)).data;
    expect(JSON.parse(gunzipSync(again).toString('utf8')).image.recipe).toMatchObject({ packages: ['jq'], lines: LINES, inputs: label({ packages: ['jq'] }) });
    const third = await plainMachine();
    const moved = await importAgent(third.deps as never, again, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(third.store.getAgent(moved.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(third.store.getDerivedImage('media')).toMatchObject({ status: 'READY', basePackages: ['jq'], dockerfile: LINES });
  });

  it('a file says how its base runs: an image here that runs otherwise is not built on, and a file from before it is, as before (HB-1330)', async () => {
    // Ids as runConfigId makes them: this release's version, then a digest.
    const RUNS = `v1:${L('5')}`, ROOT = `v1:${L('6')}`;
    const file = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags.push(
        { tag: JQ_BASE, imageId: 'b', openclawVersion: '2026.7.1-2', buildInputs: label({ packages: ['jq'] }), extraPackages: ['jq'], layers: [L('1'), L('2')], config: RUNS },
        // Its own lines may change how it runs: the file says its base's.
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.7.1-2', buildInputs: label({ packages: ['jq'] }), extraPackages: ['jq'], layers: [L('1'), L('2'), L('3')], derived: 'media', config: `v1:${L('8')}` },
      );
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: JQ_BASE, dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    expect(JSON.parse(gunzipSync(file).toString('utf8')).image.recipe).toMatchObject({ layers: chainId([L('1'), L('2')]), config: RUNS });
    const machine = async (config: string) => { const dst = await plainMachine(); dst.provider.tags[0]!.config = config; return dst; };
    const builtOn = (dst: Awaited<ReturnType<typeof plainMachine>>) => dst.provider.built.map((b) => b.dockerfile.split('\n')[0]);
    const same = await machine(RUNS);
    await importAgent(same.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(builtOn(same)).toEqual(['FROM hatchabot-runtime:latest']);
    // Its :latest, built FROM that OpenClaw with only a USER root (its label and all), runs otherwise.
    const root = await machine(ROOT);
    const refused = await importAgent(root.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }).then(() => 'imported', (e: Error) => e.message);
    expect(refused).toContain(`no image on this machine runs as hatchabot-runtime:derived-media's base ${JQ_BASE} does: hatchabot-runtime:latest here is built the same way and runs otherwise (its user, entrypoint, command, environment, volumes, working folder or the rest of how it runs), so one of them was built by hand. Build that base the same way on this machine, or run it on this machine's default image`);
    expect(root.provider.built).toEqual([]);
    // A file from before it, or from an older Hatchabot, says nothing of it: built on its :latest, as before.
    const older = tamper(file, (i) => { delete i.recipe.config; });
    const before = await machine(ROOT);
    await importAgent(before.deps as never, older, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(builtOn(before)).toEqual(['FROM hatchabot-runtime:latest']);
    // A later release's id (another version) is not compared here: built on its :latest, as a file without one is.
    const later = tamper(file, (i) => { i.recipe.config = `v2:${L('7')}`; });
    const v2 = await machine(ROOT);
    await importAgent(v2.deps as never, later, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(builtOn(v2)).toEqual(['FROM hatchabot-runtime:latest']);
    // A file whose run settings are not an id is refused, as its layers are; one of this release's form without its version too.
    for (const bad of [tamper(file, (i) => { i.recipe.config = 'USER root'; }), tamper(file, (i) => { i.recipe.config = L('5'); })]) {
      const got = await importAgent((await machine(RUNS)).deps as never, bad, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }).then(() => 'imported', (e: Error) => e.message);
      expect(got).toContain('how its base runs is not valid');
    }
  });

  it("after a Rebuild here the image still travels: its record's base packages are among what its base was built from (HB-0986 review)", async () => {
    const dst = await plainMachine();
    const agent = await importAgent(dst.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    // As a Rebuild here leaves it: the base's labels and its own, and no packages label.
    const rebuilt = dst.provider.tags.find((x) => x.tag === 'hatchabot-runtime:derived-media')!;
    rebuilt.buildInputs = label();
    delete rebuilt.extraPackages;
    const again = (await exportAgent(dst.deps as never, agent.id)).data;
    expect(JSON.parse(gunzipSync(again).toString('utf8')).image.recipe).toMatchObject({ packages: ['jq'], inputs: label({ packages: ['jq'] }) });
    // A third machine whose only image is that OpenClaw with jq: it stands for the base.
    const third = await installation('me');
    third.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'jq', openclawVersion: '2026.7.1-2', buildInputs: label({ packages: ['jq'] }), extraPackages: ['jq'], layers: [L('5')] }];
    const moved = await importAgent(third.deps as never, again, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(third.store.getAgent(moved.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(third.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:latest']);
  });

  it("the cap is on the owner's lines alone", async () => {
    const long = tamper(await jqFile(), (i) => { i.recipe.lines = `${LINES}\nRUN echo too long`; });
    const dst = await plainMachine();
    await expect(importAgent(dst.deps as never, long, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' })).rejects.toThrow(/malformed .*\(image\.recipe\.lines\)/);
    expect(recipeProblem({ tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', packages: ['jq'], channels: [], lines: `${LINES}\nRUN echo too long` })).toBe('its Dockerfile lines are too long');
    expect(dst.provider.built).toEqual([]);
  });

  it("an image of the same name here is the same one when it builds the same, whatever its base is called", async () => {
    const dst = await plainMachine();
    dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', basePackages: ['jq'], dockerfile: LINES, createdBy: 'me' });
    dst.store.setDerivedImageStatus('media', 'READY');
    const agent = await importAgent(dst.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: 'hatchabot-runtime:latest', basePackages: ['jq'] });
    // On a base built another way (another OpenClaw), it is someone else's image.
    const other = await plainMachine();
    other.provider.tags[0]!.buildInputs = label({ openclaw: '2026.7.1-1' });
    other.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', basePackages: ['jq'], dockerfile: LINES, createdBy: 'me' });
    other.store.setDerivedImageStatus('media', 'READY');
    const e = await decision(importAgent(other.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }));
    expect(e.problem).toMatch(/is kept here for a different derived image/);
    expect(other.provider.built).toEqual([]);
  });

  it("a base image here of a file's image's name is pinned only when it is built the same, with the same packages (HB-1183 review)", async () => {
    const file = tamper(await jqFile(), (i) => { i.tag = 'example-runtime:2026.7.1-2-plus-jq'; i.recipe = { base: 'example-runtime:2026.7.1-2', packages: ['jq'], channels: [], inputs: label({ packages: ['jq'] }) }; });
    const machine = async (packages: string[]) => {
      const dst = await plainMachine();
      dst.provider.tags.push({ tag: JQ_BASE, imageId: 'here', openclawVersion: '2026.7.1-2', buildInputs: label({ packages }), extraPackages: packages, layers: [L('a'), L('b')] });
      return dst;
    };
    const other = await machine(['curl']);
    const e = await decision(importAgent(other.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
    expect(e.problem).toBe(`a different image here already has the name ${JQ_BASE}`);
    // Built the same way but without the jq: it stands for the base, and is still not that image.
    const fewer = await machine([]);
    expect((await decision(importAgent(fewer.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }))).problem).toBe(`a different image here already has the name ${JQ_BASE}`);
    const same = await machine(['jq']);
    const agent = await importAgent(same.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(same.store.getAgent(agent.id)?.image).toBe(JQ_BASE);
    expect(same.provider.built).toEqual([]);
  });

  it("this machine's own image of the file's lines is the file's image though the base it was built on is gone here (HB-1331)", async () => {
    const file = await jqFile();
    const OLD = 'hatchabot-runtime:2026.7.1-2-plus-jq-old';
    /** This machine's record of the same lines, built on OLD (deleted since), and the image that build made, its base's labels its own. */
    const machine = async (o: { lines?: string; stamp?: string; openclaw?: string; layers?: string[] } = {}) => {
      const dst = await plainMachine();
      dst.provider.tags.push({
        tag: 'hatchabot-runtime:derived-media', imageId: 'ours', openclawVersion: '2026.7.1-2', derived: 'media',
        buildInputs: label({ packages: ['jq'], ...(o.openclaw ? { openclaw: o.openclaw } : {}) }), extraPackages: ['jq'], layers: o.layers ?? [L('x'), L('y')],
        recipe: o.stamp ?? recipeStamp(OLD, LINES, ['jq']),
      });
      dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: OLD, dockerfile: o.lines ?? LINES, createdBy: 'me' });
      dst.store.setDerivedImageStatus('media', 'READY');
      return dst;
    };
    const ours = await machine();
    const agent = await importAgent(ours.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true });
    expect(ours.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(ours.provider.built).toEqual([]);
    expect(ours.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: OLD });
    // Still asked: the image is not this record's build (another stamp), the record's lines are not the file's, or the base it was built on ran another OpenClaw.
    for (const o of [{ stamp: recipeStamp(OLD, 'RUN false', ['jq']) }, { lines: 'RUN false' }, { openclaw: '2026.7.1-1' }]) {
      const dst = await machine(o);
      const e = await decision(importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true }));
      expect(e.problem, JSON.stringify(o)).toBe('a different image here already has the name hatchabot-runtime:derived-media');
      expect(dst.provider.built).toEqual([]);
    }
    // A file is not trusted: layers it names (the image's first, its whole chain, or its base and one layer more)
    // never stand for build inputs that disagree with the image's (review of HB-1331).
    const ABC = [L('a'), L('b'), L('c')];
    for (const layers of [[L('a')], ABC, [L('a'), L('b')]]) {
      for (const inputs of [label({ packages: ['jq'], openclaw: '2026.7.1-1' }), label({ packages: ['jq'], engine: 'none' })]) {
        const crafted = tamper(file, (i) => { i.recipe.inputs = inputs; i.recipe.layers = chainId(layers); });
        const dst = await machine({ layers: ABC });
        const got = await importAgent(dst.deps as never, crafted, { afterStart: () => {}, ownerId: 'me', mayBuild: true }).then((a) => dst.store.getAgent(a.id)?.image, (err) => err);
        expect(got, `${layers.length} ${inputs}`).toBeInstanceOf(ImageDecisionNeeded);
        expect((got as ImageDecisionNeeded).problem).toBe('a different image here already has the name hatchabot-runtime:derived-media');
        expect(dst.provider.built).toEqual([]);
      }
    }
    // With no inputs, its layers decide, the whole chain: a part of it is still asked about.
    for (const [layers, pinned] of [[[L('a')], false], [[L('a'), L('b')], false], [ABC, true]] as const) {
      const bare = tamper(file, (i) => { delete i.recipe.inputs; i.recipe.layers = chainId([...layers]); });
      const dst = await machine({ layers: ABC });
      const got = await importAgent(dst.deps as never, bare, { afterStart: () => {}, ownerId: 'me', mayBuild: true }).then((a) => dst.store.getAgent(a.id)?.image, (err) => err);
      if (pinned) expect(got).toBe('hatchabot-runtime:derived-media');
      else expect((got as ImageDecisionNeeded).problem, String(layers.length)).toBe('a different image here already has the name hatchabot-runtime:derived-media');
      expect(dst.provider.built).toEqual([]);
    }
  });

  it("an import keeps the base a record here is built on while it stands, though another image here is the file's very base (HB-0986 review)", async () => {
    const dst = await installation('me');
    dst.provider.tags = [
      { tag: 'hatchabot-runtime:latest', imageId: 'rel', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('1')] },
      { tag: BASE, imageId: 'loc', openclawVersion: '2026.7.1-2', buildInputs: label({ release: '2.189.0' }), layers: [L('2')] },
    ];
    dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: 'RUN true', createdBy: 'me' });
    dst.store.setDerivedImageStatus('media', 'FAILED', 'an earlier failure');
    const file = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags = [
        { tag: BASE, imageId: 'rel', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('1')] },
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('1'), L('3')], derived: 'media' },
      ];
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: BASE, dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual([`FROM ${BASE}`]);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: BASE });
  });

  it("what a base was built from names no image: a file from another fleet's names finds the same base (HB-1183)", async () => {
    const theirs = tamper(await jqFile(), (i) => { i.tag = 'example-runtime:derived-media'; i.recipe.base = 'example-runtime:2026.7.1-2-plus-jq'; });
    const dst = await plainMachine();
    const agent = await importAgent(dst.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:latest']);
    expect(dst.store.getDerivedImage('media')).toMatchObject({ status: 'READY', base: 'hatchabot-runtime:latest', basePackages: ['jq'] });
  });

  it("an image an import builds is stamped with the base its record here names, as a Rebuild here stamps it (HB-1516)", async () => {
    const theirs = tamper(await jqFile(), (i) => { i.tag = 'example-runtime:derived-media'; i.recipe.base = 'example-runtime:2026.7.1-2-plus-jq'; });
    const dst = await plainMachine();
    await importAgent(dst.deps as never, theirs, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    const rec = dst.store.getDerivedImage('media')!;
    expect(rec).toMatchObject({ base: 'hatchabot-runtime:latest', basePackages: ['jq'] });
    // Was: stamped with the file's base, hatchabot-runtime:2026.7.1-2-plus-jq, which no record here names.
    const stamp = dst.provider.built[0]!.labels['org.hatchabot.recipe'];
    expect(stamp).toBe(recipeStamp(rec.base, rec.dockerfile, ['jq']));
    // So a move takes a copy of it on a runner whose listing gives no layers, by that stamp, instead of building it again.
    const mine = dst.provider.tags.find((t) => t.tag === 'hatchabot-runtime:derived-media')!;
    const runner = new MockProvider();
    runner.tags = [{ tag: mine.tag, imageId: 'copy', openclawVersion: '2026.7.1-2', buildInputs: mine.buildInputs, extraPackages: ['jq'], derived: 'media', recipe: stamp }];
    expect(await ensureImageOn(runner, dst.provider, mine.tag, derivedByTag((n) => dst.store.getDerivedImage(n)), 'garden-shed')).toEqual({ ok: true, built: false });
    expect(runner.built).toEqual([]);
  });

  it.each([
    ['runs as root', (p: MockProvider) => { p.buildRunsAs = 'root'; }, 'The built image would run as root, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild.'],
    ['sets one of Hatchabot\'s own labels', (p: MockProvider) => { p.buildLabels = { 'org.hatchabot.build-inputs': 'v1;openclaw=2026.10.1' }; }, "The built image sets Hatchabot's own label org.hatchabot.build-inputs: a line in it hides a LABEL (in a heredoc or an escape). Change the lines and Rebuild."],
    ['is not built on its base', (p: MockProvider) => { p.buildLayers = [L('9')]; }, 'The built image is not built on hatchabot-runtime:latest: a line in it starts another image (a FROM hidden in a heredoc or an escape). Change the lines and Rebuild.'],
  ])("a file whose lines build an image that %s gets nothing: the import is rolled back, saying why in full (HB-1032)", async (_what, makes, why) => {
    const dst = await plainMachine();
    makes(dst.provider);
    const e = await importAgent(dst.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }).catch((err) => err);
    expect(e).toBeInstanceOf(TransferError);
    expect(e.message).toBe(`Import failed and was rolled back — fix the cause and import again. (the image hatchabot-runtime:derived-media could not be built here: the rebuild failed: ${why})`);
    expect(e.message.length).toBeLessThanOrEqual(600);
    expect(dst.provider.tags.map((t) => t.tag)).toEqual(['hatchabot-runtime:latest']);
    expect(dst.store.getDerivedImage('media')).toBeUndefined();
    expect(dst.store.listAgents('me').filter((a) => a.state !== 'DELETED')).toEqual([]);
  });

  it("a base tag moved at the source since its image was built gives no layers to match, so the image here of the moved tag's layers is not taken for its base (HB-0986 review)", async () => {
    const MOVED = { tag: 'hatchabot-runtime:latest', imageId: 'new', openclawVersion: '2026.9.9', buildInputs: label({ openclaw: '2026.9.9' }), layers: [L('9')] };
    const file = await exported('hatchabot-runtime:derived-media', (src) => {
      // Built on the :latest of then (layers 1); :latest is another image now.
      src.provider.tags = [{ ...MOVED }, { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('1'), L('3')], derived: 'media' }];
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    expect(JSON.parse(gunzipSync(file).toString('utf8')).image.recipe).toMatchObject({ inputs: label() });
    expect(JSON.parse(gunzipSync(file).toString('utf8')).image.recipe.layers).toBeUndefined();
    const dst = await installation('me');
    dst.provider.tags = [{ ...MOVED }, { tag: BASE, imageId: 'old', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('5')] }];
    await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual([`FROM ${BASE}`]);
  });

  it("a promote between the OpenClaw check and the build's own pick is not built on: the import says to try again (HB-0986 review)", async () => {
    const dst = await plainMachine();
    // Just as the build starts, after the check read the images: :latest is another image now.
    (dst.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') dst.provider.tags = [{ ...dst.provider.tags[0]!, imageId: 'promoted', layers: [L('b')] }];
    };
    await expect(importAgent(dst.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("(the image hatchabot-runtime:derived-media could not be built here: this machine's images changed just now — try again)");
    expect(dst.provider.built).toEqual([]);
    // Unchanged between the two, it builds.
    const steady = await plainMachine();
    await importAgent(steady.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(steady.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:latest']);
  });

  it("a file from before the label, judged by the image of its base's name, is not built on another image a promote put under that name since (HB-1319)", async () => {
    const m = JSON.parse(gunzipSync(await derivedFile()).toString('utf8'));
    expect([m.image.recipe.inputs, m.image.recipe.layers]).toEqual([undefined, undefined]);
    m.openclawVersion = '2026.7.1-2';
    const file = gzipSync(Buffer.from(JSON.stringify(m)));
    const machine = async () => {
      const dst = await installation('me');
      dst.provider.tags.push({ tag: BASE, imageId: 'judged', openclawVersion: '2026.7.1-2' });
      return dst;
    };
    // Just as the build starts, after the check read the image of BASE's name: another image has it now.
    const promoted = await machine();
    (promoted.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') promoted.provider.tags = promoted.provider.tags.map((t) => (t.tag === BASE ? { tag: BASE, imageId: 'promoted', openclawVersion: '2026.9.8' } : t));
    };
    await expect(importAgent(promoted.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("(the image hatchabot-runtime:derived-media could not be built here: this machine's images changed just now — try again)");
    expect(promoted.provider.built).toEqual([]);
    // The images not read at the build: said so, not taken for a change.
    const unread = await machine();
    (unread.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') unread.provider.listImageTags = async () => { throw new Error('made-up daemon hiccup'); };
    };
    await expect(importAgent(unread.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("(the image hatchabot-runtime:derived-media could not be built here: this machine's images could not be read just now — try again)");
    // Unchanged between the two, it builds on it.
    const steady = await machine();
    await importAgent(steady.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(steady.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual([`FROM ${BASE}`]);
  });

  it("a stand-in that comes between an OpenClaw check that found none and the build is not built on unjudged (HB-1320)", async () => {
    const saved = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags = [
        { tag: 'hatchabot-runtime:latest', imageId: 'srcbase', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1')] },
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1'), L('3')], derived: 'media' },
      ];
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    const m = JSON.parse(gunzipSync(saved).toString('utf8'));
    m.openclawVersion = '2026.9.8';
    const file = gzipSync(Buffer.from(JSON.stringify(m)));
    const machine = async () => {
      const dst = await installation('me');
      // Nothing here stands for its base (an older OpenClaw); the published image of 2026.9.8 can be pulled.
      dst.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'mock-image', openclawVersion: '2026.7.1-2', buildInputs: label(), layers: [L('a')] }];
      dst.provider.publishedBases.add('hatchabot-runtime:2026.9.8');
      dst.provider.publishedInfo.set('hatchabot-runtime:2026.9.8', { openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('9')] });
      return dst;
    };
    // Just as the build starts: an image that says it was built as the base was, and runs an older OpenClaw.
    const late = await machine();
    (late.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') late.provider.tags.push({ tag: 'hatchabot-runtime:by-hand', imageId: 'by-hand', openclawVersion: '2026.7.1-2', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('h')] });
    };
    await expect(importAgent(late.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("(the image hatchabot-runtime:derived-media could not be built here: this machine's images changed just now — try again)");
    expect([late.provider.built, late.provider.pulled]).toEqual([[], []]);
    // Nothing came: the published image of the OpenClaw it judged is pulled and built on.
    const steady = await machine();
    await importAgent(steady.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(steady.provider.pulled).toEqual(['hatchabot-runtime:2026.9.8']);
    expect(steady.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:2026.9.8']);
    // The published image of it pulled meanwhile (another import or move, Install image): built on, not refused.
    const pulled = await machine();
    (pulled.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') pulled.provider.ensureBaseImage('hatchabot-runtime:2026.9.8').catch(() => undefined);
    };
    await importAgent(pulled.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(pulled.provider.pulled).toEqual(['hatchabot-runtime:2026.9.8']);
    expect(pulled.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:2026.9.8']);
    // Under that name, an image of another OpenClaw is refused.
    const other = await machine();
    (other.deps as { log?: (event: string) => void }).log = (event) => {
      if (event === 'import.image_build') other.provider.tags.push({ tag: 'hatchabot-runtime:2026.9.8', imageId: 'renamed', openclawVersion: '2026.7.1-2', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('r')] });
    };
    await expect(importAgent(other.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("(the image hatchabot-runtime:derived-media could not be built here: this machine's images changed just now — try again)");
    expect(other.provider.built).toEqual([]);
  });

  it("the OpenClaw check's images not read is a refusal to try again, never a judgement by the file's own word (HB-0986 review)", async () => {
    const saved = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags = [
        { tag: 'hatchabot-runtime:latest', imageId: 'srcbase', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1')] },
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1'), L('3')], derived: 'media' },
      ];
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    const m = JSON.parse(gunzipSync(saved).toString('utf8'));
    m.openclawVersion = '2026.9.8';
    expect(m.image.recipe.inputs).toBe(label({ openclaw: '2026.9.8' }));
    const file = gzipSync(Buffer.from(JSON.stringify(m)));
    const machine = async () => {
      const dst = await installation('me');
      // The source base's very layers, under the label of an older OpenClaw: the build would run that.
      dst.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'relabelled', openclawVersion: '2026.7.1-2', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1')] }];
      return dst;
    };
    const read = await machine();
    await expect(importAgent(read.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' })).rejects.toThrow(/would run it on 2026\.7\.1-2/);
    // The check's own read fails once (the first read is the image's name here).
    const busy = await machine();
    let reads = 0;
    const list = busy.provider.listImageTags.bind(busy.provider);
    busy.provider.listImageTags = async () => { if (++reads === 2) throw new Error('docker busy'); return list(); };
    await expect(importAgent(busy.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("This machine's images could not be read just now. Try the import again.");
    expect([reads, busy.provider.built, busy.store.listAgents('me')]).toEqual([2, [], []]);
  });

  it('an older OpenClaw is judged by the base a record here is built on, as the build picks it (HB-0986 review)', async () => {
    const saved = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags.push(
        { tag: 'hatchabot-runtime:2026.9.8', imageId: 'b', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1')] },
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1'), L('3')], derived: 'media' },
      );
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    const m = JSON.parse(gunzipSync(saved).toString('utf8'));
    m.openclawVersion = '2026.9.8';
    const file = gzipSync(Buffer.from(JSON.stringify(m)));
    const dst = await installation('me');
    dst.provider.tags = [
      // The source base's very layers, under a label of an older OpenClaw (a LABEL adds no layer).
      { tag: 'hatchabot-runtime:latest', imageId: 'relabelled', openclawVersion: '2026.7.1-2', buildInputs: label({ openclaw: '2026.9.8' }), layers: [L('1')] },
      // What the record here is built on: built the same way, and kept as its base (F3).
      { tag: 'hatchabot-runtime:2026.9.8', imageId: 'here', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8', release: '2.189.0' }), layers: [L('2')] },
    ];
    dst.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', dockerfile: 'RUN true', createdBy: 'me' });
    dst.store.setDerivedImageStatus('media', 'FAILED', 'an earlier failure');
    await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    expect(dst.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:2026.9.8']);
  });

  it('checks the default image’s own build inputs when the archive pin is dropped', async () => {
    const manifest = JSON.parse(gunzipSync(await jqFile()).toString('utf8'));
    manifest.openclawVersion = '2026.9.8';
    const dst = await plainMachine();
    dst.provider.tags[0]!.openclawVersion = 'nightly';
    await expect(importAgent(dst.deps as never, gzipSync(Buffer.from(JSON.stringify(manifest))), {
      ownerId: 'me', image: 'drop', afterStart: () => {},
    })).rejects.toThrow('this machine would run it on 2026.7.1-2, which cannot read it');
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
  });

  it.each([
    ['2026.9.8', undefined], ['nightly', undefined], ['nightly', '2026.7.1'],
  ])('judges the selected base label %s with its own build release %s', async (version, builtFrom) => {
    // A base from before the label: the file has its layers, not what it was built from.
    const saved = await exported('hatchabot-runtime:derived-media', (src) => {
      src.provider.tags.push(
        { tag: 'hatchabot-runtime:2026.9.8', imageId: 'b', openclawVersion: '2026.9.8', layers: [L('1')] },
        { tag: 'hatchabot-runtime:derived-media', imageId: 'd', openclawVersion: '2026.9.8', layers: [L('1'), L('3')], derived: 'media' },
      );
      src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', dockerfile: 'RUN true', createdBy: 'o' });
      src.store.setDerivedImageStatus('media', 'READY');
    });
    // Its agent ran OpenClaw 2026.9.8, which 2026.7 cannot read.
    const m = JSON.parse(gunzipSync(saved).toString('utf8'));
    m.openclawVersion = '2026.9.8';
    const file = gzipSync(Buffer.from(JSON.stringify(m)));
    expect(m.image.recipe.inputs).toBeUndefined();
    expect(m.image.recipe.layers).toMatch(/^sha256:/);
    // Here, the name is a hand-made build of an older OpenClaw; the image of those very layers is :latest.
    const dst = await installation('me');
    dst.provider.tags = [
      { tag: 'hatchabot-runtime:latest', imageId: 'same', openclawVersion: version, buildInputs: builtFrom && label({ openclaw: builtFrom }), layers: [L('1')] },
      { tag: 'hatchabot-runtime:2026.9.8', imageId: 'hand', openclawVersion: '2026.7.1-2', layers: [L('2')] },
    ];
    const imported = importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' });
    if (builtFrom) {
      await expect(imported).rejects.toThrow('this machine would run it on 2026.7.1, which cannot read it');
      expect(dst.store.listAllActiveAgents()).toHaveLength(0);
      expect(dst.provider.built).toEqual([]);
      return;
    }
    const agent = await imported;
    expect(dst.store.getAgent(agent.id)?.image).toBe('hatchabot-runtime:derived-media');
    expect(dst.provider.built.map((b) => b.dockerfile.split('\n')[0])).toEqual(['FROM hatchabot-runtime:latest']);
  });

  it('nothing here is built that way: the import says so, and builds nothing', async () => {
    const dst = await installation('me');
    dst.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'mock-image', openclawVersion: '2026.9.8', buildInputs: label({ openclaw: '2026.9.8', engine: 'none' }) }];
    await expect(importAgent(dst.deps as never, await jqFile(), { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("Import failed and was rolled back — fix the cause and import again. (the image hatchabot-runtime:derived-media could not be built here: no image on this machine is built the way hatchabot-runtime:derived-media's base is: hatchabot-runtime:latest runs OpenClaw 2026.9.8, not 2026.7.1-2; an image built there from Settings would not be either (it would have slack and discord built in, not none), so run it on this machine's default image)");
    // A base with the messaging plugins a build from Settings bakes (docker/Dockerfile.runtime): one is offered.
    const file = tamper(await jqFile(), (i) => { i.recipe.inputs = label({ packages: ['jq'], channels: ['slack', 'discord'] }); });
    await expect(importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }))
      .rejects.toThrow("Import failed and was rolled back — fix the cause and import again. (the image hatchabot-runtime:derived-media could not be built here: no image on this machine is built the way hatchabot-runtime:derived-media's base is: hatchabot-runtime:latest runs OpenClaw 2026.9.8, not 2026.7.1-2. Build an image of OpenClaw 2026.7.1-2 with jq on this machine (Settings → Advanced → Runtime images), then try again, or run it on this machine's default image)");
    expect(dst.provider.built).toEqual([]);
    expect(dst.store.getDerivedImage('media')).toBeUndefined();
  });

  it('the advice on what to build is kept whole in the rolled-back reason: digests short, the first difference in full and a count of the rest (HB-1333)', async () => {
    // Its base was built with a Node by digest and the plugins set by hand: 691 characters of cause, cut at 500
    // mid-setting ("…node:24-slim@sha256:eee… and plugi").
    const dst = await installation('me');
    dst.provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: 'mock-image', openclawVersion: '2026.7.1-2', buildInputs: label() }];
    const byHand = { packages: ['jq'], byHand: ['node', 'plugins'] as BuildInputs['byHand'], node: `node:24-slim@${L('e')}`, plugins: ['duckduckgo=@openclaw/duckduckgo-plugin', 'brave=@openclaw/brave-plugin'] };
    const file = tamper(await jqFile(), (i) => { i.recipe.inputs = label(byHand); });
    const e = await importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }).then(() => undefined, (err: unknown) => err as Error);
    expect(e?.message).toBe("Import failed and was rolled back — fix the cause and import again. (the image hatchabot-runtime:derived-media could not be built here: no image on this machine is built the way hatchabot-runtime:derived-media's base is: the base was built with node set by hand (node:24-slim@sha256:eeeeeeeeeeee…), and hatchabot-runtime:latest was not. Build an image of OpenClaw 2026.7.1-2 with jq on this machine with 2 settings set by hand, as its base was (scripts/build-runtime-image.sh), then try again, or run it on this machine's default image)");
    // Where it fits, it is named.
    const one = tamper(await jqFile(), (i) => { i.recipe.inputs = label({ ...byHand, byHand: ['node'] }); });
    const named = await importAgent(dst.deps as never, one, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' }).then(() => undefined, (err: unknown) => err as Error);
    expect(named?.message).toMatch(/ with node set by hand to node:24-slim@sha256:eeeeeeeeeeee…, as its base was \(scripts\/build-runtime-image\.sh\), then try again, or run it on this machine's default image\)$/);
    expect(named!.message.length).toBeLessThanOrEqual(600);
    expect(dst.provider.built).toEqual([]);
  });

  it("an older OpenClaw is judged by the one its base was built from, not by the base's name here", async () => {
    // Saved by an OpenClaw newer than the one the recipe's base runs.
    const file = gzipSync(Buffer.from(JSON.stringify({ ...JSON.parse(gunzipSync(await jqFile()).toString('utf8')), openclawVersion: '2026.9.8' })));
    const dst = await plainMachine();
    await expect(importAgent(dst.deps as never, file, { afterStart: () => {}, ownerId: 'me', mayBuild: true, image: 'build' })).rejects.toThrow(/saved by OpenClaw 2026\.9\.8; this machine would run it on 2026\.7\.1-2/);
    expect(dst.provider.built).toEqual([]);
  });
});

describe('an import pinned to an image tag whose turn is taken (HB-1962)', () => {
  const TAG = 'hatchabot-runtime:derived-media';
  const BUSY = `The image ${TAG} is busy on this machine. Wait for it to finish, then import again.`;
  // Refused waiting for a runner's turn of the tag, the words name the runner, where they said this machine (HB-1572, stream R2).
  const BUSY_ON_RUNNER = `The image ${TAG} is busy on Runner. Wait for it to finish, then import again.`;
  /** The tag's turn on `target`, held until `release` (a Delete, a build, another import: anything that takes it). */
  const holdTurn = (target: MockProvider) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    return { release: () => release(), done: imageTagTurn(target, TAG).run(() => held) };
  };
  /** This machine, with the image of the file's tag already here: the import pins it, as the owner's. */
  const withImage = async () => {
    const dst = await installation();
    dst.provider.tags.push({ tag: TAG, imageId: 'local' });
    return dst;
  };
  /** The same file under another agent's name: two copies of agents pinned to one tag. */
  const renamed = (data: Buffer, slug: string): Buffer => {
    const m = JSON.parse(gunzipSync(data).toString('utf8'));
    m.agent.slug = slug;
    m.agent.name = slug;
    return gzipSync(Buffer.from(JSON.stringify(m)));
  };
  const refusal = (p: Promise<unknown>) => p.then(() => undefined, (err: unknown) => err as TransferError);
  /** The same file, saved by `version`. */
  const savedBy = (version: string, data: Buffer): Buffer =>
    gzipSync(Buffer.from(JSON.stringify({ ...JSON.parse(gunzipSync(data).toString('utf8')), openclawVersion: version })));
  /** The deadline's clock and the timers it sets, both under the test (HB-1962 review). */
  const clockAndTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  /** A runner with the file's tag, as a cloud host of this machine. */
  const withRunner = async () => {
    const dst = await installation();
    const runner = new MockProvider();
    dst.store.insertHost({ id: 'runner', ownerId: 'o', kind: 'cloud', provider: 'mock-runner', name: 'Runner', settings: {}, createdAt: 'now' });
    runnerRecord(dst.store);
    const opts = { ownerId: 'o', hostId: 'runner', localImageProvider: () => dst.provider, mayBuild: true, afterStart() {} };
    return { dst, runner, onRunner: { ...dst.deps, provider: runner } as never, opts };
  };

  it('waits for the turn and is pinned once it comes, its upload not lost', async () => {
    const dst = await withImage();
    const holder = holdTurn(dst.provider);
    const onOperation = vi.fn();
    const watch = turnWatch();
    const importing = importAgent(dst.deps as never, await derivedFile(), { afterStart() {}, ownerId: 'o', mayBuild: true, onOperation });
    try {
      await watch.waitsOrEnds('the import to wait for the tag’s turn', importing);
      // Waiting: nothing made yet, so a refusal at the bound leaves nothing behind.
      expect(onOperation).not.toHaveBeenCalled();
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { holder.release(); }
    await holder.done;
    const agent = await importing;
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(onOperation).toHaveBeenCalledOnce();
  });

  it('two copies pinned to the same tag, imported at once, are both pinned (the repro)', async () => {
    const dst = await withImage();
    const file = await derivedFile();
    const opts = { afterStart() {}, ownerId: 'o', mayBuild: true };
    // The first one's look at the image in the tag's turn is held until the second has come to the pin.
    let looking = 0;
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const list = dst.provider.listImageTags.bind(dst.provider);
    vi.spyOn(dst.provider, 'listImageTags').mockImplementation(async () => {
      if (imageTagTurn(dst.provider, TAG).busy() && ++looking === 1) await opened;
      return list();
    });
    const first = importAgent(dst.deps as never, renamed(file, 'kitchen'), opts);
    let second: ReturnType<typeof importAgent> | undefined;
    try {
      await until('the first import to look at the image in the tag’s turn', () => looking);
      const watch = turnWatch();
      second = importAgent(dst.deps as never, renamed(file, 'pantry'), opts);
      await watch.waitsOrEnds('the second import to wait for the tag’s turn', second);
    } finally { open(); }
    const both = await Promise.allSettled([first, second!]);
    expect(both.map((r) => (r.status === 'rejected' ? String(r.reason) : 'imported'))).toEqual(['imported', 'imported']);
    expect(dst.store.listAllActiveAgents().map((a) => [a.slug, a.image]).sort()).toEqual([['kitchen', TAG], ['pantry', TAG]]);
  });

  it('past its bound it is refused with the same words, before its row, and the turn goes on to the next', async () => {
    const dst = await withImage();
    const file = await derivedFile();
    const holder = holdTurn(dst.provider);
    const onOperation = vi.fn();
    // From the call on, the archive already made: what is timed is the import, nearly all of it the wait.
    const began = performance.now();
    try {
      const e = await refusal(importAgent(dst.deps as never, file, { afterStart() {}, ownerId: 'o', mayBuild: true, onOperation, imageTurnWaitMs: 60 }));
      expect(e).toBeInstanceOf(TransferError);
      expect(e).toMatchObject({ statusCode: 409, message: BUSY });
      // It waited its bound first: refused at once was the bug. (Node may run a timer up to a millisecond early.)
      expect(performance.now() - began).toBeGreaterThanOrEqual(59);
      expect(onOperation).not.toHaveBeenCalled();
      expect(dst.store.listAllActiveAgents()).toEqual([]);
      expect(dst.store.rawDb().prepare('SELECT COUNT(*) AS n FROM operations').get()).toEqual({ n: 0 });
    } finally { holder.release(); }
    await holder.done;
    // The refused one left no turn behind it: the next import is pinned.
    await until('the tag’s turn to be free', () => !imageTagTurn(dst.provider, TAG).busy());
    const agent = await importAgent(dst.deps as never, await derivedFile(), { afterStart() {}, ownerId: 'o', mayBuild: true });
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
  });

  it('waits a minute by default: still waiting at 59,999 ms, refused at 60,000 (HB-1962 review: the clock and timers together)', async () => {
    const dst = await withImage();
    const file = await derivedFile();
    const holder = holdTurn(dst.provider);
    clockAndTimers();
    try {
      const watch = turnWatch();
      let settled = false;
      const importing = refusal(importAgent(dst.deps as never, file, { afterStart() {}, ownerId: 'o', mayBuild: true })).finally(() => { settled = true; });
      await watch.waitsOrEnds('the import to wait for the tag’s turn', importing);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(settled).toBe(false);
      expect(imageTagTurn(dst.provider, TAG).waiting()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await until('the import to be refused at 60,000 ms', () => settled, { ms: 2_000 });
      expect(await importing).toMatchObject({ statusCode: 409, message: BUSY });
      // Gone from the line, the turn's holder still at work.
      expect(imageTagTurn(dst.provider, TAG).waiting()).toBe(0);
      expect(imageTagTurn(dst.provider, TAG).busy()).toBe(true);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { vi.useRealTimers(); holder.release(); await holder.done; }
  });

  it('onto a runner, one minute in all: twenty seconds for this machine’s turn, then the rest for the runner’s, refused at 60,000 ms (HB-1962 review)', async () => {
    const { dst, runner, onRunner, opts } = await withRunner();
    runner.tags.push({ tag: TAG, imageId: 'on-runner' });
    const file = await derivedFile();
    const here = holdTurn(dst.provider), there = holdTurn(runner);
    clockAndTimers();
    try {
      const watch = turnWatch();
      let settled = false;
      const importing = refusal(importAgent(onRunner, file, opts)).finally(() => { settled = true; });
      await watch.waitsOrEnds('the import to wait for this machine’s turn', importing);
      expect(imageTagTurn(dst.provider, TAG).waiting()).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      // The machine's clock set back half a minute meanwhile gives it no more time: the deadline is on the monotonic clock.
      vi.setSystemTime(Date.now() - 30_000);
      here.release();
      await here.done;
      await until('the import to wait for the runner’s turn, holding this machine’s', () => imageTagTurn(runner, TAG).waiting() === 1);
      expect(imageTagTurn(dst.provider, TAG).busy()).toBe(true);
      // What is left of the one deadline, not a minute of its own.
      await vi.advanceTimersByTimeAsync(39_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await until('the import to be refused at 60,000 ms in all', () => settled, { ms: 2_000 });
      expect(await importing).toMatchObject({ statusCode: 409, message: BUSY_ON_RUNNER });
      expect(imageTagTurn(runner, TAG).waiting()).toBe(0);
      await until('this machine’s turn to be let go', () => !imageTagTurn(dst.provider, TAG).busy());
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { vi.useRealTimers(); here.release(); there.release(); await here.done; await there.done; }
  });

  // An image put under the tag while the import waits (a rebuild of it) is
  // not the one its OpenClaw check read: judged again in the turn, before the
  // row. A copy saved on 2026.9 is refused on a 2026.7 image, and pinned to
  // one it can run on.
  it.each([
    ['2026.7.1-2', "This copy was saved by OpenClaw 2026.9.8; this machine would run it on 2026.7.1-2, which cannot read it. Update this machine's image first."],
    ['2026.9.8', undefined],
  ])('an image put under the tag while it waits is judged again before the row (replaced by one on %s, HB-1962 review)', async (version, refused) => {
    const dst = await installation();
    dst.provider.tags.push({ tag: TAG, imageId: 'judged', openclawVersion: '2026.9.8' });
    // Pinned by its name alone: no recipe to check the image against, only the OpenClaw check.
    const file = savedBy('2026.9.8', tamper(await derivedFile(), (i) => { delete i.recipe; }));
    const holder = holdTurn(dst.provider);
    const onOperation = vi.fn();
    const watch = turnWatch();
    const importing = importAgent(dst.deps as never, file, { afterStart() {}, ownerId: 'o', mayBuild: true, onOperation });
    try {
      await watch.waitsOrEnds('the import to wait for the tag’s turn', importing);
      dst.provider.tags = dst.provider.tags.filter((t) => t.tag !== TAG);
      dst.provider.tags.push({ tag: TAG, imageId: 'rebuilt', openclawVersion: version });
    } finally { holder.release(); }
    await holder.done;
    if (refused) {
      const e = await refusal(importing);
      expect(e).toBeInstanceOf(TransferError);
      expect(e?.message).toBe(refused);
      expect(onOperation).not.toHaveBeenCalled();
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } else {
      const agent = await importing;
      expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    }
  });

  it('a pin waiting onto a runner never makes the build ahead of it fail: both take this machine’s turn first (HB-1962 review)', async () => {
    const { dst, runner, onRunner, opts } = await withRunner();
    runner.publishedBases.add(BASE);
    // The runner has the tag from before; this machine's record of it failed its last build, so an import rebuilds it there.
    runner.tags.push({ tag: TAG, imageId: 'from-before' });
    dst.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: MEDIA_LINES, createdBy: 'o' });
    dst.store.setDerivedImageStatus('media', 'FAILED');
    const file = await derivedFile();
    // The build's first look in its turn, at the runner's images, is held there: before it checks anything else.
    let looked = 0;
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const list = runner.listImageTags.bind(runner);
    vi.spyOn(runner, 'listImageTags').mockImplementation(async () => {
      if (imageTagTurn(runner, TAG).busy() && ++looked === 1) await gate;
      return list();
    });
    const building = importAgent(onRunner, file, { ...opts, image: 'build' });
    let pinning: ReturnType<typeof importAgent> | undefined;
    try {
      await until('the build to look at the runner’s images in its turn', () => looked);
      const watch = turnWatch();
      // Another copy of it, pinned to the tag by name: it waits behind the build.
      pinning = importAgent(onRunner, renamed(tamper(file, (i) => { delete i.recipe; }), 'pantry'), opts);
      await watch.waitsOrEnds('the pin to wait behind the build', pinning);
      expect(imageTagTurn(dst.provider, TAG).waiting()).toBe(1);
    } finally { go(); }
    const built = await building;
    expect(dst.store.getAgent(built.id)).toMatchObject({ hostId: 'runner', image: TAG, state: 'RUNNING' });
    expect(runner.built).toHaveLength(1);
    expect(runner.tags.find((t) => t.tag === TAG)?.imageId).not.toBe('from-before');
    expect(dst.store.getDerivedImage('media')?.status).toBe('READY');
    const pinned = await pinning!;
    expect(dst.store.getAgent(pinned.id)).toMatchObject({ hostId: 'runner', image: TAG });
  });

  it('a framed copy sent to the import route waits with its upload kept, then is restored from it, and its stage is removed (HB-1962 review)', async () => {
    const dir = isolatedBuildLogs(); // HATCHABOT_DB in a folder of the test's: the upload's stage is beside it
    const owner = 'user-owner';
    const dst = await installation(owner);
    dst.provider.tags.push({ tag: TAG, imageId: 'local' });
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    await register();
    // A large copy's form: a header line, then the volume as it is, staged to disk as it arrives.
    const { state: _state, ...manifest } = JSON.parse(gunzipSync(await derivedFile()).toString('utf8'));
    const volume = gzipSync(Buffer.from('made-up kitchen notes: the herb garden is watered on Tuesdays'));
    const framed = Buffer.concat([Buffer.from('HATCHABOT/2\n'), Buffer.from(JSON.stringify({ bytes: volume.length, manifest: { ...manifest, state: '' } }) + '\n'), volume]);
    const stages = moveCopyFolder(join(dir, 'store.sqlite'));
    const staged = () => (existsSync(stages) ? readdirSync(stages) : []);
    const holder = holdTurn(dst.provider);
    const watch = turnWatch();
    const importing = f.inject({ method: 'POST', url: '/v1/agents/import?wait=1',
      headers: { 'x-hatchabot-owner': owner, 'content-type': 'application/octet-stream' }, payload: framed }).then((r) => r);
    try {
      await watch.waitsOrEnds('the framed import to wait for the tag’s turn', importing);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
      // Its upload is still on disk while it waits.
      const [stage] = staged();
      expect(readFileSync(join(stages, stage!, 'state.tgz'))).toEqual(volume);
    } finally { holder.release(); }
    try {
      await holder.done;
      const res = await importing;
      expect(res.statusCode, res.body).toBe(201);
      const [agent] = dst.store.listAllActiveAgents();
      expect(agent).toMatchObject({ image: TAG, state: 'RUNNING' });
      expect(dst.provider.stateStore.get(agent!.runtimeRef!)).toEqual(volume);
      await until('the upload’s stage to be removed', () => staged().length === 0);
    } finally { await f.close(); }
  });

  /** The tag's Delete, by either route: a derived image's row, or the runtime images list's for a plain tag (a candidate). */
  const CANDIDATE = 'hatchabot-runtime:2026.9.0';
  const DELETES = [
    { route: '/v1/images/:name', tag: TAG, url: '/v1/images/media' },
    { route: '/v1/runtime/images/:tag', tag: CANDIDATE, url: `/v1/runtime/images/${encodeURIComponent(CANDIDATE)}` },
  ] as const;
  /** This machine with the tag, its route's Delete held at Docker until `finish()` while `hold` says so, and a copy pinned to it. */
  async function deleteWorld(d: (typeof DELETES)[number], hold: boolean) {
    const owner = 'user-owner';
    const dst = await installation(owner);
    dst.provider.tags.push({ tag: d.tag, imageId: 'local' });
    if (d.tag === TAG) {
      dst.store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: MEDIA_LINES, createdBy: owner });
      dst.store.setDerivedImageStatus('media', 'READY');
    }
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider });
    let finish = () => {};
    const atDocker = vi.fn(() => new Promise<void>((resolve) => {
      finish = () => { dst.provider.tags = dst.provider.tags.filter((t) => t.tag !== d.tag); resolve(); };
      if (!hold) finish();
    }));
    await register({ removeImage: async () => { await atDocker(); return { ok: true }; } });
    vi.spyOn(dst.provider, 'removeImageTag').mockImplementation(async () => { await atDocker(); });
    const file = d.tag === TAG ? await derivedFile() : tamper(await derivedFile(), (i) => { i.tag = CANDIDATE; delete i.recipe; });
    const del = () => f.inject({ method: 'DELETE', url: d.url, headers: { 'x-hatchabot-owner': owner } }).then((r) => r);
    return { dst, f, atDocker, finish: () => finish(), file, del, owner };
  }

  it.each(DELETES)('behind a Delete of the tag ($route): waits for it, then the turn’s look at the image refuses, as the image is gone (no deadlock)', async (d) => {
    const { dst, f, atDocker, finish, file, del, owner } = await deleteWorld(d, true);
    const deleting = del();
    let importing: Promise<TransferError | undefined> | undefined;
    try {
      await until('Delete to reach Docker in the tag’s turn', () => atDocker.mock.calls.length);
      const watch = turnWatch();
      importing = refusal(importAgent(dst.deps as never, file, { afterStart() {}, ownerId: owner, mayBuild: true }));
      await watch.waitsOrEnds('the import to wait behind the Delete', importing);
      expect(imageTagTurn(dst.provider, d.tag).waiting()).toBe(1);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
      finish();
      expect((await deleting).statusCode).toBe(200);
      // The image it was to be pinned to is gone: asked again, never pinned to nothing, never "busy".
      const e = await importing;
      expect(e).toBeInstanceOf(ImageDecisionNeeded);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { finish(); await deleting; await importing; await f.close(); }
  });

  it.each(DELETES)('a Delete of the tag ($route) while the import holds its turn is refused at once, never waiting in line, and the import goes on (no deadlock)', async (d) => {
    const { dst, f, atDocker, file, del, owner } = await deleteWorld(d, false);
    // The import's look at the image in its turn is held there.
    let lookDone!: () => void;
    const look = new Promise<void>((resolve) => { lookDone = resolve; });
    let inTurn = false;
    const list = dst.provider.listImageTags.bind(dst.provider);
    vi.spyOn(dst.provider, 'listImageTags').mockImplementation(async () => {
      if (imageTagTurn(dst.provider, d.tag).busy()) { inTurn = true; await look; }
      return list();
    });
    const importing = importAgent(dst.deps as never, file, { afterStart() {}, ownerId: owner, mayBuild: true });
    try {
      await until('the import to look at the image in the tag’s turn', () => inTurn);
      let answer: Awaited<ReturnType<typeof del>> | undefined;
      void del().then((r) => { answer = r; });
      // Answered while the turn is still the import's, and never in its line meanwhile: a Delete that queued, for ever or for a while, fails here.
      await until('the Delete to answer', () => {
        expect(imageTagTurn(dst.provider, d.tag).waiting()).toBe(0);
        return answer;
      }, { every: 1 });
      expect(answer!.statusCode, answer!.body).toBe(409);
      expect(answer!.json().error).toBe('An image build or deletion is in progress. Try again when it finishes.');
      expect(imageTagTurn(dst.provider, d.tag).busy()).toBe(true);
      expect(atDocker).not.toHaveBeenCalled();
    } finally { lookDone(); }
    try {
      const agent = await importing;
      expect(dst.store.getAgent(agent.id)?.image).toBe(d.tag);
    } finally { await f.close(); }
  });

  it('behind a build of the tag: waits for it and is pinned after; a build asked for meanwhile waits its own turn (no deadlock)', async () => {
    const dst = await withImage();
    dst.provider.publishedBases.add(BASE);
    let finishBuild!: () => void;
    const held = new Promise<void>((resolve) => { finishBuild = resolve; });
    const build = dst.provider.buildImage.bind(dst.provider);
    const builds = vi.spyOn(dst.provider, 'buildImage').mockImplementationOnce(async (...args) => { await held; return build(...args); });
    const recipe = { tag: TAG, base: BASE, packages: [], channels: [], lines: MEDIA_LINES };
    const building = imageTagTurn(dst.provider, TAG).run(() => buildRecipeInTurn(dst.provider, recipe, {}));
    let importing: ReturnType<typeof importAgent> | undefined;
    let again: Promise<unknown> | undefined;
    try {
      await until('the build to reach Docker', () => builds.mock.calls.length);
      const watch = turnWatch();
      importing = importAgent(dst.deps as never, await derivedFile(), { afterStart() {}, ownerId: 'o', mayBuild: true });
      await watch.waitsOrEnds('the import to wait behind the build', importing);
      // Another build of it queues behind the import, as it would behind any turn.
      const second = turnWatch();
      again = imageTagTurn(dst.provider, TAG).run(() => buildRecipeInTurn(dst.provider, recipe, {}));
      await second.waitsOrEnds('the second build to wait its turn', again);
    } finally { finishBuild(); }
    expect(await building).toMatchObject({ ok: true });
    const agent = await importing!;
    expect(dst.store.getAgent(agent.id)?.image).toBe(TAG);
    expect(await again).toMatchObject({ ok: true });
  });

  it('onto a runner: holds this machine’s turn while it waits for the runner’s, both under one bound, then lets both go', async () => {
    const dst = await installation();
    const runner = new MockProvider();
    dst.store.insertHost({ id: 'runner', ownerId: 'o', kind: 'cloud', provider: 'mock-runner', name: 'Runner', settings: {}, createdAt: 'now' });
    runner.tags.push({ tag: TAG, imageId: 'on-runner' });
    runnerRecord(dst.store);
    const file = await derivedFile();
    const onRunner = holdTurn(runner);
    const opts = { ownerId: 'o', hostId: 'runner', localImageProvider: () => dst.provider, mayBuild: true, afterStart() {} };
    const began = Date.now();
    try {
      const importing = refusal(importAgent({ ...dst.deps, provider: runner } as never, file, { ...opts, imageTurnWaitMs: 150 }));
      // While it waits, this machine's turn of the tag is its: a Delete or a build here is refused or queued, never waited on by it.
      await until('the import to hold this machine’s turn', () => imageTagTurn(dst.provider, TAG).busy());
      const e = await importing;
      expect(e).toMatchObject({ statusCode: 409, message: BUSY_ON_RUNNER });
      expect(Date.now() - began).toBeGreaterThanOrEqual(140);
      expect(imageTagTurn(dst.provider, TAG).busy()).toBe(false);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { onRunner.release(); }
    await onRunner.done;
    const agent = await importAgent({ ...dst.deps, provider: runner } as never, file, opts as never);
    expect(dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'runner', image: TAG });
  });

  it("onto a runner, refused waiting for this machine's turn: the words name this machine, as the runner's name the runner (HB-1572)", async () => {
    const { dst, runner, onRunner, opts } = await withRunner();
    runner.tags.push({ tag: TAG, imageId: 'on-runner' });
    const here = holdTurn(dst.provider);
    try {
      const e = await refusal(importAgent(onRunner, await derivedFile(), { ...opts, imageTurnWaitMs: 50 }));
      expect(e).toMatchObject({ statusCode: 409, message: BUSY });
      expect(imageTagTurn(runner, TAG).busy()).toBe(false);
    } finally { here.release(); }
    await here.done;
  });
});

/**
 * A base candidate build (Runtime images, POST /v1/runtime/build) writes its
 * tag over an image an import may pin (HB-1966). It checked the tag's pins,
 * then built and tagged it with no turn: an import pinned the image the build
 * then replaced under it. The build now checks the pins and builds in the
 * tag's turn here, so an import of the tag waits for it, or the build is
 * refused while an import has the turn.
 */
describe('a base candidate build and an import of its tag (HB-1966)', () => {
  const OWNER = 'user-owner';
  const CANDIDATE = 'hatchabot-runtime:2026.7.9';
  const as = { 'x-hatchabot-owner': OWNER };
  /** This machine with an earlier build of the candidate, a copy pinned to it, and its routes, the base build held until `finish()` puts a new image under the tag. */
  async function machine() {
    isolatedBuildLogs();
    const dst = await installation(OWNER);
    dst.provider.tags.push({ tag: CANDIDATE, imageId: 'earlier-candidate', openclawVersion: '2026.7.9' });
    const file = await exported(CANDIDATE, (src) => { src.provider.tags.push({ tag: CANDIDATE, imageId: 'theirs', openclawVersion: '2026.7.9' }); });
    const { f, register } = testWorld({ store: dst.store, provider: dst.provider, secrets: dst.secrets });
    let finish = () => {};
    const buildBase = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
      finish = () => {
        // As the script does: the new image takes the candidate's tag.
        dst.provider.tags = [...dst.provider.tags.filter((t) => t.tag !== CANDIDATE), { tag: CANDIDATE, imageId: 'new-candidate', openclawVersion: '2026.7.9' }];
        resolve({ ok: true });
      };
    }));
    await register({ buildBase });
    const build = () => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.9', candidate: true } });
    return { dst, file, f, buildBase, build, finish: () => finish() };
  }
  const underTag = (p: MockProvider) => p.tags.find((t) => t.tag === CANDIDATE)?.imageId;

  it('an import of the tag while the build runs waits for it, and is pinned to the image it made, not the one it replaced (the repro)', async () => {
    const { dst, file, f, buildBase, build, finish } = await machine();
    try {
      expect((await build()).statusCode).toBe(202);
      await until('the build to start', () => buildBase.mock.calls.length);
      const atRow = vi.fn();
      const watch = turnWatch();
      const importing = importAgent(dst.deps as never, file, { afterStart() {}, ownerId: OWNER, mayBuild: true, onOperation: () => atRow(underTag(dst.provider)) });
      try {
        await watch.waitsOrEnds('the import to wait for the build', importing);
        expect(atRow).not.toHaveBeenCalled();
        expect(dst.store.listAllActiveAgents()).toEqual([]);
      } finally { finish(); }
      const agent = await importing;
      expect(dst.store.getAgent(agent.id)).toMatchObject({ image: CANDIDATE, state: 'RUNNING' });
      expect(atRow).toHaveBeenCalledWith('new-candidate');
      await until('the build to end', async () => !(await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json().running);
    } finally { finish(); await f.close(); }
  });

  it('a build asked for while an import of the tag has its turn is refused, and nothing builds; once pinned, it is refused for the pin', async () => {
    const { dst, file, f, buildBase, build, finish } = await machine();
    // The import's second look at the image, in the tag's turn, is held.
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const inTurn = vi.fn();
    const list = dst.provider.listImageTags.bind(dst.provider);
    vi.spyOn(dst.provider, 'listImageTags').mockImplementation(async () => {
      if (imageTagTurn(dst.provider, CANDIDATE).busy() && !inTurn.mock.calls.length) { inTurn(); await held; }
      return list();
    });
    const importing = importAgent(dst.deps as never, file, { afterStart() {}, ownerId: OWNER, mayBuild: true });
    try {
      await until('the import to look at the image in the tag’s turn', () => inTurn.mock.calls.length);
      const refused = await build();
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error).toContain('in use here just now');
    } finally { letGo(); }
    try {
      const agent = await importing;
      expect(dst.store.getAgent(agent.id)?.image).toBe(CANDIDATE);
      const pinned = await build();
      expect(pinned.statusCode).toBe(409);
      expect(pinned.json().error).toContain(`${CANDIDATE} is pinned by Kitchen`);
      expect(buildBase).not.toHaveBeenCalled();
      expect(underTag(dst.provider)).toBe('earlier-candidate');
    } finally { finish(); await f.close(); }
  });
});
