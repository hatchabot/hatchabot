import { describe, expect, it, beforeEach, vi, afterEach, onTestFinished } from 'vitest';
import { mkdtempSync, mkdirSync, statSync, watch, readdirSync, symlinkSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { ChildProcess, execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { gunzipSync } from 'node:zlib';
import { pathEntry, pathFree, fixtureShell, readerOptions, shellWord } from './helpers/scriptEnv.js';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { GATEWAY_PATH_INSPECT } from '../src/providers/gatewayConfigPath.js';
import { CONTROL_UI_INVENTORY_SCRIPT } from '../src/providers/controlUiInventory.js';
import { CommandNotStartedError, isDiskFull, ProviderError, VolumeGoneError, VolumeUntouchedError } from '../src/providers/provider.js';
import { NO_OPS_DOOR, OPS_DOOR_UNOPENED, OpsDoorUnread, opsDoorCandidates } from '../src/ops/opsServer.js';
import { dockerMemoryBytes, LocalDockerProvider, remoteTarget, SEED_STEP_MARK, secretValuesOf, seedFailure, seedStepLabel, sshReachProbe, tcpReachable, THIS_PROCESS } from '../src/providers/localDockerProvider.js';
import { createServer } from 'node:net';
import { firstThen, heldPort, listenOnFreePort } from './helpers/ports.js';
import { GATEWAY_TOKEN } from './support/fixtures.js';
import { seedRunningAgent } from './support/world.js';
import { runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { runOwedRebuildHook, runRebuildHook } from '../src/orchestrator/provisioning/readiness.js';
import { archiveAgent, ArchiveError } from '../src/orchestrator/lifecycle/archive.js';
import { setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { dirs, worlds, world, tempDir } from './helpers/trackedWorlds.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';

// The docker processes the provider starts, as it starts them: the real node:child_process, each execFile kept
// with its answer and each spawn with its arguments, so a test waits for a call to have answered and asserts
// what was started, not what a stub wrote in time (HB-1631).
const procs = vi.hoisted(() => ({ files: [] as Array<{ argv: readonly string[]; timeout: number | undefined; done: Promise<unknown> }>, spawned: [] as Array<readonly string[]> }));
let runnerFixture: { file: string; shell: ReturnType<typeof fixtureShell> };
function dockerOptions(file: unknown, opts: { env?: NodeJS.ProcessEnv }) {
  const shell = file === stub ? localShell : file === runnerFixture?.file ? runnerFixture.shell : undefined;
  if (!shell) return opts;
  if (Object.values(opts.env ?? {}).some(value => /(?:guest|owner)-[a-f0-9]{24}@hatchabot[.]invalid/i.test(value ?? ''))) {
    throw new Error('Fixture identity in Docker environment');
  }
  return { ...opts, env: shell.env, cwd: shell.cwd };
}
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = ((...a: unknown[]) => (real.execFile as (...b: unknown[]) => unknown)(...a)) as unknown as typeof real.execFile;
  Object.assign(execFile, {
    [promisify.custom]: (file: string, argv: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const launch = dockerOptions(file, opts);
      if (file === stub || file === runnerFixture?.file) {
        const shell = file === stub ? localShell : runnerFixture.shell;
        expect(launch).toMatchObject({ cwd: shell.cwd, env: { HOME: shell.cwd, PATH: shell.env.PATH } });
        expect(launch.env).not.toHaveProperty('BASH_ENV');
      }
      const done = (promisify(real.execFile) as (...b: unknown[]) => Promise<unknown>)(file, argv, launch);
      procs.files.push({ argv, timeout: (opts as { timeout?: number })?.timeout, done });
      return done;
    },
  });
  const spawn = ((file: string, argv: string[], opts: { env?: NodeJS.ProcessEnv }) => {
    procs.spawned.push(argv);
    return real.spawn(file, argv, dockerOptions(file, opts));
  }) as typeof real.spawn;
  return { ...real, execFile, spawn };
});

/**
 * The only real provider, and previously untested — mutation testing showed
 * that deleting the seed script's overwrite guards (i.e. destroying every
 * agent's MEMORY.md on rebuild) passed the whole suite silently.
 *
 * No daemon needed: the provider already takes the docker binary path, so a
 * recording stub captures the argv and the generated seed script.
 */
const dir = mkdtempSync(join(tmpdir(), 'acl-docker-'));
const LOG = join(dir, 'argv.log');
const seedInput = join(dir, 'seed.json.gz');

const localShell = fixtureShell(dir, ['bash', 'cat']);
const stub = join(dir, 'docker');
writeFileSync(
  stub,
  `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(LOG)}
if [[ "$*" == 'info --format {{json .}}' ]]; then cat ${shellWord(join(dir, 'cpu-info'))}; fi
if [[ "$*" == 'image inspect --format {{ index .Config.Labels "org.hatchabot.caps-free" }} test-image:latest' ]]; then echo 1; fi
if [[ "$1 $2 $3" == 'container inspect --format' && "$4" == ${shellWord(GATEWAY_PATH_INSPECT)} && "$5" == hatchabot-kitchen-helper-df918a55 ]]; then
  printf '%s\\n' '[{"Destination":"/home/node","Type":"volume","Name":"hatchabot-kitchen-helper-df918a55-vol"}]' '"HOME=/home/node"' end
fi
case "$*" in *seed.sh*) cat > ${JSON.stringify(seedInput)} ;; esac
exit 0
`,
  { mode: 0o755 },
);
chmodSync(stub, 0o755);

const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest' });
const argv = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8') : '');
const seed = (): string => JSON.parse(gunzipSync(readFileSync(seedInput)).toString('utf8')).script;

it('reads the selected image’s build inputs alongside its release label', async () => {
  const docker = join(dir, 'inspect-build-inputs');
  writeFileSync(docker, `#!/bin/sh
case "$4" in *org.hatchabot.build-inputs*) echo 'image-id|nightly|||||v1;openclaw=2026.7.1';; esac
`, { mode: 0o755 });
  const p = new LocalDockerProvider({ docker, image: 'test-image:latest', volumeEvent: () => {} });
  expect(await p.currentImageInfo()).toMatchObject({ openclawVersion: 'nightly', buildInputs: 'v1;openclaw=2026.7.1' });
});

const spec = (over: Record<string, unknown> = {}) => ({
  renderSeedScript,
  agentId: 'df918a55-88cd-4d00-a17c-b8415a26ceb6',
  slug: 'kitchen-helper',
  workspace: {
    files: { 'SOUL.md': '# soul', 'AGENTS.md': '# agents', 'MEMORY.md': '# memory' },
    configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' as const },
  },
  env: {},
  ...over,
});

beforeEach(() => {
  writeFileSync(LOG, '');
  writeFileSync(seedInput, '');
});

describe('seed script — the guards that protect an agent’s memory', () => {
  it('checks the renewal destination around seed dispatch before removing the predecessor', async () => {
    const sent: boolean[] = [];
    const checkSeedDaemon = async () => {
      const dispatched = readFileSync(seedInput).length > 0;
      sent.push(dispatched);
      if (dispatched) throw new Error('fixture daemon changed');
    };
    await expect(provider.provision({ ...spec(), checkSeedDaemon })).rejects.toThrow('fixture daemon changed');
    expect(sent).toEqual([false, true]);
    expect(argv()).not.toMatch(/^rm -f hatchabot-/m);
    expect(argv()).not.toMatch(/^create --name/m);
  });

  it.each(['local', 'SSH', 'rootless'])('has no host seed at the instant Docker is interrupted on %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'hb-seed-interrupt-'));
    const staging = join(root, 'staging');
    mkdirSync(staging);
    const seen = join(root, 'seen');
    const changes: Array<string | null> = [];
    const watcher = watch(staging, (_event, name) => changes.push(name));
    const docker = join(root, 'docker');
    writeFileSync(docker, `#!/bin/sh
case "$*" in
  *seed.sh*) /bin/ls -A "\${0%/*}/staging" > "\${0%/*}/seen"; kill -TERM $$ ;;
esac
exit 0
`, { mode: 0o700 });
    vi.stubEnv('TMPDIR', staging);
    vi.stubEnv('HATCHABOT_DOCKER_ROOTLESS', mode === 'rootless' ? '1' : '0');
    try {
      const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'test-image:latest',
        host: mode === 'SSH' ? 'ssh://garden.invalid' : undefined, reachProbe: async () => true });
      expect(await p.rootless()).toBe(mode === 'rootless');
      const ownerIdentity = 'owner-' + 'a'.repeat(24) + '@hatchabot.invalid';
      await expect(p.provision(spec({
        workspace: { files: { 'SOUL.md': 'garden' }, configPatch: { agentId: 'garden', authMode: 'api-key',
          gatewayToken: 'made-up-garden', console: { ownerIdentity, guestIdentities: [], trustedProxies: [] } } },
      }) as any)).rejects.toThrow();
      expect(readFileSync(seen, 'utf8')).toBe('');
      expect(readdirSync(staging)).toEqual([]);
      // A create followed by unlink before dispatch is still reported. Wait for an event
      // made after dispatch so the observer has delivered the earlier events as well.
      writeFileSync(join(staging, 'observer-finished'), '');
      await until('the staging observer to catch up', () => changes.includes('observer-finished'));
      expect(changes.filter(name => name !== 'observer-finished')).toEqual([]);
    } finally { watcher.close(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
  });

  it('never copies a workspace file unconditionally', async () => {
    await provider.provision(spec() as any);
    const script = seed();
    expect(script).toBeTruthy();
    for (const name of ['SOUL.md', 'AGENTS.md', 'MEMORY.md']) {
      const line = script.split('\n').find((l) => l.includes(`/${name}'`) && l.includes('cp '));
      expect(line, `${name} must be guarded`).toBeTruthy();
      // `[ -f dest ] || cp …` — without this a rebuild lobotomizes the agent
      expect(line).toMatch(/\[ -f .* \] \|\| cp /);
    }
  });

  it('only scaffolds the agent when the workspace does not exist', async () => {
    await provider.provision(spec() as any);
    expect(seed()).toMatch(/if \[ ! -d .* \]; then openclaw 'agents' 'add'/);
  });

  it('creates directories for nested seed files (skills/…), still overwrite-safe', async () => {
    await provider.provision(
      spec({
        workspace: {
          files: { 'SOUL.md': '# soul', 'skills/gog/SKILL.md': '# gog' },
          configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' },
        },
      }) as any,
    );
    const script = seed();
    expect(script).toMatch(/mkdir -p '[^']*\/skills\/gog'/);
    const line = script.split('\n').find((l) => l.includes("skills/gog/SKILL.md'") && l.includes('cp '));
    expect(line).toMatch(/\[ -f .* \] \|\| cp /); // the guard still protects edits
  });

  it('produces a syntactically valid script even with hostile values', async () => {
    await provider.provision(
      spec({
        workspace: {
          files: { 'SOUL.md': "it's got quotes" },
          configPatch: {
            agentId: 'kitchen-helper',
            authMode: 'api-key',
            telegram: {
              accountId: 'bot',
              botToken: "123:AA'; touch /tmp/pwned; '",
              dmPolicy: 'pairing',
            },
          },
        },
      }) as any,
    );
    const path = join(dir, 'check.sh');
    writeFileSync(path, seed());
    // bash -n catches any quoting break wholesale
    execFileSync('bash', ['-n', path], fixtureShell(tempDir('hb-seed-syntax-'), ['bash']));
    // The payload may appear — but only INERT, single-quote escaped, so it
    // can never break out of its argument and execute.
    expect(seed()).toContain(`'\\''`);
    expect(seed()).not.toMatch(/^\s*touch \/tmp\/pwned/m);
  });

  // 2026-09-30: argv is world-readable through /proc; the tokens went on
  // `openclaw config set --batch-json …`. Now only builtins carry them.
  it('secrets appear only inside printf (a builtin), never on an openclaw command line', async () => {
    const bot = ['made', 'up', 'bot', 'value'].join('-'), gw = ['made', 'up', 'gw', 'value'].join('-');
    await provider.provision(spec({
      workspace: {
        files: { 'SOUL.md': '# soul' },
        configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', gatewayToken: gw, telegram: { accountId: 'bot', botToken: bot, dmPolicy: 'pairing' } },
      },
    }) as any);
    const lines = seed().split('\n').filter((l) => l.includes(bot) || l.includes(gw));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const publicCommands = l.replace(/builtin printf %s '[^']*' >&3/, '');
      expect(publicCommands).not.toContain(bot);
      expect(publicCommands).not.toContain(gw);
      expect(publicCommands).toContain('/usr/local/bin/openclaw config set --batch-file');
    }
  });
});

