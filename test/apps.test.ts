import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIR_TEMPLATE, type ExecResult } from '../src/providers/provider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { Store } from '../src/store/store.js';
import { busyWaiters, clearBusy, isBusy } from '../src/orchestrator/coordination/busy.js';
import { filesReplacingCount, newBootForTests, setStepHookForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { resolvePendingValues, stashPendingSecrets } from '../src/orchestrator/apps/appPending.js';
import * as transfers from '../src/orchestrator/transfer/transfers.js';
import {
  AppError, checkCodeSize, codeSizeBound, fieldsToAsk, gitOnHost, hostGit, installRelease, manifestAt, mergeConfig, mirrorDir, parseManifest, parseSource, releaseTar, removeTasks, repoFor, resolveRelease, staleFilledFields, switchTo, syncTasks, taskTransitionPending, type AgentFacts,
} from '../src/orchestrator/apps/apps.js';
import { until } from './helpers/until.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { turnWatch } from './helpers/lockTurns.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { testWorld } from './helpers/testWorld.js';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * Apps in agents (docs/apps-in-agents.md): a repo with hatchabot.json installed
 * into an agent as a release. A throwaway git repo (hooks off) and a fake agent
 * that records every command; nothing reaches a real agent. Made-up data only.
 */
const MANIFEST = {
  app: 'demoapp',
  name: 'Demo App',
  model: 'claude-haiku-4-5',
  test: ['python3', '-m', 'unittest'],
  env: { DEMO_HOME: '{data_dir}' },
  tasks: [{ name: 'tick', every: '1m', command: ['python3', '-m', 'demo', 'tick'] }],
  connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }],
  config: { fields: [
    { key: 'mailbox', label: 'its address', type: 'email', required: true },
    { key: 'mode', default: 'shadow' },
    { key: 'openclaw_agent', from: 'agent.openclawId' },
    { key: 'timezone', from: 'host.timezone' },
  ] },
};
const FACTS: AgentFacts = { slug: 'demo-agent', name: 'Demo', timezone: 'America/Toronto', telegramAccount: 'demobot', ownerTelegram: '100' };

// repo() and FakeAgent run real Git and shell steps, often across several app
// operations. Give their integration groups room for a loaded CI runner.
const INTEGRATION_TIMEOUT = 30_000;

// Each test's folders go when it ends (after its own describe's afterEach has
// closed its app). Kept to the file's end, they were every test's repositories
// and agent volumes in one afterAll, past 10 and then 30 seconds at load 60 to
// 90 (HB-0383, HB-1631); a test's own are a handful.
const tmp: string[] = [];
/** The secrets of an agent on the plan `p`: its credential stored (made up), as an install has it. */
async function planSecret(): Promise<MemSecrets> {
  const secrets = new MemSecrets();
  await secrets.put('ai/p', 'made-up-plan-token');
  return secrets;
}
afterEach(() => { for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * Every git this file runs is in a sandbox: the routes' host git (appGit:
 * hostGit, which runs with this process's environment, serviceEnvironment),
 * hostGit itself, and the fixtures' own. A home of its own, no global or
 * system config, hooks off; so nothing of this machine's git setup (its hooks,
 * its ~/.gitconfig, its attributes) is read. Set for the file, put back after.
 */
const GIT_SANDBOX = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const;
const gitSandboxSaved = new Map<string, string | undefined>();
let gitSandboxHome = '';
beforeAll(() => {
  gitSandboxHome = mkdtempSync(join(tmpdir(), 'hb-apps-home-'));
  for (const name of GIT_SANDBOX) gitSandboxSaved.set(name, process.env[name]);
  Object.assign(process.env, {
    HOME: gitSandboxHome, XDG_CONFIG_HOME: join(gitSandboxHome, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  });
});
afterAll(() => {
  for (const [name, value] of gitSandboxSaved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(gitSandboxHome, { recursive: true, force: true });
});

it('runs every git here in its sandbox: no config but the hooks it turns off', async () => {
  const away = mkdtempSync(join(tmpdir(), 'hb-apps-nogit-'));
  tmp.push(away);
  // What git lists without the sandbox is this machine's own setup (a name, an address, a hooks path, a
  // URL that can carry a token): never shown, nor kept in a report. Compared, and only its lines counted.
  const SANDBOXED = 'core.hookspath=/dev/null\n';
  const asked = await hostGit(['config', '--list'], away);
  const fixtures = spawnSync('git', ['config', '--list'], { cwd: away, encoding: 'utf8' });
  for (const [who, code, listed] of [['hostGit', asked.code, asked.stdout.toString()], ["the fixtures' git", fixtures.status, fixtures.stdout]] as const) {
    const others = listed.split('\n').filter((line) => line && `${line}\n` !== SANDBOXED).length;
    expect(code === 0 && listed === SANDBOXED, `${who} read ${others} setting(s) from outside the sandbox (not shown: they are this machine's)`).toBe(true);
  }
});

const gitIn =(dir: string, ...a: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, ...a]);
/** A work tree's git folder: what repoFor gives for it, and what the reads take. */
const gitOf = (dir: string) => join(dir, '.git');

function repo(manifest: unknown = MANIFEST): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-app-'));
  tmp.push(dir);
  const git = (...a: string[]) => gitIn(dir, ...a);
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'demo'));
  writeFileSync(join(dir, 'demo', '__init__.py'), '');
  if (manifest) writeFileSync(join(dir, 'hatchabot.json'), JSON.stringify(manifest));
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return dir;
}

/** A new commit, with another manifest when given. */
let commits = 0;
function commit(dir: string, manifest?: unknown) {
  if (manifest) writeFileSync(join(dir, 'hatchabot.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'demo', `v${++commits}.py`), 'X = 1\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', `change ${commits}`);
}

/**
 * A fake agent. Its volume is a temp folder: the shell steps really run there
 * (the agent's apps folder rewritten to it, a bare PATH, a temp HOME), so the
 * config bytes and the `current` link are real. Its scheduled tasks are a list
 * in memory; the app's tests are answered with `testCode`. Every call is
 * recorded as sent.
 */
const APPS = '/home/node/.openclaw/apps';
class FakeAgent extends MockProvider {
  calls: Array<{ kind: string; what: string; input?: string }> = [];
  /** A disabled job is listed only with `--all`, as OpenClaw does; a job of the agent's own may have no name. */
  jobs: Array<{ id: string; name: string; argv?: string[]; disabled?: boolean }> = [{ id: 'old1', name: 'demoapp-tick' }, { id: 'keep', name: 'daily-brief' }];
  testCode = 0;
  /** What the app's tests print (default: unittest's last line). */
  testOutput?: string;
  /** The config file the app's tests found in their {data_dir}. */
  testSaw: string[] = [];
  failAdd: (name: string) => boolean = () => false;
  /** A `cron add` (by name) whose call rejects outright (the daemon gone), rather than answering an error. */
  throwAdd: (name: string) => boolean = () => false;
  failRm: (id: string) => boolean = () => false;
  /** A `cron add` (by name) or `cron rm` (by id) that takes effect, then its reply is lost. */
  lostAdd: (name: string) => boolean = () => false;
  lostRm: (id: string) => boolean = () => false;
  /** `cron list` calls so far; those after the `failListAfter`th cannot be read. */
  lists = 0;
  failListAfter = Infinity;
  /** Change a shell step before it runs (to break it part way). */
  breakScript: (script: string) => string = (s) => s;
  /** Awaited first by every command in the agent (exec, execShell, writeToVolume): a gate, or a failure, part way. */
  before?: () => Promise<void>;
  #roots = new Map<string, string>();
  #next = 1;
  root(ref: string): string {
    let r = this.#roots.get(ref);
    if (!r) { r = mkdtempSync(join(tmpdir(), 'hb-agentvol-')); tmp.push(r); this.#roots.set(ref, r); }
    return r;
  }
  #run(ref: string, script: string, input?: Buffer): ExecResult {
    const s = this.breakScript(script).split(APPS).join(this.root(ref));
    if (s.includes('/home/node')) throw new Error(`a step reaches outside the fake volume: ${s}`);
    const r = spawnSync('sh', ['-c', s], { input, cwd: this.root(ref), env: { PATH: '/usr/bin:/bin', HOME: this.root(ref), LC_ALL: 'C' } });
    return { code: r.status ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
  }
  override async exec(_ref: string, argv: string[]): Promise<ExecResult> {
    await this.before?.();
    this.calls.push({ kind: 'exec', what: JSON.stringify(argv) });
    const lost = { code: 1, stdout: '', stderr: 'fixture response lost', timedOut: true };
    if (argv[0] === 'cron' && argv[1] === 'list' && ++this.lists > this.failListAfter) return { code: 1, stdout: '', stderr: 'gateway closed' };
    if (argv[0] === 'cron' && argv[1] === 'list') return { code: 0, stdout: JSON.stringify({ jobs: this.jobs.filter((j) => argv.includes('--all') || !j.disabled).map(({ id, name, disabled }) => ({ id, name, enabled: !disabled })) }), stderr: '' };
    if (argv[0] === 'cron' && argv[1] === 'add') {
      const name = argv[argv.indexOf('--name') + 1]!;
      if (this.throwAdd(name)) throw new Error('provider unavailable');
      if (this.failAdd(name)) return { code: 1, stdout: '', stderr: 'gateway refused the job' };
      const id = `j${this.#next++}`;
      this.jobs.push({ id, name, argv, ...(argv.includes('--disabled') ? { disabled: true } : {}) });
      if (this.lostAdd(name)) return lost;
      return { code: 0, stdout: JSON.stringify({ id }), stderr: '' };
    }
    if (argv[0] === 'cron' && argv[1] === 'rm') {
      if (this.failRm(argv[2]!)) return { code: 1, stdout: '', stderr: 'gateway timed out' };
      this.jobs = this.jobs.filter((j) => j.id !== argv[2]);
      if (this.lostRm(argv[2]!)) return lost;
    }
    if (argv[0] === 'cron' && (argv[1] === 'enable' || argv[1] === 'disable')) {
      const job = this.jobs.find((j) => j.id === argv[2]);
      if (!job) return { code: 1, stdout: '', stderr: 'job missing' };
      job.disabled = argv[1] === 'disable';
    }
    return { code: 0, stdout: '{}', stderr: '' };
  }
  override async execShell(ref: string, script: string): Promise<ExecResult> {
    await this.before?.();
    this.calls.push({ kind: 'sh', what: script });
    if (script.includes('unittest')) {
      const home = /DEMO_HOME='([^']*)'/.exec(script)?.[1];
      const f = home ? join(home.split(APPS).join(this.root(ref)), 'config.json') : '';
      this.testSaw.push(f && existsSync(f) ? readFileSync(f, 'utf8') : '');
      return { code: this.testCode, stdout: this.testOutput ?? (this.testCode ? 'FAILED (failures=1)' : 'OK'), stderr: '' };
    }
    return this.#run(ref, script);
  }
  override async writeToVolume(ref: string, argv: string[], input: Buffer): Promise<ExecResult> {
    await this.before?.();
    const isConfig = argv.join(' ').includes('config.json');
    this.calls.push({ kind: 'write', what: argv.join(' '), input: isConfig ? input.toString() : `${input.length} bytes` });
    return this.#run(ref, argv[2]!, input);
  }
  /** The live config file of demoapp, on the fake volume. */
  configFile(ref = 'x') { return join(this.root(ref), 'demoapp/data/config.json'); }
  /** What is live: the release `current` points at, the config bytes, the app's task ids, whether staging is gone. */
  live(ref = 'x') {
    let current: string | null = null;
    try { current = readlinkSync(join(this.root(ref), 'demoapp/current')); } catch { /* not installed */ }
    return {
      current, config: existsSync(this.configFile(ref)) ? readFileSync(this.configFile(ref), 'utf8') : null,
      tasks: this.jobs.filter((j) => j.name.startsWith('demoapp-')).map((j) => j.id).sort(),
      staging: existsSync(join(this.root(ref), 'demoapp/staging')),
    };
  }
  /** The schedule a task of demoapp was added with ('?' when it predates the test). */
  every(name: string) {
    return this.jobs.filter((j) => j.name === name).map((j) => (j.argv ? j.argv[j.argv.indexOf('--every') + 1] : '?'));
  }
}

describe('the manifest', () => {
  it('is checked, and says what it will ask for', () => {
    const m = parseManifest(JSON.stringify(MANIFEST));
    expect(fieldsToAsk(m).map((f) => f.key)).toEqual(['mailbox', 'mode']);
    expect(() => parseManifest('{"app":"Bad App","name":"x"}')).toThrow(/app: 2-40 characters/);
    expect(() => parseManifest(JSON.stringify({ ...MANIFEST, tasks: [{ name: 'x', command: ['a'] }] }))).toThrow(/exactly one of "every" or "cron"/);
    expect(() => parseManifest('not json')).toThrow(AppError);
  });

  it('a source is a folder or a git address, nothing else', () => {
    expect(parseSource('~/myapp', '/home/tester')).toEqual({ kind: 'dir', path: '/home/tester/myapp' });
    expect(parseSource('https://github.com/example-org/demo.git')).toEqual({ kind: 'git', url: 'https://github.com/example-org/demo.git' });
    expect(() => parseSource('demo; rm -rf ~')).toThrow(AppError);
    expect(() => parseSource('https://example.org/x.git; touch y')).toThrow(AppError);
  });
});

describe('reading a repo on the host', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('resolves a ref to its commit, its manifest and its files', async () => {
    const dir = repo();
    const r = await resolveRelease(hostGit, await repoFor(hostGit, { kind: 'dir', path: dir }, '/nonexistent'), 'HEAD');
    expect(r.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.manifest.app).toBe('demoapp');
    expect(r.tar.length).toBeGreaterThan(512);
  });

  it('says so when there is no manifest or no such ref', async () => {
    const dir = repo(null);
    await expect(resolveRelease(hostGit, gitOf(dir), 'HEAD')).rejects.toThrow(/has no hatchabot.json/);
    await expect(resolveRelease(hostGit, gitOf(repo()), 'no-such-branch')).rejects.toThrow(/No commit "no-such-branch"/);
    await expect(resolveRelease(hostGit, gitOf(repo()), '--upload-pack=x')).rejects.toThrow(/Not a ref/);
  });
});

describe('installing into an agent', { timeout: INTEGRATION_TIMEOUT }, () => {
  const rel = async () => resolveRelease(hostGit, gitOf(repo()), 'HEAD');

  it('unpacks, writes the config, tests, switches, and syncs only its own tasks', async () => {
    const r = await rel();
    const agent = new FakeAgent();
    const done = await installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, r, { mailbox: 'demo@example.org' });
    const short = r.sha.slice(0, 12);
    expect(agent.calls.find((c) => c.kind === 'write' && c.what.includes(`releases/${short}`))).toBeTruthy();
    const cfg = JSON.parse(agent.calls.find((c) => c.kind === 'write' && c.what.includes('config.json'))!.input!);
    expect(cfg).toEqual({ mailbox: 'demo@example.org', mode: 'shadow', openclaw_agent: 'demo-agent', timezone: 'America/Toronto' });
    const order = agent.calls.map((c) => (c.what.includes('unittest') ? 'test' : c.what.includes('mv -T current.new current') ? 'switch' : null)).filter(Boolean);
    expect(order).toEqual(['test', 'switch']);
    const rm = agent.calls.filter((c) => c.what.startsWith('["cron","rm"'));
    expect(rm.map((c) => JSON.parse(c.what)[2])).toEqual(['old1']); // another task of the agent is left alone
    const add = JSON.parse(agent.calls.find((c) => c.what.startsWith('["cron","add"'))!.what) as string[];
    expect(add).toEqual(expect.arrayContaining(['--name', 'demoapp-tick', '--agent', 'demo-agent', '--every', '1m',
      '--command-cwd', '/home/node/.openclaw/apps/demoapp/current', '--command-env', 'DEMO_HOME=/home/node/.openclaw/apps/demoapp/data', '--no-deliver']));
    expect(JSON.parse(add[add.indexOf('--command-argv') + 1]!)).toEqual(['python3', '-m', 'demo', 'tick']);
    expect(done.tasks).toEqual(['demoapp-tick']);
  });

  it('a failing test leaves the running version alone', async () => {
    const agent = new FakeAgent();
    agent.testCode = 1;
    await expect(installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, await rel(), { mailbox: 'demo@example.org' }))
      .rejects.toThrow(/tests failed, so .* was not switched on/);
    expect(agent.calls.some((c) => c.what.includes('mv -T current.new current'))).toBe(false);
    expect(agent.calls.some((c) => c.what.startsWith('["cron"'))).toBe(false);
  });

  it("a secret setting's value printed by failing tests is masked in the error and the kept output (HB-0052)", async () => {
    const withKey = { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'feed_code', type: 'text', required: true, secret: true }] } };
    const r = await resolveRelease(hostGit, gitOf(repo(withKey)), 'HEAD');
    const agent = new FakeAgent();
    agent.testCode = 1;
    agent.testOutput = 'calling with demo-key-not-real-0042\n{"feed_code": "demo-key-not-real-0042"}\nFAILED (failures=1)';
    const e = (await installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, r, { mailbox: 'demo@example.org', feed_code: 'demo-key-not-real-0042' })
      .catch((x: unknown) => x)) as Error & { test?: { output: string } };
    expect(e.message).toMatch(/tests failed/);
    expect(e.message).not.toContain('demo-key-not-real');
    expect(e.message).toContain('calling with ••••••');
    expect(e.test!.output).not.toContain('demo-key-not-real');
    // A value kept from the live config (an update that gives none) is masked too.
    agent.testCode = 0; agent.testOutput = 'OK';
    await installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, r, { mailbox: 'demo@example.org', feed_code: 'demo-key-not-real-0042' });
    agent.testCode = 1; agent.testOutput = 'still demo-key-not-real-0042';
    const again = (await installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, r, {}).catch((x: unknown) => x)) as Error;
    expect(again.message).toContain('still ••••••');
  });

  it('a required value missing stops it before anything runs', async () => {
    const agent = new FakeAgent();
    await expect(installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, await rel())).rejects.toThrow(/Needs a value for: mailbox/);
    expect(agent.calls.some((c) => c.what.includes('unittest'))).toBe(false);
  });

  it('says which fields it needs, so the page can ask for them (final audit, 2026-10-22)', async () => {
    const e = await installRelease({ provider: new FakeAgent(), runtimeRef: 'x', facts: FACTS }, await rel()).catch((x: unknown) => x);
    expect((e as { needs?: unknown }).needs).toEqual([expect.objectContaining({ key: 'mailbox' })]);
  });

  it('an update keeps the values already in the config', () => {
    const m = parseManifest(JSON.stringify(MANIFEST));
    const { config, missing } = mergeConfig(m, FACTS, { mailbox: 'kept@example.org', mode: 'live', extra: 1 }, {});
    expect(missing).toEqual([]);
    expect(config).toEqual({ mailbox: 'kept@example.org', mode: 'live', extra: 1, openclaw_agent: 'demo-agent', timezone: 'America/Toronto' });
  });
});

/**
 * A failed update changes nothing live (issues #4 and #5): the release, its
 * config (to the byte) and its tasks stay as they were, whichever step fails.
 */
describe('a failed update leaves the running app as it was', { timeout: INTEGRATION_TIMEOUT }, () => {
  const TWO_TASKS = { ...MANIFEST, tasks: [
    { name: 'tick', every: '1m', command: ['python3', '-m', 'demo', 'tick'] },
    { name: 'digest', every: '1h', command: ['python3', '-m', 'demo', 'digest'] },
  ] };
  /** The owner's own edit to the live config, in bytes no install would write. */
  const OWN_BYTES = '{"mailbox":"first@example.org","mode":"live","note":"kept as typed"}';

  /** v1 installed, its config edited by hand, and a v2 commit (with `next` as its manifest) ready. */
  async function installed(next: unknown = MANIFEST, first: unknown = MANIFEST) {
    const dir = repo(first);
    const agent = new FakeAgent();
    agent.jobs = [{ id: 'keep', name: 'daily-brief' }];
    const d = { provider: agent, runtimeRef: 'x', facts: FACTS };
    const v1 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    await installRelease(d, v1, { mailbox: 'first@example.org' });
    writeFileSync(agent.configFile(), OWN_BYTES);
    commit(dir, next);
    const v2 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    return { agent, d, v1, v2, before: agent.live() };
  }

  it('failing tests: the live config keeps its bytes, and the tests saw the new values', async () => {
    const { agent, d, v1, v2, before } = await installed();
    expect(before.current).toBe(`releases/${v1.sha.slice(0, 12)}`);
    agent.testCode = 1;
    await expect(installRelease(d, v2, { mailbox: 'second@example.org' })).rejects.toThrow(/tests failed/);
    expect(agent.live()).toEqual({ ...before, config: OWN_BYTES, staging: false });
    expect(JSON.parse(agent.testSaw.at(-1)!)).toMatchObject({ mailbox: 'second@example.org', mode: 'live', note: 'kept as typed' });
  });

  it('a switch that fails part way puts the config back to the byte', async () => {
    const { agent, d, v2, before } = await installed();
    // The config is moved in, then the link cannot be made.
    agent.breakScript = (s) => (s.includes('mv -f') ? s.replace('ln -sfn releases/', 'false && ln -sfn releases/') : s);
    await expect(installRelease(d, v2, { mailbox: 'second@example.org' })).rejects.toThrow(/Could not switch to .* is running as before, with its configuration/);
    expect(agent.live()).toEqual({ ...before, config: OWN_BYTES, staging: false });
  });

  it('a first install that cannot schedule its task leaves no config, no current, no task', async () => {
    const agent = new FakeAgent();
    agent.jobs = [{ id: 'keep', name: 'daily-brief' }];
    agent.failAdd = () => true;
    await expect(installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, await resolveRelease(hostGit, gitOf(repo()), 'HEAD'), { mailbox: 'demo@example.org' }))
      .rejects.toThrow(/Could not schedule demoapp-tick.*Its tasks are as they were. Nothing was left switched on/s);
    expect(agent.live()).toEqual({ current: null, config: null, tasks: [], staging: false });
    expect(agent.jobs).toEqual([{ id: 'keep', name: 'daily-brief' }]);
  });

  it('a successful update applies the new values and keeps the rest', async () => {
    const { agent, d, v2 } = await installed();
    const done = await installRelease(d, v2, { mailbox: 'second@example.org' });
    const now = agent.live();
    expect(now.current).toBe(`releases/${v2.sha.slice(0, 12)}`);
    expect(JSON.parse(now.config!)).toEqual({ mailbox: 'second@example.org', mode: 'live', note: 'kept as typed', openclaw_agent: 'demo-agent', timezone: 'America/Toronto' });
    expect(now.staging).toBe(false);
    expect(done.tasks).toEqual(['demoapp-tick']);
    expect(agent.jobs.map((j) => j.name).sort()).toEqual(['daily-brief', 'demoapp-tick']);
  });

  it('the first new task cannot be scheduled: the old release, config and tasks stay', async () => {
    const { agent, d, v2, before } = await installed({ ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    agent.failAdd = () => true;
    await expect(installRelease(d, v2, { mailbox: 'second@example.org' }))
      .rejects.toThrow(/Could not schedule demoapp-tick: gateway refused the job\. Its tasks are as they were\. [0-9a-f]{12} is running as before/);
    expect(agent.live()).toEqual({ ...before, config: OWN_BYTES, staging: false });
    expect(agent.every('demoapp-tick')).toEqual(['1m']);
  });

  it('a later task cannot be scheduled: the new ones already added come off again', async () => {
    const { agent, d, v2, before } = await installed(TWO_TASKS);
    agent.failAdd = (name) => name === 'demoapp-digest';
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Could not schedule demoapp-digest.*Its tasks are as they were/s);
    expect(agent.live()).toEqual({ ...before, config: OWN_BYTES, staging: false });
    expect(agent.jobs.map((j) => j.name).sort()).toEqual(['daily-brief', 'demoapp-tick']);
  });

  it('an old task cannot be taken off: the new set comes off and the old one is whole again, as it was defined', async () => {
    const changed = { ...TWO_TASKS, tasks: TWO_TASKS.tasks.map((t) => ({ ...t, every: t.name === 'tick' ? '5m' : '2h' })) };
    const { agent, d, v2, before } = await installed(changed, TWO_TASKS);
    const oldDigest = agent.jobs.find((j) => j.name === 'demoapp-digest')!.id;
    agent.failRm = (id) => id === oldDigest; // the old tick comes off, then the old digest will not
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Could not take off the old task demoapp-digest: gateway timed out\. Its tasks are as they were\..*running as before/s);
    const now = agent.live();
    expect(now.current).toBe(before.current);
    expect(now.config).toBe(OWN_BYTES);
    expect(agent.every('demoapp-tick')).toEqual(['1m']); // re-added from the old release's manifest
    expect(agent.every('demoapp-digest')).toEqual(['1h']);
    expect(now.tasks).toContain(oldDigest);
  });

  it('says what it could not put back', async () => {
    const changed = { ...TWO_TASKS, tasks: TWO_TASKS.tasks.map((t) => ({ ...t, every: '5m' })) };
    const { agent, d, v2 } = await installed(changed, TWO_TASKS);
    const oldDigest = agent.jobs.find((j) => j.name === 'demoapp-digest')!.id;
    let rmFailed = false;
    agent.failRm = (id) => (id === oldDigest ? (rmFailed = true) : false);
    agent.failAdd = (name) => rmFailed && name === 'demoapp-tick'; // the re-add of the old tick fails
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Its scheduled tasks could not be confirmed: not re-added: demoapp-tick\. Check them/);
  });

  // #17 (2026-10-09): a removal or an add can take effect and still answer an
  // error (its reply lost, a timeout); the rollback goes by what the agent has.
  it('an old task taken off whose reply is lost: it is put back, and only then called as it was', async () => {
    const { agent, d, v2, before } = await installed({ ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    const oldTick = agent.jobs.find((j) => j.name === 'demoapp-tick')!.id;
    agent.lostRm = (id) => id === oldTick;
    await expect(installRelease(d, v2, { mailbox: 'second@example.org' }))
      .rejects.toThrow(/Could not take off the old task demoapp-tick: fixture response lost\. Its tasks are as they were\. [0-9a-f]{12} is running as before/);
    const now = agent.live();
    expect(now.current).toBe(before.current);
    expect(now.config).toBe(OWN_BYTES);
    expect(agent.every('demoapp-tick')).toEqual(['1m']); // the old one, as v1 defined it; the new one is gone
    expect(agent.jobs.map((j) => j.name).sort()).toEqual(['daily-brief', 'demoapp-tick']);
  });

  it('the put-back re-add loses its reply too: the list shows it back, so it is as it was', async () => {
    const { agent, d, v2 } = await installed({ ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    const oldTick = agent.jobs.find((j) => j.name === 'demoapp-tick')!.id;
    let rmLost = false;
    agent.lostRm = (id) => (id === oldTick ? (rmLost = true) : false);
    agent.lostAdd = (name) => rmLost && name === 'demoapp-tick';
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Its tasks are as they were/);
    expect(agent.every('demoapp-tick')).toEqual(['1m']);
  });

  it('a new task added whose reply is lost: the rollback finds it and takes it off', async () => {
    const { agent, d, v2, before } = await installed(TWO_TASKS);
    agent.lostAdd = (name) => name === 'demoapp-digest';
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Could not schedule demoapp-digest: fixture response lost\. Its tasks are as they were/);
    expect(agent.live()).toEqual({ ...before, config: OWN_BYTES, staging: false });
    expect(agent.jobs.map((j) => j.name).sort()).toEqual(['daily-brief', 'demoapp-tick']);
  });

  it('when the tasks cannot be listed again it says they could not be confirmed, never that they are as they were', async () => {
    const { agent, d, v2 } = await installed({ ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    const oldTick = agent.jobs.find((j) => j.name === 'demoapp-tick')!.id;
    agent.lostRm = (id) => id === oldTick;
    agent.failListAfter = agent.lists + 1; // the sync's own list, then nothing
    const err = await installRelease(d, v2, {}).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Its scheduled tasks could not be confirmed: the list could not be read.*openclaw cron list/s);
    expect((err as Error).message).not.toMatch(/as they were/);
  });

  it('a lost reply on rollback: the release it had keeps its tasks', async () => {
    const changed = { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] };
    const { agent, d, v1, v2 } = await installed(changed);
    await installRelease(d, v2, {});
    const newTick = agent.jobs.find((j) => j.name === 'demoapp-tick')!.id;
    agent.lostRm = (id) => id === newTick;
    await expect(switchTo(d, v1.manifest, v1.sha, v2.manifest)).rejects.toThrow(/Its tasks are as they were\. Still on [0-9a-f]{12}/);
    expect(agent.live().current).toBe(`releases/${v2.sha.slice(0, 12)}`);
    expect(agent.every('demoapp-tick')).toEqual(['5m']);
  });

  it('a failed update puts a task the owner had turned off back turned off, and says so when it cannot (audit #016)', async () => {
    const changed = { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] };
    const { agent, d, v2 } = await installed(changed);
    const oldTick = agent.jobs.find((j) => j.name === 'demoapp-tick')!;
    oldTick.disabled = true;
    agent.lostRm = (id) => id === oldTick.id; // taken off, its reply lost: the put-back re-adds it
    await expect(installRelease(d, v2, {})).rejects.toThrow(/Its tasks are as they were\./);
    expect(agent.jobs.filter((j) => j.name === 'demoapp-tick').map((j) => ({ every: j.argv?.[j.argv.indexOf('--every') + 1], disabled: j.disabled === true })))
      .toEqual([{ every: '1m', disabled: true }]);
    // An agent that re-adds it switched on all the same is never "as they were".
    const again = await installed(changed);
    const tick = again.agent.jobs.find((j) => j.name === 'demoapp-tick')!;
    tick.disabled = true;
    let restoring = false;
    again.agent.lostRm = (id) => id === tick.id ? (restoring = true) : false;
    const exec = again.agent.exec.bind(again.agent);
    again.agent.exec = (ref: string, argv: string[]) => exec(ref, restoring ? argv.filter((a) => a !== '--disabled') : argv);
    const err = await installRelease(again.d, v2, {}).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/switched on, though you had turned it off: demoapp-tick/);
    expect((err as Error).message).not.toMatch(/as they were/);
  });
});

