import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import type { ExecFileOptions } from 'node:child_process';
import { setLiveSetting, withServiceSettings } from '../src/config/liveSettings.js';
import { ProviderError } from '../src/providers/provider.js';
import { LocalDockerProvider, ONESHOT_PROCESS_LABEL, THIS_PROCESS } from '../src/providers/localDockerProvider.js';
import { pathEntry, scriptEnv, shellWord } from './helpers/scriptEnv.js';

// The adapter captures its default when imported, including on development machines with an override.
vi.hoisted(() => {
  vi.stubEnv('HATCHABOT_DOCKER_IO_TIMEOUT_MS', undefined);
  vi.resetModules();
});
afterAll(() => vi.unstubAllEnvs());

// Observe the deadline Node receives while running the real fixture executable.
const deadlines = vi.hoisted(() => [] as Array<{ args: readonly string[]; timeout?: number }>);
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(real.execFile);
  const execFile = Object.assign(real.execFile.bind(real), {
    [promisify.custom]: (file: string, args: readonly string[], options: ExecFileOptions) => {
      deadlines.push({ args, timeout: options.timeout });
      return run(file, args, options);
    },
  });
  return { ...real, execFile };
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-argv-'));
  onTestFinished(() => {
    deadlines.length = 0;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [key, value] of Object.entries(scriptEnv(dir, pathEntry(dir)))) vi.stubEnv(key, value);
  vi.stubEnv('HATCHABOT_HOST_ALIAS_IP', '192.0.2.2');
  return dir;
}

function recordingShim(dir: string, name: string, body = '') {
  const docker = join(dir, name);
  const log = docker + '.argv';
  // A NUL ends an argument, a second NUL ends the command (these operations have no empty arguments).
  writeFileSync(docker, `#!/bin/sh
cd ${shellWord(dir)} || exit 1
printf '%s\\0' "$@" >> ${shellWord(log)}
printf '\\0' >> ${shellWord(log)}
${body}
`, { mode: 0o700 });
  writeFileSync(log, '');
  const calls = (): string[][] => {
    const raw = readFileSync(log, 'utf8');
    return raw ? raw.slice(0, -2).split('\0\0').map(call => call.split('\0')) : [];
  };
  return { docker, calls };
}

const host = 'tcp://runner.example:2376';
const prefix = ['-H', host, '--tlsverify'];
const jail = { agentId: 'fixture-agent', slug: 'fixture', opsPort: 9010, consolePort: 9020, doormanKey: 'fixture' };
const recording: string[][] = readFileSync(new URL('./fixtures/docker-capability-argv.jsonl', import.meta.url), 'utf8')
  .trimEnd().split('\n').map(line => JSON.parse(line));

function stable(word: string) {
  if (word.startsWith(ONESHOT_PROCESS_LABEL + '=')) {
    expect(word.slice(ONESHOT_PROCESS_LABEL.length + 1)).toMatch(/^[a-f0-9]{16}$/);
    expect(word).toBe(`${ONESHOT_PROCESS_LABEL}=${THIS_PROCESS}`);
    return ONESHOT_PROCESS_LABEL + '=<process>';
  }
  if (word.length > 512) return 'script-sha256=' + createHash('sha256').update(word).digest('hex');
  return word.replace(/^hatchabot-vx-[a-f0-9]{12}$/, '<reader>')
    .replace(/^.*\/hatchabot-recipe-[^/]+$/, '<build directory>')
    .replace(/^.*\/hatchabot-env-[^/]+\/env$/, '<env file>');
}

