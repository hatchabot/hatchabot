import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { as, makeWorld, restartWorld, seedRunningAgent, type World } from './support/world.js';
import { answerCommand } from './helpers/answerCommand.js';
import { until } from './helpers/until.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';

/**
 * "Clear from Alerts" says "it comes back if something new happens". A repo
 * that does not sync and a rebuild that is needed are told by kind, so one
 * that was cleared, was over, and is there again later has to be new (HB-0473).
 * The page's own functions, over what the app's own routes answer.
 */
const page = (() => {
  const ops = readFileSync(new URL('../web/app/operations.js', import.meta.url), 'utf8');
  const cut = (from: string, to: string) => {
    const a = ops.indexOf(from), b = ops.indexOf(to, a);
    if (a < 0 || b < a) throw new Error(`no ${from} in web/app/operations.js`);
    return ops.slice(a, b);
  };
  const c = vm.createContext({
    v2Mine: () => true, v2HealthBad: () => false, templateUnfilled: () => false, TEMPLATE_WHY: '',
    v2RecoveryOf: () => null, v2MachineAlerts: () => [], capLabel: String, fmtTokens: String, myAccount: null, v2Health: {},
  });
  vm.runInContext(cut('function isRechecking(a)', 'function recheckNote(a)') + cut('function attentionFingerprint(a)', '// ---- Check all')
    + cut('function agentAttention(a)', 'function v2SetSleep('), c);
  return {
    alerts: (a: object) => (c.agentAttention(a) as Array<{ key: string }>).map((x) => x.key),
    fingerprint: (a: object) => c.attentionFingerprint(a) as string,
    cleared: (a: object) => c.attentionCleared(a) as boolean,
  };
})();

let w: World;
afterEach(async () => { await w.routes?.stop(); await w.f.close(); });

const tile = async () => (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() })).json().find((a: { id: string }) => a.id === 'a1');
/** What the page shows of the agent now: 'flagged' under Alerts, 'cleared' from them, or 'fine' with nothing of this kind to say. */
async function shows(kind: 'unsynced:' | 'rebuild:') {
  const a = await tile();
  return !page.alerts(a).some((k) => k.startsWith(kind)) ? 'fine' : page.cleared(a) ? 'cleared' : 'flagged';
}
/** Clear from Alerts, as the page's button does it. */
async function clear() {
  const r = await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as(), payload: { attentionAck: page.fingerprint(await tile()) } });
  expect(r.statusCode, r.body).toBe(200);
}
const idle = (state = 'RUNNING') => until(`the agent to be ${state} and free`, () => !isBusy('a1') && w.store.getAgent('a1')?.state === state);
async function press(what: 'rebuild' | 'stop' | 'start') {
  const r = await w.f.inject({ method: 'POST', url: `/v1/agents/a1/${what}`, headers: as(), payload: {} });
  expect(r.statusCode, r.body).toBeLessThan(300);
  await idle(what === 'stop' ? 'STOPPED' : 'RUNNING');
}
const rebuild = async () => {
  const before = w.provider.execLog.length;
  await press('rebuild');
  await until('the rebuild to be over', () => w.provider.execLog.length > before && !isBusy('a1'));
};
/** A restart of Hatchabot: a new process over the same database and machine. */
async function restart() {
  w = await restartWorld(w);
  await w.routes!.resumeOperations();
  await idle();
}
/** What must leave a Clear as it is: the list read again, a restart of Hatchabot, the agent stopped and started, its model changed live. */
async function nothingNew() {
  await tile();
  await restart();
  await press('stop');
  await press('start');
  recordApplied(w.store, 'a1');
}

const REPO = 'https://example.org/example-owner/recipes.git', OTHER = 'https://example.org/example-owner/garden.git';
/** The app's own sync of each repo, as it ran in the agent when the repo was added. */
const syncs = new Map<string, string>();
/** Whether the repo's host answers that sync from now on. */
const host = (answers: boolean, repo = REPO) => answerCommand(w.provider, 'sh ' + syncs.get(repo),
  answers ? '' : `fatal: unable to access '${repo}/': Could not resolve host: example.org`, answers ? 0 : 128);
async function addRepo(repo = REPO) {
  const add = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/data-sources', headers: as(), payload: { kind: 'git', access: 'ro', repoUrl: repo, public: true } });
  expect(add.statusCode, add.body).toBe(200);
  await until('its first sync', () => w.store.listDataSources('a1').find((d) => d.repoUrl === repo)?.syncedAt);
  await idle();
  syncs.set(repo, w.provider.execLog.find(([kind, script]) => kind === 'sh' && script!.includes(`clone --quiet '${repo}'`))![1]!);
}