describe('scheduled task transitions never enable both generations (HB-0691)', { timeout: INTEGRATION_TIMEOUT }, () => {
  const original = parseManifest(JSON.stringify({ ...MANIFEST, tasks: [
    { name: 'tick', every: '1m', command: ['old-tick'] },
    { name: 'digest', every: '1h', command: ['old-digest'] },
  ] }));
  const next = parseManifest(JSON.stringify({ ...MANIFEST, tasks: [
    { name: 'tick', every: '5m', command: ['new-tick'] },
    { name: 'digest', every: '2h', command: ['new-digest'] },
  ] }));
  async function fixture() {
    const agent = new FakeAgent();
    agent.jobs = [{ id: 'keep', name: 'daily-brief' }];
    const d = { provider: agent, runtimeRef: 'x', facts: FACTS };
    await syncTasks(d, original);
    agent.jobs.find((j) => j.name === 'demoapp-digest')!.disabled = true;
    const before = structuredClone(agent.jobs);
    const file = join(agent.root('x'), 'demoapp/.tasks-transition.json');
    const exec = agent.exec.bind(agent);
    // Inspect the actual in-memory scheduler after every response, not just
    // after sync returns: a brief overlap is the original bug.
    agent.exec = async (ref, argv) => {
      const result = await exec(ref, argv);
      const enabled = agent.jobs.filter((j) => j.name.startsWith('demoapp-') && !j.disabled);
      expect(enabled.filter((j) => j.argv?.includes('1m')).length > 0 && enabled.filter((j) => j.argv?.includes('5m')).length > 0).toBe(false);
      expect(enabled.filter((j) => j.name === 'demoapp-tick').length).toBeLessThanOrEqual(1);
      return result;
    };
    return { agent, d, before, file };
  }
  const states = (agent: FakeAgent) => agent.jobs.filter((j) => j.name.startsWith('demoapp-'))
    .map((j) => ({ name: j.name, off: !!j.disabled, every: j.argv?.[j.argv.indexOf('--every') + 1] })).sort((a, b) => a.name.localeCompare(b.name));
  const oldStates = [{ name: 'demoapp-digest', off: true, every: '1h' }, { name: 'demoapp-tick', off: false, every: '1m' }];
  const newStates = [{ name: 'demoapp-digest', off: true, every: '2h' }, { name: 'demoapp-tick', off: false, every: '5m' }];

  it('checks no overlap throughout a successful update, retaining the owner-disabled task', async () => {
    const { agent, d, file } = await fixture();
    await syncTasks(d, next, original);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
    expect(agent.jobs.find((j) => j.id === 'keep')).toEqual({ id: 'keep', name: 'daily-brief' });
  });

  it('permanent add refusal preserves the original job ids and enabled states', async () => {
    const { agent, d, before, file } = await fixture();
    agent.failAdd = () => true;
    await expect(syncTasks(d, next, original)).rejects.toThrow(/Its tasks are as they were/);
    expect(agent.jobs).toEqual(before);
    expect(existsSync(file)).toBe(false);
  });

  it('a failed retry after a completed switch restores the actual newer definitions despite a stale app record (HB-0701)', async () => {
    const { agent, d, file } = await fixture();
    await syncTasks(d, next, original);
    // The scheduler finished, but the process died before the app DB advanced.
    // Recovery still supplies the old manifest. A lost removal reply then
    // requires reconstructing an already-new task, not the DB's old command.
    for (let attempt = 0; attempt < 2; attempt++) {
      const tick = agent.jobs.find((j) => j.name === 'demoapp-tick')!;
      agent.lostRm = (id) => id === tick.id;
      await expect(syncTasks(d, next, original)).rejects.toThrow(/Its tasks are as they were/);
      expect(states(agent)).toEqual(newStates);
      expect(agent.jobs.find((j) => j.name === 'demoapp-tick')!.argv).toContain(JSON.stringify(['new-tick']));
      const provenance = join(agent.root('x'), 'demoapp/.tasks-settled.json');
      expect(statSync(provenance).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(provenance, 'utf8')).jobs.map((j: { id: string }) => j.id).sort())
        .toEqual(agent.jobs.filter((j) => j.name.startsWith('demoapp-')).map((j) => j.id).sort());
      expect(existsSync(file)).toBe(false);
    }
  });

  it('settled provenance does not acquire an unrelated job with a reused historical name', async () => {
    const { agent, d } = await fixture();
    const renamed = parseManifest(JSON.stringify({ ...next, tasks: [{ name: 'tock', every: '5m', command: ['new-tock'] }] }));
    await syncTasks(d, renamed, original);
    agent.jobs = [{ id: 'personal', name: 'demoapp-tock', argv: ['personal-command'] }];
    await syncTasks(d, original, original);
    expect(agent.jobs.find((j) => j.id === 'personal')).toEqual({ id: 'personal', name: 'demoapp-tock', argv: ['personal-command'] });
    await removeTasks(d, 'demoapp', original);
    expect(agent.jobs).toEqual([{ id: 'personal', name: 'demoapp-tock', argv: ['personal-command'] }]);
    expect(existsSync(join(agent.root('x'), 'demoapp/.tasks-settled.json'))).toBe(false);
  });

  it('an unreadable settled provenance file blocks a new transition before mutation', async () => {
    const { agent, d, before } = await fixture();
    writeFileSync(join(agent.root('x'), 'demoapp/.tasks-settled.json'), '');
    await expect(syncTasks(d, next, original)).rejects.toThrow(/provenance is unreadable/);
    expect(agent.jobs).toEqual(before);
  });

  it('refused provenance writes keep the journal until restored definitions can be recorded', async () => {
    const { agent, d, file } = await fixture();
    const write = agent.writeToVolume.bind(agent);
    agent.writeToVolume = async (ref, argv, input) => argv.join(' ').includes('.tasks-settled.json')
      ? { code: 1, stdout: '', stderr: 'fixture provenance write refused' } : write(ref, argv, input);
    await expect(syncTasks(d, next, original)).rejects.toMatchObject({ tasksUnconfirmed: true });
    expect(states(agent)).toEqual(oldStates);
    expect(existsSync(file)).toBe(true);
    agent.writeToVolume = write;
    await syncTasks(d, next, original);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
  });

  it('a crash after settled provenance is written still uses the unfinished journal to recover owner intent', async () => {
    const { agent, d, file } = await fixture();
    const write = agent.writeToVolume.bind(agent);
    agent.writeToVolume = async (ref, argv, input) => {
      const result = await write(ref, argv, input);
      if (argv.join(' ').includes('.tasks-settled.json')) throw new SimulatedCrash();
      return result;
    };
    await expect(syncTasks(d, next, original)).rejects.toBeInstanceOf(SimulatedCrash);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(true);
    agent.writeToVolume = write;
    await syncTasks(d, next, original);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
  });

  it('a journal write failure changes no scheduler jobs', async () => {
    const { agent, d, before } = await fixture();
    const start = agent.calls.length;
    agent.writeToVolume = async () => ({ code: 1, stdout: '', stderr: 'fixture disk full' });
    await expect(syncTasks(d, next, original)).rejects.toThrow(/Could not record/);
    expect(agent.jobs).toEqual(before);
    expect(agent.calls.slice(start).filter((c) => c.kind === 'exec').map((c) => JSON.parse(c.what)[1])).toEqual(['list']);
  });

  for (const content of ['', '{broken', JSON.stringify({ version: 1, old: [], next: { ...next, app: 'anotherapp' } })]) {
    it(`refuses an unreadable existing journal (${JSON.stringify(content).slice(0, 30)}) without changing jobs`, async () => {
      const { agent, d, before, file } = await fixture();
      writeFileSync(file, content);
      await expect(syncTasks(d, next, original)).rejects.toThrow(/transition is unreadable/);
      expect(agent.jobs).toEqual(before);
      expect(readFileSync(file, 'utf8')).toBe(content);
    });
  }

  it('an enabled replacement that cannot be disabled holds the originals off and retains recovery intent', async () => {
    const { agent, d, before, file } = await fixture();
    const oldIds = new Set(before.map((j) => j.id));
    const exec = agent.exec.bind(agent);
    agent.exec = async (ref, argv) => {
      if (argv[1] === 'disable' && !oldIds.has(argv[2]!)) return { code: 1, stdout: '', stderr: 'fixture disable refused' };
      const result = await exec(ref, argv);
      return argv[1] === 'enable' ? { code: 1, stdout: '', stderr: 'fixture enable reply lost' } : result;
    };
    await expect(syncTasks(d, next, original)).rejects.toMatchObject({ tasksUnconfirmed: true });
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(agent.jobs.filter((j) => oldIds.has(j.id) && j.name.startsWith('demoapp-')).every((j) => j.disabled)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).old.find((j: { name: string }) => j.name === 'demoapp-tick').enabled).toBe(true);
    agent.exec = exec;
    await syncTasks(d, next, original);
    expect(states(agent)).toEqual(newStates);
    expect(await taskTransitionPending(d, 'demoapp')).toBe(false);
  });

  it('recovers after a crash while rollback has re-added an original with a new id', async () => {
    const { agent, d, before, file } = await fixture();
    const oldTick = before.find((j) => j.name === 'demoapp-tick')!.id;
    const oldDigest = before.find((j) => j.name === 'demoapp-digest')!.id;
    agent.failRm = (id) => id === oldDigest;
    const exec = agent.exec.bind(agent);
    agent.exec = async (ref, argv) => {
      const result = await exec(ref, argv);
      if (argv[1] === 'add' && argv.includes('1m')) throw new SimulatedCrash();
      return result;
    };
    await expect(syncTasks(d, next, original)).rejects.toBeInstanceOf(SimulatedCrash);
    expect(states(agent)).toEqual(oldStates);
    expect(agent.jobs.find((j) => j.name === 'demoapp-tick')!.id).not.toBe(oldTick);
    expect(existsSync(file)).toBe(true);
    agent.exec = exec; agent.failRm = () => false;
    await syncTasks(d, next, original);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
  });

  it('a lost journal deletion reply is reconciled without rolling a successful switch back', async () => {
    const { agent, d, file } = await fixture();
    const sh = agent.execShell.bind(agent);
    let removed = false;
    agent.execShell = async (ref, script) => {
      const result = await sh(ref, script);
      if (script.startsWith('rm -f ') && script.includes('.tasks-transition.json')) {
        removed = true;
        return { code: 1, stdout: '', stderr: 'fixture deletion reply lost' };
      }
      return result;
    };
    await syncTasks(d, next, original);
    expect(removed).toBe(true);
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
  });

  it('an ambiguous journal deletion followed by a failed journal rewrite never starts a rollback', async () => {
    const { agent, d, file } = await fixture();
    const sh = agent.execShell.bind(agent), write = agent.writeToVolume.bind(agent);
    let removed = false;
    agent.execShell = async (ref, script) => {
      if (removed && script.includes("printf 'present")) return { code: 1, stdout: '', stderr: 'fixture read unavailable' };
      const result = await sh(ref, script);
      if (script.startsWith('rm -f ') && script.includes('.tasks-transition.json')) {
        removed = true;
        return { code: 1, stdout: '', stderr: 'fixture deletion reply lost' };
      }
      return result;
    };
    agent.writeToVolume = async (ref, argv, input) => removed ? { code: 1, stdout: '', stderr: 'fixture write unavailable' } : write(ref, argv, input);
    await expect(syncTasks(d, next, original)).rejects.toMatchObject({ tasksUnconfirmed: true });
    expect(states(agent)).toEqual(newStates);
    expect(existsSync(file)).toBe(false);
  });

  it('Stop removes renamed staged tasks from the journal without enabling originals', async () => {
    const { agent, d, file } = await fixture();
    const renamed = parseManifest(JSON.stringify({ ...next, tasks: [{ name: 'tock', every: '5m', command: ['new-tock'] }] }));
    const exec = agent.exec.bind(agent);
    agent.exec = async (ref, argv) => {
      const result = await exec(ref, argv);
      if (argv[1] === 'disable') throw new SimulatedCrash();
      return result;
    };
    await expect(syncTasks(d, renamed, original)).rejects.toBeInstanceOf(SimulatedCrash);
    agent.exec = exec;
    const start = agent.calls.length;
    await removeTasks(d, 'demoapp', original);
    expect(agent.jobs).toEqual([{ id: 'keep', name: 'daily-brief' }]);
    expect(agent.calls.slice(start).some((c) => c.what.startsWith('["cron","enable"'))).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
});

