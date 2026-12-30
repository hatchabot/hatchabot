/**
 * An agent's repos after one of its backups is restored (HB-2104): one it no
 * longer shares stays off it, deploy key and files, and one shared since that
 * copy was made is told as not there until a Rebuild puts it on.
 *
 * Through the routes (add, Rebuild, remove, POST /v1/backups/restore, a held
 * restore's choice), with the real clone and removal scripts run by the real
 * bash and git over a folder that stands for the agent's volume, which is what
 * a backup archives; `ssh` and `ssh-keyscan` are stand-ins that serve this
 * test's repos.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentArchiveName } from '../src/orchestrator/backups/backupFiles.js';
import { SHARED_SINCE_THE_COPY } from '../src/orchestrator/apps/gitDataSources.js';
import { testWorld, MemSecrets } from './helpers/testWorld.js';
import { seedRunningAgent, as, OWNER, type World } from './support/world.js';
import { ScriptAgent } from './helpers/scriptAgent.js';
import { fixtureBin } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

const STATE = '/home/node/.openclaw';
const tmp: string[] = [];
const temp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); tmp.push(d); return d; };
let backups = '';
beforeEach(() => { backups = temp('hb-backups-'); vi.stubEnv('HATCHABOT_BACKUP_DIR', backups); });
afterEach(() => { vi.unstubAllEnvs(); for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true }); });

const gitEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir: string, ...a: string[]) => String(execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, ...a], { env: gitEnv }));
/** Tonight's set, by this machine's calendar, as the backup names it. */
const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'); };

async function world() {
  const root = temp('hb-vol-'), bin = fixtureBin(temp('hb-bin-'), tmp), site = temp('hb-site-');
  // `ssh git@host "git-upload-pack 'owner/repo.git'"`: that repo, from this test's folder.
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nfor last; do :; done\np=\${last#*\\'}; p=\${p%\\'*}\nexec git upload-pack "${site}/$p"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'ssh-keyscan'), '#!/bin/sh\necho "git.example.org ssh-ed25519 made-up-host-key"\n', { mode: 0o755 });
  mkdirSync(join(site, 'example-owner'));
  const inside = (script: string) => {
    const r = spawnSync('bash', ['-c', script.split(STATE).join(root)], {
      cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
    });
    return { code: r.status ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
  };
  const key = join(root, '.ssh/recipes_deploy'), clone = join(root, 'recipes');
  const there = () => ({ key: existsSync(key), clone: existsSync(clone) });
  const at = { up: true, fails: undefined as RegExp | undefined, noBuild: false, starts: [] as Array<ReturnType<typeof there>> };
  const provider = new (class extends ScriptAgent {
    override async start(ref: string) { at.starts.push(there()); at.up = true; return super.start(ref); }
    override async stop(ref: string) { at.up = false; return super.stop(ref); }
    override async provision(spec: Parameters<ScriptAgent['provision']>[0]) { if (at.noBuild) throw new Error('no build'); return super.provision(spec); }
    override async exportState(): Promise<Buffer> { return execFileSync('tar', ['-czf', '-', '-C', root, '.'], { maxBuffer: 64 * 1024 * 1024 }); }
    override async importState(ref: string, data: Buffer): Promise<void> {
      await super.importState(ref, data);
      for (const f of readdirSync(root)) rmSync(join(root, f), { recursive: true, force: true });
      execFileSync('tar', ['-xzf', '-', '-C', root], { input: data });
    }
  })((script) => (!at.up && at.fails?.test(script) ? { code: 1, stdout: '', stderr: 'made-up failure' }
    : /_deploy|git -C|git clone/.test(script) ? inside(script) : undefined));

  const w = testWorld({ localOwner: OWNER, provider, secrets: new MemSecrets() });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up-key');
  await w.register();
  await seedRunningAgent({ ...w, owner: OWNER } as unknown as World, { id: 'a1', slug: 'kitchen' });
  const ref = w.store.getAgent('a1')!.runtimeRef!;
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, code = 200) => {
    const r = await w.f.inject({ method, url, headers: as(), ...(payload ? { payload } : {}) });
    expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(code);
    return r.json();
  };
  const agent = async () => (await call('GET', '/v1/agents')).find((a: { id: string }) => a.id === 'a1') as { busy?: boolean; dataSources: Array<{ id: string; syncError?: string }> };
  const idle = () => until('the agent to be free', async () => ((await agent()).busy ? undefined : true));
  const rebuild = async () => {
    const { operation } = await call('POST', '/v1/agents/a1/rebuild', {}, 202);
    const end = await until('the rebuild to end', () => { const o = w.store.getOperation(operation.id)!; return ['queued', 'running'].includes(o.status) ? undefined : o; });
    expect(end?.status, JSON.stringify(end)).toBe('succeeded');
    await idle();
  };
  const copyTo = async (file: string) => { await provider.exportStateToFile(ref, file); return file; };
  const share = async () => {
    if (!existsSync(join(site, 'example-owner/recipes.git'))) {
      const work = temp('hb-work-');
      git(work, 'init', '-q', '-b', 'main'); writeFileSync(join(work, 'soup.md'), 'leeks\n');
      git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'first');
      execFileSync('git', ['clone', '-q', '--bare', work, join(site, 'example-owner/recipes.git')], { env: gitEnv });
    }
    await call('POST', '/v1/agents/a1/data-sources', { kind: 'git', access: 'rw', repoUrl: 'git@git.example.org:example-owner/recipes.git' });
  };
  return {
    ...w, at, there, idle, rebuild, call, root, copyTo, inside,
    keyText: () => readFileSync(key, 'utf8'),
    /** The one repo on the Data tab: what its card says, or nothing. */
    card: async () => { const [src, ...more] = (await agent()).dataSources; expect(more).toEqual([]); return src && (src.syncError ?? 'synced'); },
    share: async () => { await share(); await rebuild(); expect(there()).toEqual({ key: true, clone: true }); },
    addOnly: () => share(),
    /** "Stop sharing": its key and its clone go from the agent, and the answer says so. */
    unshare: async () => {
      const [src] = (await agent()).dataSources;
      expect((await call('DELETE', `/v1/agents/a1/data-sources/${src!.id}`)).removedKey).toMatchObject({ scrubbed: true });
      expect(there()).toEqual({ key: false, clone: false });
      await idle();
    },
    nightly: async () => { const date = today(); mkdirSync(join(backups, date), { recursive: true }); rmSync(join(backups, date, agentArchiveName(ref)), { force: true }); await copyTo(join(backups, date, agentArchiveName(ref))); return date; },
    restore: async (date: string, code = 200) => { at.starts = []; const r = await call('POST', '/v1/backups/restore?wait=1', { agentId: 'a1', date }, code); await idle(); return r; },
  };
}
type Restored = Awaited<ReturnType<typeof world>>;
const gone = { key: false, clone: false };

