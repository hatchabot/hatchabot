/**
 * A folder shared with an agent that is gone when its container is made
 * (renamed, moved, on a drive that is not plugged in; HB-2118). Docker makes
 * a missing folder itself, empty and owned by root, so the agent was given an
 * empty folder in place of its files, and every check said it was there. Such
 * a folder is left out of the build now, its card says so, and it is mounted
 * again by the next rebuild once it is back. Through the app's own routes,
 * with the machine's Docker standing in as Docker is.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import type { RuntimeSpec } from '../src/providers/provider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { clearRenderRefused } from '../src/orchestrator/coordination/renderRefusals.js';
import { until } from './helpers/until.js';
import { as, crashWorld, makeWorld, seedRunningAgent, type World } from './support/world.js';

/** The folder Docker made, owned by root: this user cannot make one, so the look at it says so. */
const rootOwned = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const asRoot = <T>(p: unknown, st: T): T => {
    if (st && rootOwned.has(String(p))) Object.defineProperty(st, 'uid', { value: 0 });
    return st;
  };
  return {
    ...real,
    statSync: ((p: never, o: never) => asRoot(p, real.statSync(p, o))) as typeof real.statSync,
    lstatSync: ((p: never, o: never) => asRoot(p, real.lstatSync(p, o))) as typeof real.lstatSync,
  };
});

let w: World;
let root: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  rootOwned.clear();
  clearRenderRefused('a1');
  await w.routes?.stop();
  await w.f.close();
  rmSync(root, { recursive: true, force: true });
});

/**
 * A running agent with one folder, on a machine whose Docker makes a missing
 * folder as `-v` does: when the container starts, each one it was made with.
 */
async function household(share: 'data-source' | 'own-path' | 'legacy' = 'data-source') {
  root = mkdtempSync(join(tmpdir(), 'shared-gone-'));
  const recipes = join(root, 'recipes');
  mkdirSync(recipes);
  writeFileSync(join(recipes, 'soup.md'), 'leeks');
  w = await makeWorld();
  await seedRunningAgent(w);
  const { provider } = w;
  let mounts: RuntimeSpec['hostMounts'] = [];
  /** The image each container was made on; undefined is the machine's own. */
  const images: Array<string | undefined> = [];
  const provision = provider.provision.bind(provider), start = provider.start.bind(provider);
  provider.provision = async (spec) => { const made = await provision(spec); mounts = spec.hostMounts; images.push(spec.image ?? undefined); return made; };
  provider.start = async (ref) => {
    for (const m of mounts ?? []) if (!existsSync(m.source)) { mkdirSync(m.source, { recursive: true }); rootOwned.add(m.source); }
    return start(ref);
  };
  hasAgentsMd(provider);
  if (share === 'legacy') w.store.setAgentSharedPaths('a1', [recipes]);
  else {
    const added = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'folder', access: 'ro', path: recipes, ...(share === 'own-path' ? { atHostPath: true } : {}) } });
    expect(added.statusCode, added.body).toBe(200);
  }
  return { recipes, images, at: share === 'own-path' ? recipes : '/data/recipes', mounted: () => (mounts ?? []).map((m) => m.source) };
}

/** Its AGENTS.md there, for the sync to read; and what that sync last wrote. */
const hasAgentsMd = (p: MockProvider) => { p.shellAnswers.set('readCoreFileText', { code: 0, stdout: '# Kitchen\n', stderr: '' }); };
function agentsMd(p = w.provider): string {
  const written = p.execLog.flatMap(([, script = '']) => [...script.matchAll(/[A-Za-z0-9+/=]{40,}/g)].map(([b64]) => Buffer.from(b64, 'base64').toString('utf8')));
  return written.filter((text) => text.includes('## Data sources')).at(-1) ?? '';
}

async function press(what: 'rebuild' | 'stop' | 'start') {
  const settled = what === 'stop' ? 'STOPPED' : 'RUNNING';
  const made = vi.spyOn(w.provider, 'provision');
  const r = await w.f.inject({ method: 'POST', url: `/v1/agents/a1/${what}`, headers: as(), payload: {} });
  expect(r.statusCode, r.body).toBeLessThan(300);
  if (what === 'rebuild') await until('the rebuild to make a container', () => made.mock.calls.length > 0);
  await until(`the agent to be ${settled} and free`, () => !isBusy('a1') && w.store.getAgent('a1')?.state === settled);
  made.mockRestore();
}
const view = async () => (await w.f.inject({ method: 'GET', url: '/v1/agents/a1', headers: as() })).json();
async function test_() {
  const id = w.store.listDataSources('a1')[0]!.id;
  const r = await w.f.inject({ method: 'POST', url: `/v1/agents/a1/data-sources/${id}/check`, headers: as(), payload: {} });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { ok: boolean; reason?: string; message: string };
}

