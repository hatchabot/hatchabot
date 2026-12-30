/**
 * A repo shared with an agent is there whole or not at all (HB-2103): a
 * download that takes longer than a command's minute, one that was cut short
 * (by the container that went, or a limit), one an older release left
 * half-made, and one whose source is removed meanwhile.
 *
 * Through the routes (add, Rebuild, Remove, the agent list), with the real
 * scripts run by the real bash and git over a folder that stands for the
 * agent's volume: over https from a server of this test on 127.0.0.1, or over
 * a stand-in `ssh` for a deploy key. As in Docker, a command is given up on
 * after its limit (a minute unless it says; 1.5 s here) and what it started
 * goes on in the container, until the container goes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult } from '../src/providers/provider.js';
import type { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld, MemSecrets } from './helpers/testWorld.js';
import { seedRunningAgent, as, OWNER, type World } from './support/world.js';
import { buildPublicGitSyncScript } from '../src/orchestrator/apps/gitSource.js';
import { ScriptAgent, type ScriptOptions } from './helpers/scriptAgent.js';
import { fixtureBin } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

const STATE = '/home/node/.openclaw';
const URL_OF = { public: 'https://git.example.org/example-owner/holiday-photos.git', 'deploy key': 'git@git.example.org:example-owner/holiday-photos.git' };
type Kind = keyof typeof URL_OF;
/** The Docker provider's limit for a command that names none (HATCHABOT_DOCKER_TIMEOUT_MS), shortened. */
const A_MINUTE = 1500;

const tmp: string[] = [];
const temp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); tmp.push(d); return d; };
let server: Server | undefined;
const started = new Set<ChildProcess>();
/** The container goes, and every process in it: each command is a session of its own. */
const containerGoes = () => { for (const p of started) spawnSync('pkill', ['-KILL', '-s', String(p.pid)]); started.clear(); };
const hostGoes = async () => { server?.closeAllConnections(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = undefined; };
afterEach(async () => { containerGoes(); await hostGoes(); for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true }); });

const gitEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir: string, ...a: string[]) => String(execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, ...a], { env: gitEnv })).trim();