it('keeps the runner arguments for images and management jails, in order and with word boundaries', () => withServiceSettings(async () => {
  const dir = fixture();
  const certs = join(dir, 'service certificates');
  vi.stubEnv('DOCKER_CONTEXT', 'inherited-context');
  vi.stubEnv('DOCKER_CERT_PATH', join(dir, 'inherited certificates'));
  setLiveSetting('DOCKER_CONTEXT', 'service-context');
  setLiveSetting('DOCKER_CERT_PATH', certs);
  const id = 'sha256:' + 'a'.repeat(64);
  const tag = 'fixture-runtime:latest';
  const version = 'fixture-runtime:2026.9.8';
  const shim = recordingShim(dir, 'docker', `
printf '%s\\n' "$DOCKER_CONTEXT" "$DOCKER_CERT_PATH" >> contexts
shift 3
case "$1 $2" in
  "version --format") echo linux/arm64 ;;
  "network inspect") exit 1 ;;
  "images "*) echo 'fixture-runtime:latest|aaaaaaaaaaaa|today|1GB' ;;
  "ps -aq") echo 'container-id' ;;
  "ps -a") echo 'fixture-agent|gen' ;;
  "container inspect") echo '[]' ;;
  "image inspect")
    if [ "$3" = "-f" ]; then
      echo '${id}|2026.9.8||baked|||stock|linux/amd64'
      exit 0
    fi
    case "$5" in
      ${version}) exit 1 ;;
      published:fixture) echo '2026.9.8' ;;
      ${tag}) echo '${JSON.stringify([id, 'node', [id], null])}' ;;
    esac ;;
esac
`);
  const p = new LocalDockerProvider({
    docker: shim.docker, image: tag, host, reachProbe: async () => true,
    volumeEvent: () => {},
    publishedImage: async function (this: LocalDockerProvider, openclawVersion) {
      expect(this.image).toBe(tag);
      expect(this).toBe(p);
      return { ref: 'published:fixture', openclawVersion, pinned: true };
    },
  });
  expect(await p.daemonPlatform()).toBe('linux/arm64');
  expect(await p.currentImageInfo()).toMatchObject({ imageId: id, platform: 'linux/amd64', openclawVersion: '2026.9.8' });
  await p.listImageTags();
  await p.tagImage(tag, version);
  await p.imageHistory(tag);
  await p.removeImageTag(version);
  await p.imagesInUse();
  expect(await p.images.ensureBaseImage(version)).toBe(true);
  expect(await p.images.buildImage(tag, 'FROM scratch\n', { fixture: 'two words' })).toEqual({ ok: true });
  await p.images.inspectImage(tag);
  await p.images.checkConsoleMounts!(['docker://fixture-agent'], '/fixture/db', '/fixture/cache');
  await p.images.copyControlUi!(id, '/fixture/ui copy');
  await p.opsJails.ensureOpsJail(jail);
  await p.opsJails.doormanAddresses('fixture-agent');
  await p.opsJails.removeOpsJail('fixture-agent');

  const calls = shim.calls();
  expect(readFileSync(join(dir, 'contexts'), 'utf8').trimEnd().split('\n'))
    .toEqual(calls.flatMap(() => ['service-context', certs]));
  const longCalls = deadlines.filter(({ args }) =>
    ['pull', 'build', 'cp'].includes(args[3]!) || (args[3] === 'run' && args[4] === '--rm'));
  expect(longCalls.map(({ args, timeout }) => [args[3], timeout])).toEqual([
    ['pull', 900_000], ['build', 30 * 60_000], ['run', 900_000], ['cp', 900_000],
  ]);
  const copyName = calls.find(a => a[3] === 'create')!.at(5)!;
  expect(copyName).toMatch(/^hatchabot-cp-[a-f0-9]{12}$/);
  expect(calls.map(a => a.map(word => stable(word.replace(copyName, '<copy>'))))).toEqual(recording);
}));

it('passes an explicit Docker I/O timeout to the copy command', async () => {
  const dir = fixture();
  const shim = recordingShim(dir, 'docker');
  vi.stubEnv('HATCHABOT_DOCKER_IO_TIMEOUT_MS', '123456');
  vi.resetModules();
  const { LocalDockerProvider } = await import('../src/providers/localDockerProvider.js');
  const provider = new LocalDockerProvider({ docker: shim.docker, host, reachProbe: async () => true, volumeEvent: () => {} });
  expect(await provider.images.copyFromImage('fixture:latest', '/fixture/source', '/fixture/dest')).toBe(true);
  expect(deadlines.find(({ args }) => args[3] === 'cp')?.timeout).toBe(123_456);
});