describe('an Alert that was cleared, was over, and is there again is back under Alerts (HB-0473)', () => {
  it('a repo that syncs again and later stops syncing; not one that went on failing', async () => {
    w = await makeWorld();
    await seedRunningAgent(w);
    await addRepo();
    expect(await shows('unsynced:')).toBe('fine');
    host(false);
    await rebuild();
    expect(await shows('unsynced:')).toBe('flagged');
    await clear();
    expect(await shows('unsynced:')).toBe('cleared');
    await nothingNew();
    await rebuild(); // and it fails to sync again
    expect(await shows('unsynced:'), 'the same trouble').toBe('cleared');

    host(true);
    await rebuild();
    expect(await shows('unsynced:')).toBe('fine');
    host(false); // weeks later
    await rebuild();
    expect(await shows('unsynced:'), 'a new trouble').toBe('flagged');

    w.store.setAgentAttentionAck('a1', 'disk:12\nunsynced:recipes');
    host(true);
    await rebuild();
    expect(w.store.getAgent('a1')!.attentionAck, 'what else was cleared stays cleared').toBe('disk:12');
  });

  it('not because another repo stopped syncing and syncs again: the one that was cleared only went on failing', async () => {
    w = await makeWorld();
    await seedRunningAgent(w);
    await addRepo();
    await addRepo(OTHER);
    host(false);
    await rebuild();
    await clear();
    expect(w.store.getAgent('a1')!.attentionAck).toBe('unsynced:recipes');
    host(false, OTHER);
    await rebuild();
    expect(await shows('unsynced:'), 'a second repo fails too').toBe('flagged');
    host(true, OTHER);
    await rebuild();
    expect(await shows('unsynced:'), 'as when it was cleared').toBe('cleared');

    // Cleared with both failing, it names both: either one over, and failing again later, is new.
    host(false, OTHER);
    await rebuild();
    await clear();
    expect(await shows('unsynced:')).toBe('cleared');
    host(true, OTHER);
    await rebuild();
    host(false, OTHER);
    await rebuild();
    expect(await shows('unsynced:'), 'a new trouble').toBe('flagged');
  });

  it('a repo taken off while it failed, added again and failing again; and one cleared before this release', async () => {
    w = await makeWorld();
    await seedRunningAgent(w);
    await addRepo();
    host(false);
    await rebuild();
    await clear();
    const id = w.store.listDataSources('a1')[0]!.id;
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/agents/a1/data-sources/${id}`, headers: as() })).statusCode).toBeLessThan(300);
    await idle();
    expect(await shows('unsynced:')).toBe('fine');
    await addRepo();
    expect(await shows('unsynced:')).toBe('flagged');

    host(true);
    await rebuild();
    w.store.setAgentAttentionAck('a1', 'unsynced:recipes'); // it synced again under a release that kept the Clear
    host(false);
    await rebuild();
    expect(await shows('unsynced:')).toBe('flagged');
  });

  it("the fleet's image built again after the agent was rebuilt onto the last one; not a rebuild that is still waited for", async () => {
    w = await makeWorld();
    await seedRunningAgent(w);
    const builds = (its: string, fleets: string) => {
      w.provider.infoOverride.set(w.store.getAgent('a1')!.runtimeRef!.split('#')[0]!, { imageId: its });
      w.provider.tags.find((t) => t.tag === 'hatchabot-runtime:latest')!.imageId = fleets;
    };
    builds('build-1', 'build-2');
    expect(await shows('rebuild:')).toBe('flagged');
    await clear();
    expect(await shows('rebuild:')).toBe('cleared');
    await nothingNew();
    expect(await shows('rebuild:'), 'it still waits for the same rebuild').toBe('cleared');

    await rebuild();
    builds('build-2', 'build-2');
    expect(await shows('rebuild:')).toBe('fine');
    builds('build-2', 'build-3');
    await restart(); // a release later
    expect(await shows('rebuild:'), 'a new build, in the same words').toBe('flagged');
  });

  it('a rebuild that did not cure what it was for is said once more, and cleared again it stays so', async () => {
    w = await makeWorld();
    await seedRunningAgent(w);
    w.provider.infoOverride.set(w.store.getAgent('a1')!.runtimeRef!.split('#')[0]!, { imageId: 'build-1' }); // before and after
    await clear();
    expect(await shows('rebuild:')).toBe('cleared');
    await rebuild();
    expect(await shows('rebuild:'), 'it was rebuilt, and is still behind').toBe('flagged');
    await clear();
    await nothingNew();
    expect(await shows('rebuild:')).toBe('cleared');
  });
});
