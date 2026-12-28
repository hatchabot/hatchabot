import { buildRelease } from '../src/openclaw/releaseLabel.mjs';
import { expectedBuild, releaseLabels } from './fixtures/openclawReleases.js';
import { describe, expect, it, vi } from 'vitest';
import { APP_DEFAULT, testWorld } from './helpers/testWorld.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildRecipeOn, imageTagTurn } from '../src/orchestrator/machines/imageRecipe.js';
import { checkTag } from '../src/orchestrator/machines/derivedImage.js';
import { formatBuildInputs } from '../src/orchestrator/machines/buildInputs.js';
import { needsSharedEmbedder } from '../src/orchestrator/machines/buildFailure.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureBin, readerHome, scriptEnv } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

// Runtime tab (v1.2.0): fleet image inventory, promote, base build, classes
// carrying an image, and the 🧪 trial flag.

const installer = vi.hoisted(() => ({
  start: vi.fn(() => { throw new Error('unexpected image installation'); }),
  underWay: vi.fn((_id: string) => false),
  status: () => ({ idle: true }), stop: async () => {},
}));
vi.mock('../src/orchestrator/machines/imageInstalls.js', async (load) => ({
  ...await load<typeof import('../src/orchestrator/machines/imageInstalls.js')>(),
  createImageInstalls: () => installer,
}));

const OWNER = 'user-owner';
const dockerfileRelease = buildRelease(/^ARG OPENCLAW_VERSION=(\S+)/m.exec(readFileSync('docker/Dockerfile.runtime', 'utf8'))![1])!;
const as = { 'x-hatchabot-owner': OWNER };

