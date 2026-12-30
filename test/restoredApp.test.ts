/**
 * An agent's App after one of its backups is restored (HB-2102). Its code and
 * its scheduled tasks are on the volume, so that night's are back; the App row
 * says which release runs, Update puts the newest one on, and an App stopped
 * or installed since that night is told, with a row that is true.
 *
 * Through the routes (install, Update, Roll back, Stop app, POST
 * /v1/backups/restore), with a real git repo and the install's real steps run
 * over a folder that stands for the agent's volume, which is what a backup
 * archives.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostGit } from '../src/orchestrator/apps/apps.js';
import { agentArchiveName } from '../src/orchestrator/backups/backupFiles.js';
import { testWorld, MemSecrets } from './helpers/testWorld.js';
import { seedRunningAgent, as, OWNER, type World } from './support/world.js';
import { appVolumeAgent } from './helpers/appVolume.js';

const tmp: string[] = [];
const temp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); tmp.push(d); return d; };
const saved = new Map<string, string | undefined>();
let backups = '';
beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), 'hb-home-'));
  for (const [k, v] of Object.entries({
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  })) { saved.set(k, process.env[k]); process.env[k] = v; }
});
afterAll(() => { rmSync(process.env.HOME!, { recursive: true, force: true }); for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
beforeEach(() => { backups = temp('hb-backups-'); vi.stubEnv('HATCHABOT_BACKUP_DIR', backups); });
afterEach(() => { vi.unstubAllEnvs(); for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true }); });

const git = (dir: string, ...a: string[]) => String(execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, ...a])).trim();
/** Tonight's set, by this machine's calendar, as the backup names it. */
const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'); };

async function world() {
  const provider = appVolumeAgent(tmp);
  const w = testWorld({ localOwner: OWNER, provider, secrets: new MemSecrets() });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up-key');
  await w.register({ appGit: hostGit });
  await seedRunningAgent({ ...w, owner: OWNER } as unknown as World, { id: 'a1', slug: 'kitchen' });
  const ref = w.store.getAgent('a1')!.runtimeRef!;
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, code = 200) => {
    const r = await w.f.inject({ method, url, headers: as(), ...(payload ? { payload } : {}) });
    expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(code);
    return r.json();
  };
  const dir = temp('hb-app-');
  git(dir, 'init', '-q', '-b', 'main');
  return {
    ...w, provider, ref, dir, call,
    /** A new commit of the App: its one task (`task`) runs `every` so often. Its release's name. */
    release: (every: string, task = 'tick') => {
      writeFileSync(join(dir, 'hatchabot.json'), JSON.stringify({ app: 'demoapp', name: 'Demo App', test: ['true'], tasks: [{ name: task, every, command: ['cat', 'hatchabot.json'] }] }));
      git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', `${task} every ${every}`);
      return git(dir, 'rev-parse', 'HEAD').slice(0, 12);
    },
    install: () => call('POST', '/v1/agents/a1/app', { source: dir }),
    /** Another App, from a repo of its own. */
    installOther: () => {
      const other = temp('hb-other-');
      git(other, 'init', '-q', '-b', 'main');
      writeFileSync(join(other, 'hatchabot.json'), JSON.stringify({ app: 'otherapp', name: 'Other App', test: ['true'], tasks: [{ name: 'tock', every: '2m', command: ['true'] }] }));
      git(other, 'add', '-A'); git(other, 'commit', '-q', '-m', 'other');
      return call('POST', '/v1/agents/a1/app', { source: other }).then(() => other);
    },
    update: () => call('POST', '/v1/agents/a1/app/update', {}),
    stop: () => call('DELETE', '/v1/agents/a1/app'),
    /** The App row: the release it says runs, its tasks, and whether it offers Roll back. */
    row: async () => { const { app } = await call('GET', '/v1/agents/a1/app'); return app ? { sha: app.sha.slice(0, 12), tasks: app.tasks, back: app.previousSha?.slice(0, 12) ?? null } : null; },
    live: () => provider.live(ref),
    nightly: async () => { const date = today(); mkdirSync(join(backups, date), { recursive: true }); await provider.exportStateToFile(ref, join(backups, date, agentArchiveName(ref))); return date; },
    /** What the restore told: what it could not put back as it was. */
    restore: async (date: string) => (await call('POST', '/v1/backups/restore?wait=1', { agentId: 'a1', date })).undone ?? [],
  };
}