describe('a repo no longer shared stays off the agent when an older copy is restored', { timeout: 60_000 }, () => {
  it('its deploy key and its files are gone before the agent starts, and a Rebuild leaves it so', async () => {
    const w = await world();
    await w.share();
    const date = await w.nightly();
    await w.unshare();
    await w.restore(date);
    expect({ atStart: w.at.starts, after: w.there(), card: await w.card() }).toEqual({ atStart: [gone], after: gone, card: undefined });
    await w.rebuild();
    expect({ ...w.there(), canFetch: w.inside(`git -C ${STATE}/recipes fetch origin`).code === 0 }).toEqual({ ...gone, canFetch: false });
  });

  it('not reached before the start: they come off once it runs', async () => {
    const w = await world();
    await w.share();
    const date = await w.nightly();
    await w.unshare();
    w.at.fails = /rm -f \S+_deploy/;
    const { undone } = await w.restore(date);
    expect(w.at.starts).toEqual([{ key: true, clone: true }]);
    expect(undone).toEqual(['recipes, a repo removed from it since that copy was made, could not be taken off again yet, so the agent may still have its files and its deploy key: that is tried again at each start. Delete that key at the git host.']);
    await until('the key and the clone to come off', () => (w.there().key || w.there().clone ? undefined : true));
  });

  it('a removal still owed is not forgotten by a restore that is undone: the volume put back has it taken off too', async () => {
    const w = await world();
    await w.share();
    const date = await w.nightly();
    w.at.up = false; w.at.fails = /rm -f \S+_deploy/; // the agent does not answer as the repo is removed
    const [src] = w.store.listDataSources('a1');
    expect((await w.call('DELETE', `/v1/agents/a1/data-sources/${src!.id}`)).removedKey).toMatchObject({ scrubbed: false });
    await w.idle();
    expect(w.store.dataSourceRemovals('a1')).toHaveLength(1);
    w.at.up = true; w.at.noBuild = true; w.at.fails = /telegram/i;
    await w.restore(date, 400);
    expect({ atStart: w.at.starts, after: w.there(), owed: w.store.dataSourceRemovals('a1') }).toEqual({ atStart: [gone], after: gone, owed: [] });
  });

  it.each(['finish', 'put-back'])('a restore that a restart cut off: "%s" keeps it off too', async (action) => {
    const w = await world();
    await w.share();
    const date = await w.nightly();
    const requestedAt = new Date().toISOString();
    const safetyFile = await w.copyTo(join(backups, 'before.tgz'));
    await w.unshare();
    w.store.setAgentState('a1', 'STOPPED');
    w.store.insertOperation({ id: 'restore', agentId: 'a1', kind: 'restore-backup', status: 'held', step: 'replaced', requestedAt, updatedAt: requestedAt, bootId: 'previous',
      params: { date, safetyFile, wasRunning: true }, recovery: { actions: [{ action: 'finish', label: 'Finish the restore' }, { action: 'put-back', label: 'Put back the copy from before' }] } });
    w.at.starts = [];
    await w.call('POST', '/v1/operations/restore/recover', { action });
    const op = await until('the choice to be carried out', () => { const o = w.store.getOperation('restore')!; return ['succeeded', 'rolled_back', 'failed'].includes(o.status) ? o : undefined; });
    expect({ status: op?.status, atStart: w.at.starts, after: w.there() }).toEqual({ status: action === 'finish' ? 'succeeded' : 'rolled_back', atStart: [gone], after: gone });
  });

  it('shared again since, with a key of its own: the old key does not come back, and the new one is put on by a Rebuild', async () => {
    const w = await world();
    await w.share();
    const old = w.keyText();
    const date = await w.nightly();
    await w.unshare();
    await w.share();
    const now = w.keyText();
    expect(now).not.toBe(old);
    await w.restore(date);
    expect({ atStart: w.at.starts, card: await w.card() }).toEqual({ atStart: [{ key: false, clone: true }], card: SHARED_SINCE_THE_COPY });
    await w.rebuild();
    expect({ key: w.keyText(), card: await w.card() }).toEqual({ key: now, card: 'synced' });
  });

  it('removed before that copy was made: what the agent has put there since is its own, and stays', async () => {
    const w = await world();
    await w.share();
    await w.unshare();
    expect(w.inside(`git clone -q git@git.example.org:example-owner/recipes.git ${STATE}/recipes`)).toMatchObject({ code: 0 });
    await w.restore(await w.nightly());
    expect(w.there()).toEqual({ key: false, clone: true });
  });
});