// OpenClaw 2026.9's `agents add` scaffolds SOUL.md/AGENTS.md/USER.md, and the
// copy-if-absent kept those over a template's, a clone's and the manager's
// own (2026-09-30). Run the workspace part of the real script, in a sandbox.
describe('seed script — a first build replaces the scaffold with the files it was given', () => {
  const files = { 'SOUL.md': '# ours', 'USER.md': '# them', 'MEMORY.md': '# memory', 'memory/2026-09-29.md': 'notes' };
  const run = (script: string, root: string) => {
    // Only the lines that decide and copy: the fresh test, `agents add`, the workspace step.
    const keep = script.split('\n').filter((l) => /__hb_fresh|'agents' 'add'|^mkdir -p '\/home\/node\/\.openclaw\/agents|cp '\/seed\/|\.hatchabot-first-build/.test(l));
    const body = keep.join('\n').replaceAll('/home/node', `${root}/home`).replaceAll('/seed/', `${root}/seed/`);
    // `openclaw agents add` stands in for the real scaffold; nothing else runs.
    const openclaw = `openclaw() { d="$6"; mkdir -p "$d"; for f in SOUL.md AGENTS.md USER.md; do echo "# scaffold" > "$d/$f"; done; }`;
    const bin = join(root, 'bin');
    execFileSync('mkdir', ['-p', bin]);
    for (const b of ['bash', 'mkdir', 'cp', 'rm']) execFileSync('ln', ['-sf', execFileSync('bash', ['-c', `command -v ${b}`], { encoding: 'utf8' }).trim(), join(bin, b)]);
    const r = spawnSync(join(bin, 'bash'), ['-c', `set -euo pipefail\n${openclaw}\n${body}`], { encoding: 'utf8', env: { PATH: pathEntry(bin), HOME: join(root, 'home') } });
    expect(r.status, r.stderr).toBe(0);
  };
  const ws = (root: string, name: string) => readFileSync(join(root, 'home/.openclaw/agents/kitchen-helper/agent', name), 'utf8');

  it('first build: ours over the scaffold; later builds: the agent’s edits stay', async () => {
    await provider.provision(spec({ workspace: { files, replaceScaffold: Object.keys(files), configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' } } }) as any);
    const script = seed();
    const root = mkdtempSync(join(tmpdir(), 'acl-scaffold-'));
    for (const [n, t] of Object.entries(files)) { execFileSync('mkdir', ['-p', dirname(join(root, 'seed/workspace', n))]); writeFileSync(join(root, 'seed/workspace', n), t); }
    run(script, root);
    expect(ws(root, 'SOUL.md')).toBe('# ours');
    expect(ws(root, 'USER.md')).toBe('# them');
    expect(ws(root, 'AGENTS.md')).toBe('# scaffold\n'); // not given: OpenClaw's stays
    expect(ws(root, 'memory/2026-09-29.md')).toBe('notes');
    expect(existsSync(join(root, 'home/.openclaw/.hatchabot-first-build-kitchen-helper'))).toBe(false);
    // The agent edits its files; a rebuild must not undo that.
    writeFileSync(join(root, 'home/.openclaw/agents/kitchen-helper/agent/SOUL.md'), '# edited');
    run(script, root);
    expect(ws(root, 'SOUL.md')).toBe('# edited');
  });

  it('a first build that stopped before its files were in still counts as first', async () => {
    await provider.provision(spec({ workspace: { files, replaceScaffold: ['SOUL.md'], configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' } } }) as any);
    const root = mkdtempSync(join(tmpdir(), 'acl-scaffold-'));
    for (const [n, t] of Object.entries(files)) { execFileSync('mkdir', ['-p', dirname(join(root, 'seed/workspace', n))]); writeFileSync(join(root, 'seed/workspace', n), t); }
    const agentDir = join(root, 'home/.openclaw/agents/kitchen-helper/agent');
    execFileSync('mkdir', ['-p', agentDir]);
    writeFileSync(join(agentDir, 'SOUL.md'), '# scaffold\n');
    writeFileSync(join(root, 'home/.openclaw/.hatchabot-first-build-kitchen-helper'), '');
    run(seed(), root);
    expect(ws(root, 'SOUL.md')).toBe('# ours');
  });

  it('without replaceScaffold the script is as before: every copy guarded', async () => {
    await provider.provision(spec() as any);
    expect(seed()).not.toContain('__hb_fresh');
  });
});

describe('a failed seed names the step it died in (To Do Agent, 2026-09-25)', () => {
  it('the script marks each step, and the ERR trap writes the current one to stderr', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', openclawVersion: '2026.9.6', pluginInstall: 'npm' } } }) as any);
    const script = seed();
    expect(script).toContain(`trap 'echo "${SEED_STEP_MARK}$__hb_step" >&2' ERR`);
    expect(script).toContain("__hb_step='openclaw plugins enable duckduckgo'");
    expect(script).toContain('npm_config_fetch_retry_mintimeout=1000'); // below the 5 s ceiling, or npm refuses the pair
    // Run it for real with an `openclaw` that fails on that step: the trap line names it.
    const d = mkdtempSync(join(tmpdir(), 'acl-seedrun-'));
    writeFileSync(join(d, 'openclaw'), '#!/usr/bin/env bash\nif [ "$1 $2 $3" = "plugins enable duckduckgo" ]; then echo "Plugin not found" ; exit 1; fi\nexit 0\n', { mode: 0o755 });
    const shell = fixtureShell(d, ['bash']);
    shell.env.PATH = './bin';
    symlinkSync(join(d, 'openclaw'), join(d, 'bin/openclaw'));
    const lines = script.split('\n');
    const label = lines.indexOf("__hb_step='openclaw plugins enable duckduckgo'");
    expect(label).toBeGreaterThan(0);
    const path = join(d, 'seed.sh');
    // Exercise the emitted trap and failing step only. No setup or cache commands run on the host.
    writeFileSync(path, ['set -euo pipefail', lines.find(l => l.startsWith('trap ')),
      'hb_already() { return 1; }', lines[label], lines[label + 1]].join('\n'));
    const r = spawnSync('/bin/bash', ['seed.sh'], { ...shell, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain(`${SEED_STEP_MARK}openclaw plugins enable duckduckgo`);
    expect(seedFailure(r)).toMatch(/^seed failed at "openclaw plugins enable duckduckgo": /);
  });
  it('nothing secret survives into the failure text: every token-like value of the spec is replaced (2026-09-25)', () => {
    const spec = { workspace: { files: {}, configPatch: { agentId: 'k', authMode: 'oauth-claude-cli', setupToken: 'sk-ant-oat01-SECRETSETUP', gatewayToken: GATEWAY_TOKEN, telegram: { accountId: 'b', botToken: '123456:ABC-SECRET-TOKEN', allowFrom: ['1'] }, discord: { token: 'MTIz.SECRET.discord-token', applicationId: '1' }, model: 'm' } }, env: { BRAVE_API_KEY: 'brave-secret-key', HATCHABOT_MEMORY_CAP: '3g' } } as never;
    const values = secretValuesOf(spec);
    expect(values).toEqual(expect.arrayContaining(['sk-ant-oat01-SECRETSETUP', GATEWAY_TOKEN, '123456:ABC-SECRET-TOKEN', 'MTIz.SECRET.discord-token', 'brave-secret-key']));
    expect(values).not.toContain('3g'); expect(values).not.toContain('m'); expect(values).not.toContain('b');
    const out = seedFailure({ stderr: 'config set refused value "123456:ABC-SECRET-TOKEN" at channels.telegram.accounts.b.botToken\n', stdout: 'token MTIz.SECRET.discord-token rejected' }, values);
    expect(out).not.toContain('SECRET');
    expect(out).toContain('refused value "<redacted>"');
    expect(out).toContain('token <redacted> rejected');
  });
  it('masks a six-character token in a failed seed', async () => {
    const docker = join(dir, 'short-token');
    writeFileSync(docker, '#!/bin/sh\ncase "$*" in *seed.sh*) echo "refused acorns" >&2; exit 1 ;; esac\n', { mode: 0o700 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture' });
    const { store, secrets, channel, provider: machine, owner } = await world();
    await secrets.put('ai/garden', 'acorns');
    store.insertAIProfile({ id: 'garden-plan', ownerId: owner, name: 'Garden', vendor: 'anthropic',
      kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/garden', createdAt: 'now' });
    store.insertAgent({ id: 'garden', ownerId: owner, name: 'Garden', slug: 'garden', state: 'PROVISIONING',
      aiProfileId: 'garden-plan', hostId: 'h1', webOnly: true, sharedMemory: false, persona: '', createdAt: 'now', updatedAt: 'now' });
    vi.spyOn(machine, 'provision').mockImplementation(input => p.provision({ ...input, renderSeedScript }));
    const log = vi.fn();
    await runProvisionSteps({ store, secrets, channel, provider: machine, log, opsDoor: NO_OPS_DOOR,
      operations: quietOperations(store) }, 'garden');
    expect(log).toHaveBeenCalledWith('provision.failed', expect.objectContaining({ error: expect.stringContaining('seed failed: refused <redacted>') }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('acorns');
  });

  it('masks a seed credential overlapping a console identity from the previous build', () => {
    const localPart = 'owner-' + 'a'.repeat(24);
    const secret = '@hatchabot.invalid/garden';
    expect(seedFailure({ stderr: 'refused ' + localPart + secret, stdout: '' }, [secret]))
      .toBe('seed failed: refused <redacted>');
  });
  it('the error leads with the step and keeps stdout, where OpenClaw puts many of its errors', async () => {
    expect(seedFailure({ stderr: `[skills] noise\n${SEED_STEP_MARK}shell: V=$(node -p ...)\n`, stdout: 'Updated 24 config paths.\nnpm error something\n' }))
      .toBe('seed failed at "shell: V=$(node -p ...)": [skills] noise\n--- stdout ---\nUpdated 24 config paths.\nnpm error something');
    expect(seedFailure({ stderr: '', stdout: '' })).toBe('seed failed: (no output)');
    expect(seedFailure({ stderr: 'boom\n', stdout: '' })).toBe('seed failed: boom');
    // No secret reaches a label: the stdin-fed and batch forms are the redacted log form.
    expect(seedStepLabel('<redacted> | openclaw models auth paste-token')).toBe('<redacted> | openclaw models auth paste-token');
    expect(seedStepLabel('sh: ' + 'x'.repeat(200))).toHaveLength(96);
    // The provider surfaces it: a docker whose seed run fails with a marked stderr.
    const dd = mkdtempSync(join(tmpdir(), 'acl-seedfail-'));
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\ncase "$*" in *seed.sh*) echo "Updated 3 config paths."; echo "${SEED_STEP_MARK}workspace" >&2; exit 1;; esac\nexit 0\n`, { mode: 0o755 });
    await expect(new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' }).provision(spec() as any))
      .rejects.toThrow('seed failed at "workspace": Updated 3 config paths.'); // stdout alone needs no divider
  });
});


describe('HB-1603: optional setup failures are visible and chat routes are required', () => {
  // Run only the selected generated steps, with every persistent path rebased
  // into the fixture and only the required executables on PATH.
  function stepSandbox(script: string, matches: (line: string) => boolean) {
    const root = mkdtempSync(join(tmpdir(), 'hb-optional-seed-'));
    const shell = fixtureShell(root, ['bash', 'node', 'cat', 'touch', 'tail', 'ls', 'grep']);
    mkdirSync(join(root, '.openclaw'));
    const lines = script.split('\n');
    const picked: string[] = [lines.find((l) => l.startsWith('hb_already()'))!];
    for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith('__hb_step=') && matches(lines[i]!)) {
      picked.push(lines[i]!, lines[i + 1]!);
      if (lines[i + 2]?.includes('The chat-app route was not saved')) picked.push(lines[i + 2]!);
    }
    const body = picked.join('\n').replaceAll('/home/node', root).replaceAll('/opt/hatchabot', join(root, 'opt'));
    return {
      root,
      run: (stub: string) => spawnSync('bash', ['-c', `set -euo pipefail\nopenclaw() { ${stub}; }\n${body}\necho continued`], { encoding: 'utf8', ...shell }),
    };
  }

  it('warns for both failed doctor passes, retries them, and marks only success', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', openclawVersion: '2026.9.8' } } }) as any);
    const box = stepSandbox(seed(), (s) => s.includes('openclaw doctor'));
    try {
      const failed = box.run('return 4');
      expect(failed.status, failed.stderr).toBe(0);
      expect(failed.stdout).toContain('continued');
      expect(failed.stderr.match(/__hb_seed_optional_failed__/g)).toHaveLength(2);
      expect(existsSync(join(box.root, '.openclaw/.hb-doctor'))).toBe(false);
      const fixed = box.run('echo called; return 0');
      expect(fixed.status, fixed.stderr).toBe(0);
      expect(fixed.stdout.match(/called/g)).toHaveLength(2);
      expect(readFileSync(join(box.root, '.openclaw/.hb-doctor'), 'utf8')).toBe('2026.9.8');
      expect(box.run('echo called; return 1').stdout).not.toContain('called');
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('enables the reset checkpoint on an existing volume and skips the configured hook on rebuild', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', openclawVersion: '2026.9.8' } } }) as any);
    const box = stepSandbox(seed(), s => s.includes('hooks.internal.entries.session-memory'));
    try {
      const file = join(box.root, '.openclaw/openclaw.json');
      mkdirSync(join(box.root, '.openclaw/agents/kitchen-helper/agent'), { recursive: true });
      writeFileSync(file, '{}');
      const writes = join(box.root, 'writes');
      const stub = `echo "$*" >> "$HOME/writes"
        node -e 'const fs=require("fs"), file=process.env.HOME+"/.openclaw/openclaw.json", c=JSON.parse(fs.readFileSync(file));
        const path=process.argv[1].split("."), key=path.pop();
        path.reduce((obj, part) => obj[part] ??= {}, c)[key]=JSON.parse(process.argv[2]);
        fs.writeFileSync(file, JSON.stringify(c));' "$3" "$4"`;
      for (let run = 0; run < 2; run++) {
        const result = box.run(stub);
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(writes, 'utf8').trim().split('\n')).toEqual([
          'config set hooks.internal.entries.session-memory {"enabled":true}',
        ]);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
          hooks: { internal: { entries: { 'session-memory': { enabled: true } } } },
        });
      }
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('silently skips the checkpoint write for unreadable hooks and for owner settings', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', openclawVersion: '2026.9.8' } } }) as any);
    const box = stepSandbox(seed(), s => s.includes('hooks.internal.entries.session-memory'));
    try {
      const dir = join(box.root, '.openclaw');
      for (const config of [undefined, '{hooks: {},}',
        ...[{ enabled: false }, { enabled: true }, { enabled: true, messages: 40 }, { messages: 7 }, {}]
          .map(entry => JSON.stringify({ hooks: { internal: { entries: { 'session-memory': entry } } } })),
        '{"hooks":{"internal":{"enabled":true}}}', '{"hooks":{"internal":{"enabled":false}}}']) {
        if (config !== undefined) writeFileSync(join(dir, 'openclaw.json'), config);
        const result = box.run('echo unexpected >&2; return 1');
        expect(result.status, config).toBe(0);
        expect(result.stderr, config).toBe('');
        expect(result.stdout, config).toBe('continued\n');
      }
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('reports the resolved included hook policy without changing either file', async () => {
    const workspace = { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' as const, openclawVersion: '2026.9.8' } };
    await provider.provision(spec({ workspace }) as any);
    const box = stepSandbox(seed(), s => s.includes('hb_checkpoint_policy') || s.includes('hooks.internal.entries.session-memory'));
    try {
      const config = join(box.root, '.openclaw/openclaw.json'), include = join(box.root, '.openclaw/hooks.json');
      const labels = renderSeedScript(workspace, '/seed').optionalWarnings;
      for (const raw of ['{"hooks":{"$include":"hooks.json"}}', "{hooks: {$include: 'hooks.json'},}"]) {
        writeFileSync(config, raw);
        for (const [hooks, warning] of [
          [{ internal: { enabled: false } }, 'internal hooks are disabled'],
          [{ internal: { enabled: true, entries: {} } }, 'keep discovery open'],
          [{ internal: { entries: { other: {} } } }, 'alongside the existing entries'],
          [null, 'could not read the hook policy'],
          [{ internal: { entries: { 'session-memory': { enabled: false } } } }, ''],
        ] as const) {
          const data = JSON.stringify(hooks);
          writeFileSync(include, data);
          const r = box.run(`[ "$*" = "config get hooks --json" ] || { echo write >> "$HOME/writes"; return 1; }
            ${hooks === null ? 'return 1' : 'cat "$HOME/.openclaw/hooks.json"'}`);
          expect(r.status, r.stderr).toBe(0);
          const warnings = [...r.stderr.matchAll(/__hb_seed_optional_failed__: (\d+)/g)].map(m => labels[Number(m[1])]);
          expect(warnings).toEqual(warning ? [expect.stringContaining(warning)] : []);
          expect(existsSync(join(box.root, 'writes'))).toBe(false);
          expect(readFileSync(config, 'utf8')).toBe(raw); expect(readFileSync(include, 'utf8')).toBe(data);
        }
      }
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it.each(['telegram', 'slack', 'discord'])('%s cannot finish setup with a missing chat route, even if bind exits zero', async (kind) => {
    const patch: any = { agentId: 'kitchen-helper', authMode: 'api-key', channelPlugins: ['slack', 'discord'] };
    if (kind === 'telegram') patch.telegram = { accountId: 'fixturebot', botToken: 'fixture-secret', dmPolicy: 'pairing' };
    if (kind === 'slack') patch.slack = { botToken: 'fixture-secret', appToken: 'fixture-app', rooms: { mode: 'off' }, allowFrom: [] };
    if (kind === 'discord') patch.discord = { token: 'fixture-secret', applicationId: 'fixture-app', rooms: { mode: 'off' }, allowFrom: [] };
    await provider.provision(spec({ workspace: { files: {}, configPatch: patch } }) as any);
    const box = stepSandbox(seed(), (s) => s.includes('openclaw agents bind') && s.includes(`${kind}:`));
    try {
      const refused = box.run('return 0');
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('The chat-app route was not saved');
      expect(refused.stdout).not.toContain('continued');
      // A route already present is verified, with no unnecessary CLI invocation.
      const accountId = kind === 'telegram' ? 'fixturebot' : 'hatchabot';
      writeFileSync(join(box.root, '.openclaw/openclaw.json'), JSON.stringify({ bindings: [{ agentId: 'kitchen-helper', match: { channel: kind, accountId } }] }));
      const ready = box.run('echo called; return 1');
      expect(ready.status, ready.stderr).toBe(0);
      expect(ready.stdout).not.toContain('called');
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('reports a failed plugin install through its output pipeline and an unreadable baked package', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', channelPlugins: ['discord'], pluginInstall: 'npm', discord: { token: 'fixture-secret', applicationId: 'fixture-app', rooms: { mode: 'off' }, allowFrom: [] } } } }) as any);
    const box = stepSandbox(seed(), (s) => s.includes('/plugins/discord/'));
    try {
      const missing = box.run('echo called; return 0');
      expect(missing.status).toBe(0);
      expect(missing.stderr).toContain('__hb_seed_optional_failed__');
      expect(missing.stdout).not.toContain('called');
      const pkg = join(box.root, 'opt/plugins/discord/node_modules/@openclaw/discord');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '2026.9.8' }));
      const failed = box.run('echo refused; return 6');
      expect(failed.status).toBe(0);
      expect(failed.stderr).toContain('__hb_seed_optional_failed__');
      expect(failed.stdout).toContain('continued');
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it('warns when old-token logout fails and does not stamp the failure as completed', async () => {
    await provider.provision(spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key' } } }) as any);
    const box = stepSandbox(seed(), (s) => s.includes('.hb-no-token'));
    try {
      const failed = box.run('echo called; return 3');
      expect(failed.status).toBe(0);
      expect(failed.stderr).toContain('__hb_seed_optional_failed__');
      expect(existsSync(join(box.root, '.openclaw/.hb-no-token'))).toBe(false);
      const fixed = box.run('return 0');
      expect(fixed.status).toBe(0);
      expect(fixed.stderr).not.toContain('__hb_seed_optional_failed__');
      expect(existsSync(join(box.root, '.openclaw/.hb-no-token'))).toBe(true);
    } finally { rmSync(box.root, { recursive: true, force: true }); }
  });

  it.each(['stdout', 'stderr'])('reports a fixed step name on %s overflow and keeps late warnings', async pipe => {
    const input = spec({ workspace: { files: {}, configPatch: { agentId: 'kitchen-helper', authMode: 'api-key', openclawVersion: '2026.9.8', displayName: 'private fixture value' } } });
    await provider.provision(input as any);
    const identity = seed().split('\n').find((l) => l.includes("'set-identity'"))!;
    const mark = identity.match(/__hb_seed_optional_failed__: \d+/)![0];
    const otherLine = seed().split('\n').find(l => l.includes("'doctor'") && l.includes('__hb_seed_optional_failed__:'))!;
    const afterFlood = otherLine.match(/__hb_seed_optional_failed__: \d+/)![0];
    expect(afterFlood).not.toBe(mark);
    const root = mkdtempSync(join(tmpdir(), 'hb-seed-warning-'));
    try {
      const docker = join(root, 'docker');
      for (const code of [0, 1]) {
        writeFileSync(docker, `#!/bin/sh\ncase "$*" in *seed.sh*)
          cat >/dev/null
          echo '${mark}' >&2
          head -c 9000000 /dev/zero ${pipe === 'stderr' ? '>&2' : ''}
          echo >&2
          echo '${SEED_STEP_MARK}workspace' >&2
          echo '${SEED_STEP_MARK}unrecognized label' >&2
          echo >&2
          echo '${afterFlood}' >&2
          echo '__hb_seed_optional_failed__: 999999' >&2
          exit ${code} ;; esac\nexit 0\n`, { mode: 0o755 });
        const warning = vi.fn();
        const result = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'test-image:latest' }).provision({ ...input, onSetupWarning: warning } as any);
        if (code) await expect(result).rejects.toThrow(/seed failed at "workspace":[\s\S]*output omitted: seed output exceeded its capture limit/);
        else await result;
        expect(warning.mock.calls).toEqual([['openclaw agents set-identity'], [expect.stringContaining('doctor')]]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('container and volume shape', () => {
  it('publishes the gateway port on loopback only', async () => {
    await provider.provision(spec({ ports: [{ host: 19100, container: 18789 }] }) as any);
    expect(argv()).toContain('127.0.0.1:19100:18789');
    expect(argv()).not.toMatch(/-p 19100:18789/);
  });

  it('puts agents on the isolated agents network (no agent-to-agent traffic)', async () => {
    await provider.provision(spec() as any);
    const create = argv().split('\n').find((l) => l.startsWith('create '));
    expect(create).toContain('--network hatchabot-agents');
  });

  it('creates that network with inter-container traffic off when it is missing', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-net-'));
    const log = join(d, 'argv.log');
    const st = join(d, 'docker');
    // `network inspect` fails until `network create` has run.
    writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1 $2" = "network inspect" ] && [ ! -f ${JSON.stringify(join(d, 'made'))} ]; then exit 1; fi
if [ "$1 $2" = "network create" ]; then touch ${JSON.stringify(join(d, 'made'))}; fi
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    await p.provision(spec() as any);
    await p.provision(spec() as any);
    const lines = readFileSync(log, 'utf8').split('\n');
    const creates = lines.filter((l) => l.startsWith('network create'));
    expect(creates).toHaveLength(1); // once per provider, not per agent
    expect(creates[0]).toContain('com.docker.network.bridge.enable_icc=false');
  });

  it('a network pruned since it was made is made again when a create finds it gone, and is not looked for on every create (HB-1029)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-net-gone-'));
    const log = join(d, 'argv.log');
    const made = join(d, 'made');
    const st = join(d, 'docker');
    // A create or an inspect of the network fails, as Docker words it, while it is not there.
    writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1 $2" = "network inspect" ] && [ "$3" = hatchabot-agents ] && [ ! -f ${JSON.stringify(made)} ]; then echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; fi
if [ "$1 $2" = "network inspect" ] && [ "$3" = hatchabot-agents ]; then echo '172.30.0.1 '; exit 0; fi
if [ "$1 $2" = "network create" ]; then touch ${JSON.stringify(made)}; fi
if [ "$1" = create ] && [ ! -f ${JSON.stringify(made)} ] && echo "$*" | grep -q -- '--network hatchabot-agents'; then echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; fi
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const lines = () => readFileSync(log, 'utf8').split('\n');
    const count = (prefix: string) => lines().filter((l) => l.startsWith(prefix)).length;
    await p.provision(spec() as any);
    expect(count('network create')).toBe(1);
    // Every agent on it deleted, and `docker network prune` took it.
    rmSync(made);
    const inspects = count('network inspect hatchabot-agents');
    await p.provision(spec() as any);
    expect(count('network create')).toBe(2);
    expect(lines().filter((l) => l.startsWith('create ')).length).toBe(3); // the one refused, then again
    // Made again, known made: the next create asks nothing first.
    const after = count('network inspect hatchabot-agents');
    expect(after - inspects).toBe(1);
    await p.provision(spec() as any);
    expect(count('network inspect hatchabot-agents')).toBe(after);
    // Its gateway address (the console's trusted proxy, read before a create) after a prune: made again too.
    rmSync(made);
    expect(await p.agentProxySource()).toBe('172.30.0.1');
    expect(count('network create')).toBe(3);
  });

  it('two creates that meet the pruned network at once share its one re-make, and both go through (HB-1029 review)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-net-two-'));
    const log = join(d, 'argv.log');
    const made = join(d, 'made');
    const remaking = join(d, 'remaking');
    const second = join(d, 'second');
    const st = join(d, 'docker');
    // Both creates reach Docker with the network known made; the first is
    // refused, and the second is refused while the first's re-make is under way.
    writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
wait_for() { for i in $(seq 1 100); do [ -f "$1" ] && return; sleep 0.05; done; }
if [ "$1 $2" = "network inspect" ] && [ "$3" = hatchabot-agents ] && [ ! -f ${JSON.stringify(made)} ]; then echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; fi
if [ "$1 $2" = "network create" ]; then touch ${JSON.stringify(remaking)}; sleep 0.5; touch ${JSON.stringify(made)}; exit 0; fi
if [ "$1" = create ] && echo "$*" | grep -q -- '--name hatchabot-porch-helper-'; then touch ${JSON.stringify(second)}; wait_for ${JSON.stringify(remaking)}; fi
if [ "$1" = create ] && echo "$*" | grep -q -- '--name hatchabot-kitchen-helper-'; then wait_for ${JSON.stringify(second)}; fi
if [ "$1" = create ] && [ ! -f ${JSON.stringify(made)} ] && echo "$*" | grep -q -- '--network hatchabot-agents'; then echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; fi
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const lines = () => readFileSync(log, 'utf8').split('\n');
    writeFileSync(made, '');
    await p.provision(spec() as any);
    rmSync(made);
    const other = spec({ agentId: 'aa11bb22-0000-4000-8000-000000000001', slug: 'porch-helper' });
    const both = await Promise.allSettled([p.provision(spec() as any), p.provision(other as any)]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(lines().filter((l) => l.startsWith('network create')).length).toBe(1);
    expect(lines().filter((l) => l.startsWith('create ') && l.includes('--name hatchabot-porch-helper-')).length).toBe(2); // refused, then again
  });

  describe('a sleeping agent whose network a prune took (HB-1400)', () => {
    const OLD = 'a'.repeat(64), NEW = 'b'.repeat(64), OPS = 'hatchabot-ops-df918a55c3e1';
    /**
     * Docker as moby behaves after `docker network prune` took the agents
     * network while the agent was stopped: the container still holds the old
     * network's id, and its start fails naming it, until it is put on the
     * network made again. `$net` is the network's id while it exists.
     */
    /** `manager`: a management agent made on its own --internal network (`mode`), or one only its label says is one. */
    const world = (o: { connectFails?: boolean; otherNetwork?: boolean; none?: boolean; netGone?: boolean; manager?: 'ops' | 'label'; opsGone?: boolean; opsOpen?: boolean } = {}) => {
      const d = mkdtempSync(join(tmpdir(), 'acl-net-start-'));
      const log = join(d, 'argv.log');
      const net = join(d, 'net'), held = join(d, 'held'), facts = join(d, 'facts'), ops = join(d, 'ops');
      writeFileSync(held, o.none ? '' : o.otherNetwork ? `other=${OLD}` : `hatchabot-agents=${OLD}`);
      if (o.none && !o.netGone) writeFileSync(net, NEW);
      writeFileSync(facts, o.manager === 'ops' ? `|${OPS}|18789` : o.manager === 'label' ? '|bridge|18789' : '|hatchabot-agents|<no value>');
      if (!o.opsGone) writeFileSync(ops, o.opsOpen ? 'false' : 'true');
      const st = join(d, 'docker');
      writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1 $2" = "network inspect" ]; then case "$*" in *-ops-*) [ -f ${JSON.stringify(ops)} ] && { cat ${JSON.stringify(ops)}; echo; exit 0; }; echo "Error response from daemon: network ${OPS} not found" >&2; exit 1;; esac; [ -f ${JSON.stringify(net)} ] && exit 0; echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; fi
if [ "$1 $2" = "network create" ]; then echo ${NEW} > ${JSON.stringify(net)}; exit 0; fi
if [ "$1 $2" = "container inspect" ]; then case "$*" in *'{{len .NetworkSettings.Networks}}'*) printf '%s%s\n' "$(grep -c = ${JSON.stringify(held)})" "$(cat ${JSON.stringify(facts)})"; exit 0;; esac; cat ${JSON.stringify(held)}; echo; exit 0; fi
if [ "$1 $2" = "network disconnect" ]; then : > ${JSON.stringify(held)}; exit 0; fi
if [ "$1 $2" = "network connect" ]; then case "$*" in *-ops-*) [ -f ${JSON.stringify(ops)} ] || exit 1; echo "${OPS}=${NEW}" > ${JSON.stringify(held)}; exit 0;; esac; [ -f ${JSON.stringify(net)} ] || { echo 'Error response from daemon: network hatchabot-agents not found' >&2; exit 1; }; ${o.connectFails ? `echo 'Error response from daemon: connect refused' >&2; exit 1` : `echo "hatchabot-agents=$(cat ${JSON.stringify(net)})" > ${JSON.stringify(held)}; exit 0`}; fi
if [ "$1" = start ]; then id=$(sed -n 's/.*=//p' ${JSON.stringify(held)}); if [ -n "$id" ] && ! grep -qx "$id" ${JSON.stringify(net)} 2>/dev/null; then echo "Error response from daemon: network $id not found" >&2; exit 1; fi; fi
exit 0
`, { mode: 0o755 });
      const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
      return { p: new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' }), lines };
    };
    const ref = 'kitchen-helper-df918a55';

    it('is put on the network made again, once, and starts', async () => {
      const { p, lines } = world();
      const ctr = p.containerName(ref);
      await p.start(ref);
      expect(lines()).toEqual([
        `container inspect --format {{len .NetworkSettings.Networks}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "hatchabot.console-port"}} ${ctr}`,
        `start ${ctr}`,
        expect.stringMatching(new RegExp(`^container inspect --format .* ${ctr}$`)),
        'network inspect hatchabot-agents',
        'network create --driver bridge -o com.docker.network.bridge.enable_icc=false --label hatchabot.role=agents hatchabot-agents',
        `network disconnect --force hatchabot-agents ${ctr}`,
        `network connect hatchabot-agents ${ctr}`,
        `start ${ctr}`,
      ]);
    });

    it('a network that will not take it says to Rebuild, and no start is tried that would run it on none', async () => {
      const { p, lines } = world({ connectFails: true });
      await expect(p.start(ref)).rejects.toMatchObject({ userMessage: "The agent's network was removed (a docker network prune?), and it could not be put on the new one. Rebuild it." });
      expect(lines().filter((l) => l.startsWith('start '))).toHaveLength(1);
    });

    it('one left on no network at all is put back on the agents network before it starts, made again if it is gone (HB-1400 review)', async () => {
      for (const netGone of [false, true]) {
        const { p, lines } = world({ none: true, netGone });
        const ctr = p.containerName(ref);
        await p.start(ref);
        const calls = lines();
        expect(calls.filter((l) => l.startsWith('network connect ') || l.startsWith('start '))).toEqual([`network connect hatchabot-agents ${ctr}`, `start ${ctr}`]);
        expect(calls.some((l) => l.startsWith('network create '))).toBe(netGone);
        expect(calls.indexOf(`network connect hatchabot-agents ${ctr}`)).toBeLessThan(calls.indexOf(`start ${ctr}`));
      }
    });

    it('one on no network that cannot be put on one is never started: it says to Rebuild (HB-1400 review)', async () => {
      const { p, lines } = world({ none: true, connectFails: true });
      await expect(p.start(ref)).rejects.toMatchObject({ userMessage: 'The agent is on no network (its network was removed, a docker network prune?), and it could not be put back on one. Rebuild it.' });
      expect(lines().some((l) => l.startsWith('start '))).toBe(false);
      // After the rejoin whose connect failed, the next start is refused too, never run on none.
      const { p: q, lines: seen } = world({ connectFails: true });
      await expect(q.start(ref)).rejects.toThrow();
      await expect(q.start(ref)).rejects.toMatchObject({ userMessage: 'The agent is on no network (its network was removed, a docker network prune?), and it could not be put back on one. Rebuild it.' });
      expect(seen().filter((l) => l.startsWith('start '))).toHaveLength(1);
    });

    it("a management agent on no network goes back on its own --internal network, never on the agents network, or is refused with Rebuild (round-2 review)", async () => {
      const { p, lines } = world({ none: true, manager: 'ops' });
      const ctr = p.containerName(ref);
      await p.start(ref);
      expect(lines().filter((l) => l.startsWith('network ') || l.startsWith('start '))).toEqual([
        `network inspect --format {{.Internal}} ${OPS}`, `network connect ${OPS} ${ctr}`, `start ${ctr}`,
      ]);
      const refused = "The management agent is on no network (its network was removed, a docker network prune?), and it could not be put back on its own. Rebuild it.";
      // Its network gone, one that is not --internal under its name, or one only its label says is a manager's: refused.
      for (const o of [{ opsGone: true }, { opsOpen: true }, { manager: 'label' as const }]) {
        const w = world({ none: true, manager: 'ops', ...o });
        await expect(w.p.start(ref), JSON.stringify(o)).rejects.toMatchObject({ userMessage: refused });
        expect(w.lines().filter((l) => l.startsWith('start ') || l.includes('hatchabot-agents')), JSON.stringify(o)).toEqual([]);
      }
      // HATCHABOT_AGENT_NETWORK=bridge changes nothing for it.
      const prev = process.env.HATCHABOT_AGENT_NETWORK;
      process.env.HATCHABOT_AGENT_NETWORK = 'bridge';
      try {
        const w = world({ none: true, manager: 'ops', opsGone: true });
        await expect(w.p.start(ref)).rejects.toMatchObject({ userMessage: refused });
      } finally {
        if (prev === undefined) delete process.env.HATCHABOT_AGENT_NETWORK; else process.env.HATCHABOT_AGENT_NETWORK = prev;
      }
    });

    it('another network gone, not the agents network, is not touched: the start fails as before', async () => {
      const { p, lines } = world({ otherNetwork: true });
      await expect(p.start(ref)).rejects.toMatchObject({ userMessage: 'The agent could not start. Try again?' });
      expect(lines().some((l) => l.startsWith('network '))).toBe(false);
    });
  });

  it('a default image, or a pin, in a registry with a port runs the agent on it (HB-1357)', async () => {
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'registry.example:5000/family/runtime:latest' });
    await p.provision(spec() as any);
    expect(argv().split('\n').find((l) => l.startsWith('create '))).toMatch(/ registry\.example:5000\/family\/runtime:latest openclaw gateway$/);
    writeFileSync(LOG, '');
    await p.provision(spec({ image: 'registry.example:5000/family/runtime:2026.9.8' }) as any);
    expect(argv().split('\n').find((l) => l.startsWith('create '))).toMatch(/ registry\.example:5000\/family\/runtime:2026\.9\.8 openclaw gateway$/);
    // Still never a flag, nor a port with no repository after it.
    await expect(p.provision(spec({ image: '-registry.example:5000/x:1' }) as any)).rejects.toThrow(/bad image ref/);
    await expect(p.provision(spec({ image: 'registry.example:5000:1' }) as any)).rejects.toThrow(/bad image ref/);
  });

  it('a default image pinned by its digest runs the agent on it, and gives the shared engine its model (HB-2129)', async () => {
    const digest = `@sha256:${'a'.repeat(64)}`;
    for (const image of [`ghcr.io/family/runtime${digest}`, `registry.example:5000/family/runtime:2026.9.8${digest}`]) {
      writeFileSync(LOG, '');
      const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image });
      await p.provision(spec() as any);
      expect(argv().split('\n').find((l) => l.startsWith('create '))).toContain(` ${image} openclaw gateway`);
      writeFileSync(LOG, '');
      expect(await p.copyFromImage(image, '/opt/model.gguf', join(tempDir('hb-digest-'), 'model.gguf'))).toBe(true);
      expect(argv().split('\n').find((l) => l.startsWith('create '))).toMatch(new RegExp(` ${image}$`));
      // A digest is no name to give an image, nor one to take from it.
      await expect(p.tagImage('test-image:latest', image)).rejects.toThrow(/bad image ref/);
      await expect(p.removeImageTag(image)).rejects.toThrow(/bad image ref/);
    }
  });

  it('an agent given no limit, with HATCHABOT_AGENT_MEMORY set but empty, gets the default 3g, not an empty --memory (HB-1401)', async () => {
    const prev = process.env.HATCHABOT_AGENT_MEMORY;
    process.env.HATCHABOT_AGENT_MEMORY = '';
    try {
      await provider.provision(spec() as any);
      const create = argv().split('\n').find((l) => l.startsWith('create '));
      expect(create).toContain('--memory 3g --memory-swap 3g ');
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_AGENT_MEMORY; else process.env.HATCHABOT_AGENT_MEMORY = prev;
    }
  });

  it('HATCHABOT_AGENT_NETWORK=bridge keeps the old default network', async () => {
    const prev = process.env.HATCHABOT_AGENT_NETWORK;
    process.env.HATCHABOT_AGENT_NETWORK = 'bridge';
    try {
      const d = mkdtempSync(join(tmpdir(), 'acl-br-'));
      const log = join(d, 'argv.log');
      const st = join(d, 'docker');
      writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
      await new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' }).provision(spec() as any);
      const create = readFileSync(log, 'utf8').split('\n').find((l) => l.startsWith('create '));
      expect(create).not.toContain('--network');
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_AGENT_NETWORK; else process.env.HATCHABOT_AGENT_NETWORK = prev;
    }
  });

  /**
   * A create through a stand-in docker that keeps what it was given (HB-1729): its arguments, NUL-separated so a
   * value with line breaks stays whole; the names of the agent's values found in its own environment, which must
   * be none; and the env file's contents. `container(argv)` then runs, on this machine's own /bin/sh and with the
   * env file's values as the container's whole environment (docker reads one NAME=value per line), the command the
   * create gave after its image, its last two words (openclaw gateway) swapped for `argv`: what the gateway would get.
   */
  async function createThrough(env: Record<string, string>) {
    const d = mkdtempSync(join(tmpdir(), 'acl-envml-'));
    dirs.push(d);
    const out = (n: string) => join(d, n);
    const st = join(d, 'docker');
    const names = Object.keys(env).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
    writeFileSync(st, `#!/usr/bin/env bash
if [[ "$*" == 'info --format {{json .}}' ]]; then echo '{"NCPU":4,"CpuCfsQuota":true}'; fi
if [ "$1" = create ]; then
  printf '%s\\0' "$@" > ${JSON.stringify(out('args'))}
  : > ${JSON.stringify(out('client'))}
  for n in ${names.join(' ')}; do [ -z "\${!n+x}" ] || printf '%s=%s\\0' "$n" "\${!n}" >> ${JSON.stringify(out('client'))}; done
  prev=; for a in "$@"; do [ "$prev" = --env-file ] && cat "$a" > ${JSON.stringify(out('envfile'))}; prev=$a; done
fi
exit 0
`, { mode: 0o755 });
    const events: Array<[string, Record<string, unknown>]> = [];
    await new LocalDockerProvider({ volumeEvent: (e, detail) => events.push([e, detail]), docker: st, image: 'test-image:latest' }).provision(spec({ env }) as any);
    const args = readFileSync(out('args'), 'utf8').split('\0').slice(0, -1);
    const envFile = existsSync(out('envfile')) ? readFileSync(out('envfile'), 'utf8') : '';
    const container = (argv: string[]) => {
      const command = args.slice(args.indexOf('test-image:latest') + 1);
      expect(command.slice(-2)).toEqual(['openclaw', 'gateway']);
      const vars = Object.fromEntries(envFile.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      const [file, ...rest] = [...command.slice(0, -2), ...argv];
      // The image's sh is dash (Debian); the decode is POSIX sh, so any sh runs it where dash is missing (the exec test is skipped there).
      const r = spawnSync(file === 'sh' ? (existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh') : file!, rest, { env: { PATH: '/usr/bin:/bin', ...pathFree(vars) }, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return { stdout: r.stdout, pid: r.pid };
    };
    return { args, client: readFileSync(out('client'), 'utf8'), envFile, events, container };
  }
  /** The environment the gateway would start with, as JSON. */
  const gatewayEnv = ['node', '-e', 'process.stdout.write(JSON.stringify(process.env))'];

  it('a value with line breaks reaches the container whole, never on the docker command line nor in the docker client\'s environment: it rides in the env file encoded, and the container decodes it before its gateway starts (#203, HB-1729)', async () => {
    const multiline = '{\n  "fixture": "line one",\n  "also": "fixture line two"\n}\n';
    const c = await createThrough({ BRAVE_API_KEY: 'brave-fixture', SERVICE_KEY_JSON: multiline, PEM_FIXTURE: 'line one\r\nline two' });
    const joined = c.args.join('\0');
    for (const secret of ['fixture line two', 'brave-fixture', 'line two', Buffer.from(multiline).toString('base64')]) expect(joined, secret).not.toContain(secret);
    expect(c.args).not.toContain('-e');
    // The client ran with none of the agent's names in its environment.
    expect(c.client).toBe('');
    expect(c.envFile.split('\n')).toEqual([
      'BRAVE_API_KEY=brave-fixture', 'HATCHABOT_ENV_B64=SERVICE_KEY_JSON PEM_FIXTURE',
      `HATCHABOT_ENV_B64_SERVICE_KEY_JSON=${Buffer.from(multiline).toString('base64')}`, `HATCHABOT_ENV_B64_PEM_FIXTURE=${Buffer.from('line one\r\nline two').toString('base64')}`, '',
    ]);
    const got = JSON.parse(c.container([process.execPath, ...gatewayEnv.slice(1)]).stdout) as Record<string, string>;
    expect(got).toMatchObject({ BRAVE_API_KEY: 'brave-fixture', SERVICE_KEY_JSON: multiline, PEM_FIXTURE: 'line one\r\nline two' });
    expect(Object.keys(got).filter((k) => k.startsWith('HATCHABOT_ENV_B64'))).toEqual([]);
    expect(c.events).toEqual([]);
  });

  // Only under dash, the image's sh: bash and busybox exec a last command by themselves, so elsewhere the PIDs match with
  // `exec` gone too, and this would pass proving nothing. Skipped there, said as skipped (review 2 #3).
  it.skipIf(!existsSync('/bin/dash'))('the gateway takes the decoding shell\'s place (exec): it is the process Docker started, so a stop\'s SIGTERM reaches it and the container\'s exit is its own (HB-1729 review 1 #5; needs /bin/dash)', async () => {
    const c = await createThrough({ SERVICE_KEY_JSON: '{\n  "type": "service_account"\n}\n' });
    expect(c.args.slice(c.args.indexOf('test-image:latest') + 1, -2).slice(0, 2)).toEqual(['sh', '-c']);
    // A stand-in gateway that prints its own PID.
    const own = c.container(['/bin/sh', '-c', 'echo $$']);
    expect(Number(own.stdout.trim())).toBe(own.pid);
  });

  it('values with a line break under names the docker client reads ride in the env file too, so none is ever its own setting; a name no variable can have, or a carrier\'s own, is left out and named on the agent\'s trail; with none, the command is the gateway\'s own (HB-1727, HB-1729)', async () => {
    const multiline = '{\n  "fixture": "line one"\n}';
    const c = await createThrough({
      DOCKER_HOST: 'tcp://fixture.invalid:2375\n', GODEBUG: 'madvdontneed=1\n', SERVICE_KEY_JSON: multiline, DOCKER_PASSWORD: 'fixture-registry-secret',
      'bad-name': 'x\ny', HATCHABOT_ENV_B64_SERVICE_KEY_JSON: Buffer.from('forged').toString('base64'),
    });
    expect(c.client).toBe('');
    for (const name of ['DOCKER_HOST', 'GODEBUG', 'SERVICE_KEY_JSON']) expect(c.args, name).not.toContain(name);
    const got = JSON.parse(c.container([process.execPath, ...gatewayEnv.slice(1)]).stdout) as Record<string, string>;
    expect(got).toMatchObject({ DOCKER_HOST: 'tcp://fixture.invalid:2375\n', GODEBUG: 'madvdontneed=1\n', SERVICE_KEY_JSON: multiline, DOCKER_PASSWORD: 'fixture-registry-secret' });
    expect(Object.keys(got).filter((k) => k.startsWith('HATCHABOT_ENV_B64') || k === 'bad-name')).toEqual([]);
    expect(c.events).toEqual([['runtime.env_left_out', { runtimeRef: expect.any(String), agentId: 'df918a55-88cd-4d00-a17c-b8415a26ceb6', names: 'bad-name, HATCHABOT_ENV_B64_SERVICE_KEY_JSON' }]]);
    // One-line values only: the gateway's own command, nothing in front of it.
    const plain = await createThrough({ DOCKER_PASSWORD: 'fixture-registry-secret' });
    expect(plain.args.slice(plain.args.indexOf('test-image:latest') + 1)).toEqual(['openclaw', 'gateway']);
    expect(plain.envFile).toBe('DOCKER_PASSWORD=fixture-registry-secret\n');
  });

  it('runs with an init process, so orphaned grandchildren get reaped', async () => {
    await provider.provision(spec() as any);
    const create = argv().split('\n').find((l) => l.startsWith('create '));
    expect(create).toContain('--init');
  });

  it('sets the container hostname when the spec carries one (the where-am-I compass)', async () => {
    await provider.provision(spec({ hostname: 'kitchen-helper.studio-mini' }) as any);
    const create = argv().split('\n').find((l) => l.startsWith('create '));
    expect(create).toContain('--hostname kitchen-helper.studio-mini');
  });

  it('mounts the volume as the agent\'s HOME, not just ~/.openclaw', async () => {
    // /usr is the image (replaced by a rebuild); $HOME is the agent's and
    // persists. That single boundary is what makes a credential the agent
    // writes to ~/.config/<tool> survive, with no per-tool plumbing.
    await provider.provision(spec() as any);
    const create = argv().split('\n').find((l) => l.startsWith('create '))!;
    expect(create).toMatch(/-v \S+-vol:\/home\/node(?!\/)/);
    expect(create).not.toContain(':/home/node/.openclaw');
  });

  it('reshapes an older volume before anything writes to it, exactly once', async () => {
    await provider.provision(spec() as any);
    const lines = argv().split('\n');
    const mig = lines.findIndex((l) => l.includes('.agentclaw-home-v2'));
    const seed = lines.findIndex((l) => l.includes('seed.sh') || l.includes('/seed'));
    expect(mig).toBeGreaterThanOrEqual(0);
    // Must precede the seed: the seed writes .openclaw paths, which would
    // collide with pre-migration content still sitting at the volume root.
    if (seed >= 0) expect(mig).toBeLessThan(seed);
    // Marker-guarded, so a re-provision is a no-op rather than a second move.
    expect(lines[mig]).toContain('if [ -f /vol/.openclaw/.agentclaw-home-v2 ]; then exit 0; fi');
    // …and the marker is written LAST, so a half-finished run self-heals.
    expect(lines[mig]!.indexOf('touch')).toBeGreaterThan(lines[mig]!.indexOf('find /vol'));
  });

  it('keeps the volume unless purge is explicitly requested', async () => {
    const { runtimeRef } = await provider.provision(spec() as any);
    writeFileSync(LOG, '');
    await provider.destroy(runtimeRef);
    expect(argv()).not.toMatch(/volume rm/);

    writeFileSync(LOG, '');
    await provider.destroy(runtimeRef, { purge: true });
    expect(argv()).toMatch(/volume rm/);
  });

  it('reuses the same volume on re-provision (memory survives rebuilds)', async () => {
    const { runtimeRef } = await provider.provision(spec() as any);
    writeFileSync(LOG, '');
    await provider.provision(spec({ previousRef: runtimeRef, buildRevision: 'replacement' }) as any);
    expect(argv().split('\n').find(l => l.startsWith('create '))).toContain('--label hatchabot.build-revision=replacement');
    const created = argv().split('\n').filter((l) => l.startsWith('volume create'));
    expect(created).toHaveLength(1);
    expect(created[0]).toContain('kitchen-helper');
  });

  it('restores archives without trusting their ownership or setuid bits', async () => {
    const { runtimeRef } = await provider.provision(spec() as any);
    writeFileSync(LOG, '');
    await provider.importState(runtimeRef, Buffer.from('x'));
    const line = argv();
    expect(line).toContain('--no-same-owner');
    expect(line).toContain('chown -R 1000:1000');
    expect(line).toContain('chmod -R a-s');
  });
});

describe('HB-0333: an archive restores to the same place however its paths are spelled', () => {
  /** A docker stub that runs the import's real script, its /vol and /tmp files moved into a folder of the test's own. */
  function importer(change = '') {
    const dd = mkdtempSync(join(tmpdir(), 'acl-import-layout-'));
    const target = join(dd, 'target');
    const scratch = join(dd, 'scratch');
    execFileSync('mkdir', ['-p', target, scratch]);
    const bin = join(dd, 'docker');
    writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] !== 'run') process.exit(0);
// As docker does once it has made the one-shot, before it starts it.
if (a.includes('--cidfile')) fs.writeFileSync(a[a.indexOf('--cidfile') + 1], 'f00dfeed');
const script = a[a.length - 1].replaceAll('/tmp/s.tgz', ${JSON.stringify(join(scratch, 's.tgz'))}).replaceAll('/tmp/s.list', ${JSON.stringify(join(scratch, 's.list'))})
  .replaceAll('/vol', ${JSON.stringify(target)}).replace('chown -R 1000:1000', 'true')${change};
const r = require('node:child_process').spawnSync('/bin/sh', ['-c', script], { input: fs.readFileSync(0), env: { PATH: '/usr/bin:/bin' } });
process.stderr.write(r.stderr ?? '');
process.exit(r.status ?? 1);
`, { mode: 0o755 });
    const tree = join(dd, 'tree');
    execFileSync('mkdir', ['-p', join(tree, '.openclaw/agents/main/agent')]);
    writeFileSync(join(tree, '.openclaw/openclaw.json'), '{}');
    writeFileSync(join(tree, '.openclaw/agents/main/agent/SOUL.md'), '# soul');
    const tgz = (args: string[]) => { const out = join(dd, `a${Math.random().toString(36).slice(2)}.tgz`); execFileSync('tar', ['czf', out, ...args]); return readFileSync(out); };
    return { p: new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' }), target, tree, tgz };
  }
  it('./.openclaw/…, .openclaw/… and the old layout all end in the volume\'s .openclaw', async () => {
    for (const make of [
      (w: ReturnType<typeof importer>) => w.tgz(['-C', w.tree, '.']),
      (w: ReturnType<typeof importer>) => w.tgz(['-C', w.tree, '.openclaw']),
      (w: ReturnType<typeof importer>) => w.tgz(['-C', join(w.tree, '.openclaw'), '.']),
    ]) {
      const w = importer();
      await w.p.importState('docker://hatchabot-kitchen-helper-df918a55', make(w));
      expect(readFileSync(join(w.target, '.openclaw/openclaw.json'), 'utf8')).toBe('{}');
      expect(readFileSync(join(w.target, '.openclaw/agents/main/agent/SOUL.md'), 'utf8')).toBe('# soul');
      expect(existsSync(join(w.target, '.openclaw/.openclaw'))).toBe(false);
    }
  });

  describe('whether it touched the volume is known', () => {
    const REF = 'docker://hatchabot-kitchen-helper-df918a55';
    const keep = (w: ReturnType<typeof importer>) => writeFileSync(join(w.target, 'memory.md'), 'the memory');
    it('a disk too full to stage the archive: untouched, and named', async () => {
      const w = importer(`.replace(/cat > \\S+/, '{ echo "cat: write error: No space left on device" >&2; false; }')`);
      keep(w);
      const err = await w.p.importState(REF, w.tgz(['-C', w.tree, '.'])).catch((e) => e);
      expect(err).toBeInstanceOf(VolumeUntouchedError);
      expect(isDiskFull(err)).toBe(true);
      expect(err.userMessage).toMatch(/disk of the machine it runs on is full/);
      expect(readFileSync(join(w.target, 'memory.md'), 'utf8')).toBe('the memory');
    });
    it('an archive that fails its check: untouched', async () => {
      const w = importer();
      keep(w);
      await expect(w.p.importState(REF, Buffer.from('not a gzip'))).rejects.toBeInstanceOf(VolumeUntouchedError);
      expect(readFileSync(join(w.target, 'memory.md'), 'utf8')).toBe('the memory');
    });
    it('a failure in the extract, after the volume was emptied, does not claim so', async () => {
      const w = importer(`.replace('tar xz --no-same-owner', 'false')`);
      keep(w);
      const err = await w.p.importState(REF, w.tgz(['-C', w.tree, '.'])).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(VolumeUntouchedError);
      expect(existsSync(join(w.target, 'memory.md'))).toBe(false);
    });
  });
});

describe('daemon-access errors are unknown, not absent', () => {
  it('reports unknown on a docker permission-denied error', async () => {
    // A user briefly out of the docker group after a reboot: inspect exits
    // non-zero with "permission denied", which used to fall through to absent
    // and make boot reconcile FAIL the whole fleet.
    const d = mkdtempSync(join(tmpdir(), 'acl-perm-'));
    const permStub = join(d, 'docker');
    writeFileSync(permStub,
      '#!/usr/bin/env bash\n' +
      'echo "Got permission denied while trying to connect to the Docker daemon socket" >&2\n' +
      'exit 1\n', { mode: 0o755 });
    chmodSync(permStub, 0o755);
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: permStub, image: 'test-image:latest' });
    const status = await p.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper');
    expect(status.phase).toBe('unknown');
  });

  it('still reports absent on a genuine "No such container"', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-gone-'));
    const goneStub = join(d, 'docker');
    writeFileSync(goneStub,
      '#!/usr/bin/env bash\necho "Error: No such container: x" >&2\nexit 1\n', { mode: 0o755 });
    chmodSync(goneStub, 0o755);
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: goneStub, image: 'test-image:latest' });
    const status = await p.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper');
    expect(status.phase).toBe('absent');
  });
});

describe('a running container is judged by the gateway\'s HTTP health (2026-09-25)', () => {
  const inspectStub = (out: string) => {
    const d = mkdtempSync(join(tmpdir(), 'acl-health-'));
    const log = join(d, 'argv.log');
    const st = join(d, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$1" in inspect) echo "${out}";; esac\nexit 0\n`, { mode: 0o755 });
    return { st, argv: () => readFileSync(log, 'utf8') };
  };
  it('one GET to the container\'s address, no process in the container; a refusal is unhealthy', async () => {
    const calls: string[] = [];
    const ok = { st: inspectStub('running 172.18.0.25 |||replacement|' + 'a'.repeat(64)), fetchImpl: (async (u: string) => { calls.push(u); return new Response('ok', { status: 200 }); }) as never };
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: ok.st.st, image: 'test-image:latest', fetchImpl: ok.fetchImpl });
    expect(await p.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper', true)).toEqual({ phase: 'running', healthy: true, buildRevision: 'replacement', instanceRef: 'df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper#' + 'a'.repeat(64) });
    expect(calls).toEqual(['http://172.18.0.25:18789/health']);
    expect(ok.st.argv()).not.toContain('exec');
    expect(ok.st.argv()).toContain('{{.Id}}');
    const unlabelled = new LocalDockerProvider({ volumeEvent: () => {}, docker: inspectStub('running 172.18.0.25 ').st, image: 'test-image:latest', fetchImpl: ok.fetchImpl });
    expect(await unlabelled.status('docker://hatchabot-garden', true)).toEqual({ phase: 'running', healthy: true });
    const down = new LocalDockerProvider({ volumeEvent: () => {}, docker: inspectStub('running 172.18.0.25 ').st, image: 'test-image:latest', fetchImpl: (async () => new Response('', { status: 503 })) as never });
    expect(await down.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper')).toEqual({ phase: 'running', healthy: false });
  });
  it('names its container and the build it came from when asked, whatever it is doing (HB-2095)', async () => {
    const id = 'a'.repeat(64);
    const named = { buildRevision: 'replacement', instanceRef: 'docker://hatchabot-garden#' + id };
    const seen = (state: string) => new LocalDockerProvider({ volumeEvent: () => {}, docker: inspectStub(`${state} |||replacement|${id}`).st, image: 'test-image:latest' }).status('docker://hatchabot-garden', true);
    expect(await seen('restarting')).toEqual({ phase: 'starting', ...named });
    for (const state of ['exited', 'created']) expect(await seen(state)).toEqual({ phase: 'stopped', ...named });
    for (const state of ['paused', 'dead', 'removing']) expect(await seen(state)).toEqual({ phase: 'error', message: `container state: ${state}`, ...named });
  });
  it('checks a replacement credential over stdin on the identified container and withholds it from another instance', async () => {
    const name = 'docker://hatchabot-garden';
    const ref = name + '#' + 'a'.repeat(64);
    const dir = tempDir('hb-gateway-health-');
    const docker = join(dir, 'fixture-docker');
    const log = join(dir, 'exec');
    const input = join(dir, 'stdin');
    const accept = join(dir, 'accept');
    writeFileSync(docker, `#!/bin/sh
case "$1" in
  inspect) echo 'running |||replacement|${'a'.repeat(64)}' ;;
  exec) echo "$*" >> ${JSON.stringify(log)}
        cat > ${JSON.stringify(input)}
        if test -f ${JSON.stringify(accept)}; then cat ${JSON.stringify(accept)} | { read code; exit "$code"; }; else exit 255; fi ;;
esac
`, { mode: 0o755 });
    const get = vi.fn();
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture', env: fixtureShell(dir, ['cat']).env, fetchImpl: get });
    const credential = { mode: 'token' as const, value: 'fixture replacement', instanceRef: ref };
    expect(await p.status(name, true, { ...credential, instanceRef: name + '#' + 'b'.repeat(64) })).toMatchObject({ healthy: false });
    expect(existsSync(log)).toBe(false);
    expect(await p.status(name, true, credential)).toEqual({ phase: 'unknown' });
    writeFileSync(accept, '42\n');
    expect(await p.status(name, true, credential)).toMatchObject({ healthy: false });
    expect(readFileSync(log, 'utf8').trim().split('\n').at(-1)).toBe('exec -i ' + 'a'.repeat(64) + ' /bin/bash -p -s');
    expect(readFileSync(input, 'utf8')).toContain('"token":"fixture replacement"');
    writeFileSync(accept, '0\n');
    expect(await p.status(name, true, credential)).toMatchObject({ healthy: true, gatewayAuthenticated: true });
    expect(get).not.toHaveBeenCalled();
  });

  it('falls back to the CLI when the address is unreachable or absent', async () => {
    const noIp = inspectStub('running |||replacement');
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: noIp.st, image: 'test-image:latest', fetchImpl: (async () => { throw new Error('never called'); }) as never });
    expect(await p.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper')).toEqual({ phase: 'running', healthy: true, buildRevision: 'replacement' });
    expect(noIp.argv()).toContain('hatchabot.build-revision');
    expect(noIp.argv()).toMatch(/exec .* openclaw health/);
    const unreachable = inspectStub('running 10.9.9.9 ');
    const q = new LocalDockerProvider({ volumeEvent: () => {}, docker: unreachable.st, image: 'test-image:latest', fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as never });
    expect(await q.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper')).toEqual({ phase: 'running', healthy: true });
    expect(unreachable.argv()).toMatch(/exec .* openclaw health/);
  });
});

describe('a stalled daemon is not a missing container', () => {
  it('reports unknown, never absent, when docker inspect times out', async () => {
    // A timed-out inspect has empty stderr, so the daemon-down regex can't
    // rescue it — reading it as "absent" made reconcile FAIL every healthy
    // agent whenever the daemon stalled (IO load, backups). The timeout must
    // surface as unknown so callers wait instead of judging.
    const slowDir = mkdtempSync(join(tmpdir(), 'acl-slow-'));
    const slowStub = join(slowDir, 'docker');
    writeFileSync(slowStub, '#!/usr/bin/env bash\nsleep 5\n', { mode: 0o755 });
    chmodSync(slowStub, 0o755);
    const slow = new LocalDockerProvider({ volumeEvent: () => {}, docker: slowStub, image: 'test-image:latest' });

    const prev = process.env.HATCHABOT_DOCKER_TIMEOUT_MS;
    process.env.HATCHABOT_DOCKER_TIMEOUT_MS = '200';
    try {
      const status = await slow.status('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper');
      expect(status.phase).toBe('unknown');
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_DOCKER_TIMEOUT_MS;
      else process.env.HATCHABOT_DOCKER_TIMEOUT_MS = prev;
    }
  });
});

describe('remote (fleet) provider — points docker at a remote daemon', () => {
  const rdir = mkdtempSync(join(tmpdir(), 'acl-rdocker-'));
  const RLOG = join(rdir, 'argv.log');
  const seedArchive = join(rdir, 'seed.json.gz');
  const HOST = 'ssh://runner@10.0.0.9';
  const rstub = join(rdir, 'docker');
  writeFileSync(rstub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(RLOG)}
if [[ "$*" == '-H ${HOST} info --format {{json .}}' ]]; then
  cat ${shellWord(join(rdir, 'cpu-info'))} || exit 1
fi
if [[ "$*" == '-H ${HOST} image inspect --format {{ index .Config.Labels "org.hatchabot.caps-free" }} test-image:latest' ]]; then echo 1; fi
if [[ "$*" == *" run --rm -i "* ]]; then
  cat > ${JSON.stringify(seedArchive)}
fi
`, { mode: 0o755 });
  chmodSync(rstub, 0o755);
  const remote = new LocalDockerProvider({ volumeEvent: () => {}, docker: rstub, image: 'test-image:latest', host: HOST, reachProbe: async () => true });
  const rargv = () => (existsSync(RLOG) ? readFileSync(RLOG, 'utf8') : '');

  runnerFixture = { file: rstub, shell: fixtureShell(rdir, ['bash', 'cat']) };
  beforeEach(() => writeFileSync(RLOG, ''));

  function values(argv: readonly string[], flag: string) {
    return argv.flatMap((arg, i) => arg === flag ? [argv[i + 1]] : arg.startsWith(flag + '=') ? [arg.slice(flag.length + 1)] : []);
  }

  it.each([false, true])('drops all capabilities and uses the destination daemon’s CPUs on provision and rebuild (runner %s)', async ssh => {
    vi.stubEnv('HATCHABOT_AGENT_CPUS', undefined);
    try {
      const target = ssh ? remote : provider;
      const prefix = ssh ? ['-H', HOST] : [];
      let previousRef: string | undefined;
      for (const count of ssh ? [7, 2] : [1, 9]) {
        const image = previousRef ? 'test-image:pinned' : 'test-image:latest';
        writeFileSync(join(ssh ? rdir : dir, 'cpu-info'), JSON.stringify({ NCPU: count, CpuCfsQuota: true }));
        const before = procs.files.length;
        ({ runtimeRef: previousRef } = await target.provision(spec({ previousRef, image })));
        const calls = procs.files.slice(before).map(p => p.argv);
        expect(calls).toContainEqual([...prefix, 'image', 'inspect', '--format', '{{ index .Config.Labels "org.hatchabot.caps-free" }}', image]);
        const probe = calls.findIndex(a => a[prefix.length] === 'info' && a.at(-1) === '{{json .}}');
        expect(probe).toBeGreaterThanOrEqual(0);
        expect(calls[probe]).toEqual([...prefix, 'info', '--format', '{{json .}}']);
        expect(calls.findIndex(a => a[prefix.length] === 'rm' && a.at(-1) === target.containerName(previousRef!))).toBeGreaterThan(probe);
        const args = calls.find(a => a[prefix.length] === 'create')!;
        expect(args.slice(0, prefix.length)).toEqual(prefix);
        expect(values(args, '--cap-drop')).toEqual(['ALL']);
        expect(values(args, '--cap-add')).toEqual(image.endsWith(':pinned') ? ['NET_RAW'] : []);
        expect(values(args, '--user')).toEqual(['node']);
        expect(values(args, '--security-opt')).toContain('no-new-privileges');
        expect(values(args, '--cpus')).toEqual([String(Math.max(1, count / 2))]);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  const supported = '{"NCPU":2,"CpuCfsQuota":true}';
  it.each([
    ['1.25', supported, '1.25'], ['0', supported, undefined], ['bad', supported, '1'], ['-1', supported, '1'],
    ['4', supported, '2'], ['1.0000000001', supported, '1'], ['0.001', supported, '0.01'],
    [undefined, undefined, undefined], [undefined, 'unreadable', undefined],
    ['2', '{"NCPU":0,"CpuCfsQuota":true}', undefined], [undefined, '{"NCPU":4}', undefined],
    ['2', '{"NCPU":4,"CpuCfsQuota":true,"CpuCfsPeriod":false}', undefined],
    [undefined, '{"NCPU":4,"CpuCfsQuota":false}', undefined], ['1', '{"NCPU":4,"CpuCfsQuota":false}', undefined],
  ])('applies the CPU setting %s with runner info %s', async (setting, info, expected) => {
    vi.stubEnv('HATCHABOT_AGENT_CPUS', setting);
    try {
      const file = join(rdir, 'cpu-info');
      if (info === undefined) rmSync(file, { force: true });
      else writeFileSync(file, info);
      const before = procs.files.length;
      await remote.provision(spec({ previousRef: remote.runtimeRefFor(spec()) }));
      const args = procs.files.slice(before).map(p => p.argv).find(a => a[2] === 'create')!;
      expect(values(args, '--cpus')).toEqual(expected === undefined ? [] : [expected]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('carries an unlimited CPU decision through replacement without another probe', async () => {
    const previousRef = remote.runtimeRefFor(spec());
    const info = join(rdir, 'cpu-info');
    vi.stubEnv('HATCHABOT_AGENT_CPUS', '4');
    try {
      writeFileSync(info, '{"NCPU":2,"CpuCfsQuota":false}');
      const cpuLimit = await remote.agentCpuLimit(spec().agentId, previousRef);
      expect(cpuLimit).toBeNull();
      writeFileSync(info, supported);
      const before = procs.files.length;
      await remote.provision(spec({ previousRef, cpuLimit }));
      const calls = procs.files.slice(before).map(p => p.argv);
      expect(calls).not.toContainEqual(['-H', HOST, 'info', '--format', '{{json .}}']);
      expect(values(calls.find(args => args[2] === 'create')!, '--cpus')).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('logs the CPU decision once for repeated probes with the same reason', async () => {
    const volumeEvent = vi.fn();
    const target = new LocalDockerProvider({ docker: rstub, host: HOST, reachProbe: async () => true, volumeEvent });
    vi.stubEnv('HATCHABOT_AGENT_CPUS', '4');
    try {
      for (const [info, reason] of [['{}', 'count unknown'], ['{"NCPU":2,"CpuCfsQuota":false}', 'not enforced'], [supported, 'clamped']]) {
        writeFileSync(join(rdir, 'cpu-info'), info!);
        volumeEvent.mockClear();
        for (let i = 0; i < 2; i++) await target.agentCpuLimit('a1', 'docker://kitchen');
        expect(volumeEvent.mock.calls).toEqual([['runtime.cpu_limit', expect.objectContaining({ reason: expect.stringContaining(reason!) })]]);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('advertises itself as remote-docker', () => {
    expect(remote.key).toBe('remote-docker');
    expect(remote.remote).toBe(true);
  });

  it.each([false, true])('passes the hook deadline to the Docker process (SSH %s)', async ssh => {
    const call = ssh ? remote : provider;
    const before = procs.files.length;
    const { store, secrets } = await world();
    await runRebuildHook({ provider: call, store, secrets }, 'garden', 'docker://garden', () => {});
    expect(procs.files.slice(before).at(-1)).toMatchObject({
      argv: [...(ssh ? ['-H', HOST] : []), 'exec', call.containerName('docker://garden'), 'bash', '-c', expect.stringMatching(/timeout --kill-after=([1-9]|1[0-9]|2[0-9]) 300 bash/)], timeout: 330_000,
    });
  });

  it.each(['lost SSH reply', 'stopped container', 'restarting container', 'unconfirmed zero'])('settles a move hook from the Docker reply (%s)', async failure => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setRebuildHookDue(id, 'owed');
    const docker = join(rdir, 'hook-refused');
    const originalFixture = runnerFixture;
    runnerFixture = { ...originalFixture, file: docker };
    onTestFinished(() => { runnerFixture = originalFixture; });
    const refused = failure.endsWith(' container');
    const diagnostic = failure === 'restarting container' ? 'Error response from daemon: container is restarting'
      : refused ? 'Error response from daemon: container garden is not running'
      : 'error during connect: command [ssh ...] has exited with exit status 255';
    writeFileSync(docker, `#!/bin/sh\ncase "$*" in *HB_HOOK_KEYS*) echo '{"salt":"garden","keys":[]}';; *"300 bash"*) ${refused ? '' : 'echo fixture-partial-output;'} echo '${diagnostic}' >&2; exit ${failure === 'unconfirmed zero' ? 0 : 1};; esac\n`, { mode: 0o700 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture', host: HOST, reachProbe: async () => true });
    vi.spyOn(p, 'status').mockResolvedValue({ phase: 'running', healthy: true, instanceRef: 'docker://garden' });
    const log = vi.fn();
    await runOwedRebuildHook({ ...w, provider: p }, id, ref, log);
    expect(w.store.getAgent(id)?.rebuildHookDue).toBe(refused ? 'owed' : undefined);
    expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(refused ? 0 : 1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('fixture-partial-output');
    expect(log.mock.calls.map(([event]) => event)).not.toContain('rebuild_hook.failed');
  });

  it.each(['stdout', 'stderr'])('flags an incomplete Docker %s capture', async stream => {
    const docker = join(rdir, 'over-limit');
    const identity = 'guest-' + 'e'.repeat(24) + '@hatchabot.invalid';
    writeFileSync(docker, `#!/bin/sh
{ head -c ${8 * 1024 * 1024 - 36} /dev/zero; printf '%s' '${identity} end'; } ${stream === 'stderr' ? '>&2' : ''}
`, { mode: 0o700 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture' });
    const result = await p.exec('docker://garden', ['devices', 'approve', 'garden-request']);
    expect(result).toMatchObject({ code: 1, incomplete: true });
    expect(result.stdout + result.stderr).not.toContain('guest-');
  });

  it('discards a short lost reply during seed and device approval', async () => {
    const docker = join(rdir, 'lost-reply');
    const fragment = 'guest-' + 'e'.repeat(24) + '@hatch';
    writeFileSync(docker, `#!/bin/sh
case "$*" in *seed.sh*|*"devices approve"*) printf '%s' '${fragment}' >&2; exit 255 ;; esac
exit 0
`, { mode: 0o700 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture', host: HOST, reachProbe: async () => true });
    const result = await p.exec('docker://garden', ['devices', 'approve', 'garden-request']);
    expect(result).toMatchObject({ code: 255, incomplete: true });
    expect(result.stderr + result.stdout).not.toContain(fragment);
    await expect(p.provision(spec() as any)).rejects.toThrow(/^seed failed: .*incomplete[^:]*$/i);
  });

  it('a Docker executable that cannot start leaves the hook retryable', async () => {
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: join(rdir, 'missing-client'), image: 'fixture' });
    await expect(p.execShell('docker://garden', 'true')).rejects.toBeInstanceOf(CommandNotStartedError);
  });

  it('a synchronous EAGAIN before Docker starts leaves the hook retryable', async () => {
    const boundary = vi.spyOn(ChildProcess.prototype as ChildProcess & { spawn(): number }, 'spawn').mockImplementationOnce(() => {
      throw Object.assign(new Error('fixture process limit'), { code: 'EAGAIN' });
    });
    try {
      await expect(provider.execShell('docker://garden', 'true')).rejects.toBeInstanceOf(CommandNotStartedError);
      expect(boundary).toHaveBeenCalledOnce();
    } finally { boundary.mockRestore(); }
  });

  it('gives the platform repair message when the client disappears at seed dispatch', async () => {
    const docker = join(rdir, 'vanishing-client');
    writeFileSync(docker, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'fixture', platform: 'darwin' });
    const render: typeof renderSeedScript = (...args) => { rmSync(docker); return renderSeedScript(...args); };
    await expect(p.provision(spec({ renderSeedScript: render }) as any)).rejects.toMatchObject({
      userMessage: expect.stringContaining('scripts/setup-host.sh'),
    });
  });

  it('prepends -H <host> to every docker command', async () => {
    await remote.stop('docker://hatchabot-kitchen-helper-df918a55');
    for (const line of rargv().split('\n').filter(Boolean)) {
      expect(line.startsWith(`-H ${HOST} `), line).toBe(true);
    }
  });

  it('tells the owner when the runner went offline before the seed was dispatched', async () => {
    let online = true;
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: rstub, image: 'fixture', host: HOST, reachProbe: async () => true });
    vi.spyOn(p, 'reachable').mockImplementation(async () => online);
    const render: typeof renderSeedScript = (...args) => { online = false; return renderSeedScript(...args); };
    await expect(p.provision(spec({ renderSeedScript: render }) as any)).rejects.toMatchObject({
      userMessage: "Its machine isn't answering — it may be asleep or offline.",
    });
    expect(rargv()).not.toContain('--tmpfs');
  });

  it('runs the runner wrapper with a large seed and rejects a cut stream before it has any effect', async () => {
    const startup = join(rdir, 'fixture-startup'), ranStartup = join(rdir, 'startup-ran');
    const coverage = join(rdir, 'coverage');
    writeFileSync(startup, `: > ${shellWord(ranStartup)}\n`);
    vi.stubEnv('BASH_ENV', startup);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    try {
      const contents = randomBytes(1024 * 1024).toString('base64');
      const identity = 'guest-' + 'b'.repeat(24) + '@hatchabot.invalid';
      await remote.provision(spec({
        workspace: { files: { 'notes.txt': contents }, configPatch: { agentId: 'garden', authMode: 'api-key' } },
        renderSeedScript: () => ({
          script: `set -eu\n# ${identity}\n[ "$HOME" = "$PWD" ] && [ "$PATH" = "./bin" ] || exit 3\nif read -r line; then exit 4; fi\ncp workspace/notes.txt effect`,
          optionalWarnings: [],
        }),
      }) as any);
      const archive = readFileSync(seedArchive);
      expect(archive.length).toBeGreaterThan(512 * 1024);
      const args = procs.spawned.findLast(argv => argv.includes(HOST) && argv.includes('--tmpfs'))!;
      const command = args.slice(args.indexOf('test-image:latest') + 1);
      expect(command.at(-1)).toBe('/seed');
      for (const cut of [false, true]) {
        const stage = mkdtempSync(join(rdir, 'wrapper-'));
        const box = fixtureShell(stage, ['node', 'bash', 'cp']);
        box.env.PATH = './bin';
        const run = promisify(execFile)(command[0]!, [...command.slice(1, -1), '.'], box);
        run.child.stdin!.on('error', () => {});
        run.child.stdin!.end(cut ? archive.subarray(0, archive.length / 2) : archive);
        if (cut) {
          await expect(run).rejects.toThrow();
          expect(readdirSync(stage)).toEqual(['bin']);
        } else {
          await run;
          expect(readFileSync(join(stage, 'effect'), 'utf8')).toBe(contents);
          expect(statSync(join(stage, 'seed.sh')).mode & 0o777).toBe(0o600);
          expect(statSync(join(stage, 'workspace')).mode & 0o777).toBe(0o700);
        }
      }
      expect(existsSync(ranStartup)).toBe(false);
      expect(existsSync(coverage)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it('seeds over stdin (no bind-mount of this box\'s seed dir) and skips host mounts', async () => {
    const owner = 'owner-' + 'd'.repeat(24) + '@hatchabot.invalid';
    const guest = 'guest-' + 'e'.repeat(24) + '@hatchabot.invalid';
    await remote.provision(spec({
      workspace: {
        files: { 'SOUL.md': '# soul', 'skills/garden/SKILL.md': 'garden\n' },
        configPatch: { agentId: 'garden', authMode: 'api-key', gatewayToken: 'made-up-garden',
          console: { trustedProxies: [], ownerIdentity: owner, guestIdentities: [guest] } },
      },
      hostMounts: [{ source: '/home/me/docs', target: '/home/me/docs', readonly: true }],
    }) as any);
    const log = rargv();
    // remote seed is streamed in, not bind-mounted
    expect(log).not.toContain(':/seed:ro');
    expect(log).toContain('--tmpfs /seed:mode=1777');
    const call = procs.spawned.findLast(argv => argv.includes(HOST) && argv.includes('--tmpfs'))!;
    const unpacker = call.at(-2)!;
    // Run the image's unpacker with just the fixture stdin and a private
    // destination standing in for the tmpfs. Inspect the script without executing it.
    const stage = mkdtempSync(join(rdir, 'stage-'));
    const unpack = promisify(execFile)(process.execPath, ['-e', unpacker, stage], readerOptions(stage));
    unpack.child.stdin!.end(readFileSync(seedArchive));
    await unpack;
    const script = readFileSync(join(stage, 'seed.sh'), 'utf8');
    expect(script).toContain("cp '/seed/workspace/SOUL.md' ");
    for (const identity of [owner, guest]) {
      expect(script).toContain(identity);
      expect(log).not.toContain(identity);
    }
    expect(readFileSync(join(stage, 'workspace/skills/garden/SKILL.md'), 'utf8')).toBe('garden\n');
    expect(readFileSync(join(stage, 'workspace/SOUL.md'), 'utf8')).toBe('# soul');
    // the control-plane host path is NOT mounted into the remote container
    expect(log).not.toContain('/home/me/docs:/home/me/docs');
    // and everything still targeted the remote daemon
    expect(log.split('\n').filter(Boolean).every((l) => l.startsWith(`-H ${HOST} `))).toBe(true);
  });
});

// 2026-09-30: a Google refresh token or a deploy key rode `docker exec … bash
// -c '<script>'`, readable by any local user's ps. A secret script goes over stdin.
describe('execShell with a secret sends the script over stdin', () => {
  it('starts a capability probe with the image shell by absolute path and ignores shell startup files', async () => {
    await provider.execShell('rt-1', 'true', { secret: true, imageShell: true });
    expect(procs.files.at(-1)?.argv.slice(-3)).toEqual(['/bin/bash', '-p', '-s']);
  });

  it('argv carries no script; bash -s runs it whole, with nothing left for its commands to read', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-stdin-'));
    const log = join(d, 'argv'), input = join(d, 'stdin');
    const stdinStub = join(d, 'docker');
    writeFileSync(stdinStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncat > ${JSON.stringify(input)}\necho done\n`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stdinStub, image: 'test-image:latest' });
    const secret = ['made', 'up', 'refresh', 'value'].join('-');
    const b64 = Buffer.from(secret).toString('base64');
    const script = [
      'set -e',
      `trap 'echo cleaned' EXIT`,
      `echo ${JSON.stringify(b64)} | base64 -d > "$OUT"`,
      // A command that reads stdin must not swallow the rest of the script.
      'read -r line || echo no-input',
      "cat <<'EOT'",
      'heredoc-ok',
      'EOT',
      'false',
      'echo not-reached',
    ].join('\n');
    const res = await p.execShell('rt-1', script, { secret: true });
    expect(res.code).toBe(0);
    const args = readFileSync(log, 'utf8');
    expect(args).toMatch(/^exec -i \S+ bash -s$/m);
    expect(args).not.toContain(b64);
    // What the container's bash would read: run it the same way here.
    const out = join(d, 'out');
    const shell = fixtureShell(d, ['bash', 'base64', 'cat']);
    const r = spawnSync('bash', ['-s'], { ...shell, input: readFileSync(input, 'utf8'), encoding: 'utf8', env: { ...shell.env, OUT: out } });
    expect(readFileSync(out, 'utf8')).toBe(secret);
    expect(r.stdout).toBe('no-input\nheredoc-ok\ncleaned\n');
    expect(r.status).not.toBe(0); // set -e still ends it at `false`
    // Without `secret`, the old argv form (non-secret scripts are unchanged).
    await provider.execShell('rt-1', 'echo hi');
    expect(argv()).toMatch(/^exec \S+ bash -c echo hi$/m);
  });
});

describe('a remote machine that is asleep or offline answers at once (2026-10-05)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acl-reach-'));
  const LOG = join(dir, 'argv.log');
  const stub = join(dir, 'docker');
  writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(LOG)}\necho running\nexit 0\n`, { mode: 0o755 });
  chmodSync(stub, 0o755);
  const ran = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
  beforeEach(() => writeFileSync(LOG, ''));

  it('where it is reached: ssh (22 unless given), tcp; anything else is not probed', () => {
    expect(remoteTarget('ssh://laptop.local')).toEqual({ host: 'laptop.local', port: 22 });
    expect(remoteTarget('ssh://runner@10.0.0.9:2222')).toEqual({ host: '10.0.0.9', port: 2222 });
    expect(remoteTarget('tcp://10.0.0.9:2376')).toEqual({ host: '10.0.0.9', port: 2376 });
    expect(remoteTarget('unix:///var/run/docker.sock')).toBeUndefined();
  });

  it('down: no docker call is made; status is unknown (never "gone"), exec is a timeout, streams and copies fail at once', async () => {
    let probes = 0;
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://runner@10.0.0.9', reachProbe: async () => { probes++; return false; } });
    // "At once" is without waiting on a timer: here none fires (faked, never moved), so a call that waited for
    // its time limit would never answer, and fails after 10 s of the real clock instead, saying which. A
    // budget of the wall clock (2 s) failed on a loaded machine for work that waits on nothing (HB-1631).
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate'] });
    const atOnce = <T,>(what: string, call: Promise<T>) => Promise.race([call, new Promise<never>((_, no) => { realSetTimeout(() => no(new Error(`${what} waited on a timer: it did not fail at once`)), 10_000).unref(); })]);
    try {
      expect(await atOnce('reachable()', p.reachable())).toBe(false);
      expect((await atOnce('status()', p.status('docker://hatchabot-kitchen-helper-df918a55'))).phase).toBe('unknown');
      const r = await atOnce('execShell()', p.execShell('docker://hatchabot-kitchen-helper-df918a55', 'true'));
      expect(r).toMatchObject({ code: 1, timedOut: true, unreachable: true });
      await expect(atOnce('importState()', p.importState('docker://hatchabot-kitchen-helper-df918a55', Buffer.from('')))).rejects.toMatchObject({ userMessage: expect.stringContaining("isn't answering") });
      const stream = p.streamFromVolume('docker://hatchabot-kitchen-helper-df918a55', ['cat', 'x']);
      // Its own error, not the 10 s backstop's (either would be "truthy").
      await expect(atOnce('streamFromVolume()', new Promise((_, reject) => stream.on('error', reject)))).rejects.not.toThrow('did not fail at once');
    } finally {
      vi.useRealTimers();
    }
    expect(ran()).toEqual([]);
    expect(probes).toBe(1); // remembered: one probe for all of these
  });

  it('calls that ask while a probe is out wait for that one probe and share its answer (HB-1622 review)', async () => {
    let probes = 0;
    let answer!: (up: boolean) => void;
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://runner@10.0.0.9', reachProbe: () => { probes++; return new Promise<boolean>((r) => { answer = r; }); } });
    const asks = [p.reachable(), p.reachable(), p.reachable()];
    await vi.waitFor(() => expect(probes).toBe(1));
    answer(false);
    expect(await Promise.all(asks)).toEqual([false, false, false]);
    expect(probes).toBe(1);
    expect(ran()).toEqual([]);
  });

  it('back up: the next probe after the down window lets calls through', async () => {
    let up = false, probes = 0;
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://runner@10.0.0.9', reachProbe: async () => { probes++; return up; } });
    expect(await p.reachable()).toBe(false);
    up = true;
    expect(await p.reachable()).toBe(false); // still inside the 30 s it is remembered
    const real = Date.now;
    try {
      Date.now = () => real() + 31_000;
      expect(await p.reachable()).toBe(true);
      await p.execShell('docker://hatchabot-kitchen-helper-df918a55', 'true');
    } finally { Date.now = real; }
    expect(probes).toBe(2);
    expect(ran().length).toBe(1);
  });

  it('this machine is never probed', async () => {
    let probes = 0;
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', reachProbe: async () => { probes++; return false; } });
    expect(await p.reachable()).toBe(true);
    await p.execShell('docker://hatchabot-kitchen-helper-df918a55', 'true');
    expect(probes).toBe(0);
    expect(ran().length).toBe(1);
  });

  it('the connect test: a listening port answers, a closed one does not', async () => {
    const srv = createServer((c) => c.destroy());
    // Outside the kernel's ephemeral range: once closed, no other test's listen(0) can be handed it (HB-0505).
    // The first port it is given is held, so choosing again is shown every run.
    const held = await heldPort();
    const port = await listenOnFreePort(srv, { choose: firstThen(held.port) }).finally(() => held.release());
    expect(port).not.toBe(held.port);
    expect(await tcpReachable('127.0.0.1', port, 2000)).toBe(true);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await tcpReachable('127.0.0.1', port, 2000)).toBe(false);
  });
});

describe('exporting a volume that is not there (2026-10-09)', () => {
  /** A docker stub that records its argv and knows no volume. */
  function noVolume() {
    const d = mkdtempSync(join(tmpdir(), 'acl-novol-'));
    const log = join(d, 'argv.log');
    const bin = join(d, 'docker');
    writeFileSync(bin,
      '#!/usr/bin/env bash\n' +
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}\n` +
      'if [ "$1" = volume ] && [ "$2" = inspect ]; then echo "Error response from daemon: get x-vol: no such volume" >&2; exit 1; fi\n' +
      'exit 0\n', { mode: 0o755 });
    chmodSync(bin, 0o755);
    return { p: new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' }), argv: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
  }

  it('fails clearly instead of creating it empty and exporting nothing', async () => {
    const { p, argv } = noVolume();
    await expect(p.exportState('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper')).rejects.toThrow(/does not exist/);
    expect(argv()).not.toMatch(/^run /m); // no one-shot that would have created the volume
  });

  it('a portable copy from a machine without its volume keeps the wrong-machine words, asked before its image (HB-1855)', async () => {
    const { p, argv } = noVolume();
    const portable = { slug: 'kitchen-helper', purpose: 'keep', registrationOnly: false } as const;
    const err = await p.inspectPortableState('docker://hatchabot-kitchen-helper-df918a55', portable).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VolumeGoneError);
    expect((err as ProviderError).userMessage).toBe("This agent's data isn't on that machine, so nothing was copied.");
    expect(argv()).not.toMatch(/^inspect /m);
    expect(argv()).not.toMatch(/^run /m);
  });

  it('a portable copy when Docker does not answer says what main said, never to Start or Rebuild (HB-1855)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-down-'));
    const bin = join(d, 'docker');
    writeFileSync(bin, '#!/usr/bin/env bash\necho "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2\nexit 1\n', { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
    const portable = { slug: 'kitchen-helper', purpose: 'keep', registrationOnly: false } as const;
    const ref = 'docker://hatchabot-kitchen-helper-df918a55';
    const [inspected, exported] = await Promise.all([p.inspectPortableState(ref, portable).catch((e: unknown) => e), p.exportState(ref, portable).catch((e: unknown) => e)]);
    for (const err of [inspected, exported]) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).userMessage).not.toMatch(/Start or Rebuild|which image/);
    }
  });

  it('a read-only look inside reports the volume missing instead of creating it (HB-0332)', async () => {
    const { p, argv } = noVolume();
    const res = await p.execShellOnVolume('docker://hatchabot-kitchen-helper-df918a55', 'find . -type f', { readOnly: true });
    expect(res).toMatchObject({ code: 1, volumeMissing: true });
    expect(argv()).toMatch(/^volume inspect --format \{\{\.Name\}\} hatchabot-kitchen-helper-df918a55-vol$/m);
    expect(argv()).not.toMatch(/^run /m);
    const { listInspectableFiles } = await import('../src/orchestrator/diagnostics/inspect.js');
    await expect(listInspectableFiles(p, 'docker://hatchabot-kitchen-helper-df918a55', 'kitchen-helper')).rejects.toThrow(/volume is gone/);
  });

  it('a run goes on as before when the volume is there, asking first whether it reads or writes (HB-0373)', async () => {
    // A volume no other test here writes: the first write to it looks.
    await provider.execShellOnVolume('docker://hatchabot-kitchen-helper-0f0f0f01', 'true', { readOnly: true });
    expect(argv()).toMatch(/^volume inspect .*\n.*run --rm .*hatchabot-kitchen-helper-0f0f0f01-vol:\/home\/node:ro /m);
    writeFileSync(LOG, '');
    await provider.execShellOnVolume('docker://hatchabot-kitchen-helper-0f0f0f01', 'true');
    // A write looks for a writer an earlier call left first (HB-0509), the first time after start-up; a read does not.
    expect(argv()).toMatch(/^volume inspect .*\nps -a --filter volume=hatchabot-kitchen-helper-0f0f0f01-vol .*\n.*run --rm .*hatchabot-kitchen-helper-0f0f0f01-vol:\/home\/node /m);
  });

  it('a write, an upload, a download and a workspace copy all say it is gone and never make it (HB-0373)', async () => {
    const { p, argv: seen } = noVolume();
    const ref = 'docker://hatchabot-kitchen-helper-df918a55';
    expect(await p.execShellOnVolume(ref, 'openclaw models set x')).toMatchObject({ code: 1, volumeMissing: true, stderr: expect.stringMatching(/volume is gone/) });
    expect(await p.writeToVolume(ref, ['sh', '-c', 'cat > /home/node/x'], Buffer.from('x'))).toMatchObject({ code: 1, volumeMissing: true });
    await expect(p.importWorkspace(ref, 'kitchen-helper', Buffer.from('x'))).rejects.toThrow(/does not exist/);
    const failed = await new Promise<Error>((resolve, reject) => {
      const s = p.streamFromVolume(ref, ['tar', 'c', '.']);
      s.on('error', resolve);
      s.on('end', () => reject(new Error('a download of a missing volume ended as a good, empty one')));
      s.resume();
    });
    expect(failed).toBeInstanceOf(VolumeGoneError);
    expect(seen()).not.toMatch(/^run /m);
  });

  it('a daemon that did not answer the check is not "gone"', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-novol-'));
    const bin = join(d, 'docker');
    writeFileSync(bin, '#!/usr/bin/env bash\nif [ "$1" = volume ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi\nexit 0\n', { mode: 0o755 });
    const res = await new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' }).execShellOnVolume('docker://hatchabot-kitchen-helper-df918a55', 'true');
    expect(res.code).toBe(1);
    expect(res.volumeMissing).toBeUndefined();
    expect(res.stderr).toMatch(/Cannot connect/);
  });

  it('a download still streams when the volume is there, and a reader gone before the check starts nothing', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-stream-'));
    const log = join(d, 'argv.log');
    const bin = join(d, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nif [ "$1" = run ]; then printf 'bytes'; fi\nexit 0\n`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
    const ref = 'docker://hatchabot-kitchen-helper-df918a55';
    const chunks: Buffer[] = [];
    for await (const c of p.streamFromVolume(ref, ['cat', 'x'])) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('bytes');
    writeFileSync(log, '');
    const [asked, started] = [procs.files.length, procs.spawned.length];
    const gone = p.streamFromVolume(ref, ['cat', 'x']);
    gone.destroy();
    // Its volume check answered, and the turn after it (where a download is started or not) gone by.
    const check = await until("the gone reader's volume check", () => procs.files.slice(asked).find((f) => f.argv.includes('volume') && f.argv.includes('inspect')));
    await check!.done.catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(procs.spawned.slice(started), 'no docker run was started for a reader gone').toEqual([]);
    expect(readFileSync(log, 'utf8')).not.toMatch(/^run /m);
  });

  it('exports as before when the volume is there', async () => {
    await provider.exportState('df918a55-88cd-4d00-a17c-b8415a26ceb6/kitchen-helper');
    expect(argv()).toMatch(/^volume inspect /m);
    expect(argv()).toMatch(/^run .*:\/vol:ro alpine tar cz/m);
    expect(argv()).not.toContain('--exclude=./.openclaw/openclaw.json*');
    // As exportAgent calls it: with the image its read-only preflight ran on (HB-1855: never the default image).
    await provider.exportState('docker://hatchabot-kitchen-helper-df918a55', { slug: 'kitchen-helper', purpose: 'run-elsewhere', registrationOnly: true, image: 'test-image:latest' });
    expect(argv()).toMatch(/--entrypoint node /);
    expect(argv()).toContain('/vol write ');
  });
});

describe('a download stream from a volume (#178)', () => {
  /** A docker stub whose one-shot prints part of a file, then exits `code`. */
  function streaming(code: number) {
    const d = mkdtempSync(join(tmpdir(), 'acl-stream-'));
    const bin = join(d, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash\nif [ "$1" = volume ]; then exit 0; fi\nprintf 'first half'\necho 'cat: read error' >&2\nexit ${code}\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
    return new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
  }
  const drain = async (s: NodeJS.ReadableStream) => { let got = ''; for await (const c of s) got += String(c); return got; };

  it('a copy that fails half-way errors instead of ending as a good, short download', async () => {
    const s = streaming(1).streamFromVolume('docker://hatchabot-kitchen-helper-df918a55', ['cat', 'x']);
    await expect(drain(s)).rejects.toThrow(/exit 1: cat: read error/);
  });

  it('a copy that finishes ends with every byte', async () => {
    const s = streaming(0).streamFromVolume('docker://hatchabot-kitchen-helper-df918a55', ['cat', 'x']);
    expect(await drain(s)).toBe('first half');
  });
});

describe('HB-0065: a pre-rename daemon gets the new image name before the seed runs in it', () => {
  it('inspects the legacy-only runner image without creating the alias', async () => {
    const dd = tempDir('legacy-runner-');
    const log = join(dd, 'calls');
    const cli = join(dd, 'docker');
    writeFileSync(cli, `#!/bin/bash
echo "$*" >> ${JSON.stringify(log)}
case "\${!#}" in
  agentclaw-runtime:latest) echo 'legacy-image|2026.9.6';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: cli, image: 'hatchabot-runtime:latest', host: 'ssh://runner@fixture', reachProbe: async () => true });
    expect(await provider.currentImageInfo()).toMatchObject({ imageId: 'legacy-image', openclawVersion: '2026.9.6' });
    expect(readFileSync(log, 'utf8')).not.toMatch(/ tag /);
  });

  it('tags agentclaw-runtime:<tag> as hatchabot-runtime:<tag> before the seed one-shot', async () => {
    const dd = mkdtempSync(join(tmpdir(), 'acl-legacy-alias-'));
    const log = join(dd, 'argv.log');
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$*" in "image inspect --format {{.Id}} hatchabot-runtime:"*) exit 1;; esac\nexit 0\n`, { mode: 0o755 });
    await new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'hatchabot-runtime:2026.9.6-1' }).provision(spec() as any);
    const lines = readFileSync(log, 'utf8').split('\n');
    const tag = lines.findIndex((l) => l === 'tag agentclaw-runtime:2026.9.6-1 hatchabot-runtime:2026.9.6-1');
    const seedRun = lines.findIndex((l) => l.startsWith('run ') && l.includes('seed.sh'));
    expect(tag).toBeGreaterThanOrEqual(0);
    expect(seedRun).toBeGreaterThan(tag);
  });
});

describe('HB-0029: a tcp:// runner is spoken to over verified TLS only', () => {
  it('every docker call to a tcp:// endpoint carries --tlsverify; ssh:// does not', async () => {
    const dd = mkdtempSync(join(tmpdir(), 'acl-tcp-tls-'));
    const log = join(dd, 'argv.log');
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    const reachProbe = async () => true;
    await new LocalDockerProvider({ volumeEvent: () => {}, docker: st, host: 'tcp://10.0.0.9:2376', reachProbe }).status('kitchen-helper-df918a55');
    await new LocalDockerProvider({ volumeEvent: () => {}, docker: st, host: 'ssh://runner@10.0.0.9', reachProbe }).status('kitchen-helper-df918a55');
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.filter((l) => l.startsWith('-H tcp://')).every((l) => l.startsWith('-H tcp://10.0.0.9:2376 --tlsverify '))).toBe(true);
    expect(lines.some((l) => l.startsWith('-H tcp://'))).toBe(true);
    expect(lines.filter((l) => l.startsWith('-H ssh://')).some((l) => l.includes('--tlsverify'))).toBe(false);
    expect(remoteTarget('tcp://10.0.0.9')).toEqual({ host: '10.0.0.9', port: 2376 });
  });
});

describe('HB-0050: info() does not run docker inspect on every poll', () => {
  it('a second ask within the window, or one at the same moment, reuses the answer; start, stop and provision forget it', async () => {
    const dd = mkdtempSync(join(tmpdir(), 'acl-info-cache-'));
    const log = join(dd, 'argv.log');
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$1" in inspect) echo 'sha256:abc|2026.9.6|telegram|3|hatchabot-agents,|2026-10-20T08:00:00Z||||0|2026-10-20T08:00:01Z|0|0|abcdef123456|0';; esac\nexit 0\n`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const ref = 'kitchen-helper-df918a55';
    const inspects = () => readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('inspect -f {{.Image}}')).length;
    const [a, b] = await Promise.all([p.info(ref), p.info(ref)]);
    expect(a.openclawVersion).toBe('2026.9.6');
    expect(b.imageId).toBe('sha256:abc');
    expect((await p.info(ref)).containerGen).toBe(3);
    expect(inspects()).toBe(1);
    await p.stop(ref);
    await p.info(ref);
    expect(inspects()).toBe(2);
    await p.start(ref);
    await p.info(ref);
    expect(inspects()).toBe(3);
  });
});

describe('info() reads the zone a container\'s clock keeps from the inspection it already makes (HB-2193)', () => {
  it.each([['TZ=America/Toronto', 'America/Toronto'], ['', 'UTC'], ['TZ=', 'UTC']])('an environment with %j', async (entry, zone) => {
    const dd = mkdtempSync(join(tmpdir(), 'acl-info-zone-'));
    const log = join(dd, 'argv.log');
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$1" in inspect) echo 'sha256:abc|2026.9.6|telegram|3|hatchabot-agents,|2026-10-20T08:00:00Z||||0|2026-10-20T08:00:01Z|0|0|abcdef123456|0|${entry}';; esac\nexit 0\n`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const info = await p.info('kitchen-helper-df918a55');
    expect(info).toMatchObject({ containerGen: 3, memorySwapLimitBytes: 0 });
    expect(info.timeZone).toBe(zone);
    // Its environment holds keys: only the TZ entry is asked for, and in the one inspection.
    const asked = readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('inspect '));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{.}}{{end}}{{end}}');
    expect(asked[0]!.match(/Config\.Env/g)).toHaveLength(1);
  });
});

describe('info() keeps only an answer, for its window from the start (HB-1622)', () => {
  it('an inspect that failed is asked again at once; one that answered, not until twenty seconds have passed', async () => {
    const dd = mkdtempSync(join(tmpdir(), 'acl-info-keep-'));
    const log = join(dd, 'argv.log'), failOnce = join(dd, 'fail-once');
    writeFileSync(failOnce, '');
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncase "$1" in inspect) if [ -e ${JSON.stringify(failOnce)} ]; then rm -f ${JSON.stringify(failOnce)}; exit 1; fi; echo 'sha256:abc|2026.9.6|telegram|3|hatchabot-agents,|2026-10-20T08:00:00Z||||0|2026-10-20T08:00:01Z|0|0|abcdef123456|0';; esac\nexit 0\n`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const ref = 'kitchen-helper-df918a55';
    const inspects = () => readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('inspect -f {{.Image}}')).length;
    let now = 7_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect((await p.info(ref)).imageId).toBeUndefined();
      expect((await p.info(ref)).imageId).toBe('sha256:abc');
      expect(inspects()).toBe(2);
      now += 19_999;
      await p.info(ref);
      expect(inspects()).toBe(2);
      now += 2;
      await p.info(ref);
      expect(inspects()).toBe(3);
    } finally { clock.mockRestore(); rmSync(dd, { recursive: true, force: true }); }
  });
});

describe('HB-0278: an info() failure the caller handles does not end the process', () => {
  it('a missing docker binary rejects info() once, with no second, unhandled rejection', () => {
    const dd = tempDir('acl-info-nodocker-');
    const mod = JSON.stringify(join(process.cwd(), 'src/providers/localDockerProvider.ts'));
    const code = `import { LocalDockerProvider } from ${mod};
const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: ${JSON.stringify(join(dd, 'no-docker-here'))} });
await p.info('kitchen-helper-df918a55').catch(() => process.stdout.write('caught\\n'));
process.once('beforeExit', () => process.stdout.write('still here\\n'));`;
    // "Still here" once the process has nothing left to do: whatever info() set off has ended by then, and a
    // rejection of it nobody handled would have ended the process first. Not a time after the catch (HB-1631).
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', code], {
      ...fixtureShell(dd, []), encoding: 'utf8', timeout: 30_000,
    });
    if (r.error) throw r.error;
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/Docker is not available/);
    expect(r.stdout).toBe('caught\nstill here\n');
  });
});

describe('HB-0331: a rootless runner gets the rootless host address and a loopback door', () => {
  function runner(securityOptions: string) {
    const dd = mkdtempSync(join(tmpdir(), 'acl-rootless-runner-'));
    const st = join(dd, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash
case "$*" in
  *" info --format "*) echo 'Ubuntu 24.04 LTS|${securityOptions}' ;;
  *" network inspect bridge "*) echo '172.17.0.1' ;;
esac
exit 0
`, { mode: 0o755 });
    return new LocalDockerProvider({ volumeEvent: () => {}, docker: st, host: 'ssh://runner@10.0.0.9', reachProbe: async () => true });
  }
  it('rootless: no bridge address to bind, and agents reach the runner at 10.0.2.2', async () => {
    const p = runner('[name=seccomp,profile=builtin name=rootless name=cgroupns]');
    expect(await p.rootless()).toBe(true);
    expect(await p.hostGatewayAddress()).toBeUndefined();
    expect(await p.hostAliasTarget()).toBe('10.0.2.2');
    expect(await p.hostAddressForAgents()).toBe('10.0.2.2');
  });
  it('a runner under root Docker keeps its bridge gateway and host-gateway', async () => {
    const p = runner('[name=seccomp,profile=builtin name=cgroupns]');
    expect(await p.hostGatewayAddress()).toBe('172.17.0.1');
    expect(await p.hostAliasTarget()).toBe('host-gateway');
    expect(await p.hostAddressForAgents()).toBe('172.17.0.1');
  });
  it('HATCHABOT_DOCKER_ROOTLESS speaks for this machine only: a runner is always asked', async () => {
    vi.stubEnv('HATCHABOT_DOCKER_ROOTLESS', '0');
    try {
      expect(await runner('[name=rootless]').rootless()).toBe(true);
      vi.stubEnv('HATCHABOT_DOCKER_ROOTLESS', '1');
      expect(await runner('[name=seccomp]').rootless()).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('HB-1718: the gateway read tells "Docker did not answer" apart from "nothing to bind"', () => {
  /**
   * This machine's docker client: while `down` exists the daemon does not
   * answer (what docker's client says then), afterwards it answers as a root
   * daemon whose bridge has `gateway`. Every call is kept.
   */
  function machine(opts: { platform: NodeJS.Platform; gateway?: string; env?: NodeJS.ProcessEnv; bridgeError?: string }) {
    const d = tempDir('hb-gateway-read-');
    const down = join(d, 'down');
    const log = join(d, 'argv.log');
    const bin = join(d, 'docker');
    writeFileSync(down, '');
    writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$1 $2" >> ${JSON.stringify(log)}
if [ -e ${JSON.stringify(down)} ]; then
  echo 'failed to connect to the docker API at unix:///made-up/docker.sock; check if the path is correct and if the daemon is running' >&2
  exit 1
fi
case "$1 $2" in
  "info --format") echo 'Ubuntu 24.04.3 LTS|[name=seccomp,profile=builtin]' ;;
  "network inspect") ${opts.bridgeError ? `echo ${JSON.stringify(opts.bridgeError)} >&2; exit 1` : `echo ${JSON.stringify(opts.gateway ?? '172.17.0.1')}`} ;;
esac
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', env: { PATH: '/usr/bin:/bin', ...opts.env }, platform: opts.platform });
    return { p, answer: () => rmSync(down), calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(Boolean) };
  }

  it('rootful Linux before its daemon answers: the read fails, saying Docker did not answer, and the gateway once it does', async () => {
    const m = machine({ platform: 'linux' });
    const unread = await m.p.hostGatewayAddress().then((at) => ({ at }), (err: unknown) => err);
    expect(unread).toBeInstanceOf(ProviderError);
    expect((unread as ProviderError).userMessage).toBe('Docker did not answer. Try again once it is running.');
    expect((unread as Error).message).toMatch(/failed to connect to the docker API/);
    // Where the agents reach this machine is no more known than where to bind.
    await expect(m.p.hostAddressForAgents()).rejects.toBeInstanceOf(ProviderError);
    m.answer();
    expect(await m.p.hostGatewayAddress()).toBe('172.17.0.1');
    expect(await m.p.hostAddressForAgents()).toBe('172.17.0.1');
  });

  it('on the docker context the start pinned, which later starts keep, the words name it and both ways on: start that Docker, or move Hatchabot with DOCKER_CONTEXT in .env (HB-1732)', async () => {
    const m = machine({ platform: 'linux', env: { DOCKER_CONTEXT: 'default' } });
    const words = 'Docker did not answer on the docker context "default", the one Hatchabot runs its agents on. Start that Docker; or, to move Hatchabot to another, set DOCKER_CONTEXT=<its context> in .env and restart Hatchabot (its agents\' containers and volumes stay on the Docker they were made on).';
    const unread = await m.p.hostGatewayAddress().then((at) => ({ at }), (err: unknown) => err);
    expect((unread as ProviderError).userMessage).toBe(words);
    const peers = await m.p.loopbackPeers().then((at) => ({ at }), (err: unknown) => err);
    expect((peers as ProviderError).userMessage).toBe(words);
    m.answer();
    expect(await m.p.hostGatewayAddress()).toBe('172.17.0.1');
  });

  // The way on names the script that writes the service's PATH there: the systemd unit's on Linux, the launchd job's on a Mac
  // (review 1 #4). Patterns, not runs of the scripts.
  const LINUX_WAY = /Run scripts\/install-service\.sh again, which writes the service's PATH, then restart Hatchabot\.$/;
  const MAC_WAY = /Run scripts\/setup-host\.sh again, in a Terminal where docker works, which writes the launchd job's PATH and starts Hatchabot again\.$/;
  it.each([
    ['not on the service\'s PATH', 'linux', 'missing', 'cannot find'],
    ['not executable for its user', 'linux', 'not-executable', 'is not allowed to run'],
    ['not on the launchd job\'s PATH, on a Mac', 'darwin', 'missing', 'cannot find'],
    ['not executable for its user, on a Mac', 'darwin', 'not-executable', 'is not allowed to run'],
  ] as const)('a docker client the service cannot run (%s) is not a Docker that did not answer: the door\'s read and the sign-in\'s both say what to do, the door\'s refusal carries it, and once the client runs a daemon that does not answer is said as that (HB-1721)', async (_why, platform, kind, says) => {
    const d = tempDir('hb-client-unrun-');
    const bin = join(d, 'docker');
    if (kind === 'not-executable') writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', env: { PATH: '/usr/bin:/bin' }, platform });
    const way = platform === 'darwin' ? MAC_WAY : LINUX_WAY;
    const said = `Hatchabot's service ${says} the docker command ("${bin}"), so it cannot reach Docker at all. `;
    const peers = await p.loopbackPeers().then((at) => ({ at }), (err: unknown) => err);
    expect(peers).toBeInstanceOf(ProviderError);
    const words = (peers as ProviderError).userMessage;
    expect(words.startsWith(said), words).toBe(true);
    expect(words).toMatch(way);
    expect((peers as Error).message).toMatch(/^the docker client could not be run, so Docker was not asked whether it is rootless or Docker Desktop: docker unavailable: /);
    if (platform === 'linux') {
      const unread = await p.hostGatewayAddress().then((at) => ({ at }), (err: unknown) => err);
      expect(unread).toBeInstanceOf(ProviderError);
      expect((unread as ProviderError).userMessage).toBe(words);
      expect((unread as Error).message).toMatch(/^docker unavailable: /);
      const door = await opsDoorCandidates({ hostAddresses: p }).then((at) => ({ at }), (err: unknown) => err);
      expect(door).toBeInstanceOf(OpsDoorUnread);
      expect((door as OpsDoorUnread).userMessage).toBe(`${OPS_DOOR_UNOPENED} ${words}`);
    } else {
      // A Mac's Docker runs in a VM: its door takes loopback without asking (HB-1718), client or not.
      expect(await p.hostGatewayAddress()).toBeUndefined();
    }
    // The client made runnable while Hatchabot runs, its daemon down: no longer the client's words (review 1 #6).
    writeFileSync(bin, "#!/bin/sh\necho 'Cannot connect to the Docker daemon at unix:///made-up/docker.sock. Is the docker daemon running?' >&2\nexit 1\n", { mode: 0o755 });
    chmodSync(bin, 0o755);
    const down = await p.loopbackPeers().then((at) => ({ at }), (err: unknown) => err);
    expect(down).toBeInstanceOf(ProviderError);
    expect((down as Error).message).toMatch(/^docker did not answer whether it is rootless or Docker Desktop: Cannot connect to the Docker daemon/);
    expect((down as ProviderError).userMessage).toBe('Docker did not answer. Try again once it is running.');
  });

  it('a daemon that answers with an error of its own (no `bridge` network): nothing to bind, as before, so a build keeps its fallback address', async () => {
    const m = machine({ platform: 'linux', bridgeError: 'Error response from daemon: network bridge not found' });
    m.answer();
    expect(await m.p.hostGatewayAddress()).toBeUndefined();
    expect(await m.p.hostAddressForAgents()).toBeUndefined();
    expect(m.calls()).toContain('network inspect');
  });

  it('a daemon that answers with a bridge that has no IPv4 gateway: nothing to bind', async () => {
    const m = machine({ platform: 'linux', gateway: 'fd00:made:up::1' });
    m.answer();
    expect(await m.p.hostGatewayAddress()).toBeUndefined();
  });

  it.each(['darwin', 'win32'] as const)('%s: Docker is in a VM, so nothing to bind, answered or not, and Docker is not asked', async (platform) => {
    const m = machine({ platform });
    expect(await m.p.hostGatewayAddress()).toBeUndefined();
    expect(m.calls()).toEqual([]);
    // HATCHABOT_DOCKER_DESKTOP=0 says it is not Desktop: then Docker is asked like anywhere else.
    const said = machine({ platform, env: { HATCHABOT_DOCKER_DESKTOP: '0' } });
    await expect(said.p.hostGatewayAddress()).rejects.toBeInstanceOf(ProviderError);
    said.answer();
    expect(await said.p.hostGatewayAddress()).toBe('172.17.0.1');
  });

  /** A local docker whose `network inspect` runs `body`; every other call exits 0 saying nothing. */
  function inspectStub(body: string) {
    const d = tempDir('hb-gateway-inspect-');
    const bin = join(d, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash
case "$1 $2" in
  "info --format") echo 'Ubuntu 24.04.3 LTS|[name=seccomp,profile=builtin]' ;;
  "network inspect") ${body} ;;
esac
exit 0
`, { mode: 0o755 });
    return new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', env: { PATH: '/usr/bin:/bin' }, platform: 'linux' });
  }

  it('a client killed by a signal, saying nothing: the read fails, not "nothing to bind"', async () => {
    const p = inspectStub('kill -9 $$');
    await expect(p.hostGatewayAddress()).rejects.toBeInstanceOf(ProviderError);
  });

  it('a daemon that hangs past the timeout: the read fails, saying Docker did not answer', async () => {
    const p = inspectStub('sleep 5');
    const prev = process.env.HATCHABOT_DOCKER_TIMEOUT_MS;
    process.env.HATCHABOT_DOCKER_TIMEOUT_MS = '200';
    try {
      const err = await p.hostGatewayAddress().then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).userMessage).toMatch(/Docker did not answer/);
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_DOCKER_TIMEOUT_MS;
      else process.env.HATCHABOT_DOCKER_TIMEOUT_MS = prev;
    }
  });

  it('a runner that is away: the read fails, not "nothing to bind"', async () => {
    const d = tempDir('hb-gateway-runner-');
    const bin = join(d, 'docker');
    writeFileSync(bin, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, host: 'ssh://runner@10.0.0.9', reachProbe: async () => false });
    await expect(p.hostGatewayAddress()).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('HB-0977: which daemon a runner reaches is asked each time, never remembered', () => {
  /** A docker whose `info` answers what the file `daemon` holds, or fails when there is none. */
  function world() {
    const d = mkdtempSync(join(tmpdir(), 'acl-daemon-id-'));
    const answer = join(d, 'daemon');
    const log = join(d, 'argv.log');
    const bin = join(d, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  *"info --format"*) [ -f ${JSON.stringify(answer)} ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }; cat ${JSON.stringify(answer)} ;;
esac
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', host: 'ssh://runner@10.0.0.9', reachProbe: async () => true });
    const asked = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter((l) => l.includes('info --format {{.ID}}')).length;
    return { p, asked, says: (id: string | undefined) => (id === undefined ? rmSync(answer, { force: true }) : writeFileSync(answer, `${id}\n`)) };
  }

  it('the address repointed at another machine: its own ID, not the one it had', async () => {
    const w = world();
    w.says('made-up-daemon-one');
    expect(await w.p.daemonId()).toBe('made-up-daemon-one');
    w.says('made-up-daemon-two');
    expect(await w.p.daemonId()).toBe('made-up-daemon-two');
    expect(w.asked()).toBe(2);
  });

  it('a daemon that no longer answers is not vouched for by an earlier answer', async () => {
    const { machineAnswers } = await import('../src/orchestrator/transfer/moveHost.js');
    const w = world();
    w.says('made-up-daemon-one');
    expect(await machineAnswers(w.p)).toBe(true);
    w.says(undefined);
    await expect(w.p.daemonId()).rejects.toMatchObject({ userMessage: "Couldn't reach that host's Docker daemon." });
    expect(await machineAnswers(w.p)).toBe(false);
  });
});

describe('HB-1057: a runner is probed where its ssh connects, not where its name says', () => {
  /** An ssh that logs its argv and, for -G, says `config` (or fails when that is undefined). */
  function sshSays(config: string | undefined) {
    const d = mkdtempSync(join(tmpdir(), 'acl-ssh-g-'));
    const log = join(d, 'argv.log');
    const ssh = join(d, 'ssh');
    writeFileSync(ssh, `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
${config === undefined ? 'process.exit(255);' : `process.stdout.write(${JSON.stringify(config)});`}
`, { mode: 0o755 });
    return { ssh, argv: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []) };
  }
  async function listening() {
    const srv = createServer((c) => c.destroy());
    const held = await heldPort();
    const port = await listenOnFreePort(srv, { choose: firstThen(held.port) }).finally(() => held.release());
    return { port, close: () => new Promise<void>((r) => srv.close(() => r())) };
  }

  it('a Host alias with its own HostName and Port: reached there, and docker is asked', async () => {
    const srv = await listening();
    try {
      const s = sshSays(`user runner\nhostname 127.0.0.1\nport ${srv.port}\naddressfamily any\n`);
      writeFileSync(LOG, '');
      const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://fixture-alias.invalid', ssh: s.ssh });
      expect(await p.reachable()).toBe(true);
      expect((await p.execShell('docker://hatchabot-kitchen-helper-df918a55', 'true')).code).toBe(0);
      expect(readFileSync(LOG, 'utf8')).toContain('-H ssh://fixture-alias.invalid exec');
      // Asked with what docker passes ssh: the name, and a port only when the address has one.
      expect(s.argv()).toEqual([['-G', 'fixture-alias.invalid']]);
    } finally { await srv.close(); }
  });

  it('through another machine (ProxyJump, ProxyCommand): not probed from here', async () => {
    for (const via of ['proxyjump jump.fixture.invalid', 'proxycommand nc -X connect %h %p']) {
      const s = sshSays(`hostname fixture-alias.invalid\nport 22\n${via}\n`);
      const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://fixture-alias.invalid', ssh: s.ssh });
      expect(await p.reachable()).toBe(true);
    }
  });

  it('ssh cannot say: the address as written, its port passed on', async () => {
    const srv = await listening();
    try {
      const s = sshSays(undefined);
      const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: `ssh://127.0.0.1:${srv.port}`, ssh: s.ssh });
      expect(await p.reachable()).toBe(true);
      expect(s.argv()).toEqual([['-G', '-p', String(srv.port), '127.0.0.1']]);
      // And one ssh routes nowhere that answers is down, as before.
      const gone = sshSays(`hostname 127.0.0.1\nport ${srv.port}\n`);
      await srv.close();
      const q = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', host: 'ssh://fixture-alias.invalid', ssh: gone.ssh });
      expect(await q.reachable()).toBe(false);
    } finally { await srv.close().catch(() => {}); }
  });

  it('the alias edited to another machine: the next probe knocks where ssh goes now', async () => {
    const before = await listening(), after = await listening();
    try {
      // An ssh whose -G answer is a file the test rewrites, as the owner edits ~/.ssh/config.
      const d = mkdtempSync(join(tmpdir(), 'acl-ssh-moved-'));
      const said = join(d, 'said'), ssh = join(d, 'ssh');
      writeFileSync(ssh, `#!${process.execPath}\nprocess.stdout.write(require('fs').readFileSync(${JSON.stringify(said)}, 'utf8'));\n`, { mode: 0o755 });
      writeFileSync(said, `hostname 127.0.0.1\nport ${before.port}\n`);
      const probe = sshReachProbe('ssh://fixture-alias.invalid', ssh);
      expect(await probe('fixture-alias.invalid', 22, 1_000)).toBe(true);
      // The VM is made again at a new address and the alias follows it; the old one is gone.
      writeFileSync(said, `hostname 127.0.0.1\nport ${after.port}\n`);
      await before.close();
      expect(await probe('fixture-alias.invalid', 22, 1_000)).toBe(true);
    } finally { await before.close().catch(() => {}); await after.close(); }
  });

  it('one ssh -G that fails: the probe knocks where ssh said last, not on the name as written (HB-1157)', async () => {
    const srv = await listening();
    const d = mkdtempSync(join(tmpdir(), 'acl-ssh-once-'));
    try {
      // An ssh whose -G answer is a file; with none there, it fails, as one killed at its limit does.
      const said = join(d, 'said'), ssh = join(d, 'ssh');
      writeFileSync(ssh, `#!${process.execPath}\nconst fs = require('fs');\nif (!fs.existsSync(${JSON.stringify(said)})) process.exit(255);\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(said)}, 'utf8'));\n`, { mode: 0o755 });
      writeFileSync(said, `hostname 127.0.0.1\nport ${srv.port}\n`);
      const probe = sshReachProbe('ssh://fixture-alias.invalid', ssh);
      expect(await probe('fixture-alias.invalid', 22, 1_000)).toBe(true);
      // Was: the alias as written, port 22 (a name that resolves nowhere), and "down".
      rmSync(said);
      expect(await probe('fixture-alias.invalid', 22, 1_000)).toBe(true);
      // Through another machine, as ssh said last: still not probed from here.
      writeFileSync(said, 'hostname 127.0.0.1\nport 22\nproxyjump jump.fixture.invalid\n');
      const through = sshReachProbe('ssh://fixture-alias.invalid', ssh);
      expect(await through('fixture-alias.invalid', 22, 1_000)).toBeUndefined();
      rmSync(said);
      expect(await through('fixture-alias.invalid', 22, 1_000)).toBeUndefined();
      // Never answered: the address as written, as before.
      const never = sshReachProbe(`ssh://127.0.0.1:${srv.port}`, ssh);
      expect(await never('127.0.0.1', srv.port, 1_000)).toBe(true);
    } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
  });
});

it('checks actual writable bind mounts on existing local agent containers before trusting the cache', async () => {
  const root = tempDir('console-mounts-');
  const docker = join(root, 'docker');
  const mounts = join(root, 'mounts.json');
  const data = join(root, 'registry'), cache = join(root, 'cache');
  const target = join(root, 'sqlite-target'), database = join(data, 'db.sqlite');
  mkdirSync(data);
  mkdirSync(target);
  writeFileSync(join(target, 'registry.sqlite'), '');
  symlinkSync(join(target, 'registry.sqlite'), database);
  writeFileSync(docker, `#!/bin/sh
case "$1:$2" in
  ps:-a) echo 'hatchabot-old-agent|' ;;
  container:inspect) cat "${mounts}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const local = new LocalDockerProvider({ volumeEvent: () => {}, docker });
  const check = () => local.checkConsoleMounts(['docker://hatchabot-old-agent'], database, cache);
  for (const source of [target, join(target, 'future'), root, data, join(data, 'other'), join(cache, 'image')]) {
    writeFileSync(mounts, JSON.stringify([{ Type: 'bind', Source: source, RW: true }]));
    await expect(check()).rejects.toThrow(/writable agent mount/);
  }
  writeFileSync(mounts, JSON.stringify([{ Type: 'bind', Source: root, RW: false }, { Type: 'bind', Source: join(root, 'shared'), RW: true }]));
  await expect(check()).resolves.toBeUndefined();
});

it.each(['local', 'runner'])('copies console bytes and their inventory from the pinned image on the %s', async machine => {
  const imageId = 'sha256:' + (machine === 'runner' ? 'b' : 'c').repeat(64);
  const dest = join(dir, 'console-fixture');
  const host = 'ssh://fixture.invalid';
  const source = machine === 'runner' ? new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, host, reachProbe: async () => true }) : provider;
  const start = procs.files.length;
  await source.copyControlUi(imageId, dest);
  const calls = procs.files.slice(start).map(call => {
    if (machine === 'local') return call.argv;
    expect(call.argv.slice(0, 2)).toEqual(['-H', host]);
    return call.argv.slice(2);
  });
  const run = calls.find(a => a[0] === 'run' && a.includes(imageId))!;
  expect(run).toEqual(expect.arrayContaining(['--pull=never', '--read-only', '--network=none', '--entrypoint', '/usr/local/bin/node']));
  const create = calls.find(a => a[0] === 'create' && a.includes(imageId))!;
  expect(create).toContain('--pull=never');
  for (const command of [run, create]) {
    const flags = command.slice(1, command.indexOf(imageId));
    expect(flags.some(arg => /^-v|^--(?:volume|mount|volumes-from|tmpfs)(?:=|$)/.test(arg))).toBe(false);
  }
  const container = create[create.indexOf('--name') + 1]!;
  expect(calls).toContainEqual(['cp', container + ':/usr/local/lib/node_modules/openclaw/dist/control-ui', dest]);
  expect(calls).toContainEqual(['rm', '-f', container]);
  await expect(source.copyControlUi('fixture:latest', dest)).rejects.toThrow();

  expect(run.slice(run.indexOf(imageId) + 1)).toEqual(['-e', CONTROL_UI_INVENTORY_SCRIPT]);
});

it('runs the production inventory on ordinary fixture files and rejects a symlink', () => {
  const cwd = tempDir('console-inventory-');
  mkdirSync(join(cwd, 'assets'));
  writeFileSync(join(cwd, 'index.html'), '');
  writeFileSync(join(cwd, 'assets', 'fixture.txt'), 'abc');
  const inventory = () => spawnSync(process.execPath, ['-e', CONTROL_UI_INVENTORY_SCRIPT], { cwd, encoding: 'utf8', env: { HOME: cwd, PATH: dirname(process.execPath) } });
  const ok = inventory();
  if (ok.error) throw ok.error;
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout)).toEqual([
    { path: 'assets/fixture.txt', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
    { path: 'index.html', size: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  ]);
  symlinkSync(join(cwd, 'index.html'), join(cwd, 'linked'));
  const invalid = inventory();
  if (invalid.error) throw invalid.error;
  expect(invalid.status).not.toBe(0);
  expect(invalid.stderr).toContain('Unexpected console file type');
});

describe('HB-1027: the container a model copy makes is a one-shot the sweep can find', () => {
  it('named and labelled; one whose removal failed is taken by the next sweep', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-copyimg-'));
    const log = join(d, 'argv.log');
    const st = join(d, 'docker');
    // Remembers what it made (its name, or a made-up id for an unnamed one) and the labels it wore;
    // the first removal fails, as a daemon that did not answer in time; ps lists what wears the label.
    writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
d=${JSON.stringify(d)}
case "$1" in
  create)
    name=$(echo "$*" | grep -oE -- '--name [^ ]+' | cut -d' ' -f2); [ -n "$name" ] || name=c0ffee000001
    echo "$*" | grep -q -- '--label hatchabot.oneshot=hatchabot ' && touch "$d/$name.labelled"
    touch "$d/$name.made"; echo "$name" ;;
  cp) printf 'made-up model' > "$3" ;;
  rm)
    if [ ! -f "$d/rm-failed" ]; then touch "$d/rm-failed"; echo 'Error response from daemon: timed out' >&2; exit 1; fi
    shift 2; for n in "$@"; do rm -f "$d/$n.made" "$d/$n.labelled"; done ;;
  ps) for f in "$d"/*.labelled; do [ -e "$f" ] && basename "$f" .labelled; done ;;
esac
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const dest = join(d, 'model.gguf.part');
    expect(await p.copyFromImage('test-image:latest', '/opt/model.gguf', dest)).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('made-up model');
    const lines = readFileSync(log, 'utf8').split('\n');
    const create = lines.find((l) => l.startsWith('create '))!;
    const name = /--name (\S+)/.exec(create)?.[1];
    expect(name).toMatch(/^hatchabot-cp-[0-9a-f]{12}$/);
    expect(create).toContain('--label hatchabot.oneshot=hatchabot ');
    expect(lines).toContain(`cp ${name}:/opt/model.gguf ${dest}`);
    // Its removal failed: it is still there, and the sweep (at boot, and every 10 minutes) removes it.
    expect(existsSync(join(d, `${name}.made`))).toBe(true);
    expect(await p.sweepOneShots({ created: true })).toBe(1);
    expect(existsSync(join(d, `${name}.made`))).toBe(false);
  });

  it('one still copying is left to its copy by the timed sweep, however long the copy takes (HB-1027 review)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-copyslow-'));
    const log = join(d, 'argv.log');
    const st = join(d, 'docker');
    // Every one-shot made ten minutes ago by the daemon's clock, never run: past ONESHOT_STALE_MS.
    // The copy waits for "go"; one left by an earlier copy of this process lies there too.
    writeFileSync(st, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
d=${JSON.stringify(d)}
case "$1" in
  create) name=$(echo "$*" | grep -oE -- '--name [^ ]+' | cut -d' ' -f2); touch "$d/$name.made"; echo "$name" ;;
  cp) touch "$d/copying"; for i in $(seq 1 100); do [ -f "$d/go" ] && break; sleep 0.05; done; printf 'made-up model' > "$3" ;;
  ps) for f in "$d"/*.made; do [ -e "$f" ] && n=$(basename "$f" .made) && echo "id-$n|${THIS_PROCESS}|$n|created"; done ;;
  info) echo 2026-01-01T00:10:00Z ;;
  container) shift 3; for id in "$@"; do echo "$id|2026-01-01T00:00:00Z|created|0001-01-01T00:00:00Z"; done ;;
  rm) shift 2; for id in "$@"; do rm -f "$d/\${id#id-}.made"; done ;;
esac
exit 0
`, { mode: 0o755 });
    writeFileSync(join(d, 'hatchabot-cp-0000000000aa.made'), '');
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' });
    const copy = p.copyFromImage('test-image:latest', '/opt/model.gguf', join(d, 'model.gguf.part'));
    for (let i = 0; i < 100 && !existsSync(join(d, 'copying')); i++) await new Promise((r) => setTimeout(r, 50));
    const name = /--name (\S+)/.exec(readFileSync(log, 'utf8').split('\n').find((l) => l.startsWith('create '))!)?.[1];
    expect(name).toMatch(/^hatchabot-cp-[0-9a-f]{12}$/);
    // The 10-minute sweep, mid-copy: the one left behind goes, the one being copied from stays.
    expect(await p.sweepOneShots({ created: true, notThisProcess: true })).toBe(1);
    expect(existsSync(join(d, 'hatchabot-cp-0000000000aa.made'))).toBe(false);
    expect(existsSync(join(d, `${name}.made`))).toBe(true);
    writeFileSync(join(d, 'go'), '');
    expect(await copy).toBe(true);
    expect(existsSync(join(d, `${name}.made`))).toBe(false);
    // Done: a next one of the same name would be swept again.
    writeFileSync(join(d, `${name}.made`), '');
    expect(await p.sweepOneShots({ created: true, notThisProcess: true })).toBe(1);
  });
});

describe('HB-1107: an agent\'s logs keep the order the container wrote them in', () => {
  // A docker whose `logs` writes the container's lines to its stdout and stderr in turn, as docker demultiplexes them.
  const logsStub = (body: string) => {
    const d = mkdtempSync(join(tmpdir(), 'acl-logs-'));
    const st = join(d, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(d, 'argv.log'))}\n[ "$1" = logs ] || exit 0\n${body}\n`, { mode: 0o755 });
    return { p: new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest' }), argv: () => readFileSync(join(d, 'argv.log'), 'utf8') };
  };

  it('stdout and stderr interleaved as written, not every stderr line after all of stdout', async () => {
    const { p, argv } = logsStub(`echo 'gateway: starting'\necho 'error: the AI source refused the key' >&2\necho 'gateway: retrying with the setup token'\necho 'warn: slow reply' >&2\necho 'gateway: ready'`);
    expect(await p.logs('docker://hatchabot-kitchen-helper-df918a55', 40)).toBe([
      'gateway: starting', 'error: the AI source refused the key', 'gateway: retrying with the setup token', 'warn: slow reply', 'gateway: ready',
    ].join('\n'));
    expect(argv()).toContain('logs --tail 40 hatchabot-kitchen-helper-df918a55');
  });

  it('what docker says when it fails is still the answer, and a missing docker is still "not available"', async () => {
    const { p } = logsStub(`echo 'Error response from daemon: No such container: hatchabot-kitchen-helper-df918a55' >&2\nexit 1`);
    expect(await p.logs('docker://hatchabot-kitchen-helper-df918a55', 40)).toBe('Error response from daemon: No such container: hatchabot-kitchen-helper-df918a55');
    const gone = new LocalDockerProvider({ volumeEvent: () => {}, docker: join(tmpdir(), 'acl-no-docker-here', 'docker'), image: 'test-image:latest' });
    await expect(gone.logs('docker://hatchabot-kitchen-helper-df918a55', 40)).rejects.toThrow(/docker unavailable/);
  });

  it('a runner\'s logs go through the same one pipe, with its connection flags', async () => {
    const d = mkdtempSync(join(tmpdir(), 'acl-logs-remote-'));
    const st = join(d, 'docker');
    writeFileSync(st, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(d, 'argv.log'))}\necho one\necho two >&2\necho three\n`, { mode: 0o755 });
    // Known up, so no probe runs: the fixture address answers nothing.
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: st, image: 'test-image:latest', host: 'tcp://runner.invalid:2376', reachProbe: async () => true });
    expect(await p.logs('docker://hatchabot-kitchen-helper-df918a55', 10)).toBe('one\ntwo\nthree');
    expect(readFileSync(join(d, 'argv.log'), 'utf8')).toMatch(/^-H tcp:\/\/runner\.invalid:2376 .*logs --tail 10 hatchabot-kitchen-helper-df918a55$/m);
  });
});

describe('HB-1114: a reader whose docker link dropped is removed, not left reading', () => {
  /**
   * A runner's docker: the volume is there, the reader's `run` prints a little
   * and then the link drops (exit 255, as the ssh under docker does), and the
   * one-shot is still running there until removed by name.
   */
  function dropping() {
    const d = mkdtempSync(join(tmpdir(), 'acl-dropped-'));
    const log = join(d, 'argv.log');
    const bin = join(d, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  *" volume inspect "*) exit 0 ;;
  *" run --rm "*) printf 'part of it'; echo 'Connection to runner.invalid closed by remote host.' >&2; exit 255 ;;
  *" container inspect "*) echo 'running|2026-11-24T08:00:00Z' ;;
  *" rm -f "*) exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', host: 'tcp://runner.invalid:2376', reachProbe: async () => true, reapRetryMs: 10 });
    const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []);
    const named = (kind: string) => lines().map((l) => new RegExp(`--name (hatchabot-${kind}-[0-9a-f]{12})`).exec(l)?.[1]).find(Boolean);
    const removed = (name: string) => until(`the one-shot ${name} to be removed by name`, () => lines().some((l) => l.endsWith(` rm -f ${name}`)));
    return { p, named, removed };
  }
  const drain = async (s: NodeJS.ReadableStream) => { let got = ''; for await (const c of s) got += String(c); return got; };

  it('a download: the stream fails, and its reader is removed by name', async () => {
    const { p, named, removed } = dropping();
    await expect(drain(p.streamFromVolume('docker://hatchabot-kitchen-helper-df918a55', ['cat', 'x']))).rejects.toThrow(/exit 255/);
    const name = named('fs');
    expect(name).toBeTruthy();
    expect(await removed(name!)).toBe(true);
  });

  it('a read-only shell on the volume: it fails, and its one-shot is removed by name (HB-1399)', async () => {
    const { p, named, removed } = dropping();
    expect((await p.execShellOnVolume('docker://hatchabot-kitchen-helper-df918a55', 'ls', { readOnly: true })).code).toBe(255);
    const name = named('ro');
    expect(name).toBeTruthy();
    expect(await removed(name!)).toBe(true);
  });

  it('a buffered export: it fails, and its reader is removed by name', async () => {
    const { p, named, removed } = dropping();
    await expect(p.exportState('docker://hatchabot-kitchen-helper-df918a55')).rejects.toThrow(/volume export failed/);
    const name = named('ex');
    expect(name).toBeTruthy();
    expect(await removed(name!)).toBe(true);
  });
});