async function world(buildBase?: typeof APP_DEFAULT | ((o: { version?: string; candidate: boolean; logPath: string; engine?: 'none' | 'baked' }) => Promise<{ ok: boolean; error?: string }>), remotes = new Map<string, MockProvider>()) {
  const { store, provider, f, register } = testWorld();
  provider.imageOpenclawVersion = '2026.9.4';
  provider.tags = [
    { tag: 'hatchabot-runtime:latest', imageId: 'img-A' },
    { tag: 'hatchabot-runtime:2026.7.1-2', imageId: 'img-A' },
    { tag: 'hatchabot-runtime:2026.9.4', imageId: 'img-B' },
    { tag: 'hatchabot-runtime:derived-pdf', imageId: 'img-C' },
  ];
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  for (const [id, name] of [['a1', 'Kitchen'], ['a2', 'Garage']] as const) {
    const { runtimeRef } = await provider.provision({ agentId: id, slug: name.toLowerCase(), workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
    await provider.start(runtimeRef);
    store.insertAgent({ id, ownerId: OWNER, name, slug: name.toLowerCase(), state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentRuntimeRef(id, runtimeRef); store.setAgentState(id, 'RUNNING');
  }
  const routes = await register({ remoteProviders: () => remotes, channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any, ...(buildBase ? { buildBase } : {}) });
  return { store, provider, f, routes };
}

describe('GET /v1/runtime/images', () => {
  it('lists every tag with the default first, marks which share its image id, and who follows it', async () => {
    const { f, store } = await world();
    store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');
    const r = (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json();
    expect(r.default).toBe('hatchabot-runtime:latest');
    expect(r.latestImageId).toBe('img-A');
    expect(r.tags[0].tag).toBe('hatchabot-runtime:latest'); expect(r.tags[0].isDefault).toBe(true);
    expect(r.defaultInfo.resolvesTo).toEqual(['hatchabot-runtime:2026.7.1-2']);
    expect(r.tags.slice(1).map((t: any) => t.tag).sort()).toEqual(['hatchabot-runtime:2026.7.1-2', 'hatchabot-runtime:2026.9.4', 'hatchabot-runtime:derived-pdf']);
    expect(r.tags.find((t: any) => t.tag === 'hatchabot-runtime:2026.7.1-2').isLatest).toBe(true);
    const cand = r.tags.find((t: any) => t.tag === 'hatchabot-runtime:2026.9.4');
    expect(cand.isLatest).toBe(false);
    expect(cand.pinned.map((a: any) => a.name)).toEqual(['Garage']);
    expect(r.unpinned.map((a: any) => a.name)).toEqual(['Kitchen']);
  });
  it('shows a pin to a tag that is not built, flagged exists:false', async () => {
    const { f, store } = await world();
    store.setAgentImage('a1', 'hatchabot-runtime:typo');
    const r = (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json();
    expect(r.tags.find((t: any) => t.tag === 'hatchabot-runtime:typo').exists).toBe(false);
  });
  it.each(['example-runtime', 'example-runtime@sha256:' + 'a'.repeat(64)])('resolves the configured default %s on both machines', async pin => {
    vi.stubEnv('HATCHABOT_IMAGE', pin);
    try {
      const runner = new MockProvider();
      const { f, store, provider } = await world(undefined, new Map([['desk:ssh://desk', runner]]));
      store.insertHost({ id: 'desk', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'desk', settings: { dockerHost: 'ssh://desk' }, createdAt: 'now' });
      for (const daemon of [provider, runner]) {
        daemon.tags = [{ tag: 'example-runtime:latest', imageId: 'same' }];
        const real = daemon.currentImageInfo.bind(daemon);
        vi.spyOn(daemon, 'currentImageInfo').mockImplementation(ref => real(ref === pin && pin.includes('@') ? 'same' : ref));
      }
      const list = (await f.inject({ url: '/v1/runtime/images?runnerDefaults=1', headers: as })).json();
      expect(list.default).toBe(pin.includes('@') ? pin : 'example-runtime:latest');
      expect(list.latestImageId).toBe('same');
      expect(list.tags.find((t: { isDefault: boolean }) => t.isDefault).tag).toBe(pin.includes('@') ? pin : 'example-runtime:latest');
      expect(list.runners).toEqual([{ id: 'desk', name: 'desk', status: 'current' }]);
      if (pin.includes('@')) for (const daemon of [provider, runner]) expect(daemon.currentImageInfo).toHaveBeenCalledWith(pin);
    } finally { vi.unstubAllEnvs(); }
  });
  it('is host-owner only', async () => {
    const { f } = await world();
    expect((await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: { 'x-hatchabot-owner': 'user-other' } })).statusCode).toBe(403);
  });
});

describe('"Used by" and the delete agree (HB-0380)', () => {
  const X = 'hatchabot-runtime:2026.9.4'; // img-B, its only tag
  const row = async (f: any, tag = X) => (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json().tags.find((t: any) => t.tag === tag);
  const del = (f: any, tag = X) => f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag), headers: as });
  const refusedFor = async (f: any, name: string, label: RegExp) => {
    const r = await row(f);
    expect(r.blockers.map((b: any) => b.name)).toEqual([name]);
    expect(r.blockers[0].label).toMatch(label);
    expect(r.blockers[0].fix).toBeTruthy();
    const res = await del(f);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain(name);
    expect(res.json().error).toContain(r.blockers[0].fix);
  };

  it.each(['runtime', 'derived'])('a %s Delete leaves the image a local recipe is checking (HB-1321)', async kind => {
    const { f, store, provider } = await world();
    const tag = kind === 'runtime' ? X : 'hatchabot-runtime:derived-pdf';
    if (kind === 'derived') {
      store.upsertDerivedImage({ name: 'pdf', tag, base: X, dockerfile: 'RUN true', createdBy: OWNER });
      store.setDerivedImageStatus('pdf', 'READY', null);
    }
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const inspect = provider.inspectImage.bind(provider);
    vi.spyOn(provider, 'inspectImage').mockImplementation(async ref => {
      if (ref === checkTag(tag)) await held;
      return inspect(ref);
    });
    const build = buildRecipeOn(provider, { tag, base: X, packages: ['jq'], channels: [] });
    try {
      await vi.waitFor(() => expect(provider.inspectImage).toHaveBeenCalledWith(checkTag(tag)));
      const result = kind === 'runtime' ? await del(f) : await f.inject({ method: 'DELETE', url: '/v1/images/pdf', headers: as });
      expect(result.statusCode).toBe(409);
    } finally { release(); }
    expect(await build).toMatchObject({ ok: true, built: true });
    expect(provider.tags.find(t => t.tag === tag)?.imageId).toBe(`built-${checkTag(tag)}`);
  });

  it('lists and deletes a check-only first build after a restart (HB-1945)', async () => {
    const { f, store, provider } = await world();
    const tag = X + '-plus-jq';
    const check = checkTag(tag);
    const build = provider.buildImage.bind(provider);
    let interrupt!: () => void;
    const stop = new Promise<void>(resolve => { interrupt = resolve; });
    vi.spyOn(provider, 'buildImage').mockImplementationOnce(async (...args) => {
      await build(...args);
      await stop;
      throw new Error('interrupted before final tag');
    });
    const building = buildRecipeOn(provider, { tag, base: X, packages: ['jq'], channels: [] });
    try {
      await until('Docker to have the check tag', () => provider.tags.some(t => t.tag === check));
      expect(await row(f, tag)).toBeUndefined();
      expect((await del(f, tag)).statusCode).toBe(409);
    } finally { interrupt(); }
    await expect(building).rejects.toThrow('interrupted before final tag');
    await f.close();

    vi.spyOn(provider, 'listImageTags').mockImplementation(async () => provider.tags.filter(t => t.tag.startsWith('hatchabot-runtime:')));
    expect((await provider.listImageTags()).some(t => t.tag === check)).toBe(false);
    expect((await provider.imagesInUse()).tags.some(t => t.tag === check)).toBe(true);
    const restarted = testWorld({ store, provider });
    await restarted.register();
    try {
      const list = await restarted.f.inject({ url: '/v1/runtime/images', headers: as });
      expect.soft(list.json().tags).toContainEqual(expect.objectContaining({ tag, exists: false, checkOnly: true }));
      expect.soft(list.json().tags.some((t: { tag: string }) => t.tag === check)).toBe(false);
      const imageId = provider.tags.find(t => t.tag === check)!.imageId;
      provider.imageContainers.push({ name: 'leftover', state: 'stopped', imageId });
      expect.soft((await row(restarted.f, tag))?.blockers ?? []).toContainEqual(expect.objectContaining({ name: 'leftover' }));
      expect((await del(restarted.f, tag)).statusCode).toBe(409);
      provider.imageContainers = [];
      const removed = await del(restarted.f, tag);
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json()).toEqual({ removed: tag });
      expect(provider.tags.some(t => t.tag === check || t.tag === tag)).toBe(false);
      expect(await row(restarted.f, tag)).toBeUndefined();
      expect((await del(restarted.f, tag)).statusCode).toBe(409);
    } finally { await restarted.f.close(); }
  });

  it('cleans up a check-only default while protecting the published default (HB-1945)', async () => {
    const { f, provider } = await world();
    const tag = 'hatchabot-runtime:latest';
    provider.tags = provider.tags.filter(t => t.tag !== tag);
    await provider.buildImage(checkTag(tag), 'FROM ' + X, { 'org.hatchabot.rebuilt-from-recipe': '1' });
    expect(await row(f, tag)).toMatchObject({ isDefault: true, exists: false, checkOnly: true });
    const cleanup = () => f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag) + '?checkOnly=1', headers: as });
    expect((await cleanup()).statusCode).toBe(200);
    expect(provider.removed).toEqual([checkTag(tag)]);
    provider.tags.push({ tag, imageId: 'published-default' });
    expect((await cleanup()).statusCode).toBe(409);
    expect((await del(f, tag)).statusCode).toBe(400);
    expect(provider.tags).toContainEqual({ tag, imageId: 'published-default' });
  });

  it('an Install\'s stage on this machine is never a check-only row, nor deleted as one, whatever its image\'s labels (HB-2032)', async () => {
    const { f, provider } = await world();
    // The default carries a recipe build's label, and Install named it by a stage, as one under way does.
    const tag = 'hatchabot-runtime:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d';
    await provider.buildImage('hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d', 'FROM ' + X, { 'org.hatchabot.rebuilt-from-recipe': '1' });
    expect(await row(f, tag)).toBeUndefined();
    const cleanup = await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag) + '?checkOnly=1', headers: as });
    expect(cleanup.statusCode).toBe(409);
    expect(provider.removed).toEqual([]);
    expect(provider.tags.some((t) => t.tag === 'hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d')).toBe(true);
  });

  it('a cleanup requested from a stale row preserves the published image (HB-1945)', async () => {
    const { f, provider } = await world();
    const published = provider.tags.find(t => t.tag === X);
    const res = await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(X) + '?checkOnly=1', headers: as });
    expect(res.statusCode).toBe(409);
    expect(provider.removed).toEqual([]);
    expect(provider.tags.find(t => t.tag === X)).toEqual(published);
  });

  it('holds the recipe turn until its temporary tag has been removed (HB-1321)', async () => {
    const { provider } = await world();
    const turn = imageTagTurn(provider, X);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const remove = provider.removeImageTag.bind(provider);
    vi.spyOn(provider, 'removeImageTag').mockImplementation(async ref => {
      await held;
      await remove(ref);
    });
    const building = buildRecipeOn(provider, { tag: X, base: X, packages: ['jq'], channels: [] });
    try {
      await vi.waitFor(() => expect(provider.removeImageTag).toHaveBeenCalledWith(checkTag(X)));
      expect(turn.busy()).toBe(true);
    } finally { release(); }
    expect(await building).toMatchObject({ ok: true });
    expect(provider.tags.some(t => t.tag === checkTag(X))).toBe(false);
  });

  it.each([false, true])('the image tag is idle as its turn settles (failure %s, HB-1321)', async fails => {
    const turn = imageTagTurn(undefined, X);
    const result = turn.run(async () => { if (fails) throw new Error('build failed'); });
    try {
      await result;
      expect(fails).toBe(false);
    } catch (err) {
      expect(fails).toBe(true);
      expect(err).toEqual(new Error('build failed'));
    }
    expect(turn.busy()).toBe(false);
  });

  it('"nothing" means the delete succeeds', async () => {
    const { f, provider } = await world();
    expect((await row(f)).blockers).toEqual([]);
    expect((await del(f)).statusCode).toBe(200);
    expect(provider.removed).toEqual([X]);
  });
  it('the name a stopped build of it left goes with it, so the image does not live on under that name (HB-1288 review)', async () => {
    const { f, provider } = await world();
    await provider.buildImage(checkTag(X), 'FROM hatchabot-runtime:latest', { 'org.hatchabot.rebuilt-from-recipe': '1' });
    await provider.tagImage(checkTag(X), X);
    const id = provider.tags.find((t) => t.tag === X)!.imageId;
    expect((await row(f)).blockers).toEqual([]);
    expect((await del(f)).statusCode).toBe(200);
    expect(provider.removed).toEqual(['hatchabot-runtime-check:2026.9.4', X]);
    expect(provider.tags.some((t) => t.imageId === id)).toBe(false);
  });
  it('names the stopped container holding a replacement under its last temporary tag (HB-1945)', async () => {
    const { f, provider } = await world();
    await provider.buildImage(checkTag(X), 'FROM hatchabot-runtime:latest', { 'org.hatchabot.rebuilt-from-recipe': '1' });
    const id = provider.tags.find(t => t.tag === checkTag(X))!.imageId;
    expect(id).not.toBe(provider.tags.find(t => t.tag === X)!.imageId);
    provider.imageContainers = [{ name: 'stopped-replacement', state: 'exited', imageId: id }];
    await refusedFor(f, 'stopped-replacement', /leftover/);
    expect(provider.removed).toEqual([]);
  });
  it('preserves another project’s image in the check repository (HB-1945)', async () => {
    const { f, provider } = await world();
    const tag = 'hatchabot-runtime:stable';
    const foreign = { tag: checkTag(tag), imageId: 'another-project' };
    provider.tags.push(foreign);
    expect(await row(f, tag)).toBeUndefined();
    const cleanup = await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag) + '?checkOnly=1', headers: as });
    expect(cleanup.statusCode).toBe(409);
    expect((await del(f, tag)).statusCode).toBe(409);
    provider.tags.push({ tag, imageId: 'runtime' });
    expect((await del(f, tag)).statusCode).toBe(200);
    expect(provider.tags).toContainEqual(foreign);
    expect(provider.removed).toEqual([tag]);
  });
  it('a pinned agent on this machine', async () => {
    const { f, store } = await world();
    store.setAgentImage('a1', X);
    await refusedFor(f, 'Kitchen', /^pinned$/);
    expect((await row(f)).pinned.map((a: any) => a.name)).toEqual(['Kitchen']);
  });
  it('an archived pinned agent, with a way out that does not need the ✕', async () => {
    const { f, store } = await world();
    store.setAgentImage('a1', X); store.setAgentState('a1', 'ARCHIVED');
    await refusedFor(f, 'Kitchen', /archived, pinned/);
    const r = await row(f);
    expect(r.pinned[0].state).toBe('ARCHIVED');
    expect(r.blockers[0].fix).toMatch(/Restore it .* or delete it/);
  });
  it('a pinned agent on a runner', async () => {
    const { f, store } = await world();
    store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'remote-docker', provider: 'mock', name: 'Spare box', settings: {}, createdAt: 'now' } as any);
    store.insertAgent({ id: 'a3', ownerId: OWNER, name: 'Porch', slug: 'porch', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h2', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentState('a3', 'RUNNING'); store.setAgentImage('a3', X);
    await refusedFor(f, 'Porch', /pinned, on Spare box/);
    expect((await row(f)).pinned[0].runner).toBe('Spare box');
  });
  it('a class on the image, this account', async () => {
    const { f, store } = await world();
    store.upsertAgentClass({ id: 'c1', ownerId: OWNER, name: 'Helpers', image: X });
    await refusedFor(f, 'Helpers', /^class$/);
  });
  it("another account's class and pinned agent are marked as such", async () => {
    const { f, store } = await world();
    store.upsertAgentClass({ id: 'c2', ownerId: 'user-other', name: 'Neighbours', image: X });
    await refusedFor(f, 'Neighbours', /class, another account/);
    const r = await row(f);
    expect(r.classes[0].mine).toBe(false);
    expect(r.blockers[0].mine).toBe(false);
  });
  it('a derived image built on it', async () => {
    const { f, store } = await world();
    store.upsertDerivedImage({ name: 'pdf', tag: 'hatchabot-runtime:derived-pdf', base: X, dockerfile: 'RUN true', createdBy: OWNER });
    await refusedFor(f, 'pdf', /derived image/);
  });
  it("an archived agent's container, with no pin (the reported case)", async () => {
    const { f, store, provider } = await world();
    provider.imageContainers = [{ name: store.getAgent('a1')!.runtimeRef!, imageId: 'img-B', state: 'exited' }];
    store.setAgentState('a1', 'ARCHIVED');
    await refusedFor(f, 'Kitchen', /archived, container/);
    expect((await row(f)).blockers[0].fix).toMatch(/Restore and rebuild it.* or delete it/);
  });
  it('a container with no agent is a leftover, under its own name', async () => {
    const { f, provider } = await world();
    provider.imageContainers = [{ name: 'hatchabot-gone-1', imageId: 'img-B', state: 'exited' }];
    await refusedFor(f, 'hatchabot-gone-1', /leftover container/);
    expect((await row(f)).blockers[0].fix).toContain('docker rm hatchabot-gone-1');
  });
  it('a pinned agent and its container are one blocker', async () => {
    const { f, store, provider } = await world();
    store.setAgentImage('a1', X);
    provider.imageContainers = [{ name: store.getAgent('a1')!.runtimeRef!, imageId: 'img-B', state: 'running' }];
    await refusedFor(f, 'Kitchen', /^pinned$/);
  });
  it('a container is no blocker while another tag shares the image: Docker only removes the name', async () => {
    const { f, provider } = await world();
    provider.imageContainers = [{ name: 'hatchabot-on-a', imageId: 'img-A', state: 'running' }];
    const shared = 'hatchabot-runtime:2026.7.1-2'; // img-A, also :latest
    expect((await row(f, shared)).blockers).toEqual([]);
    expect((await del(f, shared)).statusCode).toBe(200);
  });
  it('when Docker cannot be asked the list says so, and the delete still gets its answer from Docker', async () => {
    const { f, store, provider } = await world();
    provider.imagesInUseFails = 1;
    const list = (await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json();
    expect(list.containersChecked).toBe(false);
    expect(list.tags.length).toBeGreaterThan(0);
    provider.imageContainers = [{ name: store.getAgent('a1')!.runtimeRef!, imageId: 'img-B', state: 'exited' }];
    // The first look fails, Docker refuses, the second look names the holder.
    provider.imagesInUseFails = 1;
    const named = await del(f);
    expect(named.statusCode).toBe(409);
    expect(named.json().error).toContain('Kitchen');
    // Neither look works: Docker's own words, not a success.
    provider.imagesInUseFails = 2;
    const blind = await del(f);
    expect(blind.statusCode).toBe(409);
    expect(blind.json().error).toMatch(/container/);
    expect(provider.removed).toEqual([]);
    expect((await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json().containersChecked).toBe(true);
  });
  it('a derived image with its own row is refused the same way by its own delete', async () => {
    const { f, store } = await world();
    store.upsertDerivedImage({ name: 'pdf', tag: 'hatchabot-runtime:derived-pdf', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
    store.setAgentImage('a1', 'hatchabot-runtime:derived-pdf'); store.setAgentState('a1', 'ARCHIVED');
    const res = await f.inject({ method: 'DELETE', url: '/v1/images/pdf', headers: as });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('Kitchen');
  });
});

describe('LocalDockerProvider.imagesInUse (HB-0380)', () => {
  const stubbed = (inspect: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-images-in-use-'));
    const stub = join(dir, 'docker');
    writeFileSync(stub, `#!/bin/sh
case "$1" in
  images) printf 'aaaaaaaaaaaa|hatchabot-runtime:old\nbbbbbbbbbbbb|<none>:<none>\n' ;;
  ps) printf 'id-one\nid-gone\n' ;;
  inspect) ${inspect} ;;
esac
`);
    chmodSync(stub, 0o755);
    return { provider: new LocalDockerProvider({ volumeEvent: () => {}, docker: stub }), done: () => rmSync(dir, { recursive: true, force: true }) };
  };
  it('matches long container image ids to the short ones of `docker images`, and leaves out untagged images', async () => {
    const { provider, done } = stubbed(`printf '/hatchabot-one|sha256:aaaaaaaaaaaa0000|exited\\n'`);
    expect(await provider.imagesInUse()).toEqual({
      tags: [{ tag: 'hatchabot-runtime:old', imageId: 'aaaaaaaaaaaa' }],
      containers: [{ name: 'hatchabot-one', imageId: 'aaaaaaaaaaaa', state: 'exited' }],
    });
    done();
  });
  it('a container removed since `ps` is not a failure; Docker failing is', async () => {
    const gone = stubbed(`printf '/hatchabot-one|sha256:aaaaaaaaaaaa0000|running\\n'; echo 'Error: No such object: id-gone' >&2; exit 1`);
    expect((await gone.provider.imagesInUse()).containers.map((c) => c.name)).toEqual(['hatchabot-one']);
    gone.done();
    const broken = stubbed(`echo 'daemon error' >&2; exit 1`);
    await expect(broken.provider.imagesInUse()).rejects.toThrow();
    broken.done();
  });
});

describe('POST /v1/runtime/images/promote', () => {
  it('retags a built candidate as the default and names the followers', async () => {
    const { f, provider, store } = await world();
    store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4'); // pinned: not a follower
    const res = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.9.4' } });
    expect(res.statusCode).toBe(200);
    expect(provider.tags.find(t => t.tag === 'hatchabot-runtime:latest')?.imageId).toBe('img-B');
    expect(res.json().followers.map((a: any) => a.name)).toEqual(['Kitchen']);
  });
  it('moves the exact image on a connected runner and reports an offline runner again when the page reloads', async () => {
    const desk = new MockProvider(), shed = new MockProvider();
    const base = 'hatchabot-runtime:latest', tag = 'hatchabot-runtime:2026.9.4';
    desk.tags = [{ tag: base, imageId: 'img-A' }, { tag, imageId: 'other-image' }, { tag: 'hatchabot-runtime:copy', imageId: 'img-B' }];
    shed.tags = [{ tag: base, imageId: 'img-A' }];
    const offline = vi.spyOn(shed, 'listImageTags').mockRejectedValue(new Error('offline'));
    const { f, store } = await world(undefined, new Map([['desk:ssh://desk', desk], ['shed:ssh://shed', shed]]));
    for (const id of ['desk', 'shed']) store.insertHost({ id, ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: id, settings: { dockerHost: `ssh://${id}` }, createdAt: 'now' });
    store.setAgentHost('a1', 'desk'); store.setAgentHost('a2', 'shed');
    const res = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag } });
    expect(res.statusCode, res.body).toBe(200);
    expect(desk.tags.find(t => t.tag === base)?.imageId).toBe('img-B');
    expect(shed.tags.find(t => t.tag === base)?.imageId).toBe('img-A');
    expect(res.json().followers.map((a: { id: string }) => a.id)).toEqual(['a1']);
    expect(res.json().runners).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'desk', status: 'current' }), expect.objectContaining({ id: 'shed', status: 'unconfirmed' })]));
    offline.mockRestore();
    const list = await f.inject({ url: '/v1/runtime/images?runnerDefaults=1', headers: as });
    expect(list.json().unpinned).toEqual([]);
    expect(list.json().confirmedFollowers).toBe(1);
    expect(list.json().runners).toContainEqual({ id: 'shed', name: 'shed', status: 'behind' });
  });

  it('checks the selected ID even when its tag moves before inspection', async () => {
    const { f, provider, store } = await world();
    const tag = 'hatchabot-runtime:candidate';
    provider.tags.push({ tag, imageId: 'old', openclawVersion: '2026.7.1' });
    provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.9.4' });
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.7.1' });
    const inspect = vi.spyOn(provider, 'currentImageInfo');
    const list = provider.listImageTags.bind(provider);
    vi.spyOn(provider, 'listImageTags').mockImplementationOnce(async () => {
      const listed = await list();
      provider.tags = [...listed.filter(t => t.tag !== tag),
        { tag: 'hatchabot-runtime:older', imageId: 'old', openclawVersion: '2026.7.1' },
        { tag, imageId: 'new', openclawVersion: '2026.9.4' }];
      return listed;
    });
    const response = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/2026\.7\.1.*cannot read.*Kitchen/);
    expect(inspect).toHaveBeenCalledWith('old');
    expect(inspect).not.toHaveBeenCalledWith(tag);
    expect(provider.tagged).toEqual([]);
  });
  it('refuses a candidate whose version cannot be inspected', async () => {
    const { f, provider } = await world();
    vi.spyOn(provider, 'currentImageInfo').mockResolvedValue({});
    const response = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.9.4' } });
    expect(response.statusCode).toBe(409);
    expect(provider.tagged).toEqual([]);
  });
  it.each(['absent', 'wrong CPU', 'already tagged for wrong CPU', 'busy', 'tag did not stick'])('leaves the runner behind or busy without installing: %s', async (why) => {
    const runner = new MockProvider();
    const base = 'hatchabot-runtime:latest';
    runner.tags = [{ tag: base, imageId: why === 'already tagged for wrong CPU' ? 'img-B' : 'old' }];
    if (why !== 'absent') runner.tags.push({ tag: 'hatchabot-runtime:copy', imageId: 'img-B' });
    runner.daemonPlatform = async () => why.includes('CPU') ? 'linux/arm64' : 'linux/amd64';
    if (why === 'tag did not stick') vi.spyOn(runner, 'tagImage').mockResolvedValue();
    installer.underWay.mockImplementation(id => why === 'busy' && id === 'desk');
    try {
      const { f, store, provider } = await world(undefined, new Map([['desk:ssh://desk', runner]]));
      store.insertHost({ id: 'desk', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'desk', settings: { dockerHost: 'ssh://desk' }, createdAt: 'now' });
      store.setAgentHost('a2', 'desk');
      const res = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.9.4' } });
      expect(res.statusCode, res.body).toBe(200);
      expect(provider.tags.find(t => t.tag === base)?.imageId).toBe('img-B');
      expect(res.json().runners[0].status).toBe(why === 'busy' ? 'installing' : 'behind');
      expect(res.json().followers.map((a: { id: string }) => a.id)).toEqual(['a1']);
      expect(runner.tagged).toEqual([]);
      expect(installer.start).not.toHaveBeenCalled();
    } finally { installer.underWay.mockImplementation(() => false); installer.start.mockClear(); }
  });

  describe("a runner's default under an id of its own (HB-2130)", () => {
    const files = (top: string) => ['sha256:' + '1'.repeat(64), 'sha256:' + top.repeat(64)];
    /** The label of the same OpenClaw as `release` built it ('' = built on a machine). */
    const built = (release: string, node = 'node:24') => formatBuildInputs({
      openclaw: '2026.9.8', engine: 'none', packages: [], node, channels: ['discord', 'slack'], channelPlugins: '2026.9.8',
      plugins: [], pluginInstall: 'npm', embedPlugin: '', claudeCode: '', byHand: [], release,
    });
    const mine = {
      tag: 'hatchabot-runtime:latest', imageId: 'img-here', openclawVersion: '2026.9.8', extraPackages: ['jq'],
      buildInputs: built('2.211.1'), layers: files('2'), config: 'v1:' + 'c'.repeat(64),
    };
    /** This machine, its default `here`, and a runner on `cpu` whose default is `there` under another id; Garage runs on it. */
    async function withRunner(cpu: string, there: Partial<typeof mine>, here: Partial<typeof mine> = {}) {
      const runner = new MockProvider();
      runner.platform = cpu;
      runner.tags = [{ ...mine, ...there, imageId: 'img-there' }];
      const w = await world(undefined, new Map([['desk:ssh://desk', runner]]));
      w.provider.tags = [{ ...mine, ...here }, { ...mine, ...here, tag: 'hatchabot-runtime:2026.9.8' }];
      w.store.insertHost({ id: 'desk', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: 'desk', settings: { dockerHost: 'ssh://desk' }, createdAt: 'now' });
      w.store.setAgentHost('a2', 'desk');
      const listed = async () => (await w.f.inject({ url: '/v1/runtime/images?runnerDefaults=1', headers: as })).json();
      const promoted = () => w.f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.9.8' } });
      return { runner, listed, promoted };
    }

    it.each([
      ['its Docker keeps images another way: the same files, run the same way', 'linux/amd64', {}],
      ['it is on another CPU: the published image of the same OpenClaw and packages', 'linux/arm64', { layers: files('3'), config: 'v1:' + 'd'.repeat(64), buildInputs: built('2.211.1', 'node:22') }],
    ])('is current, on the page and after a Promote, when %s', async (_why, cpu, there) => {
      const { runner, listed, promoted } = await withRunner(cpu, there);
      expect(await listed()).toMatchObject({ runners: [{ id: 'desk', name: 'desk', status: 'current' }], confirmedFollowers: 2 });
      const res = await promoted();
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().runners).toEqual([{ id: 'desk', name: 'desk', status: 'current' }]);
      expect(res.json().followers.map((a: { id: string }) => a.id).sort()).toEqual(['a1', 'a2']);
      expect(runner.tagged).toEqual([]);
    });

    it.each([
      ['another CPU, an older OpenClaw', 'linux/arm64', { openclawVersion: '2026.9.6' }, {}],
      ["another CPU, without this machine's extra packages", 'linux/arm64', { extraPackages: [] }, {}],
      ['another CPU, neither image saying its OpenClaw', 'linux/arm64', { openclawVersion: undefined }, { openclawVersion: undefined }],
      ['the same CPU, an image built again here since', 'linux/amd64', { layers: files('3') }, {}],
      ['the same CPU, the same files run another way', 'linux/amd64', { config: 'v1:' + 'd'.repeat(64) }, {}],
      ['the same CPU, neither image saying its files', 'linux/amd64', { layers: undefined }, { layers: undefined }],
    ])('is behind when it is another image: %s', async (_why, cpu, there, here) => {
      const { listed } = await withRunner(cpu, there, here);
      expect(await listed()).toMatchObject({ runners: [{ id: 'desk', name: 'desk', status: 'behind' }], confirmedFollowers: 1 });
    });

    // Every release since v2.161.0 has the same OpenClaw; a later one's build of it is better (v2.208.0: no Linux capability).
    it.each([
      ['2.207.0', '2.211.1', 'behind'],
      ['2.211.1', '2.211.1', 'current'],
      ['2.211.1', '2.207.0', 'current'], // just installed there: an upgrade here does not fetch the same OpenClaw again
      ['2.211.1', '', 'current'], // this machine's own build
      ['', '2.211.1', 'behind'],
      [undefined, '2.211.1', 'behind'], // from before the label
      ['2.99.0', '2.211.1', 'behind'],
    ])('on another CPU, built for release %j there and %j here, is %s, on the page and after a Promote', async (theirs, ours, status) => {
      const { runner, listed, promoted } = await withRunner('linux/arm64',
        { layers: files('3'), buildInputs: theirs === undefined ? undefined : built(theirs) }, { buildInputs: built(ours) });
      const follow = status === 'current' ? ['a1', 'a2'] : ['a1'];
      expect(await listed()).toMatchObject({ runners: [{ id: 'desk', name: 'desk', status }], confirmedFollowers: follow.length });
      const res = await promoted();
      expect(res.json().runners).toEqual([{ id: 'desk', name: 'desk', status }]);
      expect(res.json().followers.map((a: { id: string }) => a.id).sort()).toEqual(follow);
      expect(runner.tagged).toEqual([]);
    });

    it('is behind when it is built for another CPU than its machine has', async () => {
      const { runner, listed } = await withRunner('linux/arm64', {});
      runner.daemonPlatform = async () => 'linux/riscv64';
      expect((await listed()).runners).toEqual([{ id: 'desk', name: 'desk', status: 'behind' }]);
    });

    it('pinned by its digest, is current wherever that image is, and behind on a runner that has not pulled it', async () => {
      const pin = 'example-runtime@sha256:' + 'a'.repeat(64);
      vi.stubEnv('HATCHABOT_IMAGE', pin);
      try {
        const { runner, listed } = await withRunner('linux/amd64', { tag: pin, layers: undefined }, { tag: pin, layers: undefined });
        expect((await listed()).runners).toEqual([{ id: 'desk', name: 'desk', status: 'current' }]);
        // As Docker answers for an image it does not have.
        vi.spyOn(runner, 'currentImageInfo').mockResolvedValue({});
        expect((await listed()).runners).toEqual([{ id: 'desk', name: 'desk', status: 'behind' }]);
      } finally { vi.unstubAllEnvs(); }
    });
  });

  it('upward across 2026.8 is the normal path; only an older default could strand migrated agents', async () => {
    // 2026-10-07: the guard was inverted and refused promoting 2026.9.8 over agents still on 2026.7.
    const { f, provider, store } = await world();
    provider.tags.push({ tag: 'hatchabot-runtime:2026.9.8', imageId: 'img-D', openclawVersion: '2026.9.8' });
    provider.tags.find((t) => t.tag === 'hatchabot-runtime:2026.7.1-2')!.openclawVersion = '2026.7.1-2';
    const ref = (id: string) => store.getAgent(id)!.runtimeRef!;
    provider.infoOverride.set(ref('a1'), { openclawVersion: '2026.7.1-2' });
    provider.infoOverride.set(ref('a2'), { openclawVersion: '2026.9.6' });
    const up = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.9.8' } });
    expect(up.statusCode).toBe(200);
    // Back below 2026.8 with an agent already on 2026.9: refused, naming it.
    const down = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.7.1-2' } });
    expect(down.statusCode).toBe(409);
    expect(down.json().error).toMatch(/Garage/);
    expect(down.json().error).not.toMatch(/Kitchen/);
  });
  it('an archived follower already on 2026.8+ also stops a promote below the line (its restore runs the default)', async () => {
    const { f, provider, store } = await world();
    provider.tags.find((t) => t.tag === 'hatchabot-runtime:2026.7.1-2')!.openclawVersion = '2026.7.1-2';
    const ref = (id: string) => store.getAgent(id)!.runtimeRef!;
    provider.infoOverride.set(ref('a1'), { openclawVersion: '2026.7.1-2' });
    provider.infoOverride.set(ref('a2'), { openclawVersion: '2026.9.6' });
    store.setAgentState('a2', 'STOPPED'); store.setAgentState('a2', 'ARCHIVED');
    const down = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: 'hatchabot-runtime:2026.7.1-2' } });
    expect(down.statusCode).toBe(409);
    expect(down.json().error).toMatch(/Garage/);
    expect(provider.tagged).toEqual([]);
  });
  it('with HATCHABOT_IMAGE pinned to a version tag or a digest, Promote is refused and says to change the setting first; nothing is retagged (HB-1256)', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    try {
      for (const [pin, why] of [
        ['hatchabot-runtime:2026.9.4', 'promoting would retag that pin, so every agent that runs it would move onto another image at its next rebuild'],
        ['hatchabot-runtime@sha256:' + 'a'.repeat(64), 'a digest cannot be retagged'],
      ] as const) {
        process.env.HATCHABOT_IMAGE = pin;
        const { f, provider, store } = await world();
        store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');
        const words = `Promote is off while HATCHABOT_IMAGE pins the fleet default to ${pin}: ${why}. To promote, set HATCHABOT_IMAGE in .env to hatchabot-runtime:latest (which the agents with no pin then run) and restart Hatchabot first.`;
        for (const tag of ['hatchabot-runtime:2026.7.1-2', 'hatchabot-runtime:latest']) {
          const res = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag } });
          expect(res.statusCode, `${pin} ${tag}`).toBe(409);
          expect(res.json().error).toBe(words);
        }
        expect(provider.tagged).toEqual([]);
        // The image list says so too, for the page to say before anyone confirms a promote.
        expect((await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json().promoteRefused).toBe(words);
      }
      // A default that is a repository's :latest, named or not, is no pin.
      for (const free of ['hatchabot-runtime:latest', 'hatchabot-runtime', 'registry.example:5000/family/runtime']) {
        process.env.HATCHABOT_IMAGE = free;
        const { f } = await world();
        expect((await f.inject({ method: 'GET', url: '/v1/runtime/images', headers: as })).json().promoteRefused, free).toBeNull();
      }
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });
  // Review (HB-1256): under the pin these still said to promote, which it refuses.
  it('with HATCHABOT_IMAGE pinned to a version tag, a candidate with extras and deleting the default say what makes another image the default, not Promote (HB-1256)', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    const tryBoth = async (f: any, pin: string) => ({
      extras: (await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false, packages: 'jq' } })).json(),
      gone: (await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(pin), headers: as })).json(),
    });
    try {
      const pin = 'hatchabot-runtime:2026.9.4';
      process.env.HATCHABOT_IMAGE = pin;
      expect(await tryBoth((await world()).f, pin)).toEqual({
        extras: { error: `An image with extra packages is built as a candidate; try it on one agent. Promote is off while HATCHABOT_IMAGE pins the fleet default to ${pin}: to make it the default, set HATCHABOT_IMAGE in .env to its tag and restart Hatchabot.` },
        gone: { error: 'That is the fleet default, as HATCHABOT_IMAGE pins it: set HATCHABOT_IMAGE in .env to another image and restart Hatchabot first.' },
      });
      delete process.env.HATCHABOT_IMAGE;
      expect(await tryBoth((await world()).f, 'hatchabot-runtime:latest')).toEqual({
        extras: { error: 'An image with extra packages is built as a candidate; try it on one agent, then promote it.' },
        gone: { error: 'That is the fleet default — promote another image first.' },
      });
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });

  it('refuses the default itself, derived images, unknown tags and bad refs', async () => {
    const { f } = await world();
    const post = (tag: string) => f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag } });
    expect((await post('hatchabot-runtime:latest')).statusCode).toBe(400);
    expect((await post('hatchabot-runtime:derived-pdf')).statusCode).toBe(400);
    expect((await post('hatchabot-runtime:nope')).statusCode).toBe(404);
    expect((await post('--privileged')).statusCode).toBe(400);
  });
});