describe('a repo shared after the copy was made is not on the agent once it is restored', { timeout: 60_000 }, () => {
  const sharedSince = async (): Promise<[Restored, string]> => { const w = await world(); const date = await w.nightly(); await w.share(); expect(await w.card()).toBe('synced'); return [w, date]; };

  it('the restore and the card say so, until a Rebuild puts it on', async () => {
    const [w, date] = await sharedSince();
    const said = await w.restore(date);
    expect({ there: w.there(), card: await w.card(), said: said.undone }).toEqual({
      there: gone, card: SHARED_SINCE_THE_COPY, said: ['recipes was shared with it after that copy was made: a rebuild puts it on the agent again.'],
    });
    await w.rebuild();
    expect({ there: w.there(), card: await w.card() }).toEqual({ there: { key: true, clone: true }, card: 'synced' });
  });

  it('added before that copy but on the agent only since, its key at the host a day later: said too', async () => {
    const w = await world();
    await w.addOnly();
    const date = await w.nightly();
    expect(w.there().clone).toBe(false);
    await w.rebuild();
    expect(await w.card()).toBe('synced');
    expect((await w.restore(date)).undone).toEqual(['recipes was shared with it after that copy was made: a rebuild puts it on the agent again.']);
    expect(await w.card()).toBe(SHARED_SINCE_THE_COPY);
    await w.rebuild();
    // On it from now: a copy made from here on has it.
    expect((await w.restore(await w.nightly())).undone).toBeUndefined();
    expect(await w.card()).toBe('synced');
  });

  it('a restore that is undone leaves the repo and its card as they were', async () => {
    const [w, date] = await sharedSince();
    w.at.noBuild = true;
    w.at.fails = /telegram/i;
    await w.restore(date, 400);
    expect({ there: w.there(), card: await w.card() }).toEqual({ there: { key: true, clone: true }, card: 'synced' });
  });
});