describe('the app routes', { timeout: INTEGRATION_TIMEOUT }, () => {
  const OWNER = 'owner-1';
  async function app(appGit: typeof hostGit = hostGit, secrets?: MemSecrets) {
    const provider = new FakeAgent();
    const w = testWorld({ localOwner: OWNER, provider, secrets: secrets ?? await planSecret() });
    const { store, f } = w;
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Demo', slug: 'demo-agent', state: 'RUNNING', runtimeRef: 'mock://a1', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const routes = await w.register({ appGit });
    return { f, store, provider, routes };
  }
  const as = { 'x-hatchabot-owner': OWNER };

  it('inspect, install, update with nothing new, roll back, remove', async () => {
    const { f, store, provider } = await app();
    const dir = repo();
    const ins = await f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: as, payload: { source: dir } });
    expect(ins.json().ask.map((x: { key: string }) => x.key)).toEqual(['mailbox', 'mode']);
    const put = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    expect(put.statusCode).toBe(200);
    expect(put.json().app).toMatchObject({ app: 'demoapp', source: dir, ref: 'HEAD', tasks: ['demoapp-tick'], testOk: true });
    const same = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(same.json().unchanged).toBe(true);
    // A second commit, then an update, then back.
    writeFileSync(join(dir, 'demo', 'more.py'), 'X = 1\n');
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, 'commit', '-qam', 'second', '--allow-empty']);
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, 'add', '-A']);
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, 'commit', '-qm', 'third']);
    const first = store.getAgentApp('a1')!.sha;
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(upd.statusCode).toBe(200);
    expect(store.getAgentApp('a1')!.previousSha).toBe(first);
    const back = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: as });
    expect(back.statusCode).toBe(200);
    expect(store.getAgentApp('a1')!.sha).toBe(first);
    const gone = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/app', headers: as });
    expect(gone.json()).toMatchObject({ removed: true });
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(provider.calls.some((c) => c.what.startsWith('["cron","rm"'))).toBe(true);
  });

  const RUNS_WHICH = { kind: 'sh', what: expect.stringMatching(/^if \[ -L (\S+)\/current' \]; then readlink [^;]+; elif [^;]+; then echo "it is not a link" >&2; exit 1; fi$/) };
  it('keeps the expanded App guidance on its row until dismissed, through updates and rollbacks (HB-0269)', async () => {
    const { f, store, provider } = await app();
    const notes = 'Owner notes: keep the garden journal in date order.';
    store.setAgentPersona('a1', notes);
    const home = provider.root('mock://a1');
    const workspacePath = WORKSPACE_DIR_TEMPLATE.replace('{slug}', 'demo-agent');
    const workspace = join(home, workspacePath.slice('/home/node/'.length));
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'SOUL.md'), notes);
    writeFileSync(join(workspace, 'journal.md'), 'Keep this separate file too.');
    provider.breakScript = script => script.replaceAll(workspacePath, workspace);
    const files = () => readdirSync(workspace, { recursive: true, encoding: 'utf8' }).sort().map(name => {
      const file = join(workspace, name);
      return [name, statSync(file).isDirectory() ? null : readFileSync(file)];
    });
    const original = files();
    const base = '/v1/agents/a1/app';
    const manifest = { app: 'demoapp', name: 'Demo App', chat: 'Use {env} for {name} as {agent}.', env: { MODE: 'first' } };
    const dir = repo(manifest);
    const first = "Use MODE='first' for Demo App as demo-agent.";
    const second = first.replace('first', 'second');
    const post = async (suffix = '', payload = {}) => {
      const reply = await f.inject({ method: 'POST', url: base + suffix, headers: as, payload });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(store.getAgent('a1')!.persona).toBe(notes);
      expect(files()).toEqual(original);
      return reply.json();
    };
    const row = async () => (await f.inject({ method: 'GET', url: base, headers: as })).json().app;
    const dismiss = (sha: string) => post('?dismissGuidance=' + sha);
    const { app: installed } = await post('', { source: dir });
    expect(installed.guidance).toEqual({ reason: 'current', text: first });
    await dismiss(installed.sha);
    expect((await row()).guidance).toBeUndefined();

    // Different manifest text, identical instructions after filling the placeholders.
    commit(dir, { ...manifest, chat: first });
    expect((await post('/update')).app.guidance).toBeUndefined();
    commit(dir, { ...manifest, env: { MODE: 'second' } });
    const changed = await post('/update');
    expect(changed.app.guidance).toEqual({ reason: 'changed', text: second });
    expect((await post('/rollback')).app.guidance).toEqual({ reason: 'changed', text: first });
    expect((await post('/rollback')).app.guidance).toEqual({ reason: 'changed', text: second });
    commit(dir);
    const sameText = await post('/update');
    expect((await row()).guidance).toEqual({ reason: 'changed', text: second });
    const stale = await f.inject({ method: 'POST', url: base + '?dismissGuidance=' + changed.app.sha, headers: as });
    expect(stale.statusCode).toBe(409);
    expect((await row()).guidance).toEqual(sameText.app.guidance);

    // Dismissing during a same-text update survives the commit of its new row.
    commit(dir);
    provider.before = async () => { provider.before = undefined; await dismiss(sameText.app.sha); };
    expect((await post('/update')).app.guidance).toBeUndefined();
    const before = store.getAgentApp('a1')!;
    const at = provider.calls.length;
    const same = await post('/update');
    expect(same).toMatchObject({ unchanged: true, app: { guidance: { reason: 'current', text: second } } });
    expect(store.getAgentApp('a1')).toEqual({ ...before, guidanceNotice: 'current' });
    expect(provider.calls.slice(at)).toEqual([RUNS_WHICH]); // it only asks which release runs

    await dismiss(same.app.sha);
    const calls = provider.calls.length;
    expect(await post('/update', { values: {} })).toMatchObject({ unchanged: true, app: { guidance: { reason: 'current', text: second } } });
    expect(provider.calls.slice(calls)).toEqual([RUNS_WHICH]); // it only asks which release runs

    commit(dir, { ...manifest, chat: '' });
    const empty = await post('/update');
    expect(empty.app.guidance).toEqual({ reason: 'changed', text: '' });
    expect((await post('/update')).app.guidance).toEqual(empty.app.guidance);
    await dismiss(empty.app.sha);
    expect((await post('/update')).app.guidance).toEqual({ reason: 'current', text: '' });
    await f.close();
  });

  it('keeps the first CLI install quiet when creation supplied the persona (HB-0269)', async () => {
    const { f, store } = await app();
    const source = repo({ app: 'demoapp', name: 'Demo App', chat: 'Use {agent}.' });
    store.setAgentPersona('a1', 'Use demo-agent.');
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source, fromCreation: true } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().app.guidance).toBeUndefined();
    expect(store.getAgent('a1')!.persona).toBe('Use demo-agent.');
    await f.close();
  });

  it('requires both machine and agent ownership to dismiss guidance or install from creation (HB-0269)', async () => {
    const { f, store } = await app();
    const ownerId = 'other-household-account';
    store.insertAgent({ ...store.getAgent('a1')!, id: 'a2', slug: 'garden', ownerId });
    const record = { agentId: 'a2', app: 'garden', sha: 'a'.repeat(40), installedAt: 'now', source: '/apps/garden', ref: 'HEAD',
      manifest: { app: 'garden', name: 'Garden', tasks: [] }, guidanceNotice: 'changed' } as const;
    store.setAgentApp(record);
    for (const [caller, refusal] of [[ownerId, 403], [OWNER, 404]] as const) {
      for (const suffix of ['?dismissGuidance=' + record.sha, '', '/pending']) {
        const reply = await f.inject({ method: 'POST', url: '/v1/agents/a2/app' + suffix,
          headers: { 'x-hatchabot-owner': caller }, payload: { fromCreation: true, source: '/apps/garden' } });
        expect(reply.statusCode, reply.body).toBe(refusal);
        expect(store.getAgentApp('a2')).toMatchObject(record);
        expect(store.getAppPending('a2')).toBeUndefined();
      }
    }
    await f.close();
  });

  /**
   * A branch that moves on (HB-1939): release A in a work tree, pushed to a
   * bare repository in a temp folder (the source agents are made from; hooks
   * off, as every git here). `release` commits another release there and
   * pushes it: the bare repository's HEAD moves on to it.
   */
  function movingRepo(chat: string) {
    const work = repo({ ...MANIFEST, chat });
    const bare = mkdtempSync(join(tmpdir(), 'hb-app-bare-'));
    tmp.push(bare);
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', '--bare', '--', work, bare]);
    const head = () => gitIn(bare, 'rev-parse', 'HEAD').toString().trim();
    const release = (next: string) => { commit(work, { ...MANIFEST, chat: next }); gitIn(work, 'push', '-q', bare, 'main'); return head(); };
    return { bare, head, release };
  }
  const MAILBOX = { mailbox: 'demo@example.org' };

  it('a new agent from a branch that moves on installs the commit its page read, from its waiting request after a restart too; Update then follows the branch (HB-1939)', async () => {
    const { f, store } = await app();
    const src = movingRepo('Release A: run the demo tick each minute.');
    const read = await f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: as, payload: { source: src.bare, name: 'Demo' } });
    expect(read.statusCode, read.body).toBe(200);
    const { sha: a, chat } = read.json() as { sha: string; chat: string };
    // Creation writes SOUL.md from that reading, then saves the install for once the agent runs.
    store.setAgentState('a1', 'STOPPED');
    store.setAgentPersona('a1', chat);
    const saved = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as,
      payload: { fromCreation: true, source: src.bare, commit: a, values: MAILBOX } });
    expect(saved.statusCode, saved.body).toBe(200);
    // The branch moves on to release B before the first install runs, and Hatchabot restarts.
    const b = src.release('Release B: run the demo sweep each hour.');
    expect(b).not.toBe(a);
    await f.close();
    store.setAgentState('a1', 'RUNNING');
    const after = testWorld({ store, provider: new FakeAgent(), secrets: await planSecret() });
    const routes = await after.register({ appGit: hostGit });
    await routes.resumeOperations();
    const row = store.getAgentApp('a1');
    expect(row?.sha, 'the commit the page read, not the one the branch moved to').toBe(a);
    expect(row).toMatchObject({ ref: 'HEAD', manifest: { chat: store.getAgent('a1')!.persona } });
    expect(store.getAppPending('a1')).toBeUndefined();
    // Update follows the branch, and its other instructions are offered on the App row.
    const upd = await after.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ sha: b, previousSha: a, ref: 'HEAD' });
    expect(upd.json().app.guidance?.reason).toBe('changed');
    await after.f.close();
  });

  it('an install given the commit it was read at takes that commit though the branch moved on, and keeps the branch for Update; one whose commit is gone installs nothing (HB-1939)', async () => {
    const { f, store } = await app();
    store.insertAgent({ ...store.getAgent('a1')!, id: 'a2', slug: 'demo-two', runtimeRef: 'mock://a2' });
    const src = movingRepo('Release A: run the demo tick each minute.');
    const a = src.head();
    const b = src.release('Release B: run the demo sweep each hour.');
    const post = (url: string, body: Record<string, unknown>) =>
      f.inject({ method: 'POST', url, headers: as, payload: { source: src.bare, values: MAILBOX, ...body } });
    // A commit the branch had, gone from the repository: pushed, the branch forced back, and pruned.
    // A new agent still being set up had its install saved while it was there.
    const gone = src.release('Release C: withdrawn.');
    store.insertAgent({ ...store.getAgent('a1')!, id: 'a3', slug: 'demo-three', runtimeRef: 'mock://a3', state: 'STOPPED' });
    const early = await post('/v1/agents/a3/app/pending', { fromCreation: true, commit: gone });
    expect(early.statusCode, early.body).toBe(200);
    gitIn(src.bare, 'update-ref', 'refs/heads/main', b);
    gitIn(src.bare, 'gc', '-q', '--prune=now');
    expect(spawnSync('git', ['-C', src.bare, 'cat-file', '-e', `${gone}^{commit}`]).status).not.toBe(0);
    const goneSaid = new RegExp(`^Commit ${gone.slice(0, 12)}, the one read when this install was asked for, is no longer in ${src.bare}\\. Nothing was installed`);

    for (const url of ['/v1/agents/a1/app', '/v1/agents/a1/app/pending']) {
      const r = await post(url, { fromCreation: true, commit: gone });
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error).toMatch(goneSaid);
      // Not a full commit id: its schema's refusal.
      const short = await post(url, { commit: a.slice(0, 12) });
      expect(short.statusCode, short.body).toBe(400);
      expect(short.json().error).toMatch(/^commit: /);
    }
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(store.getAppPending('a1')).toBeUndefined();

    // The CLI's create: the commit its inspection read, while the branch is at B.
    const put = await post('/v1/agents/a1/app', { fromCreation: true, commit: a });
    expect(put.statusCode, put.body).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ sha: a, ref: 'HEAD' });
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ sha: b, previousSha: a, ref: 'HEAD' });
    // A client that sends no commit installs what the branch points to, as before.
    const older = await post('/v1/agents/a2/app', {});
    expect(older.statusCode, older.body).toBe(200);
    expect(store.getAgentApp('a2')).toMatchObject({ sha: b, ref: 'HEAD' });
    // The request saved while C was there runs once its agent does: failed saying why, for Try again, not installed from the branch.
    store.setAgentState('a3', 'RUNNING');
    const retry = await f.inject({ method: 'POST', url: '/v1/agents/a3/app/pending', headers: as, payload: { requestId: store.getAppPending('a3')!.gen } });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(await until('the waiting request to fail', () => store.getAppPending('a3')?.error)).toMatch(goneSaid);
    expect(store.getAgentApp('a3')).toBeUndefined();
    await f.close();
  });

  it('with a commit, a named branch that moved on is kept for Update, and the ref is held to its rules as without one: its form, and that it still names a commit, any commit (HB-1939)', async () => {
    const { f, store } = await app();
    store.insertAgent({ ...store.getAgent('a1')!, id: 'a2', slug: 'demo-two', runtimeRef: 'mock://a2' });
    const src = movingRepo('Release A: run the demo tick each minute.');
    const a = src.head();
    gitIn(src.bare, 'update-ref', 'refs/heads/stable', a);
    const read = await f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: as, payload: { source: src.bare, ref: 'stable' } });
    expect(read.json().sha).toBe(a);
    // `stable` moves on to B after the inspection.
    const b = src.release('Release B: run the demo sweep each hour.');
    gitIn(src.bare, 'update-ref', 'refs/heads/stable', b);
    gitIn(src.bare, 'update-ref', 'refs/heads/gone-branch', a);
    gitIn(src.bare, 'update-ref', '-d', 'refs/heads/gone-branch');
    const post = (url: string, body: Record<string, unknown>) =>
      f.inject({ method: 'POST', url, headers: as, payload: { source: src.bare, values: MAILBOX, ...body } });

    // A ref of the wrong form, or one that no longer names a commit (a deleted branch), is refused as without a commit: nothing saved or installed.
    store.setAgentState('a2', 'STOPPED');
    for (const [ref, said] of [['-x', /^Not a ref: -x$/], ['gone-branch', /^No commit "gone-branch" in the repo\.$/]] as const) {
      for (const url of ['/v1/agents/a1/app', '/v1/agents/a2/app/pending']) {
        const r = await post(url, { fromCreation: true, ref, commit: a });
        expect(r.statusCode, `${url} ${ref}: ${r.body}`).toBe(400);
        expect(r.json().error, `${url} ${ref}`).toMatch(said);
      }
    }
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(store.getAppPending('a2')).toBeUndefined();
    store.setAgentState('a2', 'RUNNING');

    // The commit read, with the branch kept; Update follows the branch.
    const put = await post('/v1/agents/a1/app', { fromCreation: true, ref: 'stable', commit: a });
    expect(put.statusCode, put.body).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ sha: a, ref: 'stable' });
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ sha: b, previousSha: a, ref: 'stable' });
    // A branch forced back behind the commit read still names a commit: the commit goes in, not where the branch is.
    gitIn(src.bare, 'update-ref', 'refs/heads/stable', a);
    const back = await post('/v1/agents/a2/app', { fromCreation: true, ref: 'stable', commit: b });
    expect(back.statusCode, back.body).toBe(200);
    expect(store.getAgentApp('a2')).toMatchObject({ sha: b, ref: 'stable' });
    await f.close();
  });

  it('a waiting install whose release fails is tried again at that release, and its failure says where its branch is now and what to do to use it (HB-1939)', async () => {
    const { f, store, provider } = await app();
    const src = movingRepo('Release A: run the demo tick each minute.');
    const a = src.head();
    store.setAgentState('a1', 'STOPPED');
    const saved = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { fromCreation: true, source: src.bare, commit: a, values: MAILBOX } });
    expect(saved.statusCode, saved.body).toBe(200);
    // A's tests fail in the agent; the author fixes them in B.
    provider.testCode = 1;
    const b = src.release('Release B: run the demo sweep each hour.');
    store.setAgentState('a1', 'RUNNING');
    const retry = async () => {
      const r = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { requestId: store.getAppPending('a1')!.gen } });
      expect(r.statusCode, r.body).toBe(200);
    };
    await retry();
    const error = await until('the waiting request to fail', () => store.getAppPending('a1')?.error);
    expect(error).toMatch(/tests failed/);
    expect(error).toContain(`Try again installs ${a.slice(0, 12)} again, the commit this agent's instructions were read from; HEAD is at ${b.slice(0, 12)} now: to use that release, make the agent again.`);
    // Try again installs that release again, not the branch's.
    provider.testCode = 0;
    await retry();
    await until('the install to go in', () => store.getAgentApp('a1'));
    expect(store.getAgentApp('a1')!.sha).toBe(a);
    await f.close();
  });

  it('an update and a roll back replace its files: each counts once, inside its take; one its take finds changed, or with nothing new, counts nothing (HB-1465)', async () => {
    // The release is fetched before the take: what changes meanwhile is judged in it (appStillAsWas).
    let fetching: (() => void) | undefined;
    const git = (async (args: string[], cwd?: string) => { if (args.includes('archive')) fetching?.(); return hostGit(args, cwd); }) as typeof hostGit;
    const { f, store } = await app(git);
    const dir = repo();
    const commit = (msg: string) => {
      writeFileSync(join(dir, 'demo', `${msg}.py`), 'X = 1\n');
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, 'add', '-A']);
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-C', dir, 'commit', '-qm', msg]);
    };
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const c0 = filesReplacingCount('a1');
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).json()).toMatchObject({ unchanged: true });
    expect(filesReplacingCount('a1')).toBe(c0);
    commit('second');
    // Stopped while the release was fetched: refused in its take.
    fetching = () => { fetching = undefined; store.setAgentState('a1', 'STOPPED'); };
    const stale = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('Demo changed while the release was fetched (it is stopped). Try again.');
    expect(filesReplacingCount('a1')).toBe(c0);
    store.setAgentState('a1', 'RUNNING');
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).statusCode).toBe(200);
    expect(filesReplacingCount('a1')).toBe(c0 + 1);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: as })).statusCode).toBe(200);
    expect(filesReplacingCount('a1')).toBe(c0 + 2);
    expect(store.listOperations(['a1']).filter((o) => o.kind === 'app-update' || o.kind === 'app-rollback').map((o) => o.kind).sort()).toEqual(['app-rollback', 'app-update']);
  });

  it('values that are not an object of settings are refused on install, pending and update (HB-0064)', async () => {
    const { f, store, provider } = await app();
    const dir = repo();
    for (const values of ['mailbox=demo@example.org', ['demo@example.org'], 42]) {
      for (const url of ['/v1/agents/a1/app', '/v1/agents/a1/app/pending', '/v1/agents/a1/app/update']) {
        const r = await f.inject({ method: 'POST', url, headers: as, payload: { source: dir, values } });
        expect(r.statusCode, `${url} ${JSON.stringify(values)}`).toBe(400);
        expect(r.json().error).toMatch(/values must be an object/);
      }
    }
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(store.getAppPending('a1')).toBeUndefined();
    expect(provider.calls).toEqual([]);
  });

  it('a body of the wrong shape is a 400 from its schema, and changes nothing (HB-0814)', async () => {
    const { f, store, provider } = await app();
    const dir = repo();
    const cases: Array<[string, unknown, RegExp]> = [
      ['/v1/apps/inspect', { source: dir, ref: 7 }, /^ref: /],
      ['/v1/apps/inspect', { source: 42 }, /^source: /],
      ['/v1/agents/a1/app', { source: dir, values: { mailbox: 'demo@example.org' }, allowShared: 'yes' }, /^allowShared: /],
      ['/v1/agents/a1/app', [dir], /expected object/],
      ['/v1/agents/a1/app/pending', { source: ['~/demoapp'] }, /^source: /],
      ['/v1/agents/a1/app/update', 'HEAD', /expected object/],
      ['/v1/agents/a1/app/update', { ref: false }, /^ref: /],
    ];
    for (const [url, payload, words] of cases) {
      const r = await f.inject({ method: 'POST', url, headers: { ...as, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
      expect(r.statusCode, `${url} ${JSON.stringify(payload)}`).toBe(400);
      expect(r.json().error, `${url} ${JSON.stringify(payload)}`).toMatch(words);
    }
    // A bad `values` keeps its own words, beside another bad field too.
    const both = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: 5, values: 'x' } });
    expect(both.json().error).toBe('values must be an object of setting names and their values.');
    // The owner check still answers first.
    const other = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { allowShared: 'yes' } });
    expect(other.statusCode).toBe(403);
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(store.getAppPending('a1')).toBeUndefined();
    expect(provider.calls).toEqual([]);
  });

  it('stored App details return while the settings check is held, and a stopped agent receives no exec (HB-0462)', async () => {
    const { f, store, provider } = await app();
    store.setAgentApp({ agentId: 'a1', app: MANIFEST.app, source: '/srv/meal-plan', ref: 'HEAD', sha: 'c'.repeat(40), manifest: MANIFEST, installedAt: 'now' });
    const file = provider.configFile('mock://a1');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{}');
    const reading = deferred(), release = deferred();
    provider.before = async () => { reading.resolve(); await release.promise; };
    const row = (query = '') => f.inject({ method: 'GET', url: '/v1/agents/a1/app' + query, headers: as });
    const live = row('?checkSettings=true').then(r => r.json());
    await reading.promise;
    try {
      expect((await row()).json()).toMatchObject({ app: { name: MANIFEST.name, hasFilledSettings: true }, canChange: true });
    } finally { release.resolve(); }
    expect((await live).settingsStatus).toBe('update-needed');
    store.setAgentState('a1', 'STOPPED');
    const sent = provider.calls.length;
    expect((await row('?checkSettings=true')).json()).not.toHaveProperty('settingsStatus');
    expect(provider.calls.slice(sent)).toEqual([]);
    await f.close();
  });

  it('the App row distinguishes bot drift from an unreadable config without fetching a release (HB-0462)', async () => {
    const git = vi.fn<typeof hostGit>();
    const { f, store, provider, routes } = await app(git);
    const agent = store.getAgent('a1')!;
    const manifest = { ...MANIFEST, config: { fields: [{ key: 'bot', from: 'agent.telegramAccount' }] } };
    store.setAgentApp({ agentId: agent.id, app: MANIFEST.app, source: provider.root(agent.runtimeRef!), ref: 'HEAD', sha: 'c'.repeat(40), manifest, installedAt: 'now' });
    const file = provider.configFile(agent.runtimeRef!);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ bot: 'gardenbot' }));
    const status = () => routes.services.apps.installed.settingsStatus(agent);
    expect(await status()).toBe('update-needed');
    store.insertChannel({ id: 'test-bot', agentId: agent.id, accountId: 'gardenbot', kind: 'telegram', secretRef: 'test-channel', deepLink: '', createdAt: 'now' });
    expect(await status()).toBe('current');
    rmSync(file);
    mkdirSync(file); // The path exists, but cat cannot read it as a file.
    expect(await status()).toBe('unknown');
    expect(git).not.toHaveBeenCalled();
    await f.close();
  });

  it('Update on the same commit refreshes what Hatchabot fills once the fact has changed; otherwise it says nothing is new (HB-0426)', async () => {
    const { f, store, provider } = await app();
    const dir = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'telegram_account', from: 'agent.telegramAccount' }] } });
    const bot = (id: string, username: string) => store.insertChannel({ id, agentId: 'a1', kind: 'telegram', accountId: username, secretRef: `channel/${id}`, deepLink: `https://t.me/${username}`, createdAt: 'now' } as never);
    bot('c1', 'firstbot');
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const config = () => JSON.parse(readFileSync(join(provider.root('mock://a1'), 'demoapp/data/config.json'), 'utf8')) as Record<string, unknown>;
    expect(config()).toMatchObject({ telegram_account: 'firstbot', mailbox: 'demo@example.org' });
    const sha = store.getAgentApp('a1')!.sha;
    // Nothing changed: nothing to do, and nothing installed.
    const same = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(same.json()).toMatchObject({ unchanged: true });
    const status = async () => (await f.inject({ method: 'GET', url: '/v1/agents/a1/app?checkSettings=true', headers: as })).json().settingsStatus;
    expect(await status()).toBe('current');
    // The agent's bot was swapped: the app's copy is stale.
    store.deleteChannelForAgent('a1');
    bot('c2', 'secondbot');
    expect(await status()).toBe('update-needed');
    expect(config().telegram_account).toBe('firstbot');
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: { values: {} } });
    expect(upd.statusCode).toBe(200);
    expect(upd.json().unchanged).toBeUndefined();
    expect(upd.json().refreshed).toEqual(['telegram_account']);
    expect(config()).toMatchObject({ telegram_account: 'secondbot', mailbox: 'demo@example.org', mode: 'shadow' });
    expect(store.getAgentApp('a1')).toMatchObject({ sha });
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).json()).toMatchObject({ unchanged: true });
    expect(await status()).toBe('current');
    // The bot removed: an optional field empties.
    store.deleteChannelForAgent('a1');
    const gone = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(gone.json().refreshed).toEqual(['telegram_account']);
    expect(config().telegram_account).toBe('');
  });

  it('Update on the same commit whose config cannot be read or judged says so, never "nothing new" (HB-1016)', async () => {
    const { f, store, provider } = await app();
    const dir = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'telegram_account', from: 'agent.telegramAccount' }] } });
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'firstbot', secretRef: 'channel/c1', deepLink: 'https://t.me/firstbot', createdAt: 'now' } as never);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const file = join(provider.root('mock://a1'), 'demoapp/data/config.json');
    const bytes = readFileSync(file, 'utf8');
    const update = () => f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    const readsConfig = (s: string) => s.startsWith('if [ -e') && s.includes('demoapp/data/config.json');
    // The runner drops while the config is read.
    const shell = provider.execShell.bind(provider);
    provider.execShell = async (ref: string, script: string) => {
      if (readsConfig(script)) throw new Error('runner gone mid-call');
      return shell(ref, script);
    };
    const gone = await update();
    expect(gone.statusCode).toBe(400);
    expect(gone.json()).toMatchObject({ unchanged: true });
    expect(gone.json().error).toMatch(/^Could not read \S+demoapp\/data\/config\.json in the agent \(runner gone mid-call\), so whether the settings Hatchabot fills in it are up to date could not be told\. Nothing was changed/);
    provider.execShell = shell;
    // The read answers an error.
    provider.breakScript = (s) => (readsConfig(s) ? 'echo "cat: config.json: Permission denied" >&2; exit 1' : s);
    const refused = await update();
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/\(cat: config\.json: Permission denied\)/);
    provider.breakScript = (s) => s;
    // Not JSON, or not an object of settings.
    writeFileSync(file, '{ "telegram_account": ');
    expect((await update()).json()).toMatchObject({ unchanged: true, error: expect.stringMatching(/config\.json in the agent is not valid JSON; fix or remove it\.$/) });
    writeFileSync(file, '[]\n');
    expect((await update()).json()).toMatchObject({ unchanged: true, error: expect.stringMatching(/config\.json in the agent is not a JSON object of settings; fix or remove it\.$/) });
    // Read, and the same: nothing new, as before.
    writeFileSync(file, bytes);
    expect((await update()).json()).toMatchObject({ unchanged: true });
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(store.listOperations(['a1']).filter((o) => o.kind === 'app-update')).toEqual([]);
  });

  it('a config that is JSON but not an object of settings is refused by an install and by Update, new commit or not, and left as it is (HB-1016)', async () => {
    const { f, store, provider } = await app();
    const dir = repo();
    const install = () => f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    const update = () => f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect((await install()).statusCode).toBe(200);
    const first = store.getAgentApp('a1')!.sha;
    const file = join(provider.root('mock://a1'), 'demoapp/data/config.json');
    const bytes = readFileSync(file, 'utf8');
    const refusal = /^\S+demoapp\/data\/config\.json in the agent is not a JSON object of settings; fix or remove it\.$/;
    for (const text of ['[]\n', '5\n', 'null\n']) {
      writeFileSync(file, text);
      // Installed again, and Update on the commit it has.
      for (const r of [await install(), await update()]) {
        expect(r.statusCode, `${text.trim()}: ${r.body}`).toBe(400);
        expect(r.json()).toMatchObject({ unchanged: true, error: expect.stringMatching(refusal) });
        expect(readFileSync(file, 'utf8')).toBe(text);
      }
    }
    // Update to a newer commit reads it as the install does.
    commit(dir);
    for (const text of ['[]\n', '5\n', 'null\n']) {
      writeFileSync(file, text);
      const r = await update();
      expect(r.statusCode, `${text.trim()}: ${r.body}`).toBe(400);
      expect(r.json()).toMatchObject({ unchanged: true, error: expect.stringMatching(refusal) });
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(store.getAgentApp('a1')!.sha).toBe(first);
    }
    // Put right, the update goes ahead.
    writeFileSync(file, bytes);
    expect((await update()).statusCode).toBe(200);
    expect(store.getAgentApp('a1')!.sha).not.toBe(first);
  });

  it('Inspect, and an Update with nothing new or another app, read only the manifest; the code is packed for an install that goes ahead (HB-1017)', async () => {
    const packed: string[] = [];
    const appGit: typeof hostGit = async (args, cwd) => {
      if (args.includes('archive')) packed.push(args.at(-1)!);
      return hostGit(args, cwd);
    };
    const { f, store } = await app(appGit);
    const dir = repo();
    const ins = await f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: as, payload: { source: dir } });
    expect(ins.statusCode).toBe(200);
    expect(ins.json().manifest.app).toBe('demoapp');
    expect(packed).toEqual([]);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const first = store.getAgentApp('a1')!.sha;
    expect(packed).toEqual([first]);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).json()).toMatchObject({ unchanged: true });
    expect(packed).toEqual([first]);
    commit(dir);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).statusCode).toBe(200);
    const second = store.getAgentApp('a1')!.sha;
    expect(second).not.toBe(first);
    expect(packed).toEqual([first, second]);
    commit(dir, { ...MANIFEST, app: 'otherapp' });
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} })).statusCode).toBe(409);
    expect(packed).toEqual([first, second]);
  });

  it('a linked worktree\'s repository attributes, kept in the folder it shares, count as its own: Inspect packs it to be sure (HB-1017)', async () => {
    const main = repo();
    writeFileSync(join(main, 'lines.txt'), '\n'.repeat(20_000));
    gitIn(main, 'add', '-A');
    gitIn(main, 'commit', '-q', '-m', 'lines');
    mkdirSync(join(main, '.git', 'info'), { recursive: true });
    writeFileSync(join(main, '.git', 'info', 'attributes'), '* text eol=crlf\n');
    const wt = `${mkdtempSync(join(tmpdir(), 'hb-wt-'))}/tree`;
    tmp.push(dirname(wt));
    gitIn(main, 'worktree', 'add', '-q', '-b', 'side', wt);
    const packed: string[] = [];
    const recording: typeof hostGit = async (args, cwd) => { if (args.includes('archive')) packed.push(args.at(-1)!); return hostGit(args, cwd); };
    for (const folder of [main, wt]) {
      const at = await repoFor(hostGit, { kind: 'dir', path: folder }, '/nonexistent');
      const { sha } = await manifestAt(hostGit, at, 'HEAD');
      // Its line endings are packed as CRLF: no count of its file list holds it.
      expect((await releaseTar(hostGit, at, sha)).length).toBeGreaterThan(40_000);
      expect(await codeSizeBound(hostGit, at, sha), folder).toBeUndefined();
      packed.length = 0;
      await checkCodeSize(recording, at, sha);
      expect(packed).toEqual([sha]);
    }
  });

  it('a pack cut off by the time limit says it timed out, not the signal that stopped it (HB-1017)', async () => {
    // A PATH of one shim git that never finishes: nothing else runs.
    const shim = mkdtempSync(join(tmpdir(), 'hb-gitshim-'));
    tmp.push(shim);
    writeFileSync(join(shim, 'git'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    const path = process.env.PATH;
    try {
      process.env.PATH = `${pathEntry(shim)}:/usr/bin:/bin`;
      const quick = gitOnHost(300);
      expect(await quick(['archive'])).toMatchObject({ code: 1, stderr: '', noExit: 'timed out after 0.3 s' });
      await expect(releaseTar(quick, '/nonexistent', 'a'.repeat(40))).rejects.toThrow(/^git archive failed: timed out after 0\.3 s$/);
    } finally { process.env.PATH = path; }
  });

  it('a release is packed as the commit holds it, whatever this machine\'s git turns line endings into, and within the count Inspect makes (HB-1017)', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'lines.txt'), '\n'.repeat(20_000));
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'lines');
    const sha = gitIn(dir, 'rev-parse', 'HEAD').toString().trim();
    const plain = execFileSync('git', ['--git-dir', gitOf(dir), 'archive', '--format=tar', sha],
      { env: { PATH: '/usr/bin:/bin', HOME: mkdtempSync(join(tmpdir(), 'hb-home-')), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    // A made-up home whose git turns every line ending into CRLF, by its config and by its attributes file; and a shim git on PATH saying what git is run with.
    const home = mkdtempSync(join(tmpdir(), 'hb-home-'));
    tmp.push(home);
    mkdirSync(join(home, '.config', 'git'), { recursive: true });
    writeFileSync(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\teol = crlf\n');
    writeFileSync(join(home, '.config', 'git', 'attributes'), '* text eol=crlf\n');
    const shim = mkdtempSync(join(tmpdir(), 'hb-gitshim-'));
    tmp.push(shim);
    writeFileSync(join(shim, 'git'), '#!/bin/sh\nprintf "GIT_ATTR_NOSYSTEM=%s\\n" "$GIT_ATTR_NOSYSTEM"\n', { mode: 0o755 });
    const names = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'PATH'] as const;
    const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]));
    try {
      Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig') });
      // That home is what git reads: packed by plain git, the file comes out twice its size.
      expect(execFileSync('git', ['--git-dir', gitOf(dir), 'archive', '--format=tar', sha]).length).toBeGreaterThan(plain.length);
      const tar = await releaseTar(hostGit, gitOf(dir), sha);
      expect(tar.equals(plain)).toBe(true);
      expect(await codeSizeBound(hostGit, gitOf(dir), sha)).toBeGreaterThanOrEqual(tar.length);
      // The machine's own attributes file is not read either.
      process.env.PATH = `${pathEntry(shim)}:/usr/bin:/bin`;
      expect((await hostGit(['env'])).stdout.toString()).toBe('GIT_ATTR_NOSYSTEM=1\n');
    } finally {
      for (const k of names) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });

  it('Inspect refuses code over the size limit from its file listing, before anything is made for it; a listing that only looks too big is packed to be sure (HB-1017)', async () => {
    const LIMIT = 100 * 1024 * 1024;
    let listed = 0;
    let inflate = 0;
    let tarBytes: number | undefined;
    const packed: string[] = [];
    // The listing says one file holds `listed` bytes (or git's own listing, each file `inflate` bytes bigger); the tarball, when made, is `tarBytes` long,
    // and over the buffer it ends as real git's does there: stopped at the buffer, with no word from git.
    const appGit: typeof hostGit = async (args, cwd) => {
      if (args.includes('ls-tree') && listed) return { code: 0, stdout: Buffer.from(`100644 blob ${'a'.repeat(40)} ${listed}\tdata/big.bin\0`), stderr: '' };
      if (args.includes('ls-tree') && inflate) {
        const r = await hostGit(args, cwd);
        const entries = r.stdout.toString().split('\0').map((e) => e.replace(/^(100644 blob [0-9a-f]+ +)(\d+)\t/, (_, head: string, n: string) => `${head}${Number(n) + inflate}\t`));
        return { ...r, stdout: Buffer.from(entries.join('\0')) };
      }
      if (args.includes('archive')) {
        packed.push(args.at(-1)!);
        if (tarBytes !== undefined && tarBytes > LIMIT + 1048576) return { code: 1, stdout: Buffer.allocUnsafe(LIMIT + 1048576), stderr: '', noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' };
        if (tarBytes !== undefined) return { code: 0, stdout: Buffer.allocUnsafe(tarBytes), stderr: '' };
      }
      return hostGit(args, cwd);
    };
    const { f, store, provider } = await app(appGit);
    const dir = repo();
    const inspect = () => f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: as, payload: { source: dir } });
    // Under the limit: listed, never packed.
    expect((await inspect()).statusCode).toBe(200);
    expect(packed).toEqual([]);
    // Git's own listing is read: its two files made 60 MB each put it over, so it is packed to be sure.
    inflate = 60 * 1048576;
    expect((await inspect()).statusCode).toBe(200);
    expect(packed).toHaveLength(1);
    inflate = 0;
    packed.length = 0;
    // Listed over it, and the tarball is too: refused, in the words the install uses.
    listed = LIMIT + 2 * 1048576;
    tarBytes = LIMIT + 2 * 1048576;
    const big = await inspect();
    expect(big.statusCode).toBe(400);
    expect(big.json().error).toBe('The code is over 100 MB; apps are limited to 100 MB.');
    expect(packed).toHaveLength(1);
    // Listed over it, but the tarball is not (its attributes leave the file out): shown as it is.
    tarBytes = undefined;
    expect((await inspect()).statusCode).toBe(200);
    expect(packed).toHaveLength(2);
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(provider.calls).toEqual([]);
  });

  it('the most a commit\'s tarball can be is never under what git archive makes, for every shape of tree; with attributes it is packed to be sure (HB-1017)', async () => {
    const LIMIT = 100 * 1024 * 1024;
    const shape = (fill: (d: string) => void) => {
      const d = mkdtempSync(join(tmpdir(), 'hb-appsize-'));
      tmp.push(d);
      gitIn(d, 'init', '-q', '-b', 'main');
      fill(d);
      gitIn(d, 'add', '-A');
      gitIn(d, 'commit', '-q', '-m', 'made-up shape');
      return { git: gitOf(d), sha: gitIn(d, 'rev-parse', 'HEAD').toString().trim() };
    };
    const shapes: Array<[string, (d: string) => void]> = [
      ['a few files and a folder', (d) => { writeFileSync(join(d, 'x'), 'x'); mkdirSync(join(d, 's')); writeFileSync(join(d, 's', 'y'), 'y'.repeat(1000)); }],
      ['names over 100 bytes', (d) => { mkdirSync(join(d, 'p')); for (let i = 0; i < 120; i++) writeFileSync(join(d, 'p', `${String(i).padStart(4, '0')}${'n'.repeat(146)}`), 'q'); }],
      ['long paths of short names', (d) => { const deep = join(d, 'a'.repeat(60), 'b'.repeat(60)); mkdirSync(deep, { recursive: true }); for (let i = 0; i < 50; i++) writeFileSync(join(deep, `f${i}`), 'z'); }],
      ['a 600-byte path', (d) => { let p = d; for (let i = 0; i < 3; i++) { p = join(p, String(i).repeat(200)); mkdirSync(p); } writeFileSync(join(p, 'f'), 'f'); }],
      ['links with long and short targets', (d) => { writeFileSync(join(d, 'f'), 'f'); symlinkSync('f', join(d, 'short')); for (let i = 0; i < 30; i++) symlinkSync(`${'t'.repeat(200)}${i}`, join(d, `long${i}`)); symlinkSync('t'.repeat(150), join(d, 'n'.repeat(150))); }],
      ['unicode names', (d) => { for (let i = 0; i < 20; i++) writeFileSync(join(d, `${'é'.repeat(40)}${i}`), 'u'); }],
      ['a submodule with a long name', (d) => { writeFileSync(join(d, 'f'), 'f'); gitIn(d, 'add', 'f'); gitIn(d, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${'m'.repeat(120)}`); }],
    ];
    for (const [label, fill] of shapes) {
      const { git, sha } = shape(fill);
      const real = execFileSync('git', ['--git-dir', git, 'archive', '--format=tar', sha], { maxBuffer: 16 * 1024 * 1024 }).length;
      const most = await codeSizeBound(hostGit, git, sha);
      expect(most, label).toBeGreaterThanOrEqual(real);
    }
    // A file just under the limit makes a tarball over it: refused at the inspection, as at the install.
    const edge = shape((d) => { writeFileSync(join(d, 'big'), ''); truncateSync(join(d, 'big'), LIMIT - 1024); });
    expect(await codeSizeBound(hostGit, edge.git, edge.sha)).toBeGreaterThan(LIMIT);
    await expect(checkCodeSize(hostGit, edge.git, edge.sha)).rejects.toThrow(/^The code is over 100 MB; apps are limited to 100 MB\.$/);
    // Over the buffer git's output is held in, real git is stopped there with no word of its own: refused for its size all the same.
    const over = shape((d) => { writeFileSync(join(d, 'big'), ''); truncateSync(join(d, 'big'), LIMIT + 3 * 1048576); });
    const stopped = await hostGit(['--git-dir', over.git, 'archive', '--format=tar', over.sha]);
    expect(stopped).toMatchObject({ code: 1, stderr: '', noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    await expect(releaseTar(hostGit, over.git, over.sha)).rejects.toThrow(/^The code is over 100 MB; apps are limited to 100 MB\.$/);
    await expect(checkCodeSize(hostGit, over.git, over.sha)).rejects.toThrow(/^The code is over 100 MB; apps are limited to 100 MB\.$/);
    // Attributes can make files bigger than they are stored: a .gitattributes at any depth, or the repository's own.
    const packed: string[] = [];
    const recording: typeof hostGit = async (args, cwd) => { if (args.includes('archive')) packed.push(args.at(-1)!); return hostGit(args, cwd); };
    const deep = shape((d) => { mkdirSync(join(d, 'lib', 'sub'), { recursive: true }); writeFileSync(join(d, 'lib', 'sub', '.gitattributes'), '*.txt ident\n'); writeFileSync(join(d, 'lib', 'sub', 'a.txt'), '$Id$\n'.repeat(2000)); });
    // Its 10 000 stored bytes are packed as over 90 000: no count of the list could hold it.
    expect(execFileSync('git', ['--git-dir', deep.git, 'archive', '--format=tar', deep.sha]).length).toBeGreaterThan(90_000);
    expect(await codeSizeBound(hostGit, deep.git, deep.sha)).toBeUndefined();
    await checkCodeSize(recording, deep.git, deep.sha);
    expect(packed).toEqual([deep.sha]);
    const own = shape((d) => { writeFileSync(join(d, 'a.txt'), 'a'); });
    writeFileSync(join(own.git, 'info', 'attributes'), '* export-subst\n');
    expect(await codeSizeBound(hostGit, own.git, own.sha)).toBeUndefined();
    await checkCodeSize(recording, own.git, own.sha);
    expect(packed).toEqual([deep.sha, own.sha]);
    // Without them, a tree within the limit is not packed.
    const plain = shape((d) => { writeFileSync(join(d, 'a.txt'), 'a'); });
    await checkCodeSize(recording, plain.git, plain.sha);
    expect(packed).toHaveLength(2);
  }, 120_000);

  it('a required field with nothing left to fill it says so at Update, and the app stays as it was (HB-0426)', async () => {
    const { f, store, provider } = await app();
    const dir = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'telegram_account', from: 'agent.telegramAccount', required: true }] } });
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'firstbot', secretRef: 'channel/c1', deepLink: 'https://t.me/firstbot', createdAt: 'now' } as never);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    store.deleteChannelForAgent('a1');
    const r = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/nothing to fill telegram_account/);
    expect(JSON.parse(readFileSync(join(provider.root('mock://a1'), 'demoapp/data/config.json'), 'utf8')).telegram_account).toBe('firstbot');
  });

  it('an update whose source now names another app is refused; the old app, its record and its tasks stay (audit #012)', async () => {
    const { f, store, provider } = await app();
    provider.jobs = [];
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const before = store.getAgentApp('a1')!;
    commit(dir, { ...MANIFEST, app: 'otherapp', name: 'Other App' });
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    expect(upd.statusCode).toBe(409);
    expect(upd.json()).toMatchObject({ unchanged: true });
    expect(upd.json().error).toMatch(/another app \(otherapp, not demoapp\).*install it again/);
    expect(store.getAgentApp('a1')).toEqual(before);
    expect(provider.jobs.map((j) => j.name)).toEqual(['demoapp-tick']);
    // Installed from the same source instead, it replaces demoapp: one app's tasks, one record.
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    expect(store.getAgentApp('a1')).toMatchObject({ app: 'otherapp', manifest: { app: 'otherapp' } });
    expect(provider.jobs.map((j) => j.name)).toEqual(['otherapp-tick']);
    // Stopping it takes its tasks off; nothing of demoapp is left running.
    expect((await f.inject({ method: 'DELETE', url: '/v1/agents/a1/app', headers: as })).statusCode).toBe(200);
    expect(provider.jobs).toEqual([]);
  });

  /** The record and the agent agree: `current` is the recorded commit, the tasks are the recorded manifest's. */
  const agrees = (store: Store, provider: FakeAgent) => {
    const rec = store.getAgentApp('a1')!;
    const m = rec.manifest as { tasks: Array<{ name: string }> };
    expect(provider.live('mock://a1').current).toBe(`releases/${rec.sha.slice(0, 12)}`);
    expect(provider.jobs.filter((j) => j.name.startsWith('demoapp-')).map((j) => j.name).sort())
      .toEqual(m.tasks.map((t) => `demoapp-${t.name}`).sort());
    return rec;
  };

  it('an update whose task cannot be scheduled: a 400, and the record, release, config and tasks stay together', async () => {
    const { f, store, provider } = await app();
    provider.jobs = [];
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const first = agrees(store, provider);
    const config = readFileSync(provider.configFile('mock://a1'), 'utf8');
    commit(dir, { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }, { name: 'nightly', cron: '0 3 * * *', command: ['python3', '-m', 'demo', 'nightly'] }] });
    provider.failAdd = (name) => name === 'demoapp-nightly';
    const upd = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: { values: { mailbox: 'other@example.org' } } });
    expect(upd.statusCode).toBe(400);
    expect(upd.json().error).toMatch(/Could not schedule demoapp-nightly.*Its tasks are as they were.*running as before/s);
    expect(agrees(store, provider)).toEqual(first);
    expect(readFileSync(provider.configFile('mock://a1'), 'utf8')).toBe(config);
    expect(provider.every('demoapp-tick')).toEqual(['1m']);
    // Fixed, it goes through and all three agree on the new release.
    provider.failAdd = () => false;
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: { values: { mailbox: 'other@example.org' } } })).statusCode).toBe(200);
    const now = agrees(store, provider);
    expect(now.sha).not.toBe(first.sha);
    expect(now.previousSha).toBe(first.sha);
    expect(JSON.parse(readFileSync(provider.configFile('mock://a1'), 'utf8')).mailbox).toBe('other@example.org');
    // A rollback whose tasks cannot be scheduled stays on the new release.
    provider.failAdd = (name) => name === 'demoapp-tick';
    const back = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: as });
    expect(back.statusCode).toBe(400);
    expect(back.json().error).toMatch(/Could not schedule demoapp-tick.*Still on/s);
    expect(agrees(store, provider)).toEqual(now);
  });

  it('another app in its place that fails: the first app keeps its record and gets its tasks back', async () => {
    const { f, store, provider } = await app();
    provider.jobs = [];
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: repo(), values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const first = agrees(store, provider);
    provider.testCode = 1;
    const other = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' } } });
    expect(other.statusCode).toBe(400);
    expect(agrees(store, provider)).toEqual(first);
    expect(provider.jobs.some((j) => j.name.startsWith('otherapp-'))).toBe(false);
  });

  it('the failed-first-install playbook keeps the source and settings and selects the repaired ref (HB-1900)', () => {
    const playbook = readFileSync('docs/troubleshooting/apps-in-agents.md', 'utf8');
    const fix = playbook.split('### `hatchabot app install` or `update` stops')[1]!.split('###')[0]!;
    expect(fix).toMatch(/original source and settings/i);
    expect(fix).toMatch(/hatchabot app install <agent> <dir\|url> --ref <fixed-ref>/);
    expect(fix).toMatch(/containing the fix/i);
  });

  it('a failed first install reports its tests and Update directs the owner to repeat Install with the source (HB-1900)', async () => {
    const { f, store, provider } = await app();
    const source = repo({ ...MANIFEST, test: ['false'] });
    const broken = gitIn(source, 'rev-parse', 'HEAD').toString().trim();
    commit(source, { ...MANIFEST, test: ['true'] });
    const fixed = gitIn(source, 'rev-parse', 'HEAD').toString().trim();
    const values = { mailbox: 'demo@example.org', mode: 'live' };
    const install = (ref: string) => f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source, ref, values } });
    const r = await install(broken);
    expect(r.statusCode).toBe(400);
    expect(r.json().test.ok).toBe(false);
    expect(store.getAgentApp('a1')).toBeUndefined();
    const update = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as });
    expect(update.statusCode).toBe(404);
    expect(update.json().error).toContain('hatchabot app install demo-agent <dir|url>');
    expect(update.json().error).toContain('--ref');
    expect((await install(broken)).statusCode).toBe(400);
    expect((await install(fixed)).json().app).toMatchObject({ source, ref: fixed, sha: fixed });
    expect(JSON.parse(readFileSync(provider.configFile('mock://a1'), 'utf8'))).toMatchObject(values);
  });

  it.each([
    ['it goes in', 200, (r: Record<string, unknown>) => expect(r).toMatchObject({ app: { app: 'demoapp' } })],
    ['its tests fail', 400, (r: Record<string, unknown>) => expect(r).toMatchObject({ test: { output: expect.stringMatching(/FAILED/) }, unchanged: true })],
    ['a required value is missing', 400, (r: Record<string, unknown>) => expect(r).toMatchObject({ needs: [expect.objectContaining({ key: 'mailbox' })] })],
    ['another agent runs it on the same account', 409, (r: Record<string, unknown>) => expect(r).toMatchObject({ conflict: ['Demo Two'] })],
  ] as const)("a direct install's answer stands when the look for a request saved meanwhile fails after it: %s", async (what, code, check) => {
    const { f, store, provider } = await app();
    if (what === 'its tests fail') provider.testCode = 1;
    if (what === 'another agent runs it on the same account') {
      store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'demo@example.org', services: ['gmail'], secretRef: 's/c1' });
      for (const id of ['a1', 'a2']) store.attachConnection(id, 'c1', false);
      store.setAgentApp({ agentId: 'a2', app: 'demoapp', source: '/srv/demoapp', ref: 'HEAD', sha: 'b'.repeat(40), manifest: MANIFEST, installedAt: 'now' });
    }
    // The read before the install answers; the one after it fails (a full disk, another writer).
    const waiting = store.appPending;
    const read = waiting.getAppPending.bind(waiting);
    let reads = 0;
    (waiting as unknown as Record<string, unknown>).getAppPending = (id: string) => {
      if (++reads > 1) throw new Error('SQLITE_FULL: made-up');
      return read(id);
    };
    const values = what === 'a required value is missing' ? {} : { mailbox: 'demo@example.org' };
    const r = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: repo(), values } });
    expect(reads).toBe(2);
    expect(r.statusCode).toBe(code);
    expect(r.json().error ?? '').not.toMatch(/SQLITE_FULL|did not finish/);
    check(r.json());
    await f.close();
  });

  it("a direct install's answer stands when forgetting the request it superseded fails after it", async () => {
    const { f, store } = await app();
    store.setAgentState('a1', 'STOPPED');
    const dir = repo();
    // A request waits, a failed one: it is not run.
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    store.setAppPendingError('a1', 'its tests failed (made-up)');
    store.setAgentState('a1', 'RUNNING');
    const waiting = store.appPending;
    (waiting as unknown as Record<string, unknown>).deleteAppPending = () => { throw new Error('SQLITE_BUSY: fixture'); };
    const warn = vi.spyOn(f.log, 'warn');
    const r = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ app: { app: 'demoapp' } });
    expect(JSON.stringify(r.json())).not.toMatch(/SQLITE|did not finish/);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a1', err: expect.stringContaining('SQLITE_BUSY') }), 'app.pending_drop_failed');
    await f.close();
  });

  it('cancels a waiting first install and its saved secrets while the agent is stopped (HB-0270)', async () => {
    const secrets = await planSecret();
    const { f, store, provider, routes } = await app(hostGit, secrets);
    store.setAgentState('a1', 'STOPPED');
    const source = repo({ ...MANIFEST, config: { fields: [{ key: 'password', secret: true }] } });
    const url = '/v1/agents/a1/app';
    const save = await f.inject({ method: 'POST', url: url + '/pending', headers: as, payload: { source, values: { password: 'made-up' } } });
    expect(save.statusCode).toBe(200);
    const ref = (store.getAppPending('a1')!.values.password as { $secretRef: string }).$secretRef;
    expect(secrets.map.get(ref)).toBe(JSON.stringify('made-up'));
    expect((await f.inject({ method: 'DELETE', url, headers: { 'x-hatchabot-owner': 'another-owner' } })).statusCode).toBe(403);
    expect((await f.inject({ method: 'DELETE', url, headers: as })).json()).toEqual({ removed: true, tasks: 0 });
    expect(secrets.map.has(ref)).toBe(false);
    expect(store.getAppPending('a1')).toBeUndefined();
    store.setAgentState('a1', 'RUNNING');
    await routes.services.apps.installed.runPendingApp('a1');
    expect(store.getAgentApp('a1')).toBeUndefined();
    expect(provider.calls).toEqual([]);
    await f.close();
  });

  it.each(['/pending?requestId=', '?pendingOnly=true&requestId='])('Cancel (%s) and retry affect only the displayed request (HB-0270)', async cancelPath => {
    const { f, store } = await app();
    const url = '/v1/agents/a1/app';
    const displayed = async () => (await f.inject({ method: 'GET', url, headers: as })).json().pending.requestId as string;
    const cancel = (id: string) => f.inject({ method: 'DELETE', url: url + cancelPath + encodeURIComponent(id), headers: as });
    const retry = (id: string) => f.inject({ method: 'POST', url: url + '/pending', headers: as, payload: { requestId: id } });
    const request = { source: '/srv/meal-plan', ref: 'HEAD', values: {} };
    store.setAppPending('a1', request);
    const first = await displayed();
    store.setAppPending('a1', request);
    store.setAppPendingError('a1', 'waiting for confirmation');
    const second = await displayed();
    expect(second).not.toBe(first);
    expect((await cancel(first)).statusCode).toBe(409);
    expect((await retry(first)).statusCode).toBe(409);
    expect(store.getAppPending('a1')).toMatchObject({ gen: second, error: 'waiting for confirmation' });

    // The displayed install completes in another tab before confirmation.
    store.setAgentApp({ agentId: 'a1', app: MANIFEST.app, source: request.source, ref: 'HEAD', sha: 'c'.repeat(40), manifest: MANIFEST, installedAt: 'now' });
    store.deleteAppPending('a1', second);
    const installed = store.getAgentApp('a1');
    expect((await cancel(second)).statusCode).toBe(409);
    expect((await retry(second)).statusCode).toBe(409);
    expect(store.getAgentApp('a1')).toEqual(installed);

    // A waiting replacement can be cancelled on its own, even while stopped.
    store.setAgentState('a1', 'STOPPED');
    store.setAppPending('a1', request);
    expect((await cancel(await displayed())).statusCode).toBe(200);
    expect(store.getAppPending('a1')).toBeUndefined();
    expect(store.getAgentApp('a1')).toEqual(installed);
    await f.close();
  });

  it('Try again with nothing waiting any more says so: not retried, and not taken for an install with no repo given', async () => {
    const { f, store } = await app();
    store.setAgentState('a1', 'STOPPED');
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    store.setAppPendingError('a1', 'its tests failed (made-up)');
    // The page shows the failure and Try again; pressed, it is retried.
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/app', headers: as })).json().pending).toMatchObject({ source: dir, error: 'its tests failed (made-up)' });
    const requestId = store.getAppPending('a1')!.gen;
    const again = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { requestId } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ pending: true, retried: true });
    expect(store.getAppPending('a1')?.error).toBeUndefined();
    // Then it goes (it went in, or was stopped or replaced) while the page still offers Try again.
    store.setAppPendingError('a1', 'its tests failed (made-up)');
    store.deleteAppPending('a1');
    const late = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { requestId } });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toEqual({ error: 'Nothing is waiting to install in it any more: it went in, or was stopped or replaced.' });
    expect(store.getAppPending('a1')).toBeUndefined();
    await f.close();
  });

  it('a new agent from a repo: checked at once, installed when it runs, a failure kept for its page', async () => {
    const { f, store, provider } = await app();
    const dir = repo();
    store.setAgentState('a1', 'STOPPED'); // not up yet
    const bad = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir } });
    expect(bad.statusCode).toBe(400); // the required mailbox is missing: said before the agent is even up
    const ok = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    expect(ok.json()).toMatchObject({ pending: true, app: 'demoapp' });
    let got = (await f.inject({ method: 'GET', url: '/v1/agents/a1/app', headers: as })).json();
    expect(got).toMatchObject({ app: null, pending: { source: dir, error: null }, canChange: true });
    // It comes up: asking again while running installs it straight away.
    store.setAgentState('a1', 'RUNNING');
    await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    for (let i = 0; i < 50 && !store.getAgentApp('a1'); i++) await new Promise((r) => setTimeout(r, 20));
    got = (await f.inject({ method: 'GET', url: '/v1/agents/a1/app', headers: as })).json();
    expect(got.app).toMatchObject({ app: 'demoapp' });
    expect(got.pending).toBeNull();
    // A failing install stays on the record.
    provider.testCode = 1;
    store.deleteAgentApp('a1');
    await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } });
    for (let i = 0; i < 50 && !store.getAppPending('a1')?.error; i++) await new Promise((r) => setTimeout(r, 20));
    expect(store.getAppPending('a1')?.error).toMatch(/tests failed/);
  });

  it('a waiting app keeps its secret values in the secret store, and they go when it goes in or the agent goes (2026-10-10)', async () => {
    const kept = new Map<string, string>();
    const { f, store, provider } = await app(undefined, new MemSecrets({ map: kept }));
    const PASSWORD = 'made-up-app-password';
    const withSecret = { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'app_password', type: 'text', required: true, secret: true }] } };
    const dir = repo(withSecret);
    store.setAgentState('a1', 'STOPPED');
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org', app_password: PASSWORD } } });
    expect(res.statusCode).toBe(200);
    // The database row names where it is, never what it is.
    const row = (store as unknown as { db: Database.Database }).db.prepare(`SELECT vals FROM agent_app_pending WHERE agent_id = 'a1'`).get() as { vals: string };
    expect(row.vals).not.toContain(PASSWORD);
    expect(row.vals).toContain('demo@example.org');
    expect([...kept.values()].some((v) => v.includes(PASSWORD))).toBe(true);
    // A failed install keeps it waiting, and its secret with it.
    provider.testCode = 1;
    store.setAgentState('a1', 'RUNNING');
    await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { requestId: store.getAppPending('a1')!.gen } });
    for (let i = 0; i < 50 && !store.getAppPending('a1')?.error; i++) await new Promise((r) => setTimeout(r, 20));
    expect(store.getAppPending('a1')?.error).toMatch(/tests failed/);
    expect(kept.size).toBe(1);
    // It goes in: the app's config has the value; the row and the secret are gone.
    provider.testCode = 0;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/app/pending', headers: as, payload: { requestId: store.getAppPending('a1')!.gen } });
    for (let i = 0; i < 50 && !store.getAgentApp('a1'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(provider.live('mock://a1').config!)).toMatchObject({ app_password: PASSWORD });
    for (let i = 0; i < 50 && store.getAppPending('a1'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(store.getAppPending('a1')).toBeUndefined();
    expect(kept.size).toBe(0);
    // A second agent whose install never went in is deleted: nothing is left of it.
    store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    await f.inject({ method: 'POST', url: '/v1/agents/a2/app/pending', headers: as, payload: { source: dir, values: { mailbox: 'other@example.org', app_password: PASSWORD } } });
    expect(kept.size).toBe(1);
    const del = await f.inject({ method: 'DELETE', url: '/v1/agents/a2', headers: as });
    expect(del.statusCode).toBe(200);
    expect(store.getAppPending('a2')).toBeUndefined();
    expect(kept.size).toBe(0);
  });

  it('a waiting app from before v2.160.0 has its plain-text secret moved to the secret store at boot', async () => {
    const kept = new Map<string, string>();
    const secrets = new MemSecrets({ map: kept });
    const { store, routes } = await app(undefined, secrets);
    const PASSWORD = 'made-up-old-app-password';
    const withSecret = { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'app_password', type: 'text', required: true, secret: true }] } };
    const dir = repo(withSecret);
    store.setAgentState('a1', 'STOPPED');
    // As the old release wrote it: every value in the row, a failure on it.
    store.setAppPending('a1', { source: dir, ref: 'HEAD', values: { mailbox: 'demo@example.org', app_password: PASSWORD, __allowShared: true } });
    store.setAppPendingError('a1', 'tests failed');
    const since = store.getAppPending('a1')!.createdAt;
    // One whose repo isn't on this machine (no mirror of the address): its manifest can't be known.
    store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.setAppPending('a2', { source: 'https://example.org/demo-app.git', ref: 'HEAD', values: { mailbox: 'other@example.org', app_password: PASSWORD } });
    const rowOf = (id: string) => ((store as unknown as { db: Database.Database }).db.prepare(`SELECT vals FROM agent_app_pending WHERE agent_id = ?`).get(id) as { vals: string }).vals;
    const a2Before = rowOf('a2');

    await routes.stashOldPendingSecrets();
    expect(rowOf('a1')).not.toContain(PASSWORD);
    // In a place of its own (HB-1735), under this agent and key.
    const moved = JSON.parse(rowOf('a1')) as { app_password: { $secretRef: string } };
    expect(moved).toEqual({ mailbox: 'demo@example.org', app_password: { $secretRef: expect.stringMatching(/^app-pending\/a1\/[0-9a-f-]{36}\/app_password$/) }, __allowShared: true });
    expect(kept.get(moved.app_password.$secretRef)).toBe(JSON.stringify(PASSWORD));
    expect(store.getAppPending('a1')).toMatchObject({ error: 'tests failed', createdAt: since });
    // The install reads it back as it went in.
    expect(await resolvePendingValues(secrets, 'a1', store.getAppPending('a1')!.values)).toMatchObject({ app_password: PASSWORD, mailbox: 'demo@example.org' });
    // Left alone, and tried again next boot.
    expect(rowOf('a2')).toBe(a2Before);
    expect(store.storeMigrationDone('2026-10-11-app-pending-secrets')).toBe(false);
    // Once every row is settled, it is recorded and runs no more; a repeat changes nothing.
    store.deleteAppPending('a2');
    await routes.stashOldPendingSecrets();
    expect(store.storeMigrationDone('2026-10-11-app-pending-secrets')).toBe(true);
    expect(kept.size).toBe(1);
  });

  it('a waiting value made to look like a secret reference reads nothing (2026-10-10)', async () => {
    const id = randomUUID();
    const kept = new Map([
      ['ai/p', 'made-up-key'], ['app-pending/a1/mailbox', '"demo@example.org"'], [`app-pending/a1/${id}/token`, '"made-up-token"'],
      [`app-pending/a2/${id}/other`, '"made-up-other"'], ['app-pending/a1/not-a-request/mode', '"made-up-mode"'],
    ]);
    const got = await resolvePendingValues(new MemSecrets({ map: kept }), 'a1', {
      mode: { $secretRef: 'ai/p' },
      // This agent's own places for these keys: a request's (HB-1735), and the one older releases shared.
      token: { $secretRef: `app-pending/a1/${id}/token` }, mailbox: { $secretRef: 'app-pending/a1/mailbox' },
      // Another agent's request, another key's place, and a place that is no request's.
      other: { $secretRef: `app-pending/a2/${id}/other` }, chat: { $secretRef: `app-pending/a1/${id}/token` },
      flag: { $secretRef: 'app-pending/a1/not-a-request/mode' },
    });
    expect(got).toEqual({ mailbox: 'demo@example.org', token: 'made-up-token' });
  });

  it('two copies of one app on one account: refused unless confirmed, and the connection list says who runs what', async () => {
    const { f, store } = await app();
    const dir = repo();
    store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'RUNNING', runtimeRef: 'mock://a2', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'demo@example.org', services: ['gmail'], secretRef: 's/c1' });
    store.attachConnection('a1', 'c1', false);
    store.attachConnection('a2', 'c1', false);
    const values = { mailbox: 'demo@example.org' };
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values } })).statusCode).toBe(200);
    const conns = (await f.inject({ method: 'GET', url: '/v1/connections', headers: as })).json().connections;
    expect(conns[0].attachedTo.find((x: { id: string }) => x.id === 'a1')).toMatchObject({ app: 'demoapp', state: 'RUNNING' });
    const twice = await f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload: { source: dir, values } });
    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toMatchObject({ conflict: ['Demo'] });
    expect(twice.json().error).toMatch(/already runs Demo App on the same account/);
    const pend = await f.inject({ method: 'POST', url: '/v1/agents/a2/app/pending', headers: as, payload: { source: dir, values } });
    expect(pend.statusCode).toBe(409);
    expect(store.getAppPending('a2')).toBeUndefined();
    // Another account, or a confirmation, is fine.
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload: { source: dir, values: { mailbox: 'other@example.org' } } })).statusCode).toBe(200);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload: { source: dir, values, allowShared: true } })).statusCode).toBe(200);
  });

  it('the same check on the config it would run with: a default mailbox, an update to another mailbox (2026-10-10)', async () => {
    const { f, store } = await app();
    store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'RUNNING', runtimeRef: 'mock://a2', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertAgent({ id: 'a3', ownerId: OWNER, name: 'Demo Three', slug: 'demo-three', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'demo@example.org', services: ['gmail'], secretRef: 's/c1' });
    for (const id of ['a1', 'a2', 'a3']) store.attachConnection(id, 'c1', false);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: repo(), values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    // A manifest whose mailbox defaults to the shared one: nothing given, still the same account.
    const byDefault = repo({ ...MANIFEST, config: { fields: [{ key: 'mailbox', type: 'email', default: 'demo@example.org' }, { key: 'mode', default: 'shadow' }] } });
    const install = await f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload: { source: byDefault } });
    expect(install.statusCode).toBe(409);
    expect(install.json()).toMatchObject({ conflict: ['Demo'] });
    expect(store.getAgentApp('a2')).toBeUndefined();
    const pend = await f.inject({ method: 'POST', url: '/v1/agents/a3/app/pending', headers: as, payload: { source: byDefault } });
    expect(pend.statusCode).toBe(409);
    expect(store.getAppPending('a3')).toBeUndefined();
    // On another mailbox it goes in; an update that moves it onto the shared one is refused, unless confirmed.
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload: { source: dir, values: { mailbox: 'other@example.org' } } })).statusCode).toBe(200);
    const moved = await f.inject({ method: 'POST', url: '/v1/agents/a2/app/update', headers: as, payload: { values: { mailbox: 'demo@example.org' } } });
    expect(moved.statusCode).toBe(409);
    expect(moved.json()).toMatchObject({ conflict: ['Demo'] });
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a2/app/update', headers: as, payload: { values: { mailbox: 'demo@example.org' }, allowShared: true } })).statusCode).toBe(200);
    // Confirmed once, it stays allowed: a later update with nothing new about the mailbox is not refused.
    commit(dir);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a2/app/update', headers: as, payload: {} })).statusCode).toBe(200);
  });

  it('two installs of one app on one account at the same time: one goes in, the other is refused (2026-10-10)', async () => {
    const { f, store, provider } = await app();
    store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Demo Two', slug: 'demo-two', state: 'RUNNING', runtimeRef: 'mock://a2', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'demo@example.org', services: ['gmail'], secretRef: 's/c1' });
    store.attachConnection('a1', 'c1', false);
    store.attachConnection('a2', 'c1', false);
    // The first one's tests are held: the second runs meanwhile, as far as it may.
    let letGo!: () => void, firstIn!: () => void, secondIn!: () => void;
    const gate = new Promise<void>((r) => { letGo = r; });
    const inFirst = new Promise<void>((r) => { firstIn = r; });
    const inSecond = new Promise<void>((r) => { secondIn = r; });
    const shell = provider.execShell.bind(provider);
    provider.execShell = async (ref: string, script: string) => {
      if (script.includes('unittest')) { if (ref === 'mock://a1') { firstIn(); await gate; } else secondIn(); }
      return shell(ref, script);
    };
    const payload = { source: repo(), values: { mailbox: 'demo@example.org' } };
    const first = f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload });
    await inFirst;
    const second = f.inject({ method: 'POST', url: '/v1/agents/a2/app', headers: as, payload });
    await Promise.race([inSecond, new Promise((r) => setTimeout(r, 1500))]);
    letGo();
    const both = await Promise.all([first, second]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 409]);
    expect([store.getAgentApp('a1'), store.getAgentApp('a2')].filter(Boolean)).toHaveLength(1);
  });

  /** A fetch that waits at a gate once armed: the minutes a real one can take. */
  const gatedFetch = () => {
    let armed = false;
    let entered!: () => void;
    let letGo!: () => void;
    const inFetch = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    const run: typeof hostGit = async (args, cwd) => { if (armed) { armed = false; entered(); await gate; } return hostGit(args, cwd); };
    return { run, arm: () => { armed = true; }, inFetch, letGo };
  };

  it('Stop on an installed App fences a save still reading its source even with no waiting row (HB-0270)', async () => {
    const source = repo();
    const fetch = gatedFetch();
    const { f, store, routes } = await app(fetch.run);
    const apps = routes.services.apps.installed;
    const agent = store.getAgent('a1')!;
    store.setAgentApp({ agentId: agent.id, app: MANIFEST.app, source, ref: 'HEAD', sha: 'c'.repeat(40), manifest: MANIFEST, installedAt: 'now' });
    const had = store.getAgentApp(agent.id)!;
    fetch.arm();
    const saving = apps.savePending(agent, { source, ref: 'HEAD', values: { mailbox: 'demo@example.org' }, allowShared: false });
    await fetch.inFetch;
    try { await apps.remove(agent, had); } finally { fetch.letGo(); }
    await expect(saving).rejects.toMatchObject({ stale: true });
    expect(store.getAgentApp(agent.id)).toBeUndefined();
    expect(store.getAppPending(agent.id)).toBeUndefined();
    await f.close();
  });

  it('an update judges the agent and its app again once it holds the lock (2026-10-09)', async () => {
    const g = gatedFetch();
    const { f, store, provider } = await app(g.run);
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    const first = store.getAgentApp('a1')!;
    commit(dir);

    // Stopped while the release was fetched: nothing is installed into it.
    g.arm();
    const pending = f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    await g.inFetch;
    store.setAgentState('a1', 'STOPPED');
    const sent = provider.calls.length;
    g.letGo();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/changed while the release was fetched/);
    expect(provider.calls.length).toBe(sent);
    expect(store.getAgentApp('a1')!.sha).toBe(first.sha);
  });

  it('an update refuses when another install finished while it fetched (2026-10-09)', async () => {
    const g = gatedFetch();
    const { f, store } = await app(g.run);
    const dir = repo();
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: dir, values: { mailbox: 'demo@example.org' } } })).statusCode).toBe(200);
    commit(dir);
    g.arm();
    const pending = f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: as, payload: {} });
    await g.inFetch;
    const other = { ...store.getAgentApp('a1')!, installedAt: new Date(Date.now() + 1000).toISOString() };
    store.setAgentApp(other);
    g.letGo();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/app changed meanwhile/);
    expect(store.getAgentApp('a1')!.installedAt).toBe(other.installedAt);
  });

  it('only the machine owner, and only a running agent', async () => {
    const { f, store } = await app();
    const other = await f.inject({ method: 'POST', url: '/v1/apps/inspect', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { source: repo() } });
    expect(other.statusCode).toBe(403);
    store.setAgentState('a1', 'STOPPED');
    const stopped = await f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: as, payload: { source: repo(), values: { mailbox: 'x@example.org' } } });
    expect(stopped.statusCode).toBe(409);
  });
});

// ---- durable operations (appOperations.ts): an install, update or roll back cut off by a restart ----
describe('an app change whose final record fails (HB-1575)', { timeout: INTEGRATION_TIMEOUT }, () => {
  const OWNER = 'owner-1';
  const hdr = { 'x-hatchabot-owner': OWNER };
  const SECOND = { ...MANIFEST, tasks: [{ name: 'digest', every: '5m', command: ['python3', '-m', 'demo', 'digest'] }] };
  const close: Array<() => Promise<void>> = [];
  afterEach(async () => { setStepHookForTests(undefined); clearBusy('a1'); for (const fn of close.splice(0)) await fn(); });
  async function world(initialState: 'PROVISIONING' | 'RUNNING' | 'STOPPED' = 'RUNNING') {
    const dir = mkdtempSync(join(tmpdir(), 'hb-app-record-')); tmp.push(dir);
    const database = join(dir, 'store.sqlite');
    const provider = new FakeAgent(); provider.jobs = [];
    // The same machine and secrets after a restart, and a new store over the same file.
    const secrets = await planSecret();
    const open = () => testWorld({ db: new Database(database), provider, secrets });
    let w = open();
    let { db, store, f } = w;
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Demo', slug: 'demo-agent', state: initialState, runtimeRef: 'mock://a1', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    let routes = await w.register({ appGit: hostGit });
    close.push(async () => { await f.close(); db.close(); });
    return {
      provider, source: repo(), runPending: () => routes.services.apps.installed.runPendingApp('a1'), get store() { return store; },
      post: (path: string, payload: Record<string, unknown> = {}) => f.inject({ method: 'POST', url: `/v1/agents/a1/app${path}`, headers: hdr, payload }),
      recover: (id: string, action: string) => f.inject({ method: 'POST', url: `/v1/operations/${id}/recover`, headers: hdr, payload: { action } }),
      restart: async () => {
        await f.close(); db.close(); clearBusy('a1'); newBootForTests();
        w = open(); ({ db, store, f } = w); routes = await w.register({ appGit: hostGit });
        await routes.resumeOperations();
      },
    };
  }
  const creationNotes = 'Record the harvest for demo-agent.';
  const withNotes = { ...MANIFEST, chat: 'Record the harvest for {agent}.' };
  it.each(['creation', 'legacy creation', 'ordinary'] as const)('remembers a queued %s install after reopening the store (HB-0269)', async origin => {
    const w = await world(origin === 'ordinary' ? 'STOPPED' : 'PROVISIONING');
    commit(w.source, withNotes);
    // Even an identical persona cannot turn an explicitly ordinary submission into creation.
    w.store.setAgentPersona('a1', creationNotes);
    const request = { source: w.source, ref: 'HEAD', values: { mailbox: 'garden@example.org' } };
    if (origin === 'legacy creation') w.store.setAppPending('a1', request);
    else expect((await w.post('/pending', { ...request, fromCreation: origin === 'creation' })).statusCode).toBe(200);
    w.store.setAgentState('a1', 'RUNNING');
    await w.restart();
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'demoapp', guidanceNotice: origin === 'ordinary' ? 'current' : undefined });
    expect(w.store.getAppPending('a1')).toBeUndefined();
    expect(w.store.getAgent('a1')!.persona).toBe(creationNotes);
  });

  it.each(['before record', 'legacy before record', 'after commit'] as const)('finishes the same creation request once after a crash %s (HB-0269)', async boundary => {
    const w = await world('PROVISIONING');
    commit(w.source, withNotes);
    w.store.setAgentPersona('a1', creationNotes);
    const request = { source: w.source, ref: 'HEAD', values: { mailbox: 'garden@example.org' } };
    if (boundary === 'legacy before record') w.store.setAppPending('a1', request);
    else expect((await w.post('/pending', { ...request, fromCreation: true })).statusCode).toBe(200);
    const gen = w.store.getAppPending('a1')!.gen;
    w.store.setAgentState('a1', 'RUNNING');
    if (boundary === 'after commit') {
      // Stop immediately after the transaction containing the App row became durable.
      const transact = w.store.transact.bind(w.store);
      w.store.transact = (fn, mode) => {
        const result = transact(fn, mode);
        if (!w.store.rawDb().inTransaction && w.store.getAgentApp('a1')) {
          w.store.transact = transact;
          throw new SimulatedCrash();
        }
        return result;
      };
    } else {
      w.store.setAgentApp = () => { throw new SimulatedCrash(); };
    }
    await w.runPending();
    const op = w.store.listOperations(['a1'])[0]!;
    if (boundary === 'after commit') {
      expect(op.status).toBe('succeeded');
      expect(w.store.getAppPending('a1')).toBeUndefined();
    } else {
      expect(w.store.getAgentApp('a1')).toBeUndefined();
      expect(w.store.getAppPending('a1')!.gen).toBe(gen);
      if (boundary === 'legacy before record') {
        const { fromCreation, pendingGen, ...legacy } = op.params;
        w.store.updateOperation(op.id, { params: legacy });
      }
    }
    await w.restart();
    if (boundary !== 'after commit') {
      expect(w.store.getOperation(op.id)!.status).toBe('held');
      const accepted = await w.recover(op.id, 'use-new');
      expect(accepted.statusCode, accepted.body).toBe(200);
    }
    await w.restart();
    expect(w.store.listOperations(['a1']).filter(o => o.kind === 'app-install').map(o => [o.id, o.status])).toEqual([[op.id, 'succeeded']]);
    expect(w.store.getAppPending('a1')).toBeUndefined();
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'demoapp', guidanceNotice: undefined });
    expect(w.store.getAgent('a1')!.persona).toBe(creationNotes);
  });

  for (const kind of ['install', 'update', 'rollback'] as const) {
    for (const failure of ['app record', 'after app record', 'operation completion'] as const) {
      for (const action of ['go-back', 'use-new'] as const) {
        it(`${kind}: failure at ${failure} is held; ${action} restores agreement${action === 'use-new' ? ' after reopening the database' : ' without a restart'}`, async () => {
          const w = await world();
          expect((await w.post('', { source: w.source, values: { mailbox: 'first@example.org' } })).statusCode).toBe(200);
          const first = w.store.getAgentApp('a1')!;
          commit(w.source, SECOND);
          const newer = gitIn(w.source, 'rev-parse', 'HEAD').toString().trim();
          if (kind === 'rollback') expect((await w.post('/update', { values: { mailbox: 'second@example.org' } })).statusCode).toBe(200);
          const before = w.store.getAgentApp('a1')!;
          const beforeLive = w.provider.live('mock://a1');
          const set = w.store.setAgentApp.bind(w.store);
          let reserved = false;
          if (failure === 'operation completion') {
            const update = w.store.updateOperation.bind(w.store);
            w.store.updateOperation = (id, patch) => {
              if (patch.status === 'succeeded') {
                w.store.updateOperation = update; reserved = isBusy('a1');
                throw new Error('database is locked');
              }
              return update(id, patch);
            };
          } else w.store.setAgentApp = (record) => {
            w.store.setAgentApp = set; reserved = isBusy('a1');
            if (failure === 'after app record') set(record);
            throw new Error('database is locked');
          };
          const failed = await w.post(kind === 'install' ? '' : `/${kind}`, kind === 'install'
            ? { source: w.source, values: { mailbox: 'second@example.org' } } : kind === 'update' ? { values: { mailbox: 'second@example.org' } } : {});
          expect(failed.json(), failed.body).toMatchObject({ held: true, unchanged: false });
          expect(reserved).toBe(true);
          const op = w.store.listOperations(['a1'])[0]!;
          expect(op).toMatchObject({ kind: `app-${kind}`, status: 'held' });
          expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
          expect(w.store.getAgentApp('a1')).toEqual(before);
          const target = kind === 'rollback' ? first.sha : newer;
          expect(w.provider.live('mock://a1').current).toBe(`releases/${target.slice(0, 12)}`);
          expect((await w.post('/update')).statusCode).toBe(409);
          if (action === 'use-new') {
            await w.restart();
            expect(w.store.getOperation(op.id)!.status).toBe('held');
          }
          const recovered = await w.recover(op.id, action);
          expect(recovered.statusCode, recovered.body).toBe(200);
          const record = w.store.getAgentApp('a1')!;
          const live = w.provider.live('mock://a1');
          expect(record.sha).toBe(action === 'go-back' ? before.sha : target);
          expect(live.current).toBe(`releases/${record.sha.slice(0, 12)}`);
          expect(live.staging).toBe(false);
          expect(w.provider.jobs.map((j) => j.name).sort()).toEqual((record.manifest as { tasks: Array<{ name: string }> }).tasks.map((t) => `demoapp-${t.name}`).sort());
          if (action === 'go-back') expect(live.config).toBe(beforeLive.config);
          else expect(JSON.parse(live.config!).mailbox).toBe('second@example.org');
        });
      }
    }
  }
  it('a new app with no previous record is held, and going back removes its code link, config and tasks', async () => {
    const w = await world();
    const set = w.store.setAgentApp.bind(w.store);
    w.store.setAgentApp = () => { w.store.setAgentApp = set; throw new Error('database is locked'); };
    expect((await w.post('', { source: w.source, values: { mailbox: 'first@example.org' } })).json()).toMatchObject({ held: true });
    const op = w.store.listOperations(['a1'])[0]!;
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    const recovered = await w.recover(op.id, 'go-back');
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(w.provider.live('mock://a1')).toMatchObject({ current: null, config: null, staging: false });
    expect(w.provider.jobs).toEqual([]);
  });
  it('a held replacement keeps the old app tasks off until Go back restores them, including one turned off by the owner', async () => {
    const w = await world();
    expect((await w.post('', { source: w.source, values: { mailbox: 'first@example.org' } })).statusCode).toBe(200);
    w.provider.jobs[0]!.disabled = true;
    const before = w.store.getAgentApp('a1')!;
    const config = w.provider.live('mock://a1').config;
    const set = w.store.setAgentApp.bind(w.store);
    w.store.setAgentApp = () => { w.store.setAgentApp = set; throw new Error('database is locked'); };
    const failed = await w.post('', { source: repo({ ...SECOND, app: 'otherapp' }), values: { mailbox: 'second@example.org' } });
    expect(failed.json()).toMatchObject({ held: true, unchanged: false });
    expect(w.provider.jobs.map((j) => j.name)).toEqual(['otherapp-digest']);
    expect(w.store.getAgentApp('a1')).toEqual(before);
    const op = w.store.listOperations(['a1'])[0]!;
    const recovered = await w.recover(op.id, 'go-back');
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(w.provider.jobs).toEqual([expect.objectContaining({ name: 'demoapp-tick', disabled: true })]);
    expect(w.provider.live('mock://a1').config).toBe(config);
  });
  it('a same-commit settings update keeps its old configuration for Go back after a final record failure', async () => {
    const w = await world();
    expect((await w.post('', { source: w.source, values: { mailbox: 'first@example.org' } })).statusCode).toBe(200);
    const before = w.store.getAgentApp('a1')!;
    const config = w.provider.live('mock://a1').config;
    const set = w.store.setAgentApp.bind(w.store);
    w.store.setAgentApp = () => { w.store.setAgentApp = set; throw new Error('database is locked'); };
    expect((await w.post('/update', { values: { mailbox: 'second@example.org' } })).json()).toMatchObject({ held: true });
    const op = w.store.listOperations(['a1'])[0]!;
    await w.restart();
    expect(w.store.getOperation(op.id)!.status).toBe('held');
    const recovered = await w.recover(op.id, 'go-back');
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(w.store.getAgentApp('a1')).toEqual(before);
    expect(w.provider.live('mock://a1')).toMatchObject({ config, staging: false });
  });
  it('cleanup failure after committing the app and operation does not undo a completed update', async () => {
    const w = await world();
    expect((await w.post('', { source: w.source, values: { mailbox: 'first@example.org' } })).statusCode).toBe(200);
    commit(w.source, SECOND);
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (ref, script) => {
      if (script.startsWith('rm -rf ') && script.includes('/staging/')) throw new Error('runner went away during cleanup');
      return shell(ref, script);
    };
    const result = await w.post('/update', { values: { mailbox: 'second@example.org' } });
    expect(result.statusCode, result.body).toBe(200);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ status: 'succeeded' });
    expect(w.provider.live('mock://a1').current).toBe(`releases/${w.store.getAgentApp('a1')!.sha.slice(0, 12)}`);
    expect(w.provider.jobs.map((j) => j.name)).toEqual(['demoapp-digest']);
  });
});

describe('an app change cut off by a restart (kill at every step)', { timeout: INTEGRATION_TIMEOUT }, () => {
  const OWNER = 'owner-1';
  const hdr = { 'x-hatchabot-owner': OWNER };
  afterEach(() => setStepHookForTests(undefined));
  const crashAt = (key: string) => setStepHookForTests((_op, k) => { if (k === key) throw new SimulatedCrash(); });
  const reboot = () => { setStepHookForTests(undefined); clearBusy('a1'); newBootForTests(); };
  async function world() {
    const provider = new FakeAgent();
    provider.jobs = [];
    const { store, f, register } = testWorld({ localOwner: OWNER, provider, secrets: await planSecret() });
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Demo', slug: 'demo-agent', state: 'RUNNING', runtimeRef: 'mock://a1', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const routes = await register({ appGit: hostGit });
    const dir = repo();
    const install = (payload: Record<string, unknown> = { source: dir, values: { mailbox: 'demo@example.org' } }) =>
      f.inject({ method: 'POST', url: '/v1/agents/a1/app', headers: hdr, payload });
    /** The record, the `current` link and the tasks say the same release. */
    const agrees = () => {
      const rec = store.getAgentApp('a1');
      const live = provider.live('mock://a1');
      expect(live.current).toBe(rec ? `releases/${rec.sha.slice(0, 12)}` : null);
      const m = rec?.manifest as { tasks: Array<{ name: string }> } | undefined;
      expect(provider.jobs.filter((j) => j.name.startsWith('demoapp-')).map((j) => j.name).sort())
        .toEqual((m?.tasks ?? []).map((t) => `demoapp-${t.name}`).sort());
      return rec;
    };
    return { store, provider, f, routes, dir, install, agrees };
  }
  const opOf = (store: Store) => store.listOperations(['a1'])[0]!;
  const SECOND = { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] };

  for (const boundary of ['add', 'disable', 'enable', 'rm']) {
    for (const action of ['go-back', 'use-new']) {
      it(`scheduler crash after ${boundary}, then ${action}: durable intent preserves enabled states (HB-0691)`, async () => {
        const w = await world();
        const firstManifest = { ...MANIFEST, tasks: [MANIFEST.tasks[0]!, { name: 'digest', every: '1h', command: ['digest'] }] };
        commit(w.dir, firstManifest);
        expect((await w.install()).statusCode).toBe(200);
        const first = w.agrees()!;
        w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.disabled = true;
        commit(w.dir, { ...firstManifest, tasks: firstManifest.tasks.map((t) => ({ ...t, every: t.name === 'tick' ? '5m' : '2h' })) });
        const exec = w.provider.exec.bind(w.provider);
        let crashed = false;
        w.provider.exec = async (ref, argv) => {
          const result = await exec(ref, argv);
          if (!crashed && argv[0] === 'cron' && argv[1] === boundary) { crashed = true; throw new SimulatedCrash(); }
          return result;
        };
        const cut = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
        expect(cut.statusCode).toBeGreaterThanOrEqual(500);
        expect(crashed).toBe(true);
        const journal = join(w.provider.root('mock://a1'), 'demoapp/.tasks-transition.json');
        expect(existsSync(journal)).toBe(true);
        w.provider.exec = exec;
        reboot();
        await w.routes.resumeOperations();
        const op = opOf(w.store);
        expect(op.status).toBe('held');
        const recovered = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action } });
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(w.agrees()!.sha === first.sha).toBe(action === 'go-back');
        expect(w.provider.every('demoapp-tick')).toEqual([action === 'go-back' ? '1m' : '5m']);
        expect(w.provider.every('demoapp-digest')).toEqual([action === 'go-back' ? '1h' : '2h']);
        expect(w.provider.jobs.find((j) => j.name === 'demoapp-tick')!.disabled).toBe(false);
        expect(w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.disabled).toBe(true);
        expect(existsSync(journal)).toBe(false);
      });
    }
  }

  it('an unreadable task journal on boot leaves the operation held with its recovery staging', async () => {
    const w = await world();
    expect((await w.install()).statusCode).toBe(200);
    commit(w.dir, SECOND);
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv) => {
      const result = await exec(ref, argv);
      if (argv[1] === 'add') throw new SimulatedCrash();
      return result;
    };
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
    w.provider.exec = exec;
    const journal = join(w.provider.root('mock://a1'), 'demoapp/.tasks-transition.json');
    const saved = readFileSync(journal, 'utf8');
    writeFileSync(journal, '');
    reboot();
    await w.routes.resumeOperations();
    expect(opOf(w.store).status).toBe('held');
    expect(w.provider.live('mock://a1').staging).toBe(true);
    expect(readFileSync(journal, 'utf8')).toBe('');
    writeFileSync(journal, saved);
    const retried = await w.f.inject({ method: 'POST', url: `/v1/operations/${opOf(w.store).id}/recover`, headers: hdr, payload: { action: 'retry' } });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(opOf(w.store).status).toBe('held');
    const recovered = await w.f.inject({ method: 'POST', url: `/v1/operations/${opOf(w.store).id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(recovered.statusCode, recovered.body).toBe(200);
    w.agrees();
  });

  it('a failed recovery after tasks committed but before the app record advanced restores the newer commands (HB-0701)', async () => {
    const w = await world();
    expect((await w.install()).statusCode).toBe(200);
    const first = w.agrees()!;
    commit(w.dir, { ...SECOND, chat: 'Run new-tick.', tasks: [{ ...SECOND.tasks[0]!, command: ['python3', '-m', 'demo', 'new-tick'] }] });
    crashAt('tasks');
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} })).statusCode).toBeGreaterThanOrEqual(500);
    expect(w.store.getAgentApp('a1')!.sha).toBe(first.sha);
    expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
    reboot();
    await w.routes.resumeOperations();
    const op = opOf(w.store);
    expect(op.status).toBe('held');
    const nextTick = w.provider.jobs.find((j) => j.name === 'demoapp-tick')!.id;
    w.provider.lostRm = (id) => id === nextTick;
    const failed = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'use-new' } });
    expect(failed.statusCode, failed.body).toBe(409);
    expect(w.store.getAgentApp('a1')!.sha).toBe(first.sha);
    expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
    expect(w.provider.jobs.find((j) => j.name === 'demoapp-tick')!.argv).toContain(JSON.stringify(['python3', '-m', 'demo', 'new-tick']));
    w.provider.lostRm = () => false;
    const recovered = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'use-new' } });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(w.agrees()!.sha).not.toBe(first.sha);
    expect(w.store.getAgentApp('a1')!.guidanceNotice).toBe('changed');
  });

  for (const key of ['unpacked', 'configured', 'tested', 'switching', 'switched', 'tasks', '#succeeded']) {
    const before = ['unpacked', 'configured', 'tested', 'switching'].includes(key);
    it(`an update, at "${key}": ${before ? 'nothing live changed — undone' : 'held, then either choice leaves the record and the agent agreeing'}`, async () => {
      const w = await world();
      expect((await w.install()).statusCode).toBe(200);
      const first = w.agrees()!;
      const config = readFileSync(w.provider.configFile('mock://a1'), 'utf8');
      commit(w.dir, SECOND);
      crashAt(key);
      const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: { values: { mailbox: 'other@example.org' } } });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      reboot();
      await w.routes.resumeOperations();
      const op = opOf(w.store);
      expect(op.kind).toBe('app-update');
      if (before) {
        expect(op.status).toBe('rolled_back');
        expect(w.agrees()!.sha).toBe(first.sha);
        expect(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).toBe(config);
        expect(w.provider.live('mock://a1').staging).toBe(false);
        return;
      }
      // #succeeded is before the operation's last write. The app record and
      // that write now commit together, so a crash rolls both back (HB-1575).
      expect(op.status).toBe('held');
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
      // Held: the app routes (and Start, Rebuild…) refuse with its line.
      const again = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toMatch(/interrupted by a restart/);
      // Either choice, through the API.
      const which = key === 'switched' ? 'go-back' : 'use-new';
      const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: which } });
      expect(rec.statusCode).toBe(200);
      const now = w.agrees()!;
      expect(w.provider.live('mock://a1').staging).toBe(false);
      if (which === 'go-back') {
        expect(rec.json().operation.status).toBe('rolled_back');
        expect(now.sha).toBe(first.sha);
        expect(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).toBe(config);
      } else {
        expect(rec.json().operation.status).toBe('succeeded');
        expect(now.sha).not.toBe(first.sha);
        expect(now.previousSha).toBe(first.sha);
        expect(JSON.parse(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).mailbox).toBe('other@example.org');
        expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
      }
    });
  }

  for (const key of ['switching', 'tasks', '#succeeded']) {
    it(`a roll back, at "${key}"`, async () => {
      const w = await world();
      expect((await w.install()).statusCode).toBe(200);
      commit(w.dir, SECOND);
      expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} })).statusCode).toBe(200);
      const newer = w.agrees()!;
      crashAt(key);
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: hdr });
      reboot();
      await w.routes.resumeOperations();
      const op = opOf(w.store);
      expect(op.kind).toBe('app-rollback');
      if (key === 'switching') { expect(op.status).toBe('rolled_back'); expect(w.agrees()!.sha).toBe(newer.sha); return; }
      expect(op.status).toBe('held');
      const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
      expect(rec.json().operation.status).toBe('rolled_back');
      expect(w.agrees()!.sha).toBe(newer.sha);
    });
  }

  it('a roll back held after its tasks went on, then "Stay on" the newer: a task the newer renamed comes off too (regression audit, 2026-10-22)', async () => {
    const w = await world();
    expect((await w.install()).statusCode).toBe(200);
    commit(w.dir, { ...MANIFEST, tasks: [{ name: 'tock', every: '5m', command: ['python3', '-m', 'demo', 'tock'] }] });
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} })).statusCode).toBe(200);
    const newer = w.agrees()!;
    crashAt('tasks');
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: hdr });
    reboot();
    await w.routes.resumeOperations();
    const op = opOf(w.store);
    expect(op).toMatchObject({ kind: 'app-rollback', status: 'held' });
    expect(w.provider.jobs.map((j) => j.name)).toContain('demoapp-tick');
    const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(rec.json().operation.status).toBe('rolled_back');
    expect(w.agrees()!.sha).toBe(newer.sha); // only demoapp-tock: the older release's demoapp-tick is gone
  });

  it('a first install held after the switch: "Go back" leaves no app at all; the record never claimed one', async () => {
    const w = await world();
    crashAt('tasks');
    expect((await w.install()).statusCode).toBeGreaterThanOrEqual(500);
    reboot();
    await w.routes.resumeOperations();
    const op = opOf(w.store);
    expect(op).toMatchObject({ kind: 'app-install', status: 'held' });
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(rec.statusCode).toBe(200);
    expect(w.agrees()).toBeUndefined();
  });

  // Issue #22 (2026-10-09): replacing an app takes the old app's tasks off
  // first. Cut off before the switch, the restart puts them back on; when that
  // failed it was swallowed and the operation said "nothing changed".
  it('replacing an app, cut off at "unpacked", and the old tasks cannot go back on: held with a retry, not "nothing changed"', async () => {
    const w = await world();
    expect((await w.install()).statusCode).toBe(200);
    const first = w.agrees()!;
    expect(w.provider.jobs.map((j) => j.name)).toEqual(['demoapp-tick']);
    crashAt('unpacked');
    const other = await w.install({ source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' }, allowShared: true });
    expect(other.statusCode).toBeGreaterThanOrEqual(500);
    expect(w.provider.jobs.filter((j) => j.name.startsWith('demoapp-'))).toEqual([]); // taken off before the unpack
    reboot();
    w.provider.failAdd = (n) => n === 'demoapp-tick';
    await w.routes.resumeOperations();
    const op = opOf(w.store);
    expect(op).toMatchObject({ kind: 'app-install', status: 'held' });
    expect(op.outcome).not.toMatch(/nothing changed/);
    expect(op.outcome).toMatch(/demoapp-tick/);
    expect(op.recovery!.actions).toEqual([{ action: 'put-tasks-back', label: 'Put its scheduled tasks back' }]);
    expect(w.store.getAgentApp('a1')!.sha).toBe(first.sha);
    // The guard holds: no other app change while its tasks are missing.
    const again = await w.install();
    expect(again.statusCode).toBe(409);
    // Still failing: refused, still held, says what is missing.
    const still = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(still.statusCode).toBeGreaterThanOrEqual(400);
    expect(still.json().error).toMatch(/demoapp-tick/);
    expect(opOf(w.store).status).toBe('held');
    // Cron works again: the retry puts them back, confirmed, and only then rolled back.
    w.provider.failAdd = () => false;
    const ok = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().operation.status).toBe('rolled_back');
    expect(w.agrees()!.sha).toBe(first.sha);
    expect(w.provider.live('mock://a1').staging).toBe(false);
    expect((await w.install()).statusCode).toBe(200);
  });

  it('an app waiting for its new agent goes in after a restart (there was no boot sweep)', async () => {
    const w = await world();
    w.store.setAppPending('a1', { source: w.dir, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    await w.routes.resumeOperations();
    expect(w.store.getAppPending('a1')).toBeUndefined();
    expect(w.agrees()!.app).toBe('demoapp');
    expect(opOf(w.store)).toMatchObject({ kind: 'app-install', status: 'succeeded' });
  }); it('failed go-back preserves candidate config for a subsequent use-new', async () => {
  const w = await world();
  try {
   expect((await w.install()).statusCode).toBe(200);
   commit(w.dir, SECOND);
   crashAt('switched');
   await w.f.inject({method:'POST',url:'/v1/agents/a1/app/update',headers:hdr,payload:{values:{mailbox:'candidate@example.org'}}});
   reboot(); await w.routes.resumeOperations();
   const op = opOf(w.store);
   expect(op.status).toBe('held');
   expect(JSON.parse(readFileSync(w.provider.configFile('mock://a1'),'utf8')).mailbox).toBe('candidate@example.org');
   w.provider.failAdd = () => true;
   const back = await w.f.inject({method:'POST',url:`/v1/operations/${op.id}/recover`,headers:hdr,payload:{action:'go-back'}});
   expect(back.statusCode).toBeGreaterThanOrEqual(400);
   expect(w.store.getOperation(op.id)!.status).toBe('held');
   w.provider.failAdd = () => false;
   const forward = await w.f.inject({method:'POST',url:`/v1/operations/${op.id}/recover`,headers:hdr,payload:{action:'use-new'}});
   expect(forward.statusCode).toBe(200);
   expect(w.store.getOperation(op.id)!.status).toBe('succeeded');
   expect(w.agrees()!.sha).toBe(op.params.toSha);
   expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
   expect(JSON.parse(readFileSync(w.provider.configFile('mock://a1'),'utf8')).mailbox).toBe('candidate@example.org');
  } finally {setStepHookForTests(undefined); await w.f.close();}
 }); it.each(['unreadable-list','failed-removal'])('app removal retains its record when tasks cannot be removed: %s', async failure => {
  const w=await world();
  try {
   expect((await w.install()).statusCode).toBe(200);
   expect(w.provider.jobs.some(j=>j.name==='demoapp-tick')).toBe(true);
   if(failure==='unreadable-list') w.provider.failListAfter=0;
   else w.provider.failRm=()=>true;
   const removed=await w.f.inject({method:'DELETE',url:'/v1/agents/a1/app',headers:hdr});
   expect(removed.statusCode).toBeGreaterThanOrEqual(400);
   expect(w.store.getAgentApp('a1')).toBeDefined();
   expect(w.provider.jobs.some(j=>j.name==='demoapp-tick')).toBe(true);
   w.provider.failListAfter=Infinity; w.provider.failRm=()=>false;
   const retry=await w.f.inject({method:'DELETE',url:'/v1/agents/a1/app',headers:hdr});
   expect(retry.statusCode).toBe(200);
  } finally {await w.f.close();}
 });
 it('replacing an app refuses when old tasks remain',async()=>{
  const w=await world();
  try {
   expect((await w.install()).statusCode).toBe(200);
   w.provider.failRm=()=>true;
   const replaced=await w.install({source:repo({...MANIFEST,app:'otherapp'}),values:{mailbox:'demo@example.org'},allowShared:true});
   expect(replaced.statusCode).toBeGreaterThanOrEqual(400);
   expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
   expect(w.provider.jobs.map(j=>j.name).sort()).toEqual(['demoapp-tick']);
  } finally {await w.f.close();}
 });
  it('app removal reconciles a lost response after the task was actually removed', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      w.provider.lostRm = () => true;
      const r = await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1/app', headers: hdr });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ removed: true, tasks: 1 });
      expect(w.store.getAgentApp('a1')).toBeUndefined();
      expect(w.provider.jobs).toEqual([]);
    } finally { await w.f.close(); }
  });

  // #120 (workflow audit, 2026-10-10): new values on the commit already running.
  // The record and the link say that commit throughout, so they alone said "done".
  it('new values on the running commit, cut off at the switch: undone, not "done" over a config still staged (#120)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      const first = w.agrees()!;
      const config = readFileSync(w.provider.configFile('mock://a1'), 'utf8');
      // The process dies as the switch is about to run: the step is recorded, the new config still staged.
      const shell = w.provider.execShell.bind(w.provider);
      w.provider.execShell = async (ref: string, script: string) => {
        if (script.includes('mv -T current.new current') && script.includes('mv -f')) throw new SimulatedCrash();
        return shell(ref, script);
      };
      const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: { values: { mailbox: 'other@example.org' } } });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      w.provider.execShell = shell;
      reboot();
      await w.routes.resumeOperations();
      const op = opOf(w.store);
      expect(op).toMatchObject({ kind: 'app-update', status: 'rolled_back' });
      expect(op.outcome).toMatch(/nothing changed/);
      expect(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).toBe(config);
      expect(w.provider.live('mock://a1').staging).toBe(false);
      expect(w.agrees()!.sha).toBe(first.sha);
    } finally { setStepHookForTests(undefined); await w.f.close(); }
  });

  it('new values on the running commit, cut off once the config was moved in: held, and "Use the new release" finishes it (#120)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      const first = w.agrees()!;
      crashAt('switched');
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: { values: { mailbox: 'other@example.org' } } });
      reboot();
      await w.routes.resumeOperations();
      const op = opOf(w.store);
      expect(op).toMatchObject({ kind: 'app-update', status: 'held' });
      const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'use-new' } });
      expect(rec.json().operation.status).toBe('succeeded');
      const now = w.agrees()!;
      expect(now.sha).toBe(first.sha);
      expect(now.previousSha).toBeUndefined(); // the same commit is not "the one before"
      expect(JSON.parse(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).mailbox).toBe('other@example.org');
      expect(w.provider.live('mock://a1').staging).toBe(false);
    } finally { setStepHookForTests(undefined); await w.f.close(); }
  });

  it('a sync cut off part way leaves a task twice: not called done (#120)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      commit(w.dir, SECOND);
      crashAt('#succeeded');
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
      w.provider.jobs.push({ id: 'dup', name: 'demoapp-tick' });
      reboot();
      await w.routes.resumeOperations();
      expect(opOf(w.store).status).toBe('held');
    } finally { setStepHookForTests(undefined); await w.f.close(); }
  });

  // #106, #97 (workflow audit, 2026-10-10): the put-back after a failed switch fails too.
  it('an update whose put-back fails keeps its staging folder, is held for a choice, and never says "unchanged" (#106 #97)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      const first = w.agrees()!;
      const config = readFileSync(w.provider.configFile('mock://a1'), 'utf8');
      commit(w.dir, SECOND);
      w.provider.failAdd = (n) => n === 'demoapp-tick'; // its task cannot be scheduled…
      w.provider.breakScript = (s) => (s.startsWith('rc=0;') ? s.replace('ln -sfn', 'false && ln -sfn') : s); // …and `current` will not go back
      const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: { values: { mailbox: 'other@example.org' } } });
      w.provider.failAdd = () => false;
      w.provider.breakScript = (s) => s;
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ held: true, unchanged: false });
      expect(res.json().error).toMatch(/back failed too.*waits for your choice/s);
      const op = opOf(w.store);
      expect(op).toMatchObject({ kind: 'app-update', status: 'held' });
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
      // What a recovery needs is still there: the new config, staged again.
      const to = String(op.params.toSha).slice(0, 12);
      expect(JSON.parse(readFileSync(join(w.provider.root('mock://a1'), `demoapp/staging/${to}/config.json`), 'utf8')).mailbox).toBe('other@example.org');
      // Held: nothing else changes the app meanwhile.
      expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} })).statusCode).toBe(409);
      const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
      expect(back.json().operation.status).toBe('rolled_back');
      expect(w.agrees()!.sha).toBe(first.sha);
      expect(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).toBe(config);
      expect(w.provider.live('mock://a1').staging).toBe(false);
    } finally { await w.f.close(); }
  });

  it('…and "Use the new release" after it gets the new config (#106)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      commit(w.dir, SECOND);
      w.provider.failAdd = (n) => n === 'demoapp-tick';
      w.provider.breakScript = (s) => (s.startsWith('rc=0;') ? s.replace('ln -sfn', 'false && ln -sfn') : s);
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: { values: { mailbox: 'other@example.org' } } });
      w.provider.failAdd = () => false;
      w.provider.breakScript = (s) => s;
      const op = opOf(w.store);
      const fwd = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'use-new' } });
      expect(fwd.json().operation.status).toBe('succeeded');
      expect(w.agrees()!.sha).toBe(op.params.toSha);
      expect(JSON.parse(readFileSync(w.provider.configFile('mock://a1'), 'utf8')).mailbox).toBe('other@example.org');
      expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
    } finally { await w.f.close(); }
  });

  it('a failure before the switch, or one put back whole, says the running version is unchanged (#97)', async () => {
    const w = await world();
    try {
      expect((await w.install()).statusCode).toBe(200);
      commit(w.dir, SECOND);
      w.provider.testCode = 1;
      const tests = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
      expect(tests.json()).toMatchObject({ unchanged: true });
      w.provider.testCode = 0;
      w.provider.failAdd = (n) => n === 'demoapp-tick';
      const tasks = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} });
      expect(tasks.json()).toMatchObject({ unchanged: true });
      expect(tasks.json().held).toBeUndefined();
    } finally { await w.f.close(); }
  });

});