describe('runtime guards (audit 15)', () => {
  it('history/delete only touch the runtime repo; build refuses latest/derived versions', async () => {
    const { f } = await world();
    expect((await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent('postgres:16'), headers: as })).statusCode).toBe(400);
    expect((await f.inject({ method: 'GET', url: '/v1/runtime/images/' + encodeURIComponent('postgres:16') + '/history', headers: as })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: 'latest', candidate: true } })).statusCode).toBe(400);
    const derived = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: 'derived-x' } });
    expect(derived.statusCode).toBe(400);
    // Said as it is: no word of Promote, which a pinned HATCHABOT_IMAGE turns off (HB-1454).
    expect(derived.json().error).toBe('Name the OpenClaw version to build, such as 2026.9.8: "latest" and "derived-" names are image tags, not versions.');
  });
});

describe('image history + delete', () => {
  it('shows build steps and removes a tag only when nothing depends on it', async () => {
    const { f, provider, store } = await world();
    const hist = await f.inject({ method: 'GET', url: '/v1/runtime/images/' + encodeURIComponent('hatchabot-runtime:2026.9.4') + '/history', headers: as });
    expect(hist.json().steps[0].step).toMatch(/openclaw/);
    const del = (tag: string) => f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag), headers: as });
    expect((await del('hatchabot-runtime:latest')).statusCode).toBe(400);
    // A derived image that still has its row is deleted from THERE (that path
    // also forgets its Dockerfile); one whose row is gone is a leftover this
    // route must take — see 'deleting a derived image tag' below.
    store.upsertDerivedImage({ name: 'pdf', tag: 'hatchabot-runtime:derived-pdf', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
    expect((await del('hatchabot-runtime:derived-pdf')).statusCode).toBe(400);
    store.deleteDerivedImage('pdf');
    store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');
    expect((await del('hatchabot-runtime:2026.9.4')).statusCode).toBe(409); // pinned
    store.setAgentImage('a2', null);
    expect((await del('hatchabot-runtime:2026.9.4')).statusCode).toBe(200);
    expect(provider.removed).toEqual(['hatchabot-runtime:2026.9.4']);
    expect((await del('hatchabot-runtime:2026.9.4')).statusCode).toBe(409); // gone: docker, and the mock as it does, refuses a name it does not have
  });
});