it('gives each machine its own images and management jails', async () => {
  const dir = fixture();
  const first = recordingShim(dir, 'first');
  const second = recordingShim(dir, 'second');
  const ssh = 'ssh://runner-b.example';
  const options = { reachProbe: async () => true, volumeEvent: () => {} };
  const a = new LocalDockerProvider({ ...options, docker: first.docker, host });
  const b = new LocalDockerProvider({ ...options, docker: second.docker, host: ssh });
  expect(a.images).not.toBe(a);
  expect(a.opsJails).not.toBe(a);
  expect(a.images).not.toBe(b.images);
  expect(a.opsJails).not.toBe(b.opsJails);

  await a.images.ensureBaseImage('fixture:first');
  await b.opsJails.removeOpsJail('b');
  await b.images.ensureBaseImage('fixture:second');
  await a.opsJails.removeOpsJail('a');
  expect(first.calls()).toEqual([
    [...prefix, 'image', 'inspect', '--format', '{{.Id}}', 'fixture:first'],
    [...prefix, 'rm', '-f', 'hatchabot-doorman-a'],
    [...prefix, 'network', 'rm', 'hatchabot-ops-a'],
  ]);
  expect(second.calls()).toEqual([
    ['-H', ssh, 'rm', '-f', 'hatchabot-doorman-b'],
    ['-H', ssh, 'network', 'rm', 'hatchabot-ops-b'],
    ['-H', ssh, 'image', 'inspect', '--format', '{{.Id}}', 'fixture:second'],
  ]);
});

const recordedCommand = (verb: string, arg: string) => recording.find(a => a[3] === verb && a[4] === arg)!;

it('stops at the second inspect when the management network could not be created', async () => {
  const dir = fixture();
  const shim = recordingShim(dir, 'docker', `
shift 3
case "$1 $2" in
  "network inspect"|"network create") exit 1 ;;
esac`);
  const provider = new LocalDockerProvider({ docker: shim.docker, host, reachProbe: async () => true, volumeEvent: () => {} });
  const result = provider.opsJails.ensureOpsJail(jail);
  await expect(result).rejects.toBeInstanceOf(ProviderError);
  await expect(result).rejects.toMatchObject({ userMessage: 'Could not create the management agent’s network.' });
  const inspect = recordedCommand('network', 'inspect');
  expect(shim.calls()).toEqual([inspect, recordedCommand('network', 'create'), inspect]);
});

it.each([
  ['network connect', 'success'],
  ['network connect', 'run'],
  ['network connect', 'connect'],
  ['run -d', 'success'],
] as const)('recovers a network create race and retries an occupied console port (%s conflict, %s retry)', async (conflict, outcome) => {
  const dir = fixture();
  const shim = recordingShim(dir, 'docker', `
shift 3
if [ "$1 $2" = '${conflict}' ] && [ ! -f occupied ]; then
  : > occupied; echo 'port is already allocated' >&2; exit 1
fi
case "$1 $2" in
  "network inspect") [ -f concurrent-network ] ;;
  "network create") : > concurrent-network; exit 1 ;;
  "network connect") [ '${outcome}' != connect ] ;;
  "ps -q") echo fixture-orphan ;;
  "inspect fixture-orphan") echo '/hatchabot-doorman-old old-agent' ;;
  "run -d") [ ! -f occupied ] || [ '${outcome}' != run ] ;;
esac`);
  const p = new LocalDockerProvider({ docker: shim.docker, host, image: 'fixture-runtime:latest', reachProbe: async () => true, volumeEvent: () => {} });
  const result = p.opsJails.ensureOpsJail(jail);
  if (outcome === 'success') {
    await expect(result).resolves.toMatchObject({ network: 'hatchabot-ops-fixtureagent' });
  } else {
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toMatchObject({ userMessage: outcome === 'connect'
      ? 'Could not connect the management agent’s doorman to this machine.'
      : 'Could not start the management agent’s doorman container.' });
  }
  // The successful path was recorded on main. The retry uses those exact same
  // commands, with the second inspect, orphan lookup and cleanup interleaved.
  const inspect = recordedCommand('network', 'inspect'), create = recordedCommand('network', 'create');
  const remove = [...prefix, 'rm', '-f', 'hatchabot-doorman-fixtureagent'];
  const run = recordedCommand('run', '-d'), connect = recordedCommand('network', 'connect');
  expect(shim.calls().map(args => args.map(stable))).toEqual([
    inspect, create, inspect, remove, run, ...(conflict === 'network connect' ? [connect] : []), remove,
    [...prefix, 'ps', '-q', '--filter', 'publish=9020', '--filter', 'label=hatchabot.role=doorman'],
    [...prefix, 'inspect', 'fixture-orphan', '--format', '{{.Name}} {{ index .Config.Labels "hatchabot.agent" }}'],
    [...prefix, 'rm', '-f', 'fixture-orphan'], run,
    ...(outcome === 'run' ? [] : [connect]), ...(outcome === 'success' ? [] : [remove]),
  ]);
});