/** The git host: `slow` holds a download back (not the look at the repo before it), and `asked` counts what reached it. */
async function gitHost(empty: boolean) {
  const site = temp('hb-repo-site-'), bare = join(site, 'example-owner/holiday-photos.git'), hold = join(temp('hb-repo-hold-'), 'hold');
  mkdirSync(join(site, 'example-owner'));
  if (empty) execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', '--bare', '-b', 'main', bare], { env: gitEnv });
  else {
    const work = temp('hb-repo-work-');
    git(work, 'init', '-q', '-b', 'main');
    for (const f of ['album.txt', 'lake.txt', 'notes.txt']) writeFileSync(join(work, f), `${f}, as in the repo\n`);
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'photos');
    execFileSync('git', ['clone', '-q', '--bare', work, bare], { env: gitEnv });
  }
  git(bare, 'update-server-info');
  const at = { slow: false, silent: false, asked: 0, downloading: false };
  const tls = temp('hb-repo-tls-');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1', '-keyout', join(tls, 'k.pem'), '-out', join(tls, 'c.pem')], { stdio: 'ignore' });
  server = createServer({ key: readFileSync(join(tls, 'k.pem')), cert: readFileSync(join(tls, 'c.pem')) }, async (req, res) => {
    at.asked++;
    const file = join(site, decodeURIComponent(new URL(req.url!, 'https://x').pathname));
    if (!file.startsWith(site) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    const download = /\/objects\/[0-9a-f]{2}\//.test(req.url!);
    if (download) at.downloading = true;
    while ((at.silent || (download && at.slow)) && !res.destroyed) await new Promise((r) => setTimeout(r, 20));
    if (!res.destroyed && existsSync(file)) res.writeHead(200).end(readFileSync(file));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const cfg = join(temp('hb-repo-cfg-'), 'gitconfig'), bin = fixtureBin(temp('hb-repo-bin-'), tmp), log = join(site, 'ssh.log');
  writeFileSync(cfg, `[url "https://127.0.0.1:${port}/"]\n\tinsteadOf = https://git.example.org/\n[http]\n\tsslVerify = false\n[core]\n\thooksPath = /dev/null\n`);
  // `ssh git@host "git-upload-pack 'owner/repo.git'"`: that repo, from here. Held back: only what a `git clone` started (through sh, with GIT_SSH_COMMAND).
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nfor last; do :; done\necho asked >> '${log}'\nif [ -e '${hold}' ] && ps -o args= -p "$PPID,$(echo $(ps -o ppid= -p $PPID))" | grep -q ' clone '; then touch '${hold}.met'; while [ -e '${hold}' ]; do sleep 0.02; done; fi\np=\${last#*\\'}; p=\${p%\\'*}\nexec git upload-pack "${site}/$p"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'ssh-keyscan'), '#!/bin/sh\necho "git.example.org ssh-ed25519 made-up-host-key"\n', { mode: 0o755 });
  // Each stands still while its file is there: git as it is to write a clone's files, and an ended script's own `rm` (the file says which script's).
  writeFileSync(join(bin, 'git'), `#!/bin/bash\nif [ -e '${hold}.checkout' ] && [[ " $* " == *" checkout-index "* ]]; then touch '${hold}.atcheckout'; while :; do sleep 0.05; done; fi\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'rm'), `#!/bin/sh\nif [ "$(cat '${hold}.rm' 2>/dev/null)" = "$PPID" ]; then touch '${hold}.atrm'; while [ -e '${hold}.rm' ]; do sleep 0.02; done; fi\nexec /usr/bin/rm "$@"\n`, { mode: 0o755 });
  return {
    bare, hold,
    env: { PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
    slow: (on: boolean) => { at.slow = on; if (on) { at.downloading = false; rmSync(`${hold}.met`, { force: true }); writeFileSync(hold, ''); } else rmSync(hold, { force: true }); },
    /** It takes the connection, and says nothing. */
    silent: (on: boolean) => { at.silent = on; },
    downloading: () => until('the download to be under way', () => at.downloading || existsSync(`${hold}.met`)),
    asked: () => at.asked + (existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0),
  };
}

async function world(kind: Kind, empty = false) {
  const host = await gitHost(empty);
  const root = temp('hb-repo-vol-');
  const env = { ...host.env, HOME: root };
  /** The scripts' own limits, in seconds: the host's answer, a download, and silence in one. */
  const limits = { 'timeout 60 ': 60, 'timeout -k 10 1800 ': 1800, 'http.lowSpeedTime=180 ': 180 };
  const run = (script: string, { timeoutMs = A_MINUTE }: ScriptOptions) => !/\/\.openclaw\/(holiday-photos|lake-maps)/.test(script) ? undefined : new Promise<ExecResult>((done) => {
    const p = spawn('bash', ['-c', Object.entries(limits).reduce((s, [was, now]) => s.split(was).join(was.replace(/\d+ $/, `${now} `)), script.split(STATE).join(root))], { cwd: root, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    started.add(p);
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => done({ code: 1, timedOut: true, incomplete: true, stdout: '', stderr: 'docker exec timed out' }), timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); started.delete(p); done({ code: code ?? 137, stdout, stderr }); });
  });
  const provider = new (class extends ScriptAgent {
    override async stop(ref: string) { containerGoes(); return super.stop(ref); }
    override async destroy(ref: string, o?: { purge?: boolean }) { containerGoes(); return super.destroy(ref, o); }
    override async provision(spec: Parameters<MockProvider['provision']>[0]) { containerGoes(); return super.provision(spec); }
  })(run);
  const w = testWorld({ localOwner: OWNER, provider, secrets: new MemSecrets() });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up-key');
  await w.register();
  await seedRunningAgent({ ...w, owner: OWNER } as unknown as World, { id: 'a1', slug: 'kitchen' });
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, code = 200) => {
    const r = await w.f.inject({ method, url, headers: as(), ...(payload ? { payload } : {}) });
    expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(code);
    return r.json();
  };
  const agent = async () => (await call('GET', '/v1/agents')).find((a: { id: string }) => a.id === 'a1') as { busy?: boolean; dataSources: Array<{ id: string; mountName: string; syncError?: string }> };
  const at = (...p: string[]) => join(root, 'holiday-photos', ...p);
  return {
    host, root, env, limits, at,
    /** Shares the repo. A public one downloads right away; one with a deploy key at the Rebuild after. */
    share: () => call('POST', '/v1/agents/a1/data-sources', { kind: 'git', access: kind === 'public' ? 'ro' : 'rw', repoUrl: URL_OF[kind], ...(kind === 'public' ? { public: true } : {}) }),
    rebuild: async () => {
      const { operation } = await call('POST', '/v1/agents/a1/rebuild', {}, 202);
      return { over: async () => { const end = await until('the rebuild to end', () => { const o = w.store.getOperation(operation.id)!; return ['queued', 'running'].includes(o.status) ? undefined : o; }); expect(end!.status, JSON.stringify(end)).toBe('succeeded'); } };
    },
    remove: async () => call('DELETE', `/v1/agents/a1/data-sources/${(await agent()).dataSources[0]!.id}`),
    free: () => until('that nothing holds the agent', async () => (await agent()).busy !== true),
    /** What the card says of it, and its files. */
    seen: async () => ({ says: (await agent()).dataSources[0]?.syncError, files: existsSync(at()) ? readdirSync(at()).filter((f) => f !== '.git').sort() : null }),
    volume: () => readdirSync(root).filter((f) => !f.startsWith('.') && f !== 'tmp').sort(),
    downloads: () => { const d = join(root, 'tmp/hb-clone'); return existsSync(d) ? readdirSync(d).flatMap((repo) => readdirSync(join(d, repo)).map((f) => `${repo}/${f}`)) : []; },
    /** A second repo at the same host, shared while the first may still download; what its card says. */
    shareOther: async () => {
      execFileSync('cp', ['-r', host.bare, join(host.bare, '../lake-maps.git')]);
      await call('POST', '/v1/agents/a1/data-sources', { kind: 'git', access: 'ro', repoUrl: 'https://git.example.org/example-owner/lake-maps.git', public: true });
    },
    otherSays: async () => (await agent()).dataSources.find((d) => d.mountName === 'lake-maps')!.syncError,
    /** The sync as Hatchabot sends it, by itself: what a start sends again for a Rebuild it was stopped in. `pid`: its script's. */
    sync: () => {
      const before = new Set(started);
      const answer = provider.execShell('mock://a1', buildPublicGitSyncScript({ mountName: 'holiday-photos', httpsUrl: URL_OF.public }, { name: 'Kitchen', email: 'kitchen@example.org' }), { timeoutMs: 60_000 });
      return { answer, pid: () => until('its script to run', () => [...started].find((p) => !before.has(p))?.pid) };
    },
    /** A clone an older release left in its place, killed while it `held` back the download. */
    halfMade: async () => {
      host.slow(true);
      const p = spawn('git', ['clone', '--quiet', URL_OF[kind], at()], { detached: true, stdio: 'ignore', env });
      started.add(p);
      await host.downloading();
      const gone = new Promise((r) => p.on('close', r));
      containerGoes();
      await gone;
      host.slow(false);
      expect(readdirSync(at())).toEqual(['.git']); // and no commit in it: the bug's own state
      expect(spawnSync('git', ['-C', at(), 'rev-parse', '-q', '--verify', 'HEAD'], { env }).status).not.toBe(0);
    },
    /** One it finished. (Not a sync call: the host it asks is in this process.) */
    cloned: () => new Promise<void>((done, fail) => spawn('git', ['clone', '--quiet', URL_OF[kind], at()], { env, stdio: 'ignore' }).on('close', (code) => (code === 0 ? done() : fail(new Error(`git clone: ${code}`))))),
  };
}
const WHOLE = { says: undefined, files: ['album.txt', 'lake.txt', 'notes.txt'] };

describe('a repo shared with an agent is there whole or not at all (HB-2103)', { timeout: 60_000 }, () => {
  it('one that downloads for longer than a command\'s minute arrives, and nothing says it did not', async () => {
    const w = await world('public');
    w.host.slow(true);
    const since = Date.now();
    await w.share();
    await w.host.downloading();
    await until('it to take longer than a minute', () => Date.now() - since > 2 * A_MINUTE);
    expect((await w.seen()).files, 'nothing half-made in its place meanwhile').toBeNull();
    w.host.slow(false);
    await w.free();
    expect(await w.seen()).toEqual(WHOLE);
    expect(w.downloads()).toEqual([]);
  });

  it.each(['public', 'deploy key'] as const)('cut short by the container that went (%s): it reads as not synced, and the next Rebuild has it whole', async (kind) => {
    const w = await world(kind);
    w.host.slow(true);
    await w.share();
    const first = kind === 'public' ? undefined : await w.rebuild();
    await w.host.downloading();
    containerGoes();
    await first?.over();
    await w.free();
    expect(await w.seen()).toEqual({ says: expect.any(String), files: null });
    w.host.slow(false);
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
    expect(w.downloads()).toEqual([]);
  });

  it.each(['public', 'deploy key'] as const)('left half-made by an older release (%s): the next Rebuild has it whole, and until the host answers the card says so', async (kind) => {
    const w = await world(kind);
    await w.share(); await w.free();
    rmSync(w.at(), { recursive: true, force: true });
    await w.halfMade();
    writeFileSync(w.at('to-ask.md'), 'which lake was it?'); // the agent's own note in the empty folder
    const bare = `${w.host.bare}.away`;
    execFileSync('mv', [w.host.bare, bare]);
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual({ says: expect.stringMatching(/repo/i), files: ['to-ask.md'] });
    expect(w.downloads()).toEqual([]);
    execFileSync('mv', [bare, w.host.bare]);
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
    // Nothing of the agent's is lost: its note is beside it.
    const [aside, ...more] = w.volume().filter((f) => f.startsWith('holiday-photos.replaced-'));
    expect(more).toEqual([]);
    expect(readFileSync(join(w.root, aside!, 'to-ask.md'), 'utf8')).toBe('which lake was it?');
  });

  it('nothing but git\'s own in the half-made one: replaced, and nothing kept of it', async () => {
    const w = await world('public');
    await w.share(); await w.free();
    rmSync(w.at(), { recursive: true, force: true });
    await w.halfMade();
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
    expect(w.volume()).toEqual(['holiday-photos']);
  });

  it('a clone with a commit stays: its work is untouched, and only what its checkout did not come to, or was cut off in, is put back', async () => {
    const w = await world('public');
    await w.share(); await w.free();
    rmSync(w.at(), { recursive: true, force: true });
    await w.cloned();
    // An older release's clone, killed while it wrote its files; the agent has been in it since.
    rmSync(w.at('.git/index')); rmSync(w.at('lake.txt')); writeFileSync(w.at('.git/index.lock'), '');
    writeFileSync(w.at('album.txt'), 'album.t'); // the one it was at
    writeFileSync(w.at('notes.txt'), 'the agent\'s own words\n');
    const asked = w.host.asked();
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
    for (const f of ['lake.txt', 'album.txt']) expect(readFileSync(w.at(f), 'utf8')).toBe(`${f}, as in the repo\n`);
    expect(readFileSync(w.at('notes.txt'), 'utf8')).toBe('the agent\'s own words\n');
    expect(w.downloads()).toEqual([]);
    // A commit of its own, and a file it took away on purpose: as they are, at the next one too.
    git(w.at(), 'add', '-A'); git(w.at(), 'commit', '-q', '-m', 'mine'); rmSync(w.at('album.txt'));
    const mine = git(w.at(), 'rev-parse', 'HEAD');
    await (await w.rebuild()).over();
    expect(git(w.at(), 'rev-parse', 'HEAD')).toBe(mine);
    expect(await w.seen()).toEqual({ says: undefined, files: ['lake.txt', 'notes.txt'] });
    expect(w.host.asked(), 'the git host is not asked for a repo that is there').toBe(asked);
  });

  it('a Rebuild cut short while it puts such files back is not taken for done: the next one has them all', async () => {
    const w = await world('public');
    await w.share(); await w.free();
    rmSync(w.at(), { recursive: true, force: true });
    await w.cloned();
    rmSync(w.at('.git/index')); rmSync(w.at('lake.txt')); rmSync(w.at('notes.txt'));
    writeFileSync(`${w.host.hold}.checkout`, '');
    const cut = await w.rebuild();
    await until('the files to be under way', () => existsSync(`${w.host.hold}.atcheckout`));
    containerGoes();
    await cut.over();
    expect(await w.seen()).toEqual({ says: expect.any(String), files: ['album.txt'] });
    rmSync(`${w.host.hold}.checkout`);
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
    expect(git(w.at(), 'status', '--porcelain')).toBe('');
  });

  it('sent again while its first download still runs (Hatchabot restarted in a Rebuild): the first one\'s clean-up leaves the second one\'s download alone', async () => {
    const w = await world('public');
    w.host.slow(true);
    const first = w.sync(), pid = await first.pid();
    await w.host.downloading();
    writeFileSync(`${w.host.hold}.rm`, String(pid));
    w.host.slow(true);
    const second = w.sync();
    await w.host.downloading();
    await until('the first to be at its clean-up, the second to have its folder', () => existsSync(`${w.host.hold}.atrm`) && w.downloads().length);
    rmSync(`${w.host.hold}.rm`);
    expect((await first.answer).code).not.toBe(0);
    w.host.slow(false);
    expect(await second.answer).toMatchObject({ code: 0, stderr: '' });
    expect((await w.seen()).files).toEqual(WHOLE.files);
    expect(w.downloads()).toEqual([]);
  });

  it('an empty repo is whole too: the agent\'s first draft in it stays, and it is not cloned again at every Rebuild', async () => {
    const w = await world('public', true);
    await w.share(); await w.free();
    rmSync(w.at(), { recursive: true, force: true });
    await w.cloned(); // by an older release
    writeFileSync(w.at('draft.md'), 'first lines');
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual({ says: undefined, files: ['draft.md'] });
    expect(w.volume()).toEqual(['holiday-photos']);
    const asked = w.host.asked();
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual({ says: undefined, files: ['draft.md'] });
    expect(w.host.asked()).toBe(asked);
  });

  it('a host that does not answer is told as that after a minute, a download that does not end after half an hour; a Rebuild tries again', async () => {
    const w = await world('public');
    w.limits['timeout 60 '] = 1;
    w.host.silent(true);
    await w.share(); await w.free();
    expect(await w.seen()).toEqual({ says: "Couldn't reach the git host from this agent — network or DNS.", files: null });
    w.host.silent(false); w.host.slow(true);
    w.limits['timeout -k 10 1800 '] = 1;
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual({ says: 'It was still downloading after 30 minutes, and was stopped: a very big repo, or a slow connection. A rebuild tries again.', files: null });
    expect(w.downloads()).toEqual([]);
    w.host.slow(false);
    await (await w.rebuild()).over();
    expect(await w.seen()).toEqual(WHOLE);
  });

  it('a host that falls silent in the middle of a download has it ended, and is told as that; the agent is free again', async () => {
    const w = await world('public');
    w.limits['http.lowSpeedTime=180 '] = 1;
    w.host.slow(true);
    await w.share(); await w.free();
    expect(await w.seen()).toEqual({ says: 'The git host stopped answering in the middle of the download. A rebuild tries again.', files: null });
    expect(w.downloads()).toEqual([]);
  });

  it('a second repo added while the first one downloads is not there, and its card says so until a Rebuild has it', async () => {
    const w = await world('public');
    w.host.slow(true);
    await w.share();
    await w.host.downloading();
    expect((await w.seen()).says).toMatch(/^Not downloaded yet\./);
    await w.shareOther();
    w.host.slow(false);
    await w.free();
    expect(await w.seen()).toEqual(WHOLE);
    expect({ says: await w.otherSays(), volume: w.volume() }).toEqual({ says: 'Not downloaded yet. If this stays, press Rebuild.', volume: ['holiday-photos'] });
    await (await w.rebuild()).over();
    expect({ says: await w.otherSays(), volume: w.volume() }).toEqual({ says: undefined, volume: ['holiday-photos', 'lake-maps'] });
  });

  it.each([['public', 'its add'], ['public', 'a Rebuild'], ['deploy key', 'a Rebuild']] as const)('removed while it downloads (%s, in %s): Remove does not wait for it, and nothing of it is left or comes later', async (kind, by) => {
    const w = await world(kind);
    if (by === 'a Rebuild' && kind === 'public') { await w.share(); await w.free(); rmSync(w.at(), { recursive: true, force: true }); }
    w.host.slow(true);
    if (by === 'its add' || kind === 'deploy key') await w.share();
    const rebuild = by === 'a Rebuild' ? await w.rebuild() : undefined;
    await w.host.downloading();
    expect((await w.remove()).removedRepo).toMatchObject({ scrubbed: true }); // the host still holds the download back
    await rebuild?.over();
    await w.free();
    expect(w.volume()).toEqual([]);
    expect(w.downloads()).toEqual([]);
    expect(started.size, 'processes still at it').toBe(0);
  });
});