describe('POST /v1/runtime/build', () => {
  it('a refused historical claim and result retry leave a newer build running', async () => {
    let release!: (r: { ok: boolean }) => void;
    const { store, provider, f, routes } = await world(() => new Promise(r => { release = r; }));
    const build = () => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { candidate: true, version: '2026.7.9' } });
    store.insertOperation({ id: 'old-build', agentId: null, hostId: 'h1', kind: 'base-build', bootId: 'old', status: 'running',
      requestedAt: 'then', updatedAt: 'then', params: { tag: 'candidate', latest: 'fleet:latest' } });
    const update = store.updateOperation.bind(store);
    let refuse = 'running';
    vi.spyOn(store, 'updateOperation').mockImplementation((id, patch) => {
      if (id === 'old-build' && patch.status === refuse) throw new Error('fixture refused write');
      return update(id, patch);
    });
    vi.spyOn(provider, 'inspectImage').mockResolvedValue({ id: 'same', labels: {}, layers: [], user: 'node' });
    try {
      await routes.resumeOperations();
      expect(store.getOperation('old-build')?.status).toBe('interrupted');
      expect((await build()).statusCode).toBe(202);
      refuse = 'succeeded';
      const timer = routes.startOperationRetryLoop(5);
      try {
        await vi.waitFor(() => expect(store.getOperation('old-build')?.status).toBe('running'));
        expect((await build()).statusCode).toBe(409);
        refuse = '';
        await vi.waitFor(() => expect(store.getOperation('old-build')?.status).toBe('succeeded'));
        expect((await build()).statusCode).toBe(409);
      } finally { clearInterval(timer); }
    } finally { release?.({ ok: true }); await routes.stop(); await f.close(); }
  });

  it('runs the base build through the hook, reports progress and refuses a second concurrent build', async () => {
    let release!: (r: { ok: boolean }) => void;
    const { f } = await world(() => new Promise((r) => { release = r; }));
    const start = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.9', candidate: true } });
    expect(start.statusCode).toBe(202);
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: {} })).statusCode).toBe(409);
    expect((await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json().running).toBe(true);
    release({ ok: true }); await new Promise((r) => setTimeout(r, 10));
    const done = (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
    expect(done.running).toBe(false); expect(done.ok).toBe(true); expect(done.version).toBe('2026.7.9');
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: 'x;rm -rf /' } })).statusCode).toBe(400);
  });

  it('a build made the default is held to Promote\'s check: none older than followers already on 2026.8+ (HB-1063)', async () => {
    const seen: Array<{ version?: string; candidate: boolean }> = [];
    const { f, store, provider } = await world(async (o) => { seen.push(o); return { ok: true }; });
    provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.6' });
    const down = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } });
    expect(down.statusCode).toBe(409);
    expect(down.json().error).toBe('Made the default, OpenClaw 2026.7.1-2 cannot read the data of agents already on 2026.8 or newer (Garage). Pin those agents to their current image first, or build it as a candidate.');
    // An archived follower too: a restore runs the default.
    store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');
    store.insertAgent({ id: 'a3', ownerId: OWNER, name: 'Attic', slug: 'attic', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentRuntimeRef('a3', 'mock://attic'); store.setAgentState('a3', 'RUNNING'); store.setAgentState('a3', 'STOPPED'); store.setAgentState('a3', 'ARCHIVED');
    provider.infoOverride.set('mock://attic', { openclawVersion: '2026.9.8' });
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } })).json().error).toMatch(/\(Attic\)/);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([]);
    // As a candidate it touches no default, so it builds.
    const trial = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: true } });
    expect(trial.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.map((o) => o.candidate)).toEqual([true]);
  });

  // Its follower check awaits each follower's OpenClaw: what pins or takes
  // the output tag meanwhile is asked about again in the tick the build would
  // start, and refuses it before Docker starts (HB-1966 review, 22).
  it.each(['pinned', 'claimed'] as const)('an output tag %s while the follower check waits refuses the build as the check ends, before Docker starts (HB-1966)', async (how) => {
    const buildBase = vi.fn(async () => ({ ok: true }));
    const { f, store, provider } = await world(buildBase);
    const tag = 'hatchabot-runtime:2026.7.1-2';
    for (const id of ['a1', 'a2']) provider.infoOverride.set(store.getAgent(id)!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
    let resume!: () => void;
    const paused = new Promise<void>((r) => { resume = r; });
    const asked = vi.fn();
    const info = provider.info.bind(provider);
    vi.spyOn(provider, 'info').mockImplementation(async (ref) => { asked(ref); await paused; return info(ref); });
    let letGo = () => {};
    let claim: Promise<void> | undefined;
    try {
      const building = f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } });
      await until('the follower check to read a follower', () => asked.mock.calls.length);
      if (how === 'pinned') store.setAgentImage('a1', tag);
      else claim = imageTagTurn(provider, tag, { here: true }).run(() => new Promise<void>((r) => { letGo = r; }));
      resume();
      const res = await building;
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toMatch(how === 'pinned' ? /is pinned by Kitchen/ : /is in use here just now/);
      expect((await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json().running).toBeFalsy();
      expect(buildBase).not.toHaveBeenCalled();
    } finally { resume(); letGo(); await claim; await f.close(); }
  });

  it('a build onto a tag an agent or class pins is refused for every kind of build, not only the plain version (HB-1074)', async () => {
    let builds = 0;
    const { f, store } = await world(async () => { builds++; return { ok: true }; });
    const build = (payload: Record<string, unknown>) => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload });
    store.setAgentImage('a1', 'hatchabot-runtime:2026.7.1-2-plus-curl');
    store.setAgentState('a1', 'STOPPED'); store.setAgentState('a1', 'ARCHIVED'); // archived: a restore runs its pin
    const extras = await build({ version: '2026.7.1-2', packages: 'curl' });
    expect(extras.statusCode).toBe(409);
    expect(extras.json().error).toBe('hatchabot-runtime:2026.7.1-2-plus-curl is pinned by Kitchen; rebuilding it would change what they run. Unpin them first, or build another version.');
    // A long list's tag ends in its checksum, as the script names it.
    const long = 'libicu-dev libssl-dev libsqlite3-dev build-essential curl';
    store.upsertAgentClass({ id: 'c1', ownerId: OWNER, name: 'Builders', image: 'hatchabot-runtime:2026.7.1-2-plus-libicu-dev-libssl-dev-libsqlite3-dev-bui-1430943702' });
    expect((await build({ version: '2026.7.1-2', packages: long })).json().error).toMatch(/is pinned by class Builders;/);
    // Another list, or the plain version, writes another tag.
    expect((await build({ version: '2026.7.1-2', packages: 'jq' })).statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 10));
    expect(builds).toBe(1);
  });

  it("GET /v1/runtime/build/check says what POST /v1/runtime/build would refuse, for a build made outside the app, and changes nothing (HB-1428 review)", async () => {
    let builds = 0;
    const { f, store, provider } = await world(async () => { builds++; return { ok: true }; });
    const check = (q: string, headers: Record<string, string> = as) => f.inject({ method: 'GET', url: `/v1/runtime/build/check?${q}`, headers });
    // Pinned by an archived agent, which the image listing a CLI read leaves out of a tag no longer built.
    store.setAgentImage('a1', 'hatchabot-runtime:2026.9.8');
    store.setAgentState('a1', 'STOPPED'); store.setAgentState('a1', 'ARCHIVED');
    const pinned = await check('tag=hatchabot-runtime%3A2026.9.8&version=2026.9.8&candidate=1');
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json()).toEqual({ refused: 'hatchabot-runtime:2026.9.8 is pinned by Kitchen; rebuilding it would change what they run. Unpin them first, or build another version.' });
    // Made the default: held to the 2026.8 line, as the app's build is.
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.6' });
    expect((await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2')).json()).toEqual({ refused: 'Made the default, OpenClaw 2026.7.1-2 cannot read the data of agents already on 2026.8 or newer (Garage). Pin those agents to their current image first, or build it as a candidate.' });
    expect((await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2&candidate=1')).json()).toEqual({ refused: null });
    // The machine's owner's to ask; a tag or version that is not one is refused.
    expect((await check('tag=hatchabot-runtime%3A2026.9.6&candidate=1', { 'x-hatchabot-owner': 'user-other' })).statusCode).toBe(403);
    expect((await check('tag=not%20a%20tag')).statusCode).toBe(400);
    expect((await check('tag=hatchabot-runtime%3A2026.9.6&version=..%2Fx')).statusCode).toBe(400);
    await new Promise((r) => setTimeout(r, 10));
    expect(builds).toBe(0);
  });

  it('the CLI post-build check retains the selected engine when inspection loses the label', async () => {
    const { f, provider } = await world();
    provider.currentImageInfo = async () => ({});
    for (const [version, engine] of [['2026.9.8', undefined], ['2026.9.8', 'none'], ['2026.7.1', 'none']] as const) {
      const query = new URLSearchParams({ tag: 'hatchabot-runtime:' + version, version, built: '1' });
      if (engine) query.set('engine', engine);
      const r = await f.inject({ url: '/v1/runtime/build/check?' + query, headers: as });
      expect(r.json()).toMatchObject({ built: true, refused: expect.stringContaining('shared service is off') });
    }
  });
  it('GET /v1/runtime/build/check?built=1 asks what a default build is asked as it ends: an engine-free image with the shared service off, agents it would strand, not the pins (HB-1450 review)', async () => {
    const { f, store, provider } = await world(async () => ({ ok: true }));
    const check = async (q: string) => (await f.inject({ method: 'GET', url: `/v1/runtime/build/check?${q}`, headers: as })).json();
    // Both on 2026.7 data, as read (one unread keeps the default: HB-2031).
    for (const id of ['a1', 'a2']) provider.infoOverride.set(store.getAgent(id)!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
    // Kitchen pinned to the tag it built: its tag names the new image by now, so no refusal.
    store.setAgentImage('a1', 'hatchabot-runtime:2026.7.1-2');
    expect(await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2')).toEqual({ refused: expect.stringMatching(/is pinned by Kitchen/) });
    // Said to be the once-built answer: a service from before it answers the check above, which the CLI does not take.
    expect(await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2&built=1')).toEqual({ refused: null, built: true });
    // Built engine-free, with the shared memory service off: no agent could be built on it.
    provider.imageEmbedEngine = 'none';
    expect(await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2&built=1')).toEqual({ refused: 'it has no memory search engine of its own and the shared service is off, so no agent could be built on it. It is kept as hatchabot-runtime:2026.7.1-2: turn the service on (Settings → Hosts), then promote it.', built: true });
    // The check before the build does not ask that: the image is not built yet.
    store.setAgentImage('a1', null);
    expect(await check('tag=hatchabot-runtime%3A2026.9.4&version=2026.9.4')).toEqual({ refused: null });
    // An agent that reached 2026.8 or newer meanwhile, made the default: refused as the app's build is.
    provider.imageEmbedEngine = 'baked';
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.6' });
    expect(await check('tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2&built=1')).toEqual({ refused: 'OpenClaw 2026.7.1-2 cannot read the data of agents that reached 2026.8 or newer while it built (Garage). It is kept as hatchabot-runtime:2026.7.1-2: pin those agents to their current image, then promote it.', built: true });
    // A candidate moves nothing: there is nothing to ask once it is built.
    expect((await f.inject({ method: 'GET', url: '/v1/runtime/build/check?tag=hatchabot-runtime%3A2026.9.4&candidate=1&built=1', headers: as })).statusCode).toBe(400);
    expect(provider.tagged).toEqual([]);
  });

  it('a default build older than 2026.8 keeps the default while a follower\'s OpenClaw version cannot be read, and GET /v1/runtime/build and the CLI\'s check say which agent (HB-2031)', async () => {
    let finish!: (r: { ok: boolean }) => void;
    const { f, store, provider } = await world(() => new Promise((r) => { finish = r; }));
    const kitchen = store.getAgent('a1')!.runtimeRef!;
    provider.infoOverride.set(kitchen, { openclawVersion: '2026.9.6' });   // already migrated past 2026.8
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
    // Kitchen's inspect fails while `unread` is set, as a busy Docker's does (whoever else asks meanwhile):
    // it answers nothing, as the Docker provider's inspect does for any failure.
    let unread = false;
    const inspect = provider.info.bind(provider);
    provider.info = async (ref) => (ref === kitchen && unread ? {} : inspect(ref));
    const now = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
    // Read as it starts (Kitchen still on 2026.7 then), unread as it ends.
    provider.infoOverride.set(kitchen, { openclawVersion: '2026.7.1-2' });
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } })).statusCode).toBe(202);
    provider.infoOverride.set(kitchen, { openclawVersion: '2026.9.6' });
    unread = true;
    finish({ ok: true });
    await until('the build to end', async () => !(await now()).running);
    const words = "the OpenClaw version of Kitchen could not be read, and OpenClaw 2026.7.1-2 cannot read the data of agents already on 2026.8 or newer. It is kept as hatchabot-runtime:2026.7.1-2: check that Kitchen's container answers, or pin it to its current image, then promote it.";
    expect(await now()).toMatchObject({ running: false, ok: false, error: `Built, but not made the default: ${words}` });
    expect(provider.tagged.filter(([, to]) => to === 'hatchabot-runtime:latest')).toEqual([]);
    // The CLI's check once built (hatchabot upgrade-image) asks the same, and is answered the same.
    const check = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build/check?tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2&built=1', headers: as })).json();
    expect(await check()).toEqual({ refused: words, built: true });
    // Read, Kitchen is one it would strand.
    unread = false;
    expect((await check()).refused).toMatch(/reached 2026\.8 or newer while it built \(Kitchen\)/);
  });

  it('a default build is held to that check again as it ends: a follower that reached 2026.8 meanwhile keeps the default where it is (HB-1187)', async () => {
    const seen: Array<{ candidate: boolean }> = [];
    let finish!: (r: { ok: boolean }) => void;
    const { f, store, provider } = await world((o) => { seen.push(o); return new Promise((r) => { finish = r; }); });
    const kitchen = store.getAgent('a1')!.runtimeRef!;
    provider.infoOverride.set(kitchen, { openclawVersion: '2026.7.1-2' });
    provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
    const build = () => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } });
    const now = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
    expect((await build()).statusCode).toBe(202);
    // The script leaves the default alone: it is moved here, as the build ends.
    expect(seen.map((o) => o.candidate)).toEqual([true]);
    // While it builds, Kitchen moves onto 2026.9.
    provider.infoOverride.set(kitchen, { openclawVersion: '2026.9.6' });
    finish({ ok: true });
    for (let i = 0; i < 50 && (await now()).running; i++) await new Promise((r) => setTimeout(r, 5));
    const refused = await now();
    expect(refused).toMatchObject({ running: false, ok: false });
    expect(refused.error).toBe('Built, but not made the default: OpenClaw 2026.7.1-2 cannot read the data of agents that reached 2026.8 or newer while it built (Kitchen). It is kept as hatchabot-runtime:2026.7.1-2: pin those agents to their current image, then promote it.');
    expect(provider.tagged.filter(([, to]) => to === 'hatchabot-runtime:latest')).toEqual([]);
    // Pinned, Kitchen keeps its own image: the next default build is made the default.
    store.setAgentImage('a1', 'hatchabot-runtime:2026.9.4');
    expect((await build()).statusCode).toBe(202);
    finish({ ok: true });
    for (let i = 0; i < 50 && (await now()).running; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await now()).toMatchObject({ running: false, ok: true });
    expect(provider.tagged.filter(([, to]) => to === 'hatchabot-runtime:latest')).toEqual([['hatchabot-runtime:2026.7.1-2', 'hatchabot-runtime:latest']]);
  });

  it('with HATCHABOT_IMAGE pinned to a version tag, a default build moves :latest as the script does, never the pin (HB-1187)', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = 'hatchabot-runtime:2026.9.4';
    try {
      let finish!: (r: { ok: boolean }) => void;
      const { f, store, provider } = await world(() => new Promise((r) => { finish = r; }));
      // Garage is pinned to the tag HATCHABOT_IMAGE names, and on 2026.9 data.
      store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');
      provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
      provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.6' });
      const now = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
      expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } })).statusCode).toBe(202);
      finish({ ok: true });
      for (let i = 0; i < 50 && (await now()).running; i++) await new Promise((r) => setTimeout(r, 5));
      expect(await now()).toMatchObject({ running: false, ok: true });
      expect(provider.tagged).toEqual([['hatchabot-runtime:2026.7.1-2', 'hatchabot-runtime:latest']]);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });

  it('with HATCHABOT_IMAGE pinned to a version tag, a default build says it moves :latest, not the default, and to pin to a version tag (HB-1256)', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = 'hatchabot-runtime:2026.9.4';
    try {
      let finish!: (r: { ok: boolean }) => void;
      const { f, store, provider } = await world(() => new Promise((r) => { finish = r; }));
      const kitchen = store.getAgent('a1')!.runtimeRef!;
      // Kitchen follows :latest by its own pin, and is on 2026.9 data; Garage runs the default (the pin).
      store.setAgentImage('a1', 'hatchabot-runtime:latest');
      provider.infoOverride.set(kitchen, { openclawVersion: '2026.9.6' });
      provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.6' });
      const build = () => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } });
      const refused = await build();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe('This build moves hatchabot-runtime:latest, not the fleet default (hatchabot-runtime:2026.9.4), and OpenClaw 2026.7.1-2 cannot read the data of the agents pinned to hatchabot-runtime:latest that are already on 2026.8 or newer (Kitchen). Pin those agents to a version tag first, or build it as a candidate.');
      // The CLI's check says the same.
      expect((await f.inject({ method: 'GET', url: '/v1/runtime/build/check?tag=hatchabot-runtime%3A2026.7.1-2&version=2026.7.1-2', headers: as })).json().refused).toBe(refused.json().error);
      // Kitchen still on 2026.7 when the build starts, on 2026.9 by its end: kept, in words that name the tag that did not move.
      provider.infoOverride.set(kitchen, { openclawVersion: '2026.7.1-2' });
      expect((await build()).statusCode).toBe(202);
      provider.infoOverride.set(kitchen, { openclawVersion: '2026.9.6' });
      finish({ ok: true });
      const now = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
      for (let i = 0; i < 50 && (await now()).running; i++) await new Promise((r) => setTimeout(r, 5));
      const ended = await now();
      expect(ended).toMatchObject({ running: false, ok: false });
      expect(ended.error).toBe('Built, but hatchabot-runtime:latest was not moved to it: OpenClaw 2026.7.1-2 cannot read the data of agents pinned to hatchabot-runtime:latest that reached 2026.8 or newer while it built (Kitchen). It is kept as hatchabot-runtime:2026.7.1-2: pin those agents to a version tag, then build it again to move hatchabot-runtime:latest.');
      expect(provider.tagged).toEqual([]);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });

  it("with HATCHABOT_IMAGE_REPO set where the service runs, a default build moves the fleet's own :latest, the one its agents run (HB-1352)", async () => {
    const had = process.env.HATCHABOT_IMAGE_REPO;
    process.env.HATCHABOT_IMAGE_REPO = 'elsewhere.example/other-runtime';
    try {
      let finish!: (r: { ok: boolean }) => void;
      const { f, store, provider } = await world(() => new Promise((r) => { finish = r; }));
      provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
      provider.infoOverride.set(store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
      const now = async () => (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
      expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: false } })).statusCode).toBe(202);
      finish({ ok: true });
      for (let i = 0; i < 50 && (await now()).running; i++) await new Promise((r) => setTimeout(r, 5));
      expect(await now()).toMatchObject({ running: false, ok: true });
      expect(provider.tagged).toEqual([['hatchabot-runtime:2026.7.1-2', 'hatchabot-runtime:latest']]);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE_REPO; else process.env.HATCHABOT_IMAGE_REPO = had; }
  });

  it('with HATCHABOT_IMAGE_REPO set, the pin check names the tag where the build writes it, candidate or default (HB-1256, part 3; fixed by HB-1352)', async () => {
    const had = process.env.HATCHABOT_IMAGE_REPO;
    process.env.HATCHABOT_IMAGE_REPO = 'elsewhere.example/other-runtime';
    try {
      let builds = 0;
      const { f, store } = await world(async () => { builds++; return { ok: true }; });
      store.setAgentImage('a1', 'hatchabot-runtime:2026.7.1-2');
      for (const candidate of [true, false]) {
        const r = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate } });
        expect(r.statusCode, `candidate ${candidate}`).toBe(409);
        expect(r.json().error).toBe('hatchabot-runtime:2026.7.1-2 is pinned by Kitchen; rebuilding it would change what they run. Unpin them first, or build another version.');
      }
      // A pin to that name in the repository the setting names is no image the build writes.
      store.setAgentImage('a1', 'elsewhere.example/other-runtime:2026.7.1-2');
      expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', candidate: true } })).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 10));
      expect(builds).toBe(1);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE_REPO; else process.env.HATCHABOT_IMAGE_REPO = had; }
  });

  it('two default builds asked for at once while the followers are read: one builds (HB-1063)', async () => {
    let builds = 0;
    const { f, provider } = await world(() => { builds++; return new Promise(() => {}); });
    // Docker says what each follower runs only once both requests have asked it of the same one: both are
    // reading the followers at once, held there, not given a time to get there (HB-1631).
    const info = provider.info.bind(provider);
    const asked: string[] = [];
    let answer!: () => void;
    const held = new Promise<void>((r) => { answer = r; });
    provider.info = async (ref: string) => { asked.push(ref); await held; return info(ref); };
    const asking = Promise.all([1, 2].map(() => f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.9', candidate: false } })));
    await until('both build requests to ask Docker what the same follower runs', () => asked.some((ref, i) => asked.indexOf(ref) !== i));
    answer();
    const both = await asking;
    expect(both.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect(builds).toBe(1);
  });

  it('an engine-free image (asked for, or any 2026.8+) needs the shared memory search service, which is off here', async () => {
    const seen: Array<{ version?: string; candidate: boolean; logPath: string; engine?: string }> = [];
    const { f } = await world(async (o) => { seen.push(o); return { ok: true }; });
    expect((await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { engine: 'sideways' } })).statusCode).toBe(400);
    const lite = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2', engine: 'none' } });
    expect(lite.statusCode).toBe(400); expect(lite.json().error).toMatch(/shared memory search service/);
    const nine = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.9.4' } });
    expect(nine.statusCode).toBe(400); expect(nine.json().error).toMatch(/2026\.9\.4 has no memory search engine/);
    // The proven line still builds, with its own engine.
    const ok = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: '2026.7.1-2' } });
    expect(ok.statusCode).toBe(202); expect(ok.json().engine).toBe('baked');
    await new Promise((r) => setTimeout(r, 10));
    expect(seen[0]?.engine).toBe('baked');
  });

  it('builds each concrete candidate with its release engine and requires shared search for engine-free images', async () => {
    for (const row of releaseLabels) {
      const { label } = row;
      const { release, engine } = expectedBuild(row, dockerfileRelease, needsSharedEmbedder(dockerfileRelease) ? 'none' : 'baked');
      for (const shared of [false, true]) {
        vi.stubEnv('HATCHABOT_EMBED_URL', shared ? 'http://embedder.example.invalid' : '');
        try {
          const started: Array<{ version?: string; engine?: string }> = [];
          const { f } = await world(async o => { started.push(o); return { ok: true }; });
          const r = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version: label, candidate: true, engine: 'baked' } });
          if (!release || (engine === 'none' && !shared)) {
            expect(r.statusCode, label).toBe(400);
            if (release) expect(r.json().error).toContain('shared memory search service');
            expect(started).toEqual([]);
          } else {
            expect(r.statusCode, label).toBe(202);
            expect(r.json()).toMatchObject({ version: release, engine });
            await until('the stub build to start', () => started.length === 1);
            expect(started[0]?.version).toBe(release);
            expect(started[0]?.engine ?? 'baked').toBe(engine);
          }
        } finally { vi.unstubAllEnvs(); }
      }
    }
  });

  it('keeps the checked engine requirement through promotion when the image label is unavailable', async () => {
    vi.stubEnv('HATCHABOT_EMBED_URL', 'http://search.example.invalid');
    try {
      let finish!: (r: { ok: boolean }) => void;
      const { f, provider } = await world(() => new Promise(resolve => { finish = resolve; }));
      const r = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { candidate: false } });
      expect(r.statusCode).toBe(202);
      vi.stubEnv('HATCHABOT_EMBED_URL', '');
      provider.currentImageInfo = async () => ({});
      finish({ ok: true });
      const state = await until('the default build to finish', async () => {
        const result = (await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: as })).json();
        return !result.running && result;
      });
      expect(state.error).toContain('shared service is off');
      expect(provider.tagged).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('promotes the release and engine approved for the build even with conflicting service settings', async () => {
    const root = readerHome('hb-approved-build-');
    const dirs = [root];
    const savedEnv = process.env;
    try {
      const bin = fixtureBin(root, dirs);
      // The settings vitest.config.ts gives every test, which a whole new env would drop.
      const given = Object.fromEntries((['HATCHABOT_ALLOW_OWNER_HEADER', 'HATCHABOT_OPS_PORT', 'HATCHABOT_BACKUP_DIR', 'TZ'] as const)
        .flatMap((k) => savedEnv[k] === undefined ? [] : [[k, savedEnv[k]!]]));
      process.env = scriptEnv(root, bin, { VITEST: 'true', HATCHABOT_DB: join(root, 'data', 'fixture.sqlite'), ...given,
        HATCHABOT_EMBED_URL: 'http://search.example.invalid', OPENCLAW_VERSION: '2026.7.1', EMBED_ENGINE: 'none' });
      writeFileSync(join(bin, 'bash'), `#!/bin/sh
[ "$1" = scripts/build-runtime-image.sh ] || exit 2
printf '%s\\n' "$OPENCLAW_VERSION" "$EMBED_ENGINE" "$NO_LATEST" > "$HOME/build-inputs"
tag="$HATCHABOT_IMAGE_REPO:$OPENCLAW_VERSION"
if [ "$EMBED_ENGINE" = none ] && [ "$OPENCLAW_VERSION" = 2026.7.99 ]; then tag="$tag-lite"; fi
printf '%s' "$tag" > "$HOME/built-tag"
`, { mode: 0o700 });
      for (const version of [undefined, '2026.7.99']) {
        const engine = version ? 'baked' : 'none';
        const expected = version ?? dockerfileRelease;
        const tag = 'hatchabot-runtime:' + expected;
        const { f, provider, store } = await world(APP_DEFAULT);
        // The followers on 2026.7 data, as read (one unread keeps the default: HB-2031).
        for (const id of ['a1', 'a2']) provider.infoOverride.set(store.getAgent(id)!.runtimeRef!, { openclawVersion: '2026.7.1-2' });
        const promote = provider.tagImage.bind(provider);
        provider.tagImage = async (from, to) => {
          const built = readFileSync(join(root, 'built-tag'), 'utf8');
          provider.tags.push({ tag: built, imageId: 'img-built' });
          return promote(from, to);
        };
        try {
          const r = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { version, candidate: false } });
          expect(r.json()).toMatchObject({ version: expected, engine });
          const outcome = await until('the spawned build to finish', async () => {
            const state = (await f.inject({ url: '/v1/runtime/build', headers: as })).json();
            return !state.running && state;
          });
          expect(outcome.ok, outcome.error).toBe(true);
          expect(readFileSync(join(root, 'build-inputs'), 'utf8').trimEnd().split('\n')).toEqual([expected, engine, '1']);
          expect(provider.tagged).toEqual([[tag, 'hatchabot-runtime:latest']]);
          expect(provider.tags.find(t => t.tag === 'hatchabot-runtime:latest')?.imageId).toBe('img-built');
        } finally { await f.close(); }
      }
    } finally {
      process.env = savedEnv;
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a build with no version is judged by the Dockerfile's OpenClaw, which it builds (HB-1185)", async () => {
    const seen: Array<{ version?: string; engine?: string }> = [];
    const { f } = await world(async (o) => { seen.push(o); return { ok: true }; });
    expect(needsSharedEmbedder(dockerfileRelease)).toBe(true); // the release builds 2026.8+
    const none = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: as, payload: { candidate: true } });
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe(`OpenClaw ${dockerfileRelease} has no memory search engine of its own to bake, so its agents need the shared memory search service: start it first (Settings → Hosts).`);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([]);
  });
});