// ---- the Apps in agents audit of 2026-10-27: waiting installs, replacement and roll back ----
describe('apps: what the 2026-10-27 audit found (waiting installs, replacing, rolling back)', { timeout: INTEGRATION_TIMEOUT }, () => {
  const OWNER = 'owner-1';
  const hdr = { 'x-hatchabot-owner': OWNER };
  afterEach(() => { setStepHookForTests(undefined); });
  /** A fetch that waits at a gate once armed (`only`: just the fetch whose arguments name it). */
  const gated = () => {
    let armed: string | undefined;
    let entered!: () => void;
    let letGo!: () => void;
    const inFetch = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    const run: typeof hostGit = async (args, cwd) => {
      if (armed !== undefined && (!armed || args.includes(armed))) { armed = undefined; entered(); await gate; }
      return hostGit(args, cwd);
    };
    return { run, arm: (only = '') => { armed = only; }, inFetch, letGo };
  };
  async function world(appGit: typeof hostGit = hostGit, state = 'RUNNING') {
    const provider = new FakeAgent();
    provider.jobs = [];
    const { store, f, register } = testWorld({ localOwner: OWNER, provider, secrets: await planSecret() });
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Demo', slug: 'demo-agent', state, runtimeRef: 'mock://a1', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const routes = await register({ appGit });
    const dir = repo();
    const post = (suffix: string, source?: string) =>
      f.inject({ method: 'POST', url: `/v1/agents/a1/app${suffix}`, headers: hdr, payload: { ...(source ? { source } : {}), values: { mailbox: 'demo@example.org' } } });
    return { store, provider, f, routes, dir, post };
  }
  const names = (p: FakeAgent) => p.jobs.map((j) => j.name).sort();

  it('a request to install saved while an earlier one runs goes in after it, and is not deleted by it (HB-0256)', async () => {
    const w = await world();
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    let entered!: () => void, letGo!: () => void;
    const inTests = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    const shell = w.provider.execShell.bind(w.provider);
    let first = true;
    w.provider.execShell = async (ref: string, script: string) => {
      if (script.includes('unittest') && first) { first = false; entered(); await gate; }
      return shell(ref, script);
    };
    expect((await w.post('/pending', w.dir)).statusCode).toBe(200);
    await inTests;
    expect((await w.post('/pending', other)).statusCode).toBe(200);
    letGo();
    await until('otherapp installed, with no request left waiting', () => w.store.getAgentApp('a1')?.app === 'otherapp' && !w.store.getAppPending('a1'));
    expect(names(w.provider)).toEqual(['otherapp-tick']);
    expect(w.store.listOperations(['a1']).map((o) => o.status)).toEqual(['succeeded', 'succeeded']);
    await w.f.close();
  });

  it("an earlier request that fails leaves its error off the newer one, which still goes in (HB-0256)", async () => {
    const w = await world();
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    let entered!: () => void, letGo!: () => void;
    const inTests = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    const shell = w.provider.execShell.bind(w.provider);
    let first = true;
    w.provider.execShell = async (ref: string, script: string) => {
      if (script.includes('unittest') && first) { first = false; entered(); await gate; return { code: 1, stdout: 'FAILED (failures=1)', stderr: '' }; }
      return shell(ref, script);
    };
    expect((await w.post('/pending', w.dir)).statusCode).toBe(200);
    await inTests;
    expect((await w.post('/pending', other)).statusCode).toBe(200);
    letGo();
    await until('otherapp installed, with no request left waiting', () => w.store.getAgentApp('a1')?.app === 'otherapp' && !w.store.getAppPending('a1'));
    expect(names(w.provider)).toEqual(['otherapp-tick']);
    await w.f.close();
  });

  it('a direct install retires the waiting request, and Stop app is not undone at the next start (HB-0252)', async () => {
    const w = await world();
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.post('/pending', w.dir)).statusCode).toBe(200);
    w.store.setAgentState('a1', 'RUNNING');
    expect((await w.post('', w.dir)).statusCode).toBe(200);
    expect(w.store.getAppPending('a1')).toBeUndefined();
    // One left by an earlier version goes with Stop app.
    w.store.setAppPending('a1', { source: w.dir, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1/app', headers: hdr })).statusCode).toBe(200);
    expect(w.store.getAppPending('a1')).toBeUndefined();
    await w.routes.resumeOperations();
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    expect(w.provider.jobs).toEqual([]);
    await w.f.close();
  });

  it('a direct install retires only the request waiting when it began: one saved while it ran goes in after it (HB-0252, HB-0256)', async () => {
    const w = await world();
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.post('/pending', w.dir)).statusCode).toBe(200);
    w.store.setAgentState('a1', 'RUNNING');
    // Saved while the direct install runs (its first step): the agent is busy, so it waits.
    let newer: string | undefined;
    setStepHookForTests((op) => {
      if (newer || op.kind !== 'app-install') return;
      newer = w.store.setAppPending('a1', { source: other, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    });
    expect((await w.post('', w.dir)).statusCode).toBe(200);
    expect(newer).toBeDefined();
    await until('otherapp installed after it, with no request left waiting', () => w.store.getAgentApp('a1')?.app === 'otherapp' && !w.store.getAppPending('a1'));
    expect(names(w.provider)).toEqual(['otherapp-tick']);
    await w.f.close();
  });

  it('setup that finishes while the request reads its source: the App goes in without a restart (HB-0255)', async () => {
    const g = gated();
    const w = await world(g.run, 'PROVISIONING');
    g.arm();
    const req = w.post('/pending', w.dir);
    await g.inFetch;
    w.store.setAgentState('a1', 'RUNNING');
    g.letGo();
    expect((await req).statusCode).toBe(200);
    await until('demoapp installed, with no request left waiting', () => w.store.getAgentApp('a1')?.app === 'demoapp' && !w.store.getAppPending('a1'));
    expect(names(w.provider)).toEqual(['demoapp-tick']);
    await w.f.close();
  });

  it('an older install slow to read its source is refused once a newer one went in (HB-0264)', async () => {
    const g = gated();
    const w = await world(g.run);
    const older = repo({ ...MANIFEST, app: 'olderapp' });
    const newer = repo({ ...MANIFEST, app: 'newerapp' });
    g.arm(older);
    const old = w.post('', older);
    await g.inFetch;
    expect((await w.post('', newer)).statusCode).toBe(200);
    g.letGo();
    const res = await old;
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ unchanged: true });
    expect(res.json().error).toMatch(/app changed meanwhile/);
    expect(w.store.getAgentApp('a1')!.app).toBe('newerapp');
    expect(names(w.provider)).toEqual(['newerapp-tick']);
    await w.f.close();
  });

  it('a replacement that fails puts back a task the owner had turned off turned off (HB-0253)', async () => {
    const w = await world();
    expect((await w.post('', w.dir)).statusCode).toBe(200);
    w.provider.jobs.find((j) => j.name === 'demoapp-tick')!.disabled = true;
    w.provider.testCode = 1;
    const res = await w.post('', repo({ ...MANIFEST, app: 'replacementapp' }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ unchanged: true });
    expect(w.provider.jobs.filter((j) => j.name === 'demoapp-tick').map((j) => j.disabled === true)).toEqual([true]);
    expect(w.store.listOperations(['a1'])[0]!.params).toMatchObject({ fromApp: 'demoapp', fromAppOff: ['demoapp-tick'] });
    await w.f.close();
  });

  it('…and after a restart that cut the replacement off, from what the operation recorded (HB-0253)', async () => {
    const w = await world();
    expect((await w.post('', w.dir)).statusCode).toBe(200);
    w.provider.jobs.find((j) => j.name === 'demoapp-tick')!.disabled = true;
    setStepHookForTests((_op, k) => { if (k === 'unpacked') throw new SimulatedCrash(); });
    await w.post('', repo({ ...MANIFEST, app: 'replacementapp' })).catch(() => undefined);
    expect(w.provider.jobs.filter((j) => j.name === 'demoapp-tick')).toEqual([]);
    setStepHookForTests(undefined); clearBusy('a1'); newBootForTests();
    await w.routes.resumeOperations();
    const op = w.store.listOperations(['a1']).find((o) => o.params.app === 'replacementapp')!;
    expect(op.status).toBe('rolled_back');
    expect(w.provider.jobs.filter((j) => j.name === 'demoapp-tick').map((j) => j.disabled === true)).toEqual([true]);
    await w.f.close();
  });

  /** Installed, then updated to a second release whose task runs every 5 minutes. */
  const twoReleases = async () => {
    const w = await world();
    expect((await w.post('', w.dir)).statusCode).toBe(200);
    const first = w.store.getAgentApp('a1')!;
    commit(w.dir, { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/update', headers: hdr, payload: {} })).statusCode).toBe(200);
    const newer = w.store.getAgentApp('a1')!;
    const rollback = () => w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: hdr });
    const op = () => w.store.listOperations(['a1']).find((o) => o.kind === 'app-rollback')!;
    return { ...w, first, newer, rollback, op };
  };

  it('a roll back pressed on a page drawn before the app changed elsewhere changes nothing, and says which release runs (HB-2209)', async () => {
    const w = await twoReleases();
    const post = async (what: string, payload: object) => { const r = await w.f.inject({ method: 'POST', url: `/v1/agents/a1/app/${what}`, headers: hdr, payload }); return { status: r.statusCode, ...r.json() }; };
    const runs = () => w.provider.live('mock://a1').current, short = (r: { sha: string }) => r.sha.slice(0, 12);
    const changed = (now: { sha: string }) => ({ status: 409, unchanged: true, error: `The app changed since this page showed it, so nothing was rolled back: ${short(now)} runs now.` });
    const both = { from: w.newer.sha, to: w.first.sha }; // what the phone's page and the laptop's show
    expect(await post('rollback', both)).toMatchObject({ status: 200, app: { sha: w.first.sha } });
    expect(await post('rollback', both)).toEqual(changed(w.first)); // it put the newer release back
    expect(runs()).toBe(`releases/${short(w.first)}`);
    // The release shown still runs, but the one before it is another by now: the button names it.
    const shown = { from: w.first.sha, to: w.newer.sha };
    commit(w.dir, { ...MANIFEST, tasks: [{ name: 'tick', every: '7m', command: ['python3', '-m', 'demo', 'tick'] }] });
    expect((await post('update', {})).status).toBe(200);
    expect((await post('rollback', {})).status).toBe(200); // as the CLI asks: whichever is before
    expect(await post('rollback', shown)).toEqual(changed(w.first));
    expect([runs(), w.provider.every('demoapp-tick')]).toEqual([`releases/${short(w.first)}`, ['1m']]);
    await w.f.close();
  });

  it('a roll back whose switch landed but whose reply was lost goes on from what the link says (HB-0254)', async () => {
    const w = await twoReleases();
    const shell = w.provider.execShell.bind(w.provider);
    let lost = false;
    w.provider.execShell = async (ref: string, script: string) => {
      const r = await shell(ref, script);
      if (!lost && script.includes(`test -d releases/${w.first.sha.slice(0, 12)}`)) { lost = true; return { code: 1, stdout: '', stderr: 'reply lost', timedOut: true }; }
      return r;
    };
    expect((await w.rollback()).statusCode).toBe(200);
    expect(w.provider.live('mock://a1').current).toBe(`releases/${w.first.sha.slice(0, 12)}`);
    expect(w.provider.every('demoapp-tick')).toEqual(['1m']);
    expect(w.store.getAgentApp('a1')!.sha).toBe(w.first.sha);
    expect(w.op().status).toBe('succeeded');
    await w.f.close();
  });

  it('a roll back whose switch did not land changes nothing and says so (HB-0254)', async () => {
    const w = await twoReleases();
    w.provider.breakScript = (s) => (s.includes(`test -d releases/${w.first.sha.slice(0, 12)}`) ? 'exit 1' : s);
    const res = await w.rollback();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ unchanged: true });
    expect(w.provider.live('mock://a1').current).toBe(`releases/${w.newer.sha.slice(0, 12)}`);
    expect(w.provider.every('demoapp-tick')).toEqual(['5m']);
    expect(w.op().status).toBe('failed');
    await w.f.close();
  });

  it('a roll back that can neither set its tasks nor point back is held for a choice, and either choice makes it agree (HB-0254)', async () => {
    for (const action of ['go-back', 'use-new'] as const) {
      const w = await twoReleases();
      w.provider.failAdd = () => true;
      w.provider.breakScript = (s) => (s.includes(`ln -sfn 'releases/${w.newer.sha.slice(0, 12)}'`) ? 'exit 1' : s);
      const res = await w.rollback();
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ held: true, unchanged: false });
      expect(w.provider.live('mock://a1').current).toBe(`releases/${w.first.sha.slice(0, 12)}`);
      expect(w.op()).toMatchObject({ status: 'held' });
      expect(w.op().recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
      w.provider.failAdd = () => false;
      w.provider.breakScript = (s) => s;
      const rec = await w.f.inject({ method: 'POST', url: `/v1/operations/${w.op().id}/recover`, headers: hdr, payload: { action } });
      expect(rec.statusCode).toBe(200);
      const want = action === 'go-back' ? w.newer : w.first;
      expect(w.store.getAgentApp('a1')!.sha).toBe(want.sha);
      expect(w.provider.live('mock://a1').current).toBe(`releases/${want.sha.slice(0, 12)}`);
      expect(w.provider.every('demoapp-tick')).toEqual([action === 'go-back' ? '5m' : '1m']);
      await w.f.close();
    }
  });
});