describe('dockerMemoryBytes reads a memory limit as Docker does', () => {
  it('every form Docker takes, and none it refuses', () => {
    const G = 1024 ** 3, M = 1024 ** 2;
    const takes: Array<[string, number]> = [
      ['2g', 2 * G], ['2048m', 2 * G], ['1.5GiB', 1.5 * G], ['2GB', 2 * G], ['2 g', 2 * G], ['512M', 512 * M],
      ['.5g', 0.5 * G], ['5.', 5], ['1e9', 1e9], ['1e3m', 1000 * M], ['+2g', 2 * G], ['100b', 100], ['100', 100], ['1.5', 1],
    ];
    for (const [v, b] of takes) expect([v, dockerMemoryBytes(v)]).toEqual([v, b]);
    for (const v of ['', 'g', '.', '1gi', '1ib', '1bb', '-1g', '2  g', '2gb2', 'inf', '0x10', '2x', ' 2g', '2g ', '\t2g', '2 g ', '2g\n']) expect([v, dockerMemoryBytes(v)]).toEqual([v, undefined]);
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a paused container is not a stopped one (audit #084)', () => {
  /** A docker stand-in on its own path: `stop` refuses a paused container, as Docker does. */
  const pausedDocker = () => {
    const root = tempDir('paused-');
    const home = join(root, 'home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const docker = join(root, 'docker');
    writeFileSync(docker, `#!/bin/bash
case "$1" in
  stop) echo 'cannot stop container: container is paused, unpause it first' >&2; exit 1;;
  inspect) printf 'paused||\\n';;
esac
exit 0
`, { mode: 0o755 });
    return new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'test-image:latest' });
  };

  it('the provider reports it as an error, not stopped', async () => {
    expect(await pausedDocker().status('docker://hatchabot-kitchen-0000aa11')).toEqual({ phase: 'error', message: 'container state: paused' });
  });

  it('archive refuses to give its bot back while it is paused', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setAgentRuntimeRef(id, 'docker://hatchabot-kitchen-0000aa11');
    const released: string[] = [];
    w.channel.release = async (accountId: string) => { released.push(accountId); };
    const err = await archiveAgent({ store: w.store, operations: quietOperations(w.store), secrets: w.secrets, provider: pausedDocker(), channel: w.channel, log: () => {} }, id).catch((e) => e);
    expect(err).toBeInstanceOf(ArchiveError);
    expect(released).toEqual([]);
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(id)?.accountId).toBe('kitchenbot');
  });
});

describe('the docker context it asks, which a hold names (HB-1739)', () => {
  it('names the DOCKER_CONTEXT it runs on; none when it is not set, when DOCKER_HOST is, or for a runner\'s daemon', () => {
    const at = (env: NodeJS.ProcessEnv, host?: string) =>
      new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', env, ...(host ? { host } : {}) }).dockerContext();
    expect(at({ DOCKER_CONTEXT: ' desktop-linux ' })).toBe('desktop-linux');
    expect(at({})).toBeUndefined();
    expect(at({ DOCKER_CONTEXT: 'desktop-linux', DOCKER_HOST: 'unix:///made-up/docker.sock' })).toBeUndefined();
    expect(at({ DOCKER_CONTEXT: 'desktop-linux' }, 'ssh://made-up-shed')).toBeUndefined();
  });
});