describe('classes carry an image', () => {
  it('assigning the class pins the agent (rebuild needed); a manual pin elsewhere detaches it and shows as a trial', async () => {
    const { f, store } = await world();
    const made = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as, payload: { name: 'PDF workers', image: 'hatchabot-runtime:derived-pdf' } });
    expect(made.statusCode).toBe(200);
    const cls = made.json().class; expect(cls.image).toBe('hatchabot-runtime:derived-pdf');
    const assign = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: as, payload: { classId: cls.id } });
    expect(assign.json().rebuild).toBe(true);
    expect(store.getAgent('a1')!.image).toBe('hatchabot-runtime:derived-pdf');
    let list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as })).json();
    expect(list.find((a: any) => a.id === 'a1').imageTrial).toBe(false); // class prescribes it — not a trial
    // Class image change propagates to members and says they need a rebuild.
    const upd = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${cls.id}`, headers: as, payload: { image: 'hatchabot-runtime:2026.9.4' } });
    expect(upd.json().needRebuild).toBe(1);
    expect(store.getAgent('a1')!.image).toBe('hatchabot-runtime:2026.9.4');
    // Manual pin to something else → trial, class detached.
    await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: 'hatchabot-runtime:derived-pdf' } });
    list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as })).json();
    const a1 = list.find((a: any) => a.id === 'a1');
    expect(a1.imageTrial).toBe(true); expect(a1.classId ?? null).toBeNull();
    // Clearing the class image sends members it had pinned back to the fleet default (rebuild needed).
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: as, payload: { classId: cls.id } });
    await f.inject({ method: 'PUT', url: `/v1/agent-classes/${cls.id}`, headers: as, payload: { image: 'hatchabot-runtime:2026.9.4' } });
    const cleared = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${cls.id}`, headers: as, payload: { image: '' } });
    expect(cleared.json().needRebuild).toBe(1);
    expect(store.getAgent('a1')!.image ?? null).toBeNull();
    // Members can't set class images (that's a machine-owner call).
    expect((await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: { 'x-hatchabot-owner': 'user-other' }, payload: { name: 'X', image: 'hatchabot-runtime:2026.9.4' } })).statusCode).toBe(403);
  });
});