// ---- the workflow audit of 2026-10-10 (issues #73–#121) ----
describe('apps: what the 2026-10-10 workflow audit found', { timeout: INTEGRATION_TIMEOUT }, () => {
  const d = (agent: FakeAgent) => ({ provider: agent, runtimeRef: 'x', facts: FACTS });

  it('a manifest names each task and each config key once (#75 #104)', () => {
    const tick = MANIFEST.tasks[0]!;
    expect(() => parseManifest(JSON.stringify({ ...MANIFEST, tasks: [tick, { ...tick, every: '5m' }] }))).toThrow(/tasks: two tasks are named "tick"/);
    const fields = [...MANIFEST.config.fields, { key: 'mailbox', from: 'owner.email' }];
    expect(() => parseManifest(JSON.stringify({ ...MANIFEST, config: { fields } }))).toThrow(/config\.fields: two fields have the key "mailbox"/);
    expect(parseManifest(JSON.stringify(MANIFEST)).tasks).toHaveLength(1);
  });

  const TYPED = parseManifest(JSON.stringify({ ...MANIFEST, config: { fields: [
    ...MANIFEST.config.fields,
    { key: 'filter', label: 'only mail from', type: 'text' },
    { key: 'labels', type: 'list' },
    { key: 'max_per_day', type: 'number' },
    { key: 'wait_minutes', type: 'number', required: true, default: 15 },
    { key: 'dry_run', type: 'bool' },
    { key: 'owner_telegram', from: 'owner.telegram', required: true },
  ] } }));

  it('an optional value given as empty clears it; left out, it is kept (#76)', () => {
    const had = { mailbox: 'kept@example.org', filter: 'from:school', labels: ['a'], max_per_day: 5, wait_minutes: 30 };
    const { config } = mergeConfig(TYPED, FACTS, had, { filter: '', labels: '', max_per_day: ' ', wait_minutes: '' });
    expect(config).toMatchObject({ mailbox: 'kept@example.org', filter: '', labels: [], max_per_day: null });
    expect(config.wait_minutes).toBe(30); // a required one is not cleared: it keeps what it has
    expect(mergeConfig(TYPED, FACTS, had, {}).config).toMatchObject({ filter: 'from:school', labels: ['a'], max_per_day: 5 });
  });

  it('a value not of its field\'s type is refused, never written as null (#77)', () => {
    expect(() => mergeConfig(TYPED, FACTS, {}, { mailbox: 'demo@example.org', max_per_day: 'abc' })).toThrow(/max_per_day must be a number \(got "abc"\)/);
    expect(() => mergeConfig(TYPED, FACTS, {}, { mailbox: 'demo@example.org', dry_run: 'maybe' })).toThrow(/dry_run must be true or false/);
    expect(() => mergeConfig(TYPED, FACTS, {}, { mailbox: 'not an address' })).toThrow(/mailbox must be an email address/);
    expect(() => mergeConfig(TYPED, FACTS, {}, { mailbox: 'demo@example.org', max_per_day: { $gt: 1 } })).toThrow(/max_per_day must be a number/);
    const ok = mergeConfig(TYPED, FACTS, {}, { mailbox: 'demo@example.org', max_per_day: ' 12 ', dry_run: 'off', labels: 'a, b' }).config;
    expect(ok).toMatchObject({ max_per_day: 12, dry_run: false, labels: ['a', 'b'] });
    expect(JSON.parse(JSON.stringify(ok)).max_per_day).toBe(12);
  });

  it('a required field Hatchabot fills, with nothing to fill it with, stops the install (#78)', async () => {
    const noTelegram = { ...FACTS, ownerTelegram: undefined };
    expect(mergeConfig(TYPED, noTelegram, {}, { mailbox: 'demo@example.org' }).unfilled).toEqual(['owner_telegram (its owner has not linked a Telegram account (Settings → You))']);
    expect(mergeConfig(TYPED, FACTS, {}, { mailbox: 'demo@example.org' }).unfilled).toEqual([]);
    const agent = new FakeAgent();
    const rel = await resolveRelease(hostGit, gitOf(repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'owner_telegram', from: 'owner.telegram', required: true }] } })), 'HEAD');
    await expect(installRelease({ ...d(agent), facts: noTelegram }, rel, { mailbox: 'demo@example.org' })).rejects.toThrow(/nothing to fill owner_telegram/);
    expect(agent.calls.some((c) => c.what.includes('unittest'))).toBe(false);
    expect(agent.live().config).toBeNull();
  });

  it('a disabled task of the app is seen: Update replaces it and Stop app takes it off (#73)', async () => {
    const { agent, v2 } = await v1AndV2();
    agent.jobs.find((j) => j.name === 'demoapp-tick')!.disabled = true;
    await installRelease(d(agent), v2, {});
    expect(agent.every('demoapp-tick')).toEqual(['5m']); // not the old one beside it
    // …and still turned off, as the owner left it (HB-0229).
    expect(agent.jobs.filter((j) => j.name === 'demoapp-tick').map((j) => j.disabled === true)).toEqual([true]);
    agent.jobs.find((j) => j.name === 'demoapp-tick')!.disabled = true;
    expect(await removeTasks(d(agent), 'demoapp', v2.manifest)).toBe(1);
    expect(agent.jobs.filter((j) => j.name.startsWith('demoapp-'))).toEqual([]);
  });

  it('a job of the agent\'s own with no name does not block the app (#74)', async () => {
    const agent = new FakeAgent();
    agent.jobs = [{ id: 'own1' } as never, { id: 'keep', name: 'daily-brief' }];
    const done = await installRelease(d(agent), await resolveRelease(hostGit, gitOf(repo()), 'HEAD'), { mailbox: 'demo@example.org' });
    expect(done.tasks).toEqual(['demoapp-tick']);
    expect(agent.jobs.map((j) => j.id)).toEqual(expect.arrayContaining(['own1', 'keep']));
    // One of the app's own without an id is still refused: it could not be taken off.
    agent.jobs.push({ name: 'demoapp-tick' } as never);
    await expect(removeTasks(d(agent), 'demoapp', parseManifest(JSON.stringify(MANIFEST)))).rejects.toThrow(/incomplete or malformed/);
  });

  it('a task of the owner\'s whose name starts like the app\'s is not the app\'s: install, update and Stop app leave it (audit, 2026-10-20)', async () => {
    const { agent, v2 } = await v1AndV2();
    // The owner's own task, and another app's, both named "demoapp-…".
    agent.jobs.push({ id: 'own', name: 'demoapp-digest' }, { id: 'other', name: 'demoapp-extra-tick' });
    await installRelease(d(agent), v2, {});
    expect(agent.every('demoapp-tick')).toEqual(['5m']);
    expect(await removeTasks(d(agent), 'demoapp', v2.manifest)).toBe(1);
    expect(agent.jobs.map((j) => j.id).sort()).toEqual(['other', 'own']);
  });

  it('a change of values on the same commit keeps the live release folder (#92)', async () => {
    const dir = repo();
    const agent = new FakeAgent();
    agent.jobs = [];
    const v1 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    await installRelease(d(agent), v1, { mailbox: 'first@example.org' });
    const live = join(agent.root('x'), `demoapp/releases/${v1.sha.slice(0, 12)}`);
    writeFileSync(join(live, 'built-by-its-tests.txt'), 'kept');
    // While its tests run, the code it is running from is still there.
    let duringTests = false;
    const shell = agent.execShell.bind(agent);
    agent.execShell = async (ref: string, script: string) => {
      if (script.includes('unittest')) duringTests = existsSync(join(live, 'built-by-its-tests.txt'));
      return shell(ref, script);
    };
    await installRelease(d(agent), v1, { mailbox: 'second@example.org' });
    expect(duringTests).toBe(true);
    expect(readFileSync(join(live, 'built-by-its-tests.txt'), 'utf8')).toBe('kept');
    expect(agent.live().current).toBe(`releases/${v1.sha.slice(0, 12)}`);
    expect(JSON.parse(agent.live().config!).mailbox).toBe('second@example.org');
    expect(agent.calls.filter((c) => c.kind === 'write' && c.what.includes('tar -x'))).toHaveLength(1);
  });

  /** v1 installed with the owner's own settings, and a v2 commit (with one task on another schedule) ready. */
  async function v1AndV2() {
    const dir = repo();
    const agent = new FakeAgent();
    agent.jobs = [];
    const v1 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    await installRelease(d(agent), v1, { mailbox: 'first@example.org', mode: 'live' });
    commit(dir, { ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['python3', '-m', 'demo', 'tick'] }] });
    return { agent, v1, v2: await resolveRelease(hostGit, gitOf(dir), 'HEAD'), before: agent.live() };
  }

  it('the live link that cannot be read is not "no release": nothing is changed, and `current` is never removed (#103)', async () => {
    const { agent, v2, before } = await v1AndV2();
    agent.breakScript = (s) => (s.includes('readlink') ? 'echo "Input/output error" >&2; exit 1' : s);
    agent.failAdd = () => true; // a later failure would "put back" what it read
    await expect(installRelease(d(agent), v2, {})).rejects.toThrow(/Could not tell which release of demoapp is live \(Input\/output error\)/);
    agent.breakScript = (s) => s;
    expect(agent.live()).toEqual(before);
  });

  it('a config that cannot be read stops it: the defaults are never written over the owner\'s settings (#105)', async () => {
    const { agent, v2, before } = await v1AndV2();
    agent.breakScript = (s) => (s.includes('cat ') && s.includes('data/config.json') && !s.includes('cat >') ? 'echo "Permission denied" >&2; exit 1' : s);
    // The mailbox given again, as the dialog would: the rest (its mode) would have gone back to the default.
    await expect(installRelease(d(agent), v2, { mailbox: 'first@example.org' })).rejects.toThrow(/Could not read .*config\.json in the agent \(Permission denied\)/);
    agent.breakScript = (s) => s;
    expect(agent.live()).toEqual(before);
    expect(JSON.parse(before.config!)).toMatchObject({ mailbox: 'first@example.org', mode: 'live' });
  });
});