describe('a shared folder that is gone when the agent is rebuilt (HB-2118)', () => {
  it.each(['data-source', 'own-path', 'legacy'] as const)('is left out, said on its card, and mounted again once it is back: %s', async (share) => {
    const { recipes, at, mounted } = await household(share);
    await press('rebuild');
    expect(mounted()).toEqual([recipes]);
    expect((await view()).dataSources[0].atBuild).toBeUndefined();
    expect(agentsMd()).toContain(`- \`${at}\` — folder (read-only`);

    renameSync(recipes, `${recipes}-old`);
    await press('rebuild');
    expect(existsSync(recipes), 'nothing made on the machine').toBe(false);
    expect(mounted()).toEqual([]);
    const a = await view();
    expect(a.dataSources).toMatchObject([{ kind: 'folder', hostPath: recipes, atBuild: 'gone' }]);
    expect(a.dataSummary).toBe('1 folder not there');
    expect(agentsMd()).toContain(`- \`${at}\` — folder, NOT available: it was not on the machine`);
    expect(w.store.listEvents(['a1']).find((e) => e.event === 'data_source.left_out')?.detail).toMatchObject({ names: 'recipes' });

    renameSync(`${recipes}-old`, recipes);
    await press('rebuild');
    expect(mounted()).toEqual([recipes]);
    expect((await view()).dataSources[0].atBuild).toBeUndefined();
    expect((await view()).dataSummary).toBe('reads 1 folder');
    expect(agentsMd()).toContain(`- \`${at}\` — folder (read-only`);
  });

  it('Start of a stopped agent whose folder went is a rebuild that leaves it out, once', async () => {
    const { recipes, mounted } = await household();
    await press('rebuild');
    await press('stop');
    renameSync(recipes, `${recipes}-old`);
    await press('start');
    expect(existsSync(recipes)).toBe(false);
    expect(mounted()).toEqual([]);
    await press('stop');
    const again = vi.spyOn(w.provider, 'provision');
    await press('start');
    expect(again, 'its container has no such folder now').not.toHaveBeenCalled();
    expect(existsSync(recipes)).toBe(false);
  });

  it('a sleeping agent is woken by that rebuild too', async () => {
    const { recipes, mounted } = await household();
    await press('rebuild');
    await press('stop');
    w.store.setHibernated('a1', new Date().toISOString());
    renameSync(recipes, `${recipes}-old`);
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/wake', headers: as(), payload: {} });
    expect(r.statusCode, r.body).toBe(200);
    await until('the wake to be over', () => !isBusy('a1') && w.store.getAgent('a1')?.state === 'RUNNING');
    expect(existsSync(recipes)).toBe(false);
    expect(mounted()).toEqual([]);
    expect(w.store.listEvents(['a1']).map((e) => e.event)).toContain('rebuild.on_wake');
  });

  it('a wake whose rebuild is refused leaves it asleep, and the next one wakes it', async () => {
    const { recipes } = await household();
    await press('rebuild');
    await press('stop');
    w.store.setHibernated('a1', new Date().toISOString());
    renameSync(recipes, `${recipes}-old`);
    // Its source's key is gone from the store: no container can be built, and the one it has still works.
    const { secretRef } = w.store.getAIProfile(w.store.getAgent('a1')!.aiProfileId)!;
    await w.secrets.delete(secretRef!);
    const wake = async () => {
      const r = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/wake', headers: as(), payload: {} });
      await until('the wake to be over', () => !isBusy('a1'));
      return r.statusCode;
    };
    await wake();
    expect(w.store.getAgent('a1')).toMatchObject({ state: 'STOPPED', hibernatedAt: expect.any(String) });
    expect(w.store.listEvents(['a1']).map((e) => e.event)).not.toContain('hibernate.wake_abandoned');
    expect(await wake()).toBe(200);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('under the manual policy, a sleeping agent whose container is gone too is not asked for the same refused rebuild for ever', async () => {
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    const { recipes } = await household();
    await press('rebuild');
    await press('stop');
    w.store.setHibernated('a1', new Date().toISOString());
    renameSync(recipes, `${recipes}-old`);
    w.provider.infoOverride.set('mock://a1', { imageId: undefined });
    w.provider.start = async () => { throw new Error('No such container: made up'); };
    for (let i = 0; i < 8 && w.store.getAgent('a1')!.hibernatedAt; i++) {
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/wake', headers: as(), payload: {} });
      await until('the wake to be over', () => !isBusy('a1'));
    }
    expect(w.store.listEvents(['a1']).map((e) => e.event)).toContain('hibernate.wake_abandoned');
    expect(w.store.listOperations(['a1']).filter((o) => o.status === 'failed')).toHaveLength(1);
  });

  it.each(['start', 'wake'] as const)('under the manual rebuild policy, the rebuild at its %s is on the image it runs', async (by) => {
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    const { recipes, images } = await household();
    await press('rebuild');
    w.provider.infoOverride.set('mock://a1', { imageId: 'image-it-runs' });
    const press_ = async (state: 'RUNNING' | 'STOPPED') => {
      await press('stop');
      if (by === 'wake') w.store.setHibernated('a1', new Date().toISOString());
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/a1/${by}`, headers: as(), payload: {} });
      expect(r.statusCode, r.body).toBeLessThan(state === 'RUNNING' ? 300 : 500);
      await until(`the ${by} to be over`, () => !isBusy('a1') && w.store.listOperations(['a1']).every((o) => !['queued', 'running'].includes(o.status)));
      expect(w.store.getAgent('a1')!.state).toBe(state);
      return images.splice(0);
    };
    images.splice(0);
    renameSync(recipes, `${recipes}-old`);
    expect(await press_('RUNNING')).toEqual(['image-it-runs']);
    expect(existsSync(recipes)).toBe(false);
    // The owner's own change, and their own Rebuild, are on the machine's image as before.
    w.store.setRebuildOnStart('a1', new Date().toISOString());
    expect(await press_('RUNNING')).toEqual([undefined]);
    renameSync(`${recipes}-old`, recipes);
    await press('rebuild');
    expect(images.splice(0)).toEqual([undefined]);
    // Under the machine's other policies it is on the machine's image.
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'required-only');
    renameSync(recipes, `${recipes}-old`);
    expect(await press_('RUNNING')).toEqual([undefined]);
    renameSync(`${recipes}-old`, recipes);
    await press('rebuild');
    images.splice(0);
    // Which image it runs cannot be read: not rebuilt on another one.
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    renameSync(recipes, `${recipes}-old`);
    w.provider.infoOverride.set('mock://a1', { imageId: undefined });
    expect(await press_('STOPPED')).toEqual([]);
    expect(existsSync(recipes)).toBe(false);
  });

  it('that rebuild, put back in the queue by a restart, is still on the image it runs', async () => {
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    const { recipes, images } = await household();
    await press('rebuild');
    await press('stop');
    images.splice(0);
    w.provider.infoOverride.set('mock://a1', { imageId: 'image-it-runs' });
    renameSync(recipes, `${recipes}-old`);
    const { queue } = w.routes!.services.lifecycle, atOnce = queue.atOnce();
    queue.setAtOnce(0);
    try {
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: as(), payload: {} });
      const op = w.store.listOperations(['a1'])[0]!;
      expect(op).toMatchObject({ kind: 'rebuild', status: 'queued' });
      w.store.updateOperation(op.id, { bootId: 'an-earlier-boot' }); // its process ended
      const ended = w;
      w = await crashWorld(ended);
      await ended.f.close();
      await w.routes!.resumeOperations();
      await w.routes!.services.lifecycle.queue.inFlight('a1');
      expect(images).toEqual(['image-it-runs']);
    } finally { queue.setAtOnce(atOnce); }
  });

  it('a folder no longer shared, but in the container it has, is not made at the old path by its Start', async () => {
    const { recipes, mounted } = await household();
    await press('rebuild');
    await press('stop');
    renameSync(recipes, `${recipes}-old`);
    const { id } = w.store.listDataSources('a1')[0]!;
    const r = await w.f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as() });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await press('start');
    expect(existsSync(recipes)).toBe(false);
    expect(mounted()).toEqual([]);
  });

  it('on a runner no folder is mounted, and that is said; moved here, one that is gone is left out', async () => {
    const { recipes, at } = await household();
    // An agent an older release let have a folder on a runner.
    const shed = new MockProvider();
    w.providers.set('mock-shed', shed);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock-shed', name: 'Shed', settings: {}, createdAt: 'now' });
    const { provider } = w;
    await shed.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    await shed.start('mock://a1');
    await provider.destroy('mock://a1', { purge: true });
    w.store.setAgentHost('a1', 'h2');
    hasAgentsMd(shed);
    const made = vi.spyOn(shed, 'provision');
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/rebuild', headers: as(), payload: {} });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await until('the rebuild there', () => made.mock.calls.length > 0 && !isBusy('a1') && w.store.getAgent('a1')?.state === 'RUNNING');
    expect(made.mock.calls.at(-1)![0].hostMounts).toEqual([]);
    expect((await view()).dataSources[0].atBuild).toBe('runner');
    expect(agentsMd(shed)).toContain(`- \`${at}\` — folder, NOT available: it is on another machine`);

    renameSync(recipes, `${recipes}-old`);
    const moved = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/move-host?wait=1', headers: as(), payload: { hostId: 'h1' } });
    expect(moved.statusCode, moved.body).toBe(200);
    await until('the move to be over', () => !isBusy('a1'));
    expect(w.store.getAgent('a1')).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
    expect(existsSync(recipes)).toBe(false);
    expect((await view()).dataSources[0].atBuild).toBe('gone');
  });

  it('Alerts names it until a build finds it, and one cleared from Alerts comes back at the next build without it', async () => {
    const { recipes } = await household();
    renameSync(recipes, `${recipes}-old`);
    await press('rebuild');
    const page = vm.createContext({ v2Mine: () => true, v2HealthBad: () => false, templateUnfilled: () => false, TEMPLATE_WHY: '', v2RecoveryOf: () => null, v2MachineAlerts: () => [], capLabel: String, fmtTokens: String, myAccount: null, v2Health: {} });
    const ops = readFileSync(new URL('../web/app/operations.js', import.meta.url), 'utf8');
    const cut = (from: string, to: string) => ops.slice(ops.indexOf(from), ops.indexOf(to, ops.indexOf(from)));
    vm.runInContext(cut('function isRechecking(a)', 'function recheckNote(a)') + cut('function attentionFingerprint(a)', '// ---- Check all') + cut('function agentAttention(a)', 'function v2SetSleep('), page);
    const alert = (a: object) => (page.agentAttention(a) as Array<{ key: string; why: string }>).find((x) => x.key.startsWith('folder:'));
    expect(alert(await view())).toMatchObject({ key: 'folder:recipes', why: `Its shared folder ${recipes} was not there when it was last built, so it does not have it. Put it back (or plug in the drive), then Rebuild` });
    await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as(), payload: { attentionAck: page.attentionFingerprint(await view()) } });
    expect(page.attentionCleared(await view())).toBe(true);
    await press('rebuild');
    expect(page.attentionCleared(await view())).toBe(false);
    renameSync(`${recipes}-old`, recipes);
    await press('rebuild');
    expect(alert(await view())).toBeUndefined();
  });

  it('Test: gone, back, and one only Docker or an unplugged drive can have left', async () => {
    const { recipes } = await household();
    await press('rebuild');
    expect(await test_()).toMatchObject({ ok: true });
    renameSync(recipes, `${recipes}-old`);
    expect(await test_()).toMatchObject({ ok: false, reason: 'missing' });
    // What an older release's rebuild left: Docker's own folder in its place.
    mkdirSync(recipes);
    rootOwned.add(recipes);
    const r = await test_();
    expect(r).toMatchObject({ ok: false, reason: 'empty-root' });
    expect(r.message).toMatch(/empty and owned by root/);
    // It is there, so it is mounted, and the card says how it was.
    await press('rebuild');
    expect((await view()).dataSources[0].atBuild).toBe('empty');
    expect(existsSync(recipes), 'never deleted').toBe(true);
    // Empty, and a person's own: fine, and said.
    rootOwned.clear();
    expect(await test_()).toMatchObject({ ok: true, message: expect.stringMatching(/It is empty now/) });
    writeFileSync(join(recipes, 'pie.md'), 'apples');
    rootOwned.add(recipes);
    expect((await test_()).message).not.toMatch(/empty/);
    expect((await test_()).ok).toBe(true);
  });
});