describe('a fleet whose default is in a registry with a port (HB-1357)', () => {
  it('can give a class its image, promote one, and read and delete one of its tags', async () => {
    const had = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = 'registry.example:5000/family/runtime:latest';
    try {
      const { f, provider } = await world();
      const repo = 'registry.example:5000/family/runtime';
      provider.tags = [
        { tag: `${repo}:latest`, imageId: 'img-A' },
        { tag: `${repo}:2026.9.4`, imageId: 'img-B' },
        { tag: `${repo}:2026.9.6`, imageId: 'img-E' },
      ];
      const made = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as, payload: { name: 'Builders', image: `${repo}:2026.9.4` } });
      expect(made.statusCode, made.body).toBe(200);
      expect(made.json().class.image).toBe(`${repo}:2026.9.4`);
      const up = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: as, payload: { tag: `${repo}:2026.9.4` } });
      expect(up.statusCode, up.body).toBe(200);
      expect(provider.tags.find(t => t.tag === `${repo}:latest`)?.imageId).toBe('img-B');
      expect((await f.inject({ method: 'GET', url: `/v1/runtime/images/${encodeURIComponent(`${repo}:2026.9.4`)}/history`, headers: as })).statusCode).toBe(200);
      const del = await f.inject({ method: 'DELETE', url: `/v1/runtime/images/${encodeURIComponent(`${repo}:2026.9.6`)}`, headers: as });
      expect(del.statusCode, del.body).toBe(200);
    } finally { if (had === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = had; }
  });
});