describe('apps: what the 2026-10-23 review found', { timeout: INTEGRATION_TIMEOUT }, () => {
  const d = (agent: FakeAgent) => ({ provider: agent, runtimeRef: 'x', facts: FACTS });
  const withFields = (fields: unknown[]) => parseManifest(JSON.stringify({ ...MANIFEST, config: { fields } }));

  it('a required list given as [] is asked for, as "" is for text (R03)', () => {
    const m = withFields([{ key: 'recipients', type: 'list', required: true, label: 'who gets it' }]);
    const r = mergeConfig(m, FACTS, {}, { recipients: [] });
    expect(r.missing).toEqual(['recipients (who gets it)']);
    expect(r.missingKeys).toEqual(['recipients']);
    expect(Object.hasOwn(r.config, 'recipients')).toBe(false);
    expect(mergeConfig(m, FACTS, {}, { recipients: ['a@example.org'] })).toMatchObject({ config: { recipients: ['a@example.org'] }, missing: [] });
  });

  it("a kept value is held to its field's type now: one the new type refuses is asked for again, an optional one cleared, a secret kept (R04)", () => {
    const m = withFields([{ key: 'count', type: 'number', required: true }, { key: 'limit', type: 'number' }, { key: 'token', type: 'text', secret: true }]);
    const r = mergeConfig(m, FACTS, { count: 'not-a-number', limit: 'abc', token: 'ref:app-token/1' }, {});
    expect(r.missing).toEqual(['count']);
    expect(r.missingKeys).toEqual(['count']);
    expect(r.config).toEqual({ limit: null, token: 'ref:app-token/1' });
    // A kept value the type takes is written as that type ("12" under a number field is 12).
    expect(mergeConfig(m, FACTS, { count: ' 12 ', limit: 3, token: 't' }, {})).toMatchObject({ config: { count: 12, limit: 3 }, missing: [] });
  });

  it('a field keyed "__proto__" is refused when the manifest is read (R13)', () => {
    expect(() => withFields([{ key: '__proto__', type: 'text', required: true }])).toThrow(/config\.fields\.0\.key: a field cannot be keyed "__proto__"/);
  });

  it('a scheduling call that rejects outright (the daemon gone) is a failed call: the jobs already made come off again (R05)', async () => {
    const agent = new FakeAgent();
    agent.jobs = [{ id: 'keep', name: 'daily-brief' }];
    agent.throwAdd = (name) => name === 'demoapp-two';
    const rel = await resolveRelease(hostGit, gitOf(repo({ ...MANIFEST, tasks: [{ name: 'tick', every: '5m', command: ['true'] }, { name: 'two', every: '1h', command: ['true'] }] })), 'HEAD');
    await expect(installRelease(d(agent), rel, { mailbox: 'demo@example.org' }))
      .rejects.toThrow(/Could not schedule demoapp-two: provider unavailable.*Its tasks are as they were/s);
    expect(agent.live()).toEqual({ current: null, config: null, tasks: [], staging: false });
    expect(agent.jobs).toEqual([{ id: 'keep', name: 'daily-brief' }]);
  });
});

describe('apps: what the 2026-10-22 review found', { timeout: INTEGRATION_TIMEOUT }, () => {
  const d = (agent: FakeAgent) => ({ provider: agent, runtimeRef: 'x', facts: FACTS });
  const withFields = (fields: unknown[]) => parseManifest(JSON.stringify({ ...MANIFEST, config: { fields } }));

  it('a required field keyed like an Object method is asked for, not read from Object (A27)', () => {
    const m = withFields([{ key: 'constructor', required: true }]);
    expect(mergeConfig(m, FACTS, {}, {}).missing).toEqual(['constructor']);
    expect(mergeConfig(m, FACTS, { constructor: 'kept' }, {})).toMatchObject({ config: { constructor: 'kept' }, missing: [] });
  });

  it('a field made required asks again for a value left blank while it was optional (A28)', () => {
    const m = withFields([{ key: 'mailbox', label: 'its address', type: 'email', required: true }, { key: 'tags', type: 'list', required: true, default: ['a'] }]);
    const { config, missing } = mergeConfig(m, FACTS, { mailbox: ' ', tags: [] }, {});
    expect(missing).toEqual(['mailbox (its address)']);
    expect(config.tags).toEqual(['a']);
    // A blank default is no value: a required field with one is asked for too.
    expect(mergeConfig(withFields([{ key: 'mailbox', type: 'email', required: true, default: '' }]), FACTS, { mailbox: '' }, {}).missing).toEqual(['mailbox']);
    expect(mergeConfig(withFields([{ key: 'mailbox', type: 'email', required: true, default: '' }]), FACTS, {}, {}).missing).toEqual(['mailbox']);
    // An optional one keeps its blank, as before.
    expect(mergeConfig(withFields([{ key: 'mailbox', type: 'email' }]), FACTS, { mailbox: '' }, {}).config.mailbox).toBe('');
  });

  it("a default is held to its field's type (A52)", () => {
    expect(() => mergeConfig(withFields([{ key: 'per_day', type: 'number', default: 'lots' }]), FACTS, {}, {}))
      .toThrow(/the app's default for per_day is not a number \("lots"; its hatchabot\.json needs fixing\)/);
    expect(mergeConfig(withFields([{ key: 'per_day', type: 'number', default: '5' }, { key: 'dry', type: 'bool', default: 'yes' }, { key: 'note', type: 'number', default: '' }]), FACTS, {}, {}).config)
      .toMatchObject({ per_day: 5, dry: true, note: '' });
    // A value given is what counts: the bad default is never read.
    expect(mergeConfig(withFields([{ key: 'per_day', type: 'number', default: 'lots' }]), FACTS, {}, { per_day: '3' }).config.per_day).toBe(3);
  });

  it("the same commit's failed tests leave its live folder as it was (A44)", async () => {
    const dir = repo();
    const agent = new FakeAgent();
    agent.jobs = [];
    const v1 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    await installRelease(d(agent), v1, { mailbox: 'first@example.org' });
    const live = join(agent.root('x'), `demoapp/releases/${v1.sha.slice(0, 12)}`);
    writeFileSync(join(live, 'built.txt'), 'before');
    const shell = agent.execShell.bind(agent);
    let sawBuilt = '';
    agent.execShell = async (ref: string, script: string) => {
      if (!script.includes('unittest')) return shell(ref, script);
      // The test writes where it runs, then fails.
      const at = /^cd '([^']*)'/.exec(script)![1]!.split(APPS).join(agent.root(ref));
      sawBuilt = readFileSync(join(at, 'built.txt'), 'utf8');
      writeFileSync(join(at, 'built.txt'), 'changed by a failing test');
      return { code: 1, stdout: 'FAILED (failures=1)', stderr: '' };
    };
    const e = await installRelease(d(agent), v1, { mailbox: 'second@example.org' }).then(() => new Error('installed'), (x: unknown) => x) as Error & { unchanged?: boolean };
    expect(e.message).toMatch(/Its tests failed/);
    expect(e.unchanged).toBe(true);
    expect(sawBuilt).toBe('before');                                   // what it built before came along
    expect(readFileSync(join(live, 'built.txt'), 'utf8')).toBe('before');
    expect(JSON.parse(agent.live().config!).mailbox).toBe('first@example.org');
    expect(agent.live().staging).toBe(false);                          // the copy went with the staging folder
  });

  it("a mirror follows the repo's default branch when it is renamed (A47)", async () => {
    const src = repo();
    const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
    tmp.push(cache);
    const first = await manifestAt(hostGit, await repoFor(hostGit, { kind: 'git', url: src }, cache), 'HEAD');
    gitIn(src, 'branch', '-m', 'main', 'trunk');
    commit(src);
    const mirror = await repoFor(hostGit, { kind: 'git', url: src }, cache);
    const now = await manifestAt(hostGit, mirror, 'HEAD');
    expect(now.sha).not.toBe(first.sha);
    expect(now.sha).toBe(gitIn(src, 'rev-parse', 'HEAD').toString().trim());
  });

  it('two reads of a new git address at once: the second waits for the first clone, never clones over it (HB-0946)', async () => {
    const src = repo();
    const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
    tmp.push(cache);
    const mirror = mirrorDir(cache, src);
    // The first clone is held before it starts, so the second read looks for the mirror meanwhile.
    let started!: () => void, letGo!: () => void;
    const held = new Promise<void>((r) => { started = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    let first = true;
    const seen: string[] = [];
    const git: typeof hostGit = async (args, cwd) => {
      seen.push(args.includes('clone') ? 'clone' : args.includes('fetch') ? 'fetch' : 'other');
      if (args[0] === 'clone' && first) { first = false; started(); await gate; }
      return hostGit(args, cwd);
    };
    const a = repoFor(git, { kind: 'git', url: src }, cache);
    await held;
    const b = repoFor(git, { kind: 'git', url: src }, cache);
    // Not a sleep for the second to clone meanwhile (HB-1631: was 100 ms): if it
    // did not wait for the first, it calls git, and `seen` has a second clone.
    expect(existsSync(mirror)).toBe(false);
    letGo();
    expect(await a).toBe(mirror);
    expect(await b).toBe(mirror);
    // One clone, then the second read's fetch from the finished mirror.
    expect(seen.filter((s) => s !== 'other')).toEqual(['clone', 'fetch']);
    expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(gitIn(src, 'rev-parse', 'HEAD').toString().trim());
  });

  it('a clone cut off part way leaves no mirror, and the next read clones again (HB-0946)', async () => {
    const src = repo();
    const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
    tmp.push(cache);
    const mirror = mirrorDir(cache, src);
    // The first clone leaves a half-made folder where it was cloning to, and fails.
    let cut = true;
    const git: typeof hostGit = async (args, cwd) => {
      if (args[0] === 'clone' && cut) {
        cut = false;
        mkdirSync(args.at(-1)!, { recursive: true });
        writeFileSync(join(args.at(-1)!, 'HEAD'), 'ref: refs/heads/main\n');
        return { code: 128, stdout: Buffer.alloc(0), stderr: 'fatal: early EOF' };
      }
      return hostGit(args, cwd);
    };
    await expect(repoFor(git, { kind: 'git', url: src }, cache)).rejects.toThrow(/Could not fetch .*early EOF/);
    expect(existsSync(mirror)).toBe(false);
    expect(readdirSync(cache)).toEqual([]);
    expect(await repoFor(git, { kind: 'git', url: src }, cache)).toBe(mirror);
    expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(gitIn(src, 'rev-parse', 'HEAD').toString().trim());
  });

  it('the clear-out of old releases removes only folders named as a release: a file with a blank line in its name never takes the live one (HB-1301)', async () => {
    const agent = new FakeAgent();
    const dir = repo();
    const releases = join(agent.root('x'), 'demoapp', 'releases');
    const install = async (values: Record<string, unknown> = {}) => installRelease(d(agent), await resolveRelease(hostGit, gitOf(dir), 'HEAD'), values);
    const shas: string[] = [];
    for (let i = 0; i < 4; i++) {
      if (i) commit(dir);
      shas.push((await install(i ? {} : { mailbox: 'demo@example.org' })).sha.slice(0, 12));
      // Each release older than the one after it, as the clock would have it.
      const at = new Date(Date.now() - (10 - i) * 60_000);
      utimesSync(join(releases, shas[i]!), at, at);
    }
    // What the app left beside its releases: a file whose name has a blank line in it, one whose name holds a release's on a line of its own, and a folder of notes.
    writeFileSync(join(releases, 'x\n\ny'), 'made by the app');
    writeFileSync(join(releases, `note\n${shas[1]}`), 'made by the app');
    mkdirSync(join(releases, 'notes'));
    commit(dir);
    const last = (await install()).sha.slice(0, 12);
    expect(agent.live().current).toBe(`releases/${last}`);
    // The newest three releases, the live one and the one before it among them; the oldest is cleared; nothing else is touched.
    expect(readdirSync(releases).sort()).toEqual([last, shas[3], shas[2], 'notes', `note\n${shas[1]}`, 'x\n\ny'].sort());
    expect(readFileSync(join(releases, last, 'hatchabot.json'), 'utf8')).toContain('demoapp');
  });

  it('an unpack that fails takes its half-unpacked folder with it; the clear-out removes those left before, and a link named as a release never stops it (HB-1301)', async () => {
    const agent = new FakeAgent();
    const dir = repo();
    const releases = join(agent.root('x'), 'demoapp', 'releases');
    const install = async (values: Record<string, unknown> = {}) => installRelease(d(agent), await resolveRelease(hostGit, gitOf(dir), 'HEAD'), values);
    const shas: string[] = [];
    for (let i = 0; i < 4; i++) {
      if (i) commit(dir);
      shas.push((await install(i ? {} : { mailbox: 'demo@example.org' })).sha.slice(0, 12));
      const at = new Date(Date.now() - (10 - i) * 60_000);
      utimesSync(join(releases, shas[i]!), at, at);
    }
    // The disk fills part way through unpacking the next release.
    commit(dir);
    const next = gitIn(dir, 'rev-parse', 'HEAD').toString().trim().slice(0, 12);
    agent.breakScript = (s) => s.replace(/tar -x -C ('[^']*'\.tmp)/, '{ touch $1/half-written; echo "tar: write error: No space left on device" >&2; false; }');
    await expect(install()).rejects.toThrow(/Could not unpack the code: .*No space left on device/);
    agent.breakScript = (s) => s;
    expect(existsSync(join(releases, `${next}.tmp`))).toBe(false);
    expect(agent.live().current).toBe(`releases/${shas[3]}`);
    // One an earlier release left behind; and a dangling link named as a release, which sorts first.
    mkdirSync(join(releases, `${'e'.repeat(12)}.tmp`));
    writeFileSync(join(releases, `${'e'.repeat(12)}.tmp`, 'half-written'), 'x');
    symlinkSync('/nonexistent-target', join(releases, '0'.repeat(12)));
    expect((await install()).sha.slice(0, 12)).toBe(next);
    expect(readdirSync(releases).sort()).toEqual([next, shas[3], shas[2], '0'.repeat(12)].sort());
  });

  it('a mirror folder an earlier clone left half made is cloned again in the same read; a whole mirror out of reach is kept (HB-0946)', async () => {
    const src = repo();
    const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
    tmp.push(cache);
    const mirror = mirrorDir(cache, src);
    const head = gitIn(src, 'rev-parse', 'HEAD').toString().trim();
    const seen: string[] = [];
    const git: typeof hostGit = async (args, cwd) => {
      if (args.includes('clone') || args.includes('fetch')) seen.push(args.includes('clone') ? 'clone' : 'fetch');
      return hostGit(args, cwd);
    };
    // Cut off before it was a repository (a folder with a HEAD file), or before it had its origin (an empty bare repo).
    const halfMade = [
      () => { mkdirSync(mirror, { recursive: true }); writeFileSync(join(mirror, 'HEAD'), 'ref: refs/heads/main\n'); },
      () => { execFileSync('git', ['init', '-q', '--bare', mirror]); },
    ];
    for (const leave of halfMade) {
      rmSync(mirror, { recursive: true, force: true });
      leave();
      seen.length = 0;
      expect(await repoFor(git, { kind: 'git', url: src }, cache)).toBe(mirror);
      expect(seen).toEqual(['fetch', 'clone']);
      expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(head);
      expect(readdirSync(cache)).toEqual([mirror.split('/').pop()]);
    }
    // A whole mirror whose address cannot be reached for now: refused, and kept as it is.
    const away = `${src}-away`;
    execFileSync('mv', [src, away]);
    try {
      seen.length = 0;
      await expect(repoFor(git, { kind: 'git', url: src }, cache)).rejects.toThrow(/^Could not fetch /);
      expect(seen).toEqual(['fetch']);
      expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(head);
    } finally { execFileSync('mv', [away, src]); }
  });

  it('git answers in English whatever the host\'s language, so a half-made mirror is told apart in any of them (HB-0946)', async () => {
    // A PATH of one shim git, which says what it was run with: nothing else runs.
    const shim = mkdtempSync(join(tmpdir(), 'hb-gitshim-'));
    tmp.push(shim);
    writeFileSync(join(shim, 'git'), '#!/bin/sh\nprintf "LC_ALL=%s\\n" "$LC_ALL"\n', { mode: 0o755 });
    const names = ['PATH', 'LANG', 'LANGUAGE', 'LC_ALL'] as const;
    const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]));
    const pathBefore = process.env.PATH;
    const put = (env: Record<string, string | undefined>) => {
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    };
    try {
      put({ PATH: `${pathEntry(shim)}:/usr/bin:/bin`, LANG: 'de_DE.UTF-8', LANGUAGE: 'de', LC_ALL: undefined });
      expect((await hostGit(['env'])).stdout.toString()).toBe('LC_ALL=C\n');
      put({ PATH: pathBefore });
      // Where git's German messages are on the machine, a half-made folder is still told apart and cloned again.
      const asked = spawnSync('git', ['--git-dir', join(shim, 'none'), 'rev-parse', '--git-dir'], { encoding: 'utf8' });
      if (asked.status === 128 && !/not a git repository/.test(asked.stderr)) {
        const src = repo();
        const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
        tmp.push(cache);
        const mirror = mirrorDir(cache, src);
        mkdirSync(mirror);
        writeFileSync(join(mirror, 'HEAD'), 'ref: refs/heads/main\n');
        expect(await repoFor(hostGit, { kind: 'git', url: src }, cache)).toBe(mirror);
        expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(gitIn(src, 'rev-parse', 'HEAD').toString().trim());
      }
    } finally { put(saved); }
  });

  it('a whole mirror whose check fails without git saying it is half made is kept, never removed (HB-0946)', async () => {
    const src = repo();
    const cache = mkdtempSync(join(tmpdir(), 'hb-appcache-'));
    tmp.push(cache);
    const mirror = await repoFor(hostGit, { kind: 'git', url: src }, cache);
    const head = gitIn(src, 'rev-parse', 'HEAD').toString().trim();
    // hostGit says when git gave no status of its own; a status git gave carries no such note.
    expect(await hostGit(['--version'], join(cache, 'no-such-folder'))).toMatchObject({ code: 1, noExit: 'ENOENT' });
    const notRepo = await hostGit(['--git-dir', join(cache, 'no-such-folder'), 'rev-parse', '--git-dir']);
    expect(notRepo.code).toBe(128);
    expect(notRepo.noExit).toBeUndefined();
    const failures: Array<[string, Awaited<ReturnType<typeof hostGit>>]> = [
      ['rev-parse', { code: 1, stdout: Buffer.alloc(0), stderr: '', noExit: 'EAGAIN' }],
      ['rev-parse', { code: 128, stdout: Buffer.alloc(0), stderr: 'fatal: unable to read HEAD: Permission denied' }],
      ['config', { code: 1, stdout: Buffer.alloc(0), stderr: '', noExit: 'SIGTERM' }],
      ['config', { code: 3, stdout: Buffer.alloc(0), stderr: 'fatal: bad config line 1 in file config' }],
    ];
    const away = `${src}-away`;
    execFileSync('mv', [src, away]);
    try {
      for (const [step, failure] of failures) {
        const seen: string[] = [];
        const git: typeof hostGit = async (args, cwd) => {
          seen.push(args.includes('clone') ? 'clone' : args.includes('fetch') ? 'fetch' : args.includes('rev-parse') ? 'rev-parse' : args.includes('config') ? 'config' : 'other');
          return args.includes(step) ? failure : hostGit(args, cwd);
        };
        await expect(repoFor(git, { kind: 'git', url: src }, cache), `${step} ${failure.noExit ?? failure.code}`).rejects.toThrow(/^Could not fetch /);
        expect(seen).not.toContain('clone');
        expect((await manifestAt(hostGit, mirror, 'HEAD')).sha).toBe(head);
      }
    } finally { execFileSync('mv', [away, src]); }
  });

  it('a half-made mirror folder inside another repository: neither its fetch nor its reads act on that repository, and it is cloned again (HB-0946)', async () => {
    const src = repo();
    // A checkout holding the cache (a dev run keeps it in the checkout's data folder), with an origin and a branch of its own.
    const outer = repo({ ...MANIFEST, app: 'outerapp' });
    gitIn(outer, 'branch', 'local-only');
    gitIn(outer, 'remote', 'add', 'origin', src);
    gitIn(outer, 'checkout', '-q', '--detach');
    const cache = join(outer, 'data', 'app-sources');
    mkdirSync(cache, { recursive: true });
    const mirror = mirrorDir(cache, src);
    mkdirSync(mirror);
    writeFileSync(join(mirror, 'HEAD'), 'ref: refs/heads/main\n');
    const refs = () => gitIn(outer, 'for-each-ref', '--format=%(refname) %(objectname)').toString();
    const before = { refs: refs(), head: readFileSync(join(outer, '.git', 'HEAD'), 'utf8') };
    // Read as it is (a start reading a waiting install's manifest): not the checkout's manifest.
    await expect(manifestAt(hostGit, mirror, 'HEAD')).rejects.toThrow(/^No commit "HEAD"/);
    // Read with a fetch: cloned again, the checkout as it was.
    expect(await repoFor(hostGit, { kind: 'git', url: src }, cache)).toBe(mirror);
    expect({ refs: refs(), head: readFileSync(join(outer, '.git', 'HEAD'), 'utf8') }).toEqual(before);
    const read = await manifestAt(hostGit, mirror, 'HEAD');
    expect(read.manifest.app).toBe('demoapp');
    expect(read.sha).toBe(gitIn(src, 'rev-parse', 'HEAD').toString().trim());
  });

  it('waiting secret values are stored all or none (B29)', async () => {
    const kept = new Map<string, string>();
    let puts = 0;
    const secrets = new MemSecrets({ map: kept, before: ({ op }) => { if (op === 'put' && ++puts === 2) throw new Error('disk full'); } });
    const m = withFields([{ key: 'app_password', secret: true }, { key: 'api_key', secret: true }]);
    await expect(stashPendingSecrets(secrets, 'a1', m, { app_password: 'made-up-one', api_key: 'made-up-two' })).rejects.toThrow(/disk full/);
    expect([...kept.keys()]).toEqual([]);
  });

  it("replacing a waiting install that fails part way keeps the waiting one's secrets (final audit, 2026-10-22)", async () => {
    const kept = new Map<string, string>([['app-pending/a1/app_password', JSON.stringify('the-old-one')]]);
    let puts = 0;
    const secrets = new MemSecrets({ map: kept, before: ({ op }) => { if (op === 'put' && ++puts === 2) throw new Error('disk full'); } });
    const m = withFields([{ key: 'app_password', secret: true }, { key: 'api_key', secret: true }]);
    await expect(stashPendingSecrets(secrets, 'a1', m, { app_password: 'made-up-new', api_key: 'made-up-two' })).rejects.toThrow(/disk full/);
    expect([...kept]).toEqual([['app-pending/a1/app_password', JSON.stringify('the-old-one')]]);
  });
});