describe('an App after a backup of its agent is restored', { timeout: 60_000 }, () => {
  it('updated since: the row says the release that is back, the restore says so, and Update puts the newest one on', async () => {
    const w = await world();
    const v1 = w.release('1m');
    await w.install();
    const date = await w.nightly();
    const v2 = w.release('5m');
    await w.update();
    const said = await w.restore(date);
    expect({ live: w.live(), row: await w.row(), said }).toEqual({
      live: { current: `releases/${v1}`, tasks: ['demoapp-tick every 1m'] }, row: { sha: v1, tasks: ['demoapp-tick'], back: null },
      said: [`Its app Demo App is back on the release it ran then (${v1}): Update on its App row puts the newest one on.`],
    });
    expect((await w.update()).unchanged).toBeUndefined();
    expect({ live: w.live(), row: await w.row() }).toEqual({ live: { current: `releases/${v2}`, tasks: ['demoapp-tick every 5m'] }, row: { sha: v2, tasks: ['demoapp-tick'], back: v1 } });
  });

  it('updated twice since: the release that is back is described by its own manifest, and Roll back finds it again', async () => {
    const w = await world();
    const v1 = w.release('1m', 'fetch');
    await w.install();
    const date = await w.nightly();
    for (const every of ['5m', '10m']) { w.release(every); await w.update(); }
    await w.restore(date);
    expect(await w.row()).toEqual({ sha: v1, tasks: ['demoapp-fetch'], back: null });
    await w.update();
    expect(w.live().tasks).toEqual(['demoapp-tick every 10m']);
    await w.call('POST', '/v1/agents/a1/app/rollback', {});
    expect(w.live()).toEqual({ current: `releases/${v1}`, tasks: ['demoapp-fetch every 1m'] });
  });

  it('stopped since: it runs again, the restore says so, and it has its row back to stop it from', async () => {
    const w = await world();
    const v1 = w.release('1m');
    await w.install();
    const date = await w.nightly();
    w.release('5m');
    await w.update();
    await w.stop();
    // A cancelled install since does not make it forget the App it stopped.
    w.store.setAgentState('a1', 'STOPPED');
    await w.call('POST', '/v1/agents/a1/app/pending', { source: w.dir });
    await w.stop();
    w.store.setAgentState('a1', 'RUNNING');
    const said = await w.restore(date);
    expect({ live: w.live(), row: await w.row(), said }).toEqual({
      live: { current: `releases/${v1}`, tasks: ['demoapp-tick every 1m'] }, row: { sha: v1, tasks: ['demoapp-tick'], back: null },
      said: ['Its app Demo App, stopped since that copy was made, runs again: Stop app on its App row stops it.'],
    });
    await w.stop();
    expect({ tasks: w.live().tasks, row: await w.row() }).toEqual({ tasks: [], row: null });
  });

  it.each(['put in its place', 'installed after it was stopped'])('another App was %s since: the one that runs again has its row back, and the other is said to be gone', async (how) => {
    const w = await world();
    const v1 = w.release('1m');
    await w.install();
    const date = await w.nightly();
    if (how !== 'put in its place') await w.stop();
    const other = await w.installOther();
    expect(await w.row()).toMatchObject({ tasks: ['otherapp-tock'] });
    expect(await w.restore(date)).toEqual([
      `Its app Other App was installed after that copy was made, so it is not on the agent any more: install it again from ${other}.`,
      'Its app Demo App, replaced since that copy was made, runs again: Stop app on its App row stops it.',
    ]);
    expect({ live: w.live(), row: await w.row() }).toEqual({ live: { current: `releases/${v1}`, tasks: ['demoapp-tick every 1m'] }, row: { sha: v1, tasks: ['demoapp-tick'], back: null } });
    await w.stop();
    expect({ tasks: w.live().tasks, row: await w.row() }).toEqual({ tasks: [], row: null });
  });

  it('stopped on the night of the copy, and brought back since: it does not run, the restore says so, and it can be installed again', async () => {
    const w = await world();
    w.release('1m');
    await w.install();
    await w.stop();
    const date = await w.nightly();
    await w.install();
    expect(await w.restore(date)).toEqual([`Its app Demo App was stopped when that copy was made, so it does not run: install it again from ${w.dir}.`]);
    expect({ tasks: w.live().tasks, row: await w.row() }).toEqual({ tasks: [], row: null });
    await w.install();
    expect({ tasks: w.live().tasks, row: (await w.row())?.tasks }).toEqual({ tasks: ['demoapp-tick every 1m'], row: ['demoapp-tick'] });
  });

  it('stopped before that copy was made: it stays stopped, and nothing is said', async () => {
    const w = await world();
    w.release('1m');
    await w.install();
    await w.stop();
    const said = await w.restore(await w.nightly());
    expect({ tasks: w.live().tasks, row: await w.row(), said }).toEqual({ tasks: [], row: null, said: [] });
  });

  it('installed since: it is not on the agent, and neither the row nor Update says it is', async () => {
    const w = await world();
    const date = await w.nightly();
    w.release('1m');
    await w.install();
    const said = await w.restore(date);
    expect({ live: w.live(), row: await w.row(), said }).toEqual({
      live: { current: null, tasks: [] }, row: null, said: [`Its app Demo App was installed after that copy was made, so it is not on the agent any more: install it again from ${w.dir}.`],
    });
  });

  it('the same release as that night: nothing is said, and its row keeps what it had', async () => {
    const w = await world();
    w.release('1m');
    await w.install();
    w.release('5m');
    await w.update();
    const before = await w.row();
    expect(await w.restore(await w.nightly())).toEqual([]);
    expect(await w.row()).toEqual(before);
  });

  it('which release runs cannot be read: the restore says so, and the row is left as it was', async () => {
    const w = await world();
    w.release('1m');
    await w.install();
    const link = join(w.provider.apps(w.ref), 'demoapp/current');
    rmSync(link); writeFileSync(link, 'not a link\n');
    const date = await w.nightly();
    const before = await w.row();
    expect({ said: await w.restore(date), row: await w.row() }).toEqual({ said: ['Which release of its app Demo App runs now could not be told: Update on its App row puts the newest one on.'], row: before });
  });
});

it('Update puts the newest release on when an older one runs under a record that names the newest', { timeout: 60_000 }, async () => {
  const w = await world();
  w.release('1m');
  await w.install();
  const older = await w.nightly();
  const v2 = w.release('5m');
  await w.update();
  // As a restore by v2.211.1 or older left it: that night's volume, and the record as it was.
  await w.provider.importStateFromFile(w.ref, join(backups, older, agentArchiveName(w.ref)));
  expect({ live: w.live().tasks, row: (await w.row())?.sha }).toEqual({ live: ['demoapp-tick every 1m'], row: v2 });
  expect((await w.update()).unchanged).toBeUndefined();
  expect(w.live()).toEqual({ current: `releases/${v2}`, tasks: ['demoapp-tick every 5m'] });
  expect((await w.update()).unchanged).toBe(true);
});