describe('a class image is checked like any pin', () => {
  it('assigning a class whose image cannot read the agent\'s migrated data is refused, nothing written (#147)', async () => {
    const { f, store, provider } = await world();
    provider.tags.find((t) => t.tag === 'hatchabot-runtime:2026.7.1-2')!.openclawVersion = '2026.7.1-2';
    provider.tags.find((t) => t.tag === 'hatchabot-runtime:2026.9.4')!.openclawVersion = '2026.9.4';
    provider.infoOverride.set(store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.9.6' });
    const cls = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as, payload: { name: 'Old', image: 'hatchabot-runtime:2026.7.1-2' } })).json().class;
    const assign = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: as, payload: { classId: cls.id } });
    expect(assign.statusCode).toBe(400);
    expect(assign.json().error).toMatch(/cannot read it/);
    expect(store.getAgent('a1')!.image ?? null).toBeNull();
    expect(store.getAgent('a1')!.classId ?? null).toBeNull();
    // …and a class edit onto that image skips the member, its pin unchanged.
    const ok = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as, payload: { name: 'New', image: 'hatchabot-runtime:2026.9.4' } })).json().class;
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: as, payload: { classId: ok.id } })).statusCode).toBe(200);
    const edit = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${ok.id}`, headers: as, payload: { image: 'hatchabot-runtime:2026.7.1-2' } });
    expect(edit.json()).toMatchObject({ applied: 0, needRebuild: 0 });
    expect(edit.json().skipped[0]).toMatch(/^Kitchen: .*cannot read it/);
    expect(store.getAgent('a1')!.image).toBe('hatchabot-runtime:2026.9.4');
  });
  it('clearing a class image keeps a member\'s pin when the rest of the edit is refused for it (#149)', async () => {
    const { f, store } = await world();
    const cls = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as, payload: { name: 'PDF workers', image: 'hatchabot-runtime:derived-pdf' } })).json().class;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: as, payload: { classId: cls.id } });
    expect(store.getAgent('a1')!.image).toBe('hatchabot-runtime:derived-pdf');
    const edit = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${cls.id}`, headers: as, payload: { image: '', model: 'not-on-the-menu' } });
    expect(edit.json()).toMatchObject({ applied: 0, needRebuild: 0 });
    expect(edit.json().skipped).toHaveLength(1);
    expect(store.getAgent('a1')!.image).toBe('hatchabot-runtime:derived-pdf'); // (a clean clear: 'classes carry an image')
  });
});