describe('apps: what the 2026-10-29 audit found', () => {
  const withFields = (fields: unknown[]) => parseManifest(JSON.stringify({ ...MANIFEST, config: { fields } }));

  it('a field Hatchabot fills is held to its type: a list gets a list, a number a number (HB-0303)', () => {
    const m = withFields([{ key: 'recipients', type: 'list', from: 'owner.email', required: true }, { key: 'agent_name', type: 'text', from: 'agent.name' }]);
    expect(mergeConfig(m, { ...FACTS, ownerEmail: 'owner@example.org' }, {}, {})).toMatchObject({ config: { recipients: ['owner@example.org'], agent_name: 'Demo' }, missing: [], unfilled: [] });
    // No address to fill it with: an empty list, and said.
    const none = mergeConfig(m, FACTS, {}, {});
    expect(none.config.recipients).toEqual([]);
    expect(none.unfilled).toEqual([expect.stringMatching(/^recipients/)]);
    // A fact that is not of the field's type is the manifest's mistake, said as one.
    expect(() => mergeConfig(withFields([{ key: 'contact', type: 'email', from: 'agent.name' }]), FACTS, {}, {})).toThrow(/contact is filled from agent\.name, which is not an email address/);
    // A numeric Telegram id fills a number field. The manifest is not
    // refused when read: an app installed with it had to stay updatable.
    const chat = withFields([{ key: 'chat_id', type: 'number', from: 'owner.telegram', required: true }]);
    expect(mergeConfig(chat, { ...FACTS, ownerTelegram: '4242' }, {}, {}).config.chat_id).toBe(4242);
    expect(mergeConfig(chat, { ...FACTS, ownerTelegram: undefined }, {}, {}).unfilled).toEqual([expect.stringMatching(/^chat_id/)]);
    // Nothing to fill it with: no value (null), as a cleared number is, not ''.
    const optional = withFields([{ key: 'chat_id', type: 'number', from: 'owner.telegram' }]);
    expect(mergeConfig(optional, { ...FACTS, ownerTelegram: undefined }, { chat_id: 99 }, {}).config.chat_id).toBeNull();
    const flag = withFields([{ key: 'on', type: 'bool', from: 'agent.name' }]);
    expect(() => mergeConfig(flag, FACTS, {}, {})).toThrow(/on is filled from agent\.name, which is not true or false/);
  });

  it('a required list given as blank items is asked for, as ", ," is (HB-0364)', () => {
    const m = withFields([{ key: 'recipients', type: 'list', required: true }]);
    expect(mergeConfig(m, FACTS, {}, { recipients: ['', ' '] }).missingKeys).toEqual(['recipients']);
    expect(mergeConfig(m, FACTS, {}, { recipients: [' a@example.org ', ''] }).config.recipients).toEqual(['a@example.org']);
  });

  it("the owner's own task with an app task's name is not the app's: an install leaves it (HB-0304)", async () => {
    const jobs: Array<Record<string, unknown>> = [
      { id: 'personal', name: 'demoapp-tick', enabled: true, payload: { kind: 'agentTurn', message: 'my own reminder' } },
      { id: 'old-app', name: 'demoapp-tick', enabled: true, payload: { kind: 'command', argv: ['true'] } },
    ];
    let n = 0;
    const provider = {
      execShell: async () => ({ code: 0, stdout: '', stderr: '' }),
      files: { writeToVolume: async () => ({ code: 0, stdout: '', stderr: '' }) },
      exec: async (_ref: string, argv: string[]): Promise<ExecResult> => {
        if (argv[1] === 'list') return { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' };
        if (argv[1] === 'add') { const id = `app-${++n}`; jobs.push({ id, name: argv[argv.indexOf('--name') + 1], enabled: !argv.includes('--disabled'), payload: { kind: 'command' } }); return { code: 0, stdout: JSON.stringify({ id }), stderr: '' }; }
        if (argv[1] === 'enable' || argv[1] === 'disable') jobs.find((j) => j.id === argv[2])!.enabled = argv[1] === 'enable';
        if (argv[1] === 'rm') jobs.splice(jobs.findIndex((j) => j.id === argv[2]), 1);
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const m = parseManifest(JSON.stringify({ ...MANIFEST, tasks: [{ name: 'tick', every: '1h', command: ['true'] }] }));
    await syncTasks({ provider: provider as any, runtimeRef: 'x', facts: FACTS }, m);
    expect(jobs.map((j) => j.id)).toEqual(['personal', 'app-1']);
    await removeTasks({ provider: provider as any, runtimeRef: 'x', facts: FACTS }, 'demoapp', m);
    expect(jobs.map((j) => j.id)).toEqual(['personal']);
  });
});

describe('apps: what the 2026-11-23 audit found', { timeout: INTEGRATION_TIMEOUT }, () => {
  const OWNER = 'owner-1';
  const hdr = { 'x-hatchabot-owner': OWNER };
  afterEach(() => { setStepHookForTests(undefined); });
  async function world(o: { secrets?: MemSecrets; appGit?: typeof hostGit } = {}) {
    const provider = new FakeAgent();
    provider.jobs = [];
    const { store, f, register } = testWorld({ localOwner: OWNER, provider, secrets: o.secrets ?? await planSecret() });
    store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', secretRef: 'ai/p', createdAt: 'now' } as never);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Demo', slug: 'demo-agent', state: 'RUNNING', runtimeRef: 'mock://a1', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    const routes = await register({ appGit: o.appGit ?? hostGit });
    const post = (suffix: string, payload: Record<string, unknown>, agent = 'a1') => f.inject({ method: 'POST', url: `/v1/agents/${agent}/app${suffix}`, headers: hdr, payload });
    /** The config files the installs wrote, in order. */
    const configsWritten = () => provider.calls.filter((c) => c.kind === 'write' && c.what.includes('config.json')).map((c) => JSON.parse(c.input!) as Record<string, unknown>);
    return { store, provider, f, routes, post, configsWritten };
  }

  it('a waiting install replaced while its secrets are read installs one request\'s values, never some of each (HB-0929)', async () => {
    const kept = new Map<string, string>();
    let hold: string | undefined;
    let entered!: () => void, letGo!: () => void;
    const inRead = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { letGo = r; });
    const secrets = new MemSecrets({
      map: kept,
      // The read of `hold` waits at the gate, once.
      before: ({ op, ref }) => {
        if (op !== 'get' || ref !== hold) return;
        hold = undefined; entered();
        return gate;
      },
    });
    // The replacement's repo is read: then it goes on to save its request.
    let replacementRead!: () => void;
    const readIt = new Promise<void>((r) => { replacementRead = r; });
    let other = '';
    const appGit: typeof hostGit = async (args, cwd) => {
      const r = await hostGit(args, cwd);
      if (other && args.includes(gitOf(other)) && args.includes('archive')) replacementRead();
      return r;
    };
    const w = await world({ secrets, appGit });
    const first = { key: 'first', type: 'text', secret: true };
    const second = { key: 'second', type: 'text', secret: true };
    const dir = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, first, second] } });
    other = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, second, first] } });
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org', first: 'old first value', second: 'old second value' } })).statusCode).toBe(200);
    w.store.setAgentState('a1', 'RUNNING');
    // Its run reads `first`, then waits reading `second` (its own place for it: HB-1735).
    hold = (w.store.getAppPending('a1')!.values.second as { $secretRef: string }).$secretRef;
    expect((await w.post('/pending', { requestId: w.store.getAppPending('a1')!.gen })).json()).toMatchObject({ retried: true });
    await inRead;
    // A replacement request is saved meanwhile, with secrets of its own.
    const turns = turnWatch();
    const replaced = Promise.resolve(w.post('/pending', { source: other, values: { mailbox: 'demo@example.org', second: 'new second value', first: 'new first value' } }));
    await readIt;
    // It waits for the row's turn (HB-1631: was 100 ms for it to get there).
    await turns.waitsOrEnds("the replacement waiting for the row's turn", replaced);
    letGo();
    expect((await replaced).statusCode).toBe(200);
    await until('both requests installed, their two configs written', () => !w.store.getAppPending('a1') && w.configsWritten().length === 2);
    const pairs = w.configsWritten().map((c) => [c.first, c.second]);
    // Each install had one request's values: the old, then the new.
    expect(pairs).toEqual([['old first value', 'old second value'], ['new first value', 'new second value']]);
    expect(kept.size).toBe(0);
    await w.f.close();
  });

  it('a plain Start of a stopped agent runs the app install waiting for it: its page moves on from "once it is running" (HB-1737)', async () => {
    const w = await world();
    const dir = repo();
    // Its container, stopped: the agent was stopped when its app was asked for.
    await w.provider.provision({ agentId: 'a1', slug: 'demo-agent', workspace: { files: {}, configPatch: { agentId: 'demo-agent', authMode: 'api-key' } }, env: {} } as never);
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const view = async () => (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/app', headers: hdr })).json();
    expect(await view()).toMatchObject({ app: null, pending: { source: dir, error: null } });
    const started = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: hdr });
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json().rebuilding).toBeFalsy();
    await until('the waiting install gone in after the Start', () => !!w.store.getAgentApp('a1') && !w.store.getAppPending('a1'));
    expect(await view()).toMatchObject({ app: { app: 'demoapp' }, pending: null });
    expect(w.configsWritten()).toEqual([expect.objectContaining({ mailbox: 'demo@example.org' })]);
    await w.f.close();
  });

  /** A stopped agent with its container, as one is after a Stop. */
  const stoppedWithContainer = async (w: Awaited<ReturnType<typeof world>>) => {
    await w.provider.provision({ agentId: 'a1', slug: 'demo-agent', workspace: { files: {}, configPatch: { agentId: 'demo-agent', authMode: 'api-key' } }, env: {} } as never);
    w.store.setAgentState('a1', 'STOPPED');
  };
  /** The calls a start makes for the waiting install, each one's promise kept to wait for. */
  const runsAsked = (w: Awaited<ReturnType<typeof world>>) => vi.spyOn(w.routes.services.apps.installed, 'runPendingApp');
  const start = async (w: Awaited<ReturnType<typeof world>>) => {
    const started = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: hdr });
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json().rebuilding).toBeFalsy();
  };

  it('a Start runs the waiting install only once its gateway answers: one that is still starting is waited for, not failed (HB-1737 review)', async () => {
    const w = await world();
    const dir = repo();
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // Its gateway is starting: not healthy, and its cron list refused, until it is up.
    let up = false, looks = 0;
    w.provider.failListAfter = 0;
    const status = w.provider.status.bind(w.provider);
    w.provider.status = async (ref) => {
      const st = await status(ref);
      if (st.phase !== 'running' || ref !== 'mock://a1') return st;
      if (!up) looks++;
      return { ...st, healthy: up };
    };
    const asked = runsAsked(w);
    await start(w);
    await until('its gateway looked at while it starts', () => looks >= 3);
    expect(asked).not.toHaveBeenCalled();
    expect(w.store.getAppPending('a1')).toMatchObject({ source: dir });
    expect(w.store.getAppPending('a1')!.error).toBeUndefined();
    up = true;
    w.provider.failListAfter = Infinity;
    await until('the waiting install asked for once it answers', () => asked.mock.calls.length > 0);
    await asked.mock.results[0]!.value;
    expect(asked.mock.calls[0]).toEqual(['a1', { failedToo: false }]);
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'demoapp' });
    expect(w.store.getAppPending('a1')).toBeUndefined();
    await w.f.close();
  });

  it('a Start whose gateway does not answer within its looks fails the waiting install for Try again, saying so: it is not left waiting with nothing said (HB-1737 review 2)', async () => {
    const w = await world();
    const dir = repo();
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // Its container runs; its gateway never answers.
    const status = w.provider.status.bind(w.provider);
    w.provider.status = async (ref) => {
      const st = await status(ref);
      return st.phase === 'running' && ref === 'mock://a1' ? { ...st, healthy: false } : st;
    };
    const asked = runsAsked(w);
    await start(w);
    const said = "Not installed: the agent's gateway did not answer within two minutes of its start. Try again once it answers.";
    await until('the waiting install failed', () => !!w.store.getAppPending('a1')?.error);
    expect(w.store.getAppPending('a1')).toMatchObject({ source: dir, error: said });
    expect(w.store.listEvents(['a1'], 100).filter((e) => e.event === 'app.install_failed').map((e) => e.detail)).toEqual([{ error: said }]);
    expect(asked).not.toHaveBeenCalled();
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
    await w.f.close();
  });

  it('a Start whose gateway does not answer, on a database that refuses the mark, warns of it: the request stays waiting, and the refusal is not swallowed (HB-1756)', async () => {
    const w = await world();
    const dir = repo();
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const status = w.provider.status.bind(w.provider);
    w.provider.status = async (ref) => {
      const st = await status(ref);
      return st.phase === 'running' && ref === 'mock://a1' ? { ...st, healthy: false } : st;
    };
    vi.spyOn(w.store, 'setAppPendingError').mockImplementation(() => { throw new Error('database is locked (made up)'); });
    const warned = vi.spyOn(w.f.log, 'warn');
    await start(w);
    const marks = () => warned.mock.calls.filter((c) => c[1] === 'app.pending_mark_failed');
    await until('the refused mark warned of', () => marks().length > 0);
    expect(marks()).toEqual([[{ agentId: 'a1', error: 'database is locked (made up)' }, 'app.pending_mark_failed']]);
    expect(w.store.getAppPending('a1')).toMatchObject({ source: dir });
    expect(w.store.getAppPending('a1')!.error).toBeUndefined();
    await w.f.close();
  });

  it('a move, an import or an adopt that leaves its agent running hands it to what follows a start: its waiting install goes in once its gateway answers (HB-1756)', async () => {
    const built = vi.spyOn(transfers, 'createTransfers');
    const w = await world();
    const dir = repo();
    // Saved while the move, import or adopt had it stopped; it lands running.
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    await w.provider.start('mock://a1');
    w.store.setAgentState('a1', 'RUNNING');
    const asked = runsAsked(w);
    // What the routes hand the moves, the imports and the adopts for an agent they leave running.
    built.mock.calls[0]![0].afterStart('a1');
    await until('the waiting install asked for', () => asked.mock.calls.length > 0);
    await asked.mock.results[0]!.value;
    expect(asked.mock.calls[0]).toEqual(['a1', { failedToo: false }]);
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'demoapp' });
    expect(w.store.getAppPending('a1')).toBeUndefined();
    await w.f.close();
  });

  it('a Start whose container Docker restarts while it boots (starting) still runs the waiting install once its gateway answers (HB-1737 review 2)', async () => {
    const w = await world();
    const dir = repo();
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // Its first looks find it starting again, then it answers.
    let starting = 3;
    const status = w.provider.status.bind(w.provider);
    w.provider.status = async (ref) => {
      const st = await status(ref);
      if (st.phase !== 'running' || ref !== 'mock://a1' || starting <= 0) return st;
      starting--;
      return { phase: 'starting' };
    };
    const asked = runsAsked(w);
    await start(w);
    await until('the waiting install asked for once it answers', () => asked.mock.calls.length > 0);
    await asked.mock.results[0]!.value;
    expect(starting).toBe(0);
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'demoapp' });
    expect(w.store.getAppPending('a1')).toBeUndefined();
    await w.f.close();
  });

  it('a Start leaves a waiting install that failed for Try again: it is not run again (HB-1737 review)', async () => {
    const w = await world();
    const dir = repo();
    await stoppedWithContainer(w);
    expect((await w.post('/pending', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    w.store.setAppPendingError('a1', 'its tests failed (made-up)');
    const asked = runsAsked(w);
    await start(w);
    await until('the start asked about the waiting install', () => asked.mock.calls.length > 0);
    await asked.mock.results[0]!.value;
    expect(w.store.getAppPending('a1')).toMatchObject({ source: dir, error: 'its tests failed (made-up)' });
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    expect(w.store.listOperations(['a1'], 10).filter((o) => o.kind === 'app-install')).toEqual([]);
    await w.f.close();
  });

  it.each(['goes in', 'fails'] as const)('a direct install that %s over the request waiting when it began settles it before it lets the agent go: that request\'s run, held at the lock, never installs it after (HB-1737 review)', async (outcome) => {
    const waiting = repo();
    const direct = repo({ ...MANIFEST, app: 'otherapp', name: 'Other App' });
    // The waiting request's source is read once at a gate, and every read of it is counted.
    let readsOfWaiting = 0, gateWaiting: Promise<void> | undefined, waitingRead!: () => void;
    const appGit: typeof hostGit = async (args, cwd) => {
      if ([...args, cwd ?? ''].some((x) => String(x).startsWith(waiting))) {
        readsOfWaiting++;
        if (gateWaiting) { const g = gateWaiting; gateWaiting = undefined; waitingRead(); await g; }
      }
      return hostGit(args, cwd);
    };
    const w = await world({ appGit });
    // The direct install waits at its first command in the agent, and then goes on or fails.
    let gateDirect: Promise<void> | undefined, directIn!: () => void;
    w.provider.before = async () => {
      if (!gateDirect) return;
      const g = gateDirect; gateDirect = undefined; directIn(); await g;
      if (outcome === 'fails') throw new Error('the agent stopped answering (made-up)');
    };
    w.store.setAppPending('a1', { source: waiting, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    // 1. Its run begins (Try again), and reads its source at the gate.
    let letWaiting!: () => void;
    gateWaiting = new Promise<void>((r) => { letWaiting = r; });
    const inWaiting = new Promise<void>((r) => { waitingRead = r; });
    expect((await w.post('/pending', { requestId: w.store.getAppPending('a1')!.gen })).json()).toMatchObject({ retried: true });
    await inWaiting;
    // 2. The direct install takes the agent, and waits in it.
    let letDirect!: () => void;
    gateDirect = new Promise<void>((r) => { letDirect = r; });
    const inDirect = new Promise<void>((r) => { directIn = r; });
    const answer = Promise.resolve(w.post('', { source: direct, values: { mailbox: 'demo@example.org' } }));
    await inDirect;
    // 3. The run reaches the agent's lock, is refused as busy, and waits for it.
    letWaiting();
    await until('the waiting run waits for the agent', () => busyWaiters('a1') === 1);
    const readsBefore = readsOfWaiting;
    // 4. The direct install ends and lets the agent go: the run wakes.
    letDirect();
    const r = await answer;
    await until('the waiting run woken', () => busyWaiters('a1') === 0);
    // One turn of the event loop: the woken run's look, and each of its steps
    // up to its first read of its source (git, a process), are promise steps
    // that all end before it.
    await new Promise((done) => setImmediate(done));
    await until('nothing runs on the agent', () => !isBusy('a1') && !w.store.listOperations(['a1'], 10).some((o) => o.status === 'running'));
    // The woken run found nothing to install: it read its source no more.
    expect(readsOfWaiting).toBe(readsBefore);
    expect(w.store.listOperations(['a1'], 10).filter((o) => o.kind === 'app-install')).toHaveLength(1);
    if (outcome === 'goes in') {
      expect(r.statusCode).toBe(200);
      expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'otherapp' });
      expect(w.store.getAppPending('a1')).toBeUndefined();
    } else {
      expect(r.statusCode).not.toBe(200);
      expect(w.store.getAgentApp('a1')).toBeUndefined();
      expect(w.store.getAppPending('a1')!.error).toMatch(/^Not installed: while this waited, an install of .+ was started on it directly, and it failed: .*the agent stopped answering \(made-up\).* Try again to install this one instead\.$/);
    }
    await w.f.close();
  });

  it('a direct install refused inside its lock, to confirm a second copy on one account, settles the request waiting when it began before it lets the agent go: that request\'s run, held at the lock, never installs it after (HB-1737 review 2)', async () => {
    const waiting = repo();
    // Its mailbox left blank and filled by its default: the values pass the
    // check made before the lock, the config it would run with does not.
    const direct = repo({ ...MANIFEST, app: 'otherapp', name: 'Other App', config: { fields: [{ key: 'mailbox', type: 'email', default: 'demo@example.org' }, { key: 'mode', default: 'shadow' }] } });
    let readsOfWaiting = 0, gateWaiting: Promise<void> | undefined, waitingRead!: () => void;
    const appGit: typeof hostGit = async (args, cwd) => {
      if ([...args, cwd ?? ''].some((x) => String(x).startsWith(waiting))) {
        readsOfWaiting++;
        if (gateWaiting) { const g = gateWaiting; gateWaiting = undefined; waitingRead(); await g; }
      }
      return hostGit(args, cwd);
    };
    const w = await world({ appGit });
    // Another agent runs Other App on that mailbox.
    w.store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Helper', slug: 'helper-a2', state: 'STOPPED', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    w.store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'demo@example.org', services: ['gmail'], secretRef: 's/c1' });
    w.store.attachConnection('a2', 'c1', false);
    w.store.setAgentApp({ agentId: 'a2', app: 'otherapp', source: '/srv/otherapp', ref: 'HEAD', sha: 'b'.repeat(40), manifest: { ...MANIFEST, app: 'otherapp', name: 'Other App' }, installedAt: 'now' });
    // The direct install waits at its first command in the agent.
    let gateDirect: Promise<void> | undefined, directIn!: () => void;
    w.provider.before = async () => {
      if (!gateDirect) return;
      const g = gateDirect; gateDirect = undefined; directIn(); await g;
    };
    w.store.setAppPending('a1', { source: waiting, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    // 1. Its run begins (Try again), and reads its source at the gate.
    let letWaiting!: () => void;
    gateWaiting = new Promise<void>((r) => { letWaiting = r; });
    const inWaiting = new Promise<void>((r) => { waitingRead = r; });
    expect((await w.post('/pending', { requestId: w.store.getAppPending('a1')!.gen })).json()).toMatchObject({ retried: true });
    await inWaiting;
    // 2. The direct install, its mailbox left blank, takes the agent, and waits in it.
    let letDirect!: () => void;
    gateDirect = new Promise<void>((r) => { letDirect = r; });
    const inDirect = new Promise<void>((r) => { directIn = r; });
    const answer = Promise.resolve(w.post('', { source: direct, values: {} }));
    await inDirect;
    // 3. The run reaches the agent's lock, is refused as busy, and waits for it.
    letWaiting();
    await until('the waiting run waits for the agent', () => busyWaiters('a1') === 1);
    const readsBefore = readsOfWaiting;
    // 4. The config check inside the lock asks to confirm a second copy: the run wakes.
    letDirect();
    const r = await answer;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ conflict: ['Helper'] });
    await until('the waiting run woken', () => busyWaiters('a1') === 0);
    await new Promise((done) => setImmediate(done));
    await until('nothing runs on the agent', () => !isBusy('a1') && !w.store.listOperations(['a1'], 10).some((o) => o.status === 'running'));
    // The request says what was asked for meanwhile, for Try again; the woken run read its source no more.
    expect(w.store.getAppPending('a1')!.error).toMatch(/^Not installed: while this waited, an install of .+ was asked for on it directly and waits for you to confirm a second copy on one account\. Try again to install this one instead\.$/);
    expect(readsOfWaiting).toBe(readsBefore);
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    await w.f.close();
  });

  it("a direct install that fails inside its lock while the waiting request's run reads its source marks that request: the run ends at the lock, and never installs it after (HB-1737 review 2)", async () => {
    const waiting = repo();
    const direct = repo({ ...MANIFEST, app: 'otherapp', name: 'Other App' });
    let gateWaiting: Promise<void> | undefined, waitingRead!: () => void;
    const appGit: typeof hostGit = async (args, cwd) => {
      if (gateWaiting && [...args, cwd ?? ''].some((x) => String(x).startsWith(waiting))) {
        const g = gateWaiting; gateWaiting = undefined; waitingRead(); await g;
      }
      return hostGit(args, cwd);
    };
    const w = await world({ appGit });
    w.store.setAppPending('a1', { source: waiting, ref: 'HEAD', values: { mailbox: 'demo@example.org' } });
    // 1. Its run reads its source, held at the gate.
    let letWaiting!: () => void;
    gateWaiting = new Promise<void>((r) => { letWaiting = r; });
    const inWaiting = new Promise<void>((r) => { waitingRead = r; });
    const run = w.routes.services.apps.installed.runPendingApp('a1');
    await inWaiting;
    // 2. A direct install takes the agent and fails at its first command there.
    let failOnce = true;
    w.provider.before = async () => {
      if (!failOnce) return;
      failOnce = false;
      throw new Error('the agent stopped answering (made-up)');
    };
    expect((await w.post('', { source: direct, values: { mailbox: 'demo@example.org' } })).statusCode).not.toBe(200);
    const mark = w.store.getAppPending('a1')!.error;
    expect(mark).toMatch(/^Not installed: while this waited, an install of .+ was started on it directly, and it failed: .*the agent stopped answering \(made-up\).* Try again to install this one instead\.$/);
    // 3. The run goes on: once it holds the agent it finds its request failed, and ends there.
    letWaiting();
    await run;
    expect(w.store.getAgentApp('a1')).toBeUndefined();
    expect(w.store.getAppPending('a1')!.error).toBe(mark);
    expect(w.store.listOperations(['a1'], 10).filter((o) => o.kind === 'app-install')).toHaveLength(1);
    await w.f.close();
  });

  it("a waiting run that read its request before a direct install forgot it is not installed once it holds the agent: it looks again there (HB-1737 review)", async () => {
    const kept = new Map<string, string>();
    let holdRef: string | undefined, secretRead!: () => void, letSecret!: () => void;
    const inSecret = new Promise<void>((r) => { secretRead = r; });
    const secretGate = new Promise<void>((r) => { letSecret = r; });
    const secrets = new MemSecrets({ map: kept, before: ({ op, ref }) => {
      if (op !== 'get' || ref !== holdRef) return;
      holdRef = undefined; secretRead();
      return secretGate;
    } });
    const field = { key: 'app_password', type: 'text', secret: true };
    const waiting = repo({ ...MANIFEST, config: { fields: [...MANIFEST.config.fields, field] } });
    const direct = repo({ ...MANIFEST, app: 'otherapp', name: 'Other App' });
    let gateWaiting: Promise<void> | undefined, waitingRead!: () => void, readsOfWaiting = 0;
    const appGit: typeof hostGit = async (args, cwd) => {
      if ([...args, cwd ?? ''].some((x) => String(x).startsWith(waiting))) {
        readsOfWaiting++;
        if (gateWaiting) { const g = gateWaiting; gateWaiting = undefined; waitingRead(); await g; }
      }
      return hostGit(args, cwd);
    };
    const w = await world({ secrets, appGit });
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.post('/pending', { source: waiting, values: { mailbox: 'demo@example.org', app_password: 'made-up-app-password' } })).statusCode).toBe(200);
    w.store.setAgentState('a1', 'RUNNING');
    holdRef = (w.store.getAppPending('a1')!.values.app_password as { $secretRef: string }).$secretRef;
    // 1. Its run reads its request, and waits reading its secret.
    const run = w.routes.services.apps.installed.runPendingApp('a1');
    await inSecret;
    // 2. A direct install goes in meanwhile: it forgets the request in its record.
    const answer = Promise.resolve(w.post('', { source: direct, values: { mailbox: 'demo@example.org' } }));
    await until('the direct install recorded', () => w.store.getAgentApp('a1')?.app === 'otherapp' && !w.store.getAppPending('a1'));
    // 3. The run goes on with what it read, its source held until the direct install has let the agent go.
    let letWaiting!: () => void;
    gateWaiting = new Promise<void>((r) => { letWaiting = r; });
    const inWaiting = new Promise<void>((r) => { waitingRead = r; });
    letSecret();
    await inWaiting;
    expect((await answer).statusCode).toBe(200);
    letWaiting();
    await run;
    // The direct install's App stays: the run found its request gone once it held the agent.
    expect(w.store.getAgentApp('a1')).toMatchObject({ app: 'otherapp' });
    expect(w.store.listOperations(['a1'], 10).filter((o) => o.kind === 'app-install')).toHaveLength(1);
    expect(kept.size).toBe(0);
    await w.f.close();
  });

  it('a direct install that asks to confirm a second copy on one account never began: the request waiting when it was asked for stays as it was (HB-1737 review)', async () => {
    const w = await world();
    w.store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Helper', slug: 'helper-a2', state: 'RUNNING', runtimeRef: 'mock://a2', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    w.store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'first@example.org', services: ['gmail'], secretRef: 's/c1' });
    for (const agentId of ['a1', 'a2']) w.store.attachConnection(agentId, 'c1', false);
    const dir = repo();
    expect((await w.post('', { source: dir, values: { mailbox: 'first@example.org' } }, 'a2')).statusCode).toBe(200);
    w.store.setAppPending('a1', { source: dir, ref: 'HEAD', values: { mailbox: 'second@example.org' } });
    const asked = await w.post('', { source: dir, values: { mailbox: 'first@example.org' } });
    expect(asked.statusCode).toBe(409);
    expect(asked.json()).toMatchObject({ conflict: ['Helper'] });
    expect(w.store.getAppPending('a1')).toMatchObject({ source: dir });
    expect(w.store.getAppPending('a1')!.error).toBeUndefined();
    await w.f.close();
  });

  it('a mailbox shared with one agent, accepted, is not consent for another agent of the same name on another mailbox (HB-0961)', async () => {
    const w = await world();
    const helper = (id: string) => w.store.insertAgent({ id, ownerId: OWNER, name: 'Helper', slug: `helper-${id}`, state: 'RUNNING', runtimeRef: `mock://${id}`, aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    helper('a2');
    helper('a3');
    w.store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'first@example.org', services: ['gmail'], secretRef: 's/c1' });
    w.store.insertConnection({ id: 'c2', ownerId: OWNER, kind: 'google', email: 'second@example.org', services: ['gmail'], secretRef: 's/c2' });
    for (const [agentId, conn] of [['a1', 'c1'], ['a2', 'c1'], ['a1', 'c2'], ['a3', 'c2']]) w.store.attachConnection(agentId!, conn!, false);
    const dir = repo();
    // One Helper runs the app on the first mailbox, the other on the second.
    expect((await w.post('', { source: dir, values: { mailbox: 'first@example.org' } }, 'a2')).statusCode).toBe(200);
    expect((await w.post('', { source: dir, values: { mailbox: 'second@example.org' } }, 'a3')).statusCode).toBe(200);
    // This agent shares the first mailbox with the first Helper, confirmed.
    expect((await w.post('', { source: dir, values: { mailbox: 'first@example.org' } })).statusCode).toBe(409);
    expect((await w.post('', { source: dir, values: { mailbox: 'first@example.org' }, allowShared: true })).statusCode).toBe(200);
    // Moved to the second mailbox: the other Helper is asked about, not taken as the one accepted.
    const moved = await w.post('/update', { values: { mailbox: 'second@example.org' } });
    expect(moved.statusCode).toBe(409);
    expect(moved.json()).toMatchObject({ conflict: ['Helper'], unchanged: true });
    expect(JSON.parse(w.provider.live('mock://a1').config!)).toMatchObject({ mailbox: 'first@example.org' });
    // Confirmed, it goes in.
    expect((await w.post('/update', { values: { mailbox: 'second@example.org' }, allowShared: true })).statusCode).toBe(200);
    expect(JSON.parse(w.provider.live('mock://a1').config!)).toMatchObject({ mailbox: 'second@example.org' });
    await w.f.close();
  });

  const TWO_TASKS = { ...MANIFEST, tasks: [MANIFEST.tasks[0]!, { name: 'digest', every: '1h', command: ['python3', '-m', 'demo', 'digest'] }] };
  const appTasks = (p: FakeAgent, app = 'demoapp') => p.jobs.filter((j) => j.name.startsWith(`${app}-`)).map((j) => j.name).sort();

  it('replacing an App whose old tasks come off only in part puts them all back, or holds it to put them back (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    // The first comes off, the second will not, once.
    const digest = () => w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.id;
    const stuck = digest();
    let refusals = 0;
    w.provider.failRm = (id) => id === stuck && refusals++ === 0;
    const once = await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(once.statusCode).toBe(400);
    expect(once.json()).toMatchObject({ unchanged: true });
    expect(once.json().error).toMatch(/Could not remove demoapp's scheduled tasks/);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ kind: 'app-install', status: 'failed' });
    // It will not come off at all, so they cannot all go back: held for the owner, with the one way out.
    const always = digest();
    w.provider.failRm = (id) => id === always;
    const held = await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    expect(held.json()).toMatchObject({ unchanged: false, held: true });
    expect(held.json().error).toMatch(/demoapp's tasks could not be put back: demoapp-tick is not on the agent/);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op).toMatchObject({ kind: 'app-install', status: 'held' });
    expect(op.recovery!.actions).toEqual([{ action: 'put-tasks-back', label: 'Put its scheduled tasks back' }]);
    expect((await w.post('', { source: other, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(409);
    w.provider.failRm = () => false;
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    await w.f.close();
  });

  it('a replacement left switched on whose old tasks cannot go back keeps its two choices, and going back puts them back (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    const otherCurrent = () => { try { return readlinkSync(join(w.provider.root('mock://a1'), 'otherapp/current')); } catch { return null; } };
    // The new App's tasks will not go on after its switch, its switch-back fails, and the old App's tasks will not go back on.
    w.provider.failAdd = (name) => name.startsWith('otherapp-') || name.startsWith('demoapp-');
    w.provider.breakScript = (s) => (s.startsWith('rc=0;') && s.includes('otherapp') ? 'exit 1' : s);
    const r = await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    expect(r.json()).toMatchObject({ unchanged: false, held: true });
    expect(r.json().error).toMatch(/use the new release, or go back to the previous one.*demoapp's tasks could not be put back either: .*Going back to the previous one puts them back\./s);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op).toMatchObject({ kind: 'app-install', status: 'held' });
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    expect(otherCurrent()).toMatch(/^releases\//);
    w.provider.failAdd = () => false;
    w.provider.breakScript = (s) => s;
    // Held with only "Put its scheduled tasks back" (as this release's first fix did): never "as it was" while it is switched on.
    w.store.updateOperation(op.id, { recovery: { actions: [{ action: 'put-tasks-back', label: 'Put its scheduled tasks back' }], recommended: 'put-tasks-back' } });
    const tasksOnly = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(tasksOnly.json().operation).toMatchObject({ status: 'held', outcome: expect.stringMatching(/^otherapp [0-9a-f]{12} is switched on in the agent/) });
    expect(w.store.getOperation(op.id)!.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    expect(otherCurrent()).toMatch(/^releases\//);
    expect(appTasks(w.provider)).toEqual([]);
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(otherCurrent()).toBeNull();
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    await w.f.close();
  });

  it('a replacement whose own tasks could not be confirmed off fails as before when the old tasks cannot go back, never "as it was" (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    const named = (id: string) => w.provider.jobs.find((j) => j.id === id)?.name ?? '';
    const exec = w.provider.exec.bind(w.provider);
    // The new App's task goes on but its answer is lost, and it will not come off again; the old App's will not go back on.
    w.provider.exec = async (ref, argv) => {
      if (argv[0] === 'cron' && argv[1] === 'enable' && named(argv[2]!).startsWith('otherapp-')) { await exec(ref, argv); return { code: 1, stdout: '', stderr: 'gateway timed out' }; }
      if (argv[0] === 'cron' && (argv[1] === 'disable' || argv[1] === 'rm') && named(argv[2]!).startsWith('otherapp-')) return { code: 1, stdout: '', stderr: 'gateway timed out' };
      if (argv[0] === 'cron' && argv[1] === 'add' && argv[argv.indexOf('--name') + 1]!.startsWith('demoapp-')) return { code: 1, stdout: '', stderr: 'gateway refused the job' };
      return exec(ref, argv);
    };
    const r = await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    expect(r.json()).toMatchObject({ unchanged: false });
    expect(r.json().held).toBeUndefined();
    expect(r.json().error).toMatch(/demoapp's tasks could not be put back: /);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op).toMatchObject({ kind: 'app-install', status: 'failed' });
    expect(op.recovery).toBeFalsy();
    expect(appTasks(w.provider, 'otherapp')).toEqual(['otherapp-tick']);
    await w.f.close();
  });

  it('"Put its scheduled tasks back" after a reinstall that failed before its switch is not held again over a link a replacement left (HB-1080)', async () => {
    const w = await world();
    const first = repo(TWO_TASKS);
    expect((await w.post('', { source: first, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    expect((await w.post('', { source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // demoapp's link stays on the volume at the commit about to be installed again.
    expect(w.provider.live('mock://a1').current).toMatch(/^releases\//);
    w.provider.testCode = 1;
    w.provider.failAdd = (name) => name.startsWith('otherapp-');
    const r = await w.post('', { source: first, values: { mailbox: 'demo@example.org' } });
    expect(r.json()).toMatchObject({ unchanged: false, held: true });
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['put-tasks-back']);
    w.provider.testCode = 0;
    w.provider.failAdd = () => false;
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider, 'otherapp')).toEqual(['otherapp-tick']);
    expect(w.store.getAgentApp('a1')!.app).toBe('otherapp');
    await w.f.close();
  });

  it('"Put its scheduled tasks back" is not "as it was" while the new App\'s own tasks are still on (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    // Its tests fail and the old App's tasks will not go back on; a task of
    // the new App is left on all the same. (A step after its tasks went on
    // that fails no longer comes here: it is held with the two choices, HB-1192.)
    w.provider.testCode = 1;
    w.provider.failAdd = (name) => name.startsWith('demoapp-');
    await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.status).toBe('held');
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['put-tasks-back']);
    w.provider.jobs.push({ id: 'left-on', name: 'otherapp-tick' });
    expect(appTasks(w.provider, 'otherapp')).toEqual(['otherapp-tick']);
    w.provider.testCode = 0;
    w.provider.failAdd = () => false;
    // Its own tasks cannot be read: nothing changes, and it waits as it was.
    w.provider.failListAfter = w.provider.lists;
    const unread = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: op.recovery!.recommended } });
    expect(unread.statusCode).toBeGreaterThanOrEqual(400);
    expect(unread.body).toMatch(/could not be checked/);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'held', recovery: op.recovery });
    w.provider.failListAfter = Infinity;
    const tasksOnly = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: op.recovery!.recommended } });
    expect(tasksOnly.json().operation).toMatchObject({ status: 'held', outcome: expect.stringMatching(/^otherapp's scheduled tasks are on the agent, so it is not as it was before/) });
    expect(w.store.getOperation(op.id)!.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    expect(appTasks(w.provider)).toEqual([]);
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    await w.f.close();
  });

  it('"Put its scheduled tasks back" with the new release\'s manifest gone after its switch is held with the two choices, and going back settles it (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // Its tasks go on and come off again (one is refused), it is switched back; the old App's will not go back on.
    const other = repo({ ...MANIFEST, app: 'otherapp', tasks: [MANIFEST.tasks[0]!, { name: 'digest', every: '1h', command: ['python3', '-m', 'demo', 'digest'] }] });
    w.provider.failAdd = (name) => name === 'otherapp-digest' || name.startsWith('demoapp-');
    await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['put-tasks-back']);
    w.provider.failAdd = () => false;
    const releases = join(w.provider.root('mock://a1'), 'otherapp/releases');
    for (const d of readdirSync(releases)) rmSync(join(releases, d, 'hatchabot.json'), { force: true });
    const again = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(again.json().operation).toMatchObject({ status: 'held', outcome: expect.stringMatching(/^The hatchabot\.json of otherapp [0-9a-f]{12} cannot be read/) });
    expect(w.store.getOperation(op.id)!.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.getAgentApp('a1')?.app).toBe('demoapp');
    await w.f.close();
  });

  it('"Put its scheduled tasks back" with the new release\'s folder gone for good is not held over it: its kept task record names what is on (HB-1199)', async () => {
    const OTHER = { ...MANIFEST, app: 'otherapp', tasks: [MANIFEST.tasks[0]!, { name: 'digest', every: '1h', command: ['python3', '-m', 'demo', 'digest'] }] };
    const heldForTasksBack = async () => {
      const w = await world();
      expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
      // Its tasks go on and come off again (one is refused), it is switched back; the old App's will not go back on.
      w.provider.failAdd = (name) => name === 'otherapp-digest' || name.startsWith('demoapp-');
      await w.post('', { source: repo(OTHER), values: { mailbox: 'demo@example.org' } });
      const op = w.store.listOperations(['a1'])[0]!;
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['put-tasks-back']);
      w.provider.failAdd = () => false;
      const releases = join(w.provider.root('mock://a1'), 'otherapp/releases');
      for (const d of readdirSync(releases)) rmSync(join(releases, d), { recursive: true, force: true });
      return { w, op };
    };
    // Gone, with none of its tasks on: put back, and settled.
    const { w, op } = await heldForTasksBack();
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.getAgentApp('a1')?.app).toBe('demoapp');
    await w.f.close();
    // Gone, with a task its kept record names still on: held with the two choices, and going back takes it off.
    const on = await heldForTasksBack();
    on.w.provider.jobs.push({ id: 'left-on', name: 'otherapp-tick' });
    writeFileSync(join(on.w.provider.root('mock://a1'), 'otherapp/.tasks-settled.json'), JSON.stringify({ version: 1, jobs: [{ id: 'left-on', name: 'otherapp-tick', manifest: OTHER }] }));
    const again = await on.w.f.inject({ method: 'POST', url: `/v1/operations/${on.op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(again.json().operation).toMatchObject({ status: 'held', outcome: expect.stringMatching(/^otherapp's scheduled tasks are on the agent, so it is not as it was before/) });
    expect(on.w.store.getOperation(on.op.id)!.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    const gone = await on.w.f.inject({ method: 'POST', url: `/v1/operations/${on.op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(gone.json().operation.status).toBe('rolled_back');
    expect(appTasks(on.w.provider, 'otherapp')).toEqual([]);
    expect(appTasks(on.w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    await on.w.f.close();
  });

  it('a task change of the new App left part way, with none of its tasks on, is said as that (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const other = repo({ ...MANIFEST, app: 'otherapp' });
    const named = (id: string) => w.provider.jobs.find((j) => j.id === id)?.name ?? '';
    const exec = w.provider.exec.bind(w.provider);
    let mode: 'unconfirmed' | 'old-refused' | 'ok' = 'unconfirmed';
    w.provider.exec = async (ref, argv) => {
      if (mode === 'unconfirmed' && argv[0] === 'cron' && argv[1] === 'enable' && named(argv[2]!).startsWith('otherapp-')) { await exec(ref, argv); return { code: 1, stdout: '', stderr: 'gateway timed out' }; }
      if (mode === 'unconfirmed' && argv[0] === 'cron' && (argv[1] === 'disable' || argv[1] === 'rm') && named(argv[2]!).startsWith('otherapp-')) return { code: 1, stdout: '', stderr: 'gateway timed out' };
      if (mode === 'old-refused' && argv[0] === 'cron' && argv[1] === 'add' && argv[argv.indexOf('--name') + 1]!.startsWith('demoapp-')) return { code: 1, stdout: '', stderr: 'gateway refused the job' };
      return exec(ref, argv);
    };
    // The first try leaves its task journal; its stray task is taken off by hand.
    await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    expect(existsSync(join(w.provider.root('mock://a1'), 'otherapp/.tasks-transition.json'))).toBe(true);
    w.provider.jobs = w.provider.jobs.filter((j) => !j.name.startsWith('otherapp-'));
    // The second fails its tests, and the old App's tasks will not go back on.
    mode = 'old-refused';
    w.provider.testCode = 1;
    await w.post('', { source: other, values: { mailbox: 'demo@example.org' } });
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['put-tasks-back']);
    mode = 'ok';
    w.provider.testCode = 0;
    const again = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'put-tasks-back' } });
    expect(again.json().operation).toMatchObject({ status: 'held', outcome: expect.stringMatching(/^A change of otherapp's scheduled tasks was left part way, so it is not as it was before/) });
    expect(w.store.getOperation(op.id)!.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    const back = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: hdr, payload: { action: 'go-back' } });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.getAgentApp('a1')?.app).toBe('demoapp');
    await w.f.close();
  });

  it('…and a restart while the old tasks come off puts them all back at the start (HB-1080)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.disabled = true;
    const exec = w.provider.exec.bind(w.provider);
    let crashed = false;
    w.provider.exec = async (ref, argv) => {
      const r = await exec(ref, argv);
      if (!crashed && argv[0] === 'cron' && argv[1] === 'rm') { crashed = true; throw new SimulatedCrash(); }
      return r;
    };
    const cut = await w.post('', { source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' } });
    expect(cut.statusCode).toBeGreaterThanOrEqual(500);
    expect(appTasks(w.provider)).toHaveLength(1);
    w.provider.exec = exec;
    clearBusy('a1');
    newBootForTests();
    await w.routes.resumeOperations();
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ kind: 'app-install', status: 'rolled_back' });
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    // The one the owner had turned off goes back turned off.
    expect(w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.disabled).toBe(true);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    await w.f.close();
  });

  /** Recording the step after the tasks fails, once (the store refusing its write). */
  const recordingFails = () => {
    let armed = true;
    setStepHookForTests((_op, k) => { if (armed && k === 'tasks') { armed = false; throw new Error('database is locked'); } });
  };
  /** The runner drops during the prune of old releases, for `app`'s. */
  const pruneThrows = (p: FakeAgent, app = 'demoapp') => {
    const shell = p.execShell.bind(p);
    p.execShell = async (ref: string, script: string) => {
      if (script.includes('ls -1td') && script.includes(`/${app}'`)) throw new Error('runner gone mid-call');
      return shell(ref, script);
    };
    return () => { p.execShell = shell; };
  };
  const recover = (w: Awaited<ReturnType<typeof world>>, id: string, action: string) =>
    w.f.inject({ method: 'POST', url: `/v1/operations/${id}/recover`, headers: hdr, payload: { action } });

  it('an update whose step after its tasks fails is held with what went on, never "unchanged", and either choice settles it (HB-1192)', async () => {
    const w = await world();
    const dir = repo(TWO_TASKS);
    expect((await w.post('', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    const first = w.store.getAgentApp('a1')!.sha;
    const before = w.provider.live('mock://a1');
    commit(dir, { ...TWO_TASKS, tasks: [MANIFEST.tasks[0]!, { name: 'weekly', every: '7d', command: ['python3', '-m', 'demo', 'weekly'] }], config: { fields: [...MANIFEST.config.fields, { key: 'extra', default: 'on' }] } });
    const second = gitIn(dir, 'rev-parse', 'HEAD').toString().trim();
    for (const choice of ['go-back', 'use-new'] as const) {
      recordingFails();
      const r = await w.post('/update', {});
      expect(r.json()).toMatchObject({ held: true, unchanged: false });
      expect(r.json().error).toMatch(new RegExp(`demoapp ${second.slice(0, 12)} was switched on and its scheduled tasks went on \\(demoapp-tick, demoapp-weekly\\), then recording that its tasks are on failed: database is locked\\. Nothing was switched back, so it waits for your choice on its page`));
      // All of it is the new release's: the code, its config and its tasks.
      const now = w.provider.live('mock://a1');
      expect(now.current).toBe(`releases/${second.slice(0, 12)}`);
      expect(JSON.parse(now.config!)).toMatchObject({ extra: 'on' });
      expect(appTasks(w.provider)).toEqual(['demoapp-tick', 'demoapp-weekly']);
      expect(w.store.getAgentApp('a1')!.sha).toBe(first);
      const op = w.store.listOperations(['a1'])[0]!;
      expect(op).toMatchObject({ kind: 'app-update', status: 'held' });
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
      const done = await recover(w, op.id, choice);
      expect(done.statusCode, done.body).toBe(200);
      if (choice === 'go-back') {
        expect(done.json().operation.status).toBe('rolled_back');
        expect(w.provider.live('mock://a1')).toMatchObject({ current: before.current, config: before.config, staging: false });
        expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
        expect(w.store.getAgentApp('a1')!.sha).toBe(first);
      } else {
        expect(done.json().operation.status).toBe('succeeded');
        expect(w.provider.live('mock://a1')).toMatchObject({ current: `releases/${second.slice(0, 12)}`, staging: false });
        expect(appTasks(w.provider)).toEqual(['demoapp-tick', 'demoapp-weekly']);
        expect(w.store.getAgentApp('a1')!.sha).toBe(second);
      }
    }
    await w.f.close();
  });

  it("a replacement whose step after its tasks fails keeps the old App's tasks off beside them, and going back puts them back (HB-1192)", async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    recordingFails();
    const r = await w.post('', { source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' } });
    expect(r.json()).toMatchObject({ held: true, unchanged: false });
    expect(r.json().error).toMatch(/otherapp [0-9a-f]{12} was switched on and its scheduled tasks went on \(otherapp-tick\), then recording that its tasks are on failed: database is locked\..* demoapp's tasks stay off while otherapp's are on; going back to the previous one puts them back\.$/s);
    // Never both Apps' tasks on one mailbox.
    expect(appTasks(w.provider)).toEqual([]);
    expect(appTasks(w.provider, 'otherapp')).toEqual(['otherapp-tick']);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op).toMatchObject({ kind: 'app-install', status: 'held' });
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    const back = await recover(w, op.id, 'go-back');
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().operation.status).toBe('rolled_back');
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    expect(w.store.getAgentApp('a1')!.app).toBe('demoapp');
    await w.f.close();
  });

  it('a failure that is not one of the App rules says which press did not finish: the install, the update, the roll back', async () => {
    const w = await world();
    const dir = repo(TWO_TASKS);
    recordingFails();
    const ins = await w.post('', { source: dir, values: { mailbox: 'demo@example.org' } });
    expect(ins.statusCode).toBe(502);
    expect(ins.json().error).toMatch(/^The install did not finish: /);
    await w.f.close();
    const v = await world();
    expect((await v.post('', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    commit(dir, { ...TWO_TASKS, tasks: [MANIFEST.tasks[0]!, { name: 'weekly', every: '7d', command: ['python3', '-m', 'demo', 'weekly'] }] });
    recordingFails();
    const upd = await v.post('/update', {});
    expect(upd.statusCode).toBe(502);
    expect(upd.json().error).toMatch(/^The update did not finish: demoapp /);
    await v.f.close();
    const r = await world();
    expect((await r.post('', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    commit(dir, { ...TWO_TASKS, config: { fields: [...MANIFEST.config.fields, { key: 'extra', default: 'on' }] } });
    expect((await r.post('/update', {})).statusCode).toBe(200);
    recordingFails();
    const back = await r.f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: hdr });
    expect(back.statusCode).toBe(502);
    expect(back.json().error).toMatch(/^The roll back did not finish: demoapp /);
    await r.f.close();
  });

  it('a roll back whose step after its tasks fails is held with what went on, never pointed back over them, and either choice settles it (HB-1311)', async () => {
    for (const choice of ['go-back', 'use-new'] as const) {
      const w = await world();
      const dir = repo(TWO_TASKS);
      expect((await w.post('', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
      const first = w.store.getAgentApp('a1')!.sha;
      commit(dir, { ...TWO_TASKS, tasks: [MANIFEST.tasks[0]!, { name: 'weekly', every: '7d', command: ['python3', '-m', 'demo', 'weekly'] }] });
      expect((await w.post('/update', {})).statusCode).toBe(200);
      const second = w.store.getAgentApp('a1')!.sha;
      expect(appTasks(w.provider)).toEqual(['demoapp-tick', 'demoapp-weekly']);
      recordingFails();
      const r = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/app/rollback', headers: hdr });
      expect(r.json()).toMatchObject({ held: true, unchanged: false });
      expect(r.json().error).toMatch(new RegExp(`demoapp ${first.slice(0, 12)} was switched on and its scheduled tasks went on \\(demoapp-tick, demoapp-digest\\), then recording that its tasks are on failed: database is locked\\. Nothing was switched back, so it waits for your choice on its page: use the release it went back to \\(${first.slice(0, 12)}\\), or stay on ${second.slice(0, 12)}\\.$`));
      // The release it went back to, with its tasks: never the newer one's link over them.
      expect(w.provider.live('mock://a1').current).toBe(`releases/${first.slice(0, 12)}`);
      expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
      expect(w.store.getAgentApp('a1')!.sha).toBe(second);
      const op = w.store.listOperations(['a1'])[0]!;
      expect(op).toMatchObject({ kind: 'app-rollback', status: 'held' });
      expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
      const done = await recover(w, op.id, choice);
      expect(done.statusCode, done.body).toBe(200);
      const want = choice === 'use-new' ? first : second;
      expect(w.provider.live('mock://a1').current).toBe(`releases/${want.slice(0, 12)}`);
      expect(appTasks(w.provider)).toEqual(choice === 'use-new' ? ['demoapp-digest', 'demoapp-tick'] : ['demoapp-tick', 'demoapp-weekly']);
      expect(w.store.getAgentApp('a1')!.sha).toBe(want);
      await w.f.close();
    }
  });

  it('a prune of old releases whose call is rejected is logged, and the install that finished stands (HB-1192)', async () => {
    const w = await world();
    const dir = repo(TWO_TASKS);
    expect((await w.post('', { source: dir, values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    commit(dir);
    const second = gitIn(dir, 'rev-parse', 'HEAD').toString().trim();
    const restore = pruneThrows(w.provider);
    const r = await w.post('/update', {});
    restore();
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgentApp('a1')!.sha).toBe(second);
    expect(w.provider.live('mock://a1')).toMatchObject({ current: `releases/${second.slice(0, 12)}`, staging: false });
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ kind: 'app-update', status: 'succeeded' });
    expect(w.store.listEvents(['a1'], 100).filter((e) => e.event === 'app.prune_failed').map((e) => e.detail)).toEqual([{ app: 'demoapp', error: 'runner gone mid-call' }]);
    await w.f.close();
  });

  it('"Use the new release" after a held replacement whose old tasks went back takes them off again, as a replacement does (HB-1193)', async () => {
    const w = await world();
    expect((await w.post('', { source: repo(TWO_TASKS), values: { mailbox: 'demo@example.org' } })).statusCode).toBe(200);
    // The new App's tasks will not go on, and its switch-back fails; the old App's tasks do go back on.
    w.provider.failAdd = (name) => name.startsWith('otherapp-');
    w.provider.breakScript = (s) => (s.startsWith('rc=0;') && s.includes('otherapp') ? 'exit 1' : s);
    const r = await w.post('', { source: repo({ ...MANIFEST, app: 'otherapp' }), values: { mailbox: 'demo@example.org' } });
    expect(r.json()).toMatchObject({ unchanged: false, held: true });
    expect(appTasks(w.provider)).toEqual(['demoapp-digest', 'demoapp-tick']);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.recovery!.actions.map((a) => a.action)).toEqual(['use-new', 'go-back']);
    w.provider.failAdd = () => false;
    w.provider.breakScript = (s) => s;
    // The old tasks will not come off: it still waits, and the new App's are not put on beside them.
    const digest = w.provider.jobs.find((j) => j.name === 'demoapp-digest')!.id;
    w.provider.failRm = (id) => id === digest;
    const stuck = await recover(w, op.id, 'use-new');
    expect(stuck.statusCode).toBeGreaterThanOrEqual(400);
    expect(stuck.body).toMatch(/Could not remove demoapp's scheduled tasks: demoapp-digest remain.*still waiting for your choice/);
    expect(w.store.getOperation(op.id)!.status).toBe('held');
    expect(appTasks(w.provider, 'otherapp')).toEqual([]);
    w.provider.failRm = () => false;
    const used = await recover(w, op.id, 'use-new');
    expect(used.statusCode, used.body).toBe(200);
    expect(used.json().operation).toMatchObject({ status: 'succeeded', outcome: expect.stringMatching(/^otherapp is on [0-9a-f]{12}, and demoapp's scheduled tasks are off\.$/) });
    expect(appTasks(w.provider)).toEqual([]);
    expect(appTasks(w.provider, 'otherapp')).toEqual(['otherapp-tick']);
    expect(w.store.getAgentApp('a1')!.app).toBe('otherapp');
    await w.f.close();
  });

  it('an update to a newer commit whose config is refused unpacks nothing: its code never reaches the agent (HB-1312)', async () => {
    const dir = repo();
    const agent = new FakeAgent();
    const d = { provider: agent, runtimeRef: 'x', facts: FACTS };
    await installRelease(d, await resolveRelease(hostGit, gitOf(dir), 'HEAD'), { mailbox: 'demo@example.org' });
    const releases = join(agent.root('x'), 'demoapp/releases');
    const had = readdirSync(releases).sort();
    const live = agent.live('x');
    // A field made required with no value; then a check of the config that refuses it.
    commit(dir, { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'feed_code', type: 'text', required: true }] } });
    const newer = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    const mark = agent.calls.length;
    await expect(installRelease(d, newer, {})).rejects.toThrow(/Needs a value for: feed_code/);
    await expect(installRelease({ ...d, checkConfig: () => { throw new AppError('Another agent runs Demo App on that mailbox.'); } }, newer, { feed_code: 'made-up' }))
      .rejects.toThrow(/Another agent runs Demo App/);
    expect(agent.calls.slice(mark).filter((c) => c.kind === 'write')).toEqual([]);
    expect(readdirSync(releases).sort()).toEqual(had);
    expect(agent.live('x')).toEqual(live);
    // Given its value and allowed, it goes in.
    expect((await installRelease(d, newer, { feed_code: 'made-up' })).sha).toBe(newer.sha);
    expect(readdirSync(releases)).toContain(newer.sha.slice(0, 12));
  });

  it("a config file that cannot be read is said without its text: a read cut off part way never quotes the settings (HB-1196)", async () => {
    const KEY = 'made-up-feed-code-4410';
    const withKey = { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'feed_code', type: 'text', required: true, secret: true }] } };
    const r = await resolveRelease(hostGit, gitOf(repo(withKey)), 'HEAD');
    const agent = new FakeAgent();
    const d = { provider: agent, runtimeRef: 'x', facts: FACTS };
    await installRelease(d, r, { mailbox: 'demo@example.org', feed_code: KEY });
    const file = `${APPS}/demoapp/data/config.json`;
    // The read prints the file, then fails with nothing on stderr (a timeout part way).
    agent.breakScript = (sc) => (sc.startsWith(`if [ -e '${file}' ]`) ? `cat '${file}'; exit 1` : sc);
    const e = (await installRelease(d, r, {}).catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/^Could not read .*config\.json in the agent \(it ended with code 1, saying nothing\), so its settings were left as they are/);
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain('demo@example.org');
    // Update's check of the settings Hatchabot fills reads it the same way.
    const stale = (await staleFilledFields(d, r.manifest).catch((x: unknown) => x)) as Error;
    expect(stale.message).toMatch(/\(it ended with code 1, saying nothing\)/);
    expect(stale.message).not.toContain(KEY);
    // What it says on stderr is said, with a value given masked.
    agent.breakScript = (sc) => (sc.startsWith(`if [ -e '${file}' ]`) ? `echo "cat: cannot read it while ${KEY} is held" >&2; exit 1` : sc);
    const said = (await installRelease(d, r, { feed_code: KEY }).catch((x: unknown) => x)) as Error;
    expect(said.message).toContain('cat: cannot read it while •••••• is held');
  });

  it('an update that drops a field masks only what was secret: a plain value of a field a known release declared is shown (HB-1198)', async () => {
    const KEY = 'made-up-feed-code-2208';
    const REGION = 'north-ridge-zone';
    const HAND = 'made-up-hand-value-77';
    const first = { ...MANIFEST, config: { fields: [...MANIFEST.config.fields, { key: 'feed_code', type: 'text', required: true, secret: true }, { key: 'region', type: 'text' }] } };
    const dir = repo(first);
    const agent = new FakeAgent();
    const d = { provider: agent, runtimeRef: 'x', facts: FACTS };
    const r1 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    await installRelease(d, r1, { mailbox: 'demo@example.org', feed_code: KEY, region: REGION });
    // A setting no release declares, written in the file by hand.
    const cfg = JSON.parse(readFileSync(agent.configFile('x'), 'utf8'));
    writeFileSync(agent.configFile('x'), JSON.stringify({ ...cfg, handmade: HAND }));
    // The next release drops both fields; its tests print the config.
    commit(dir, MANIFEST);
    const r2 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    agent.testCode = 1;
    agent.testOutput = `config: feed_code=${KEY} region=${REGION} handmade=${HAND}\nFAILED (failures=1)`;
    const failed = (await installRelease(d, r2, {}).catch((x: unknown) => x)) as Error & { test: { output: string } };
    expect(failed.test.output).toContain(`region=${REGION}`);
    expect(failed.test.output).toContain('feed_code=•••••• ');
    expect(failed.test.output).toContain('handmade=••••••');
    expect(failed.message).toContain(`region=${REGION}`);
    // It goes in; a release after it knows the first one from the app record's previous release.
    agent.testCode = 0;
    await installRelease(d, r2, {});
    commit(dir, { ...MANIFEST, name: 'Demo App 3' });
    const r3 = await resolveRelease(hostGit, gitOf(dir), 'HEAD');
    agent.testCode = 1;
    const later = (await installRelease({ ...d, recorded: { app: 'demoapp', sha: r2.sha, manifest: r2.manifest, previousManifest: r1.manifest } }, r3, {}).catch((x: unknown) => x)) as Error & { test: { output: string } };
    expect(later.test.output).toContain(`region=${REGION}`);
    expect(later.test.output).not.toContain(KEY);
    expect(later.test.output).not.toContain(HAND);
    // With no record of the first, the dropped field is declared by no release known: masked, the safe way.
    const unknown = (await installRelease(d, r3, {}).catch((x: unknown) => x)) as Error & { test: { output: string } };
    expect(unknown.test.output).not.toContain(REGION);
    expect(unknown.test.output).not.toContain(KEY);
  });

  it('a secret kept in the config stays masked once a later release stops declaring it (HB-1081)', async () => {
    const KEY = 'made-up-feed-code-7731';
    const fields = MANIFEST.config.fields;
    const dir = repo({ ...MANIFEST, config: { fields: [...fields, { key: 'feed_code', type: 'text', required: true, secret: true }] } });
    const agent = new FakeAgent();
    const install = async (values: Record<string, unknown> = {}) => installRelease({ provider: agent, runtimeRef: 'x', facts: FACTS }, await resolveRelease(hostGit, gitOf(dir), 'HEAD'), values)
      .then(() => undefined, (e: unknown) => e as Error & { test?: { output: string } });
    expect(await install({ mailbox: 'demo@example.org', feed_code: KEY })).toBeUndefined();
    // The next release drops the field; the config keeps its value, and the tests print the config.
    commit(dir, MANIFEST);
    agent.testCode = 1;
    agent.testOutput = `config: {"mailbox": "demo@example.org", "feed_code": "${KEY}"}\nFAILED (failures=1)`;
    const failed = await install();
    expect(failed!.message).toMatch(/tests failed/);
    expect(failed!.test!.output).toContain('"feed_code": "••••••"');
    expect(failed!.test!.output).not.toContain(KEY);
    expect(failed!.message).not.toContain(KEY);
    // Gone in, and then another release after it: the value is still kept, and still masked.
    agent.testCode = 0;
    expect(await install()).toBeUndefined();
    expect(JSON.parse(agent.live('x').config!)).toMatchObject({ feed_code: KEY });
    commit(dir, { ...MANIFEST, name: 'Demo App 2' });
    agent.testCode = 1;
    const later = await install();
    expect(later!.test!.output).not.toContain(KEY);
    expect(later!.message).not.toContain(KEY);
    // A value under a field it still declares, not secret, is shown as it was.
    expect(later!.test!.output).toContain('demo@example.org');
  });
});