describe('deleting a derived image tag', () => {
  it('points at its own row when it has one, and deletes a leftover that has none', async () => {
    const { f, store } = await world();
    const tag = 'hatchabot-runtime:derived-pdf';
    // With a row: the tag route refuses and names where it IS deleted, because
    // that path also forgets the Dockerfile.
    store.upsertDerivedImage({ name: 'pdf', tag, base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
    store.setDerivedImageStatus('pdf', 'READY');
    const refused = await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag), headers: as });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/Derived images/);

    // Its row gone, the image left behind: the Derived images tab has nothing
    // to delete, so this route must (2026-09-19 dead end).
    store.deleteDerivedImage('pdf');
    const gone = await f.inject({ method: 'DELETE', url: '/v1/runtime/images/' + encodeURIComponent(tag), headers: as });
    expect(gone.statusCode).toBe(200);
  });
});


describe('the agent list knows who runs the fleet default', () => {
  it('unpinned, or pinned to a tag that is the same image as :latest', async () => {
    const { f, store } = await world();
    store.setAgentImage('a1', 'hatchabot-runtime:2026.7.1-2'); // same image id as :latest in this world
    store.setAgentImage('a2', 'hatchabot-runtime:2026.9.4');   // another image
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as })).json();
    const by = Object.fromEntries(list.map((a: any) => [a.id, a.imageIsDefault]));
    expect(by).toEqual({ a1: true, a2: false });
    // …and only the pin to something else is a trial.
    expect(Object.fromEntries(list.map((a: any) => [a.id, a.imageTrial]))).toEqual({ a1: false, a2: true });
  });
});

describe('a pin says whether it changes anything', () => {
  it('PATCH image answers sameImage when the tag is the image the agent already runs', async () => {
    const { f, provider } = await world();
    provider.infoOverride.set('mock://a1', { imageId: 'img-A' }); // runs the default's image
    const same = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: 'hatchabot-runtime:2026.7.1-2' } });
    expect(same.json().sameImage).toBe(true);
    const other = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: 'hatchabot-runtime:2026.9.4' } });
    expect(other.json().sameImage).toBe(false);
    const unpin = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: null } });
    expect(unpin.json().sameImage).toBe(true);
  });
});

describe('no way back across the 2026.8 line', () => {
  it('refuses a pin (or unpin) onto an image that cannot read a migrated volume', async () => {
    const { f, provider } = await world();
    provider.tags.push({ tag: 'hatchabot-runtime:2026.9.6', imageId: 'img-N', openclawVersion: '2026.9.6' });
    provider.tags.find((t) => t.tag === 'hatchabot-runtime:latest')!.openclawVersion = '2026.7.1-2';
    provider.infoOverride.set('mock://a1', { imageId: 'img-N', openclawVersion: '2026.9.6' }); // runs 2026.9 already
    const back = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: null } });
    expect(back.statusCode).toBe(400);
    expect(back.json().error).toMatch(/cannot read it/);
    const same = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { image: 'hatchabot-runtime:2026.9.6' } });
    expect(same.statusCode).toBe(200);
  });
});

describe('agent settings: every refusal before the first write', () => {
  it('a refused image pin or memory cap leaves the icon, name and files cap that came with it unchanged', async () => {
    const { f, store, provider } = await world();
    const OTHER = 'user-other';
    const { runtimeRef } = await provider.provision({ agentId: 'a3', slug: 'shed', workspace: { files: {}, configPatch: { agentId: 'a3', authMode: 'api-key' } }, env: {} });
    store.insertAIProfile({ id: 'p2', ownerId: OTHER, name: 'Mine', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    store.insertAgent({ id: 'a3', ownerId: OTHER, name: 'Shed', slug: 'shed', state: 'PROVISIONING', aiProfileId: 'p2', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentRuntimeRef('a3', runtimeRef); store.setAgentState('a3', 'RUNNING'); store.setAgentState('a3', 'STOPPED');
    const before = store.getAgent('a3')!;
    const pin = await f.inject({ method: 'PATCH', url: '/v1/agents/a3', headers: { 'x-hatchabot-owner': OTHER }, payload: { icon: '🐱', name: 'Barn', filesMaxMb: 20, image: 'hatchabot-runtime:2026.9.4' } });
    expect(pin.statusCode).toBe(403);
    const cap = await f.inject({ method: 'PATCH', url: '/v1/agents/a3', headers: { 'x-hatchabot-owner': OTHER }, payload: { icon: '🐱', memoryCap: '64g' } });
    expect(cap.statusCode).toBe(403);
    const after = store.getAgent('a3')!;
    expect(after.icon ?? null).toBe(before.icon ?? null);
    expect(after.name).toBe('Shed');
    expect(after.filesMaxMb ?? null).toBe(before.filesMaxMb ?? null);
    expect(after.memoryCap ?? null).toBe(before.memoryCap ?? null);
    // The same icon alone goes through.
    expect((await f.inject({ method: 'PATCH', url: '/v1/agents/a3', headers: { 'x-hatchabot-owner': OTHER }, payload: { icon: '🐱' } })).statusCode).toBe(200);
    expect(store.getAgent('a3')!.icon).toBe('🐱');
  });
});

describe('a body of the wrong shape (HB-0814)', () => {
  const json = { ...as, 'content-type': 'application/json' };
  it('promote: a tag that is not text is refused in the words any bad tag gets', async () => {
    const { f } = await world();
    const r = await f.inject({ method: 'POST', url: '/v1/runtime/images/promote', headers: json, payload: { tag: ['hatchabot-runtime:2026.9.4'] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('That image tag is not valid.');
  });
  it('build: a version that is not text, a candidate that is not a yes or no, and a body that is not an object start nothing', async () => {
    let builds = 0;
    const { f } = await world(async () => { builds++; return { ok: true }; });
    for (const payload of [JSON.stringify({ version: 5 }), JSON.stringify({ candidate: 'no' }), JSON.stringify('x'), JSON.stringify([])]) {
      const r = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: json, payload });
      expect(r.statusCode, payload).toBe(400);
    }
    expect(builds).toBe(0);
    const ok = await f.inject({ method: 'POST', url: '/v1/runtime/build', headers: json, payload: { version: '2026.7.1', candidate: null, packages: null } });
    expect(ok.statusCode).toBe(202);
    expect(builds).toBe(1);
  });
  it('derived images: a replace that is not a yes or no, and a rebuild base that is not text', async () => {
    const { f, store } = await world();
    const r = await f.inject({ method: 'POST', url: '/v1/images', headers: json, payload: { name: 'pdf', dockerfile: 'RUN true', replace: 'yes' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('replace');
    store.upsertDerivedImage({ name: 'pdf', tag: 'hatchabot-runtime:derived-pdf', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
    store.setDerivedImageStatus('pdf', 'READY');
    const base = await f.inject({ method: 'POST', url: '/v1/images/pdf/rebuild', headers: json, payload: { base: 5 } });
    expect(base.statusCode).toBe(400);
    expect(base.json().error).toBe('base: a string.');
    const nul = await f.inject({ method: 'POST', url: '/v1/images/pdf/rebuild', headers: json, payload: { base: null } });
    expect(nul.json().error).toBe('base: a string.');
    const list = await f.inject({ method: 'POST', url: '/v1/images/pdf/rebuild', headers: json, payload: JSON.stringify([]) });
    expect(list.statusCode).toBe(400);
  });
  it('Install image: a wait that is not a yes or no starts no copy', async () => {
    const { f, store } = await world();
    store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Laptop runner', settings: { dockerHost: 'ssh://runner@10.0.0.9' }, createdAt: 'now' });
    const r = await f.inject({ method: 'POST', url: '/v1/hosts/h2/install-image', headers: json, payload: { wait: 'yes' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('wait');
    expect((await f.inject({ method: 'GET', url: '/v1/hosts/h2/install-image', headers: as })).json()).toEqual({ idle: true });
  });
});
