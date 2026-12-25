import { staleTelegramChannel } from './helpers/staleTelegram.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { observe, activeConfig, toolPaths } from '../src/openclaw/capabilityProbe.cjs';
import { capabilityContainer } from './helpers/capabilityContainer.js';
import { runInNewContext } from 'node:vm';
import { pathEntry, scriptEnv, putPath } from './helpers/scriptEnv.js';
import { capabilityShell, type CapabilitySettings } from '../src/openclaw/capabilityRead.js';

const settings: CapabilitySettings = {
  slug: 'kitchen', memory: 'openai-compatible', search: 'brave',
  channels: [{ kind: 'telegram', accountId: 'garden' }, { kind: 'slack', accountId: 'hatchabot' }, { kind: 'discord', accountId: 'hatchabot' }],
  plugins: ['telegram', 'discord', 'slack', 'active-memory', 'browser', 'memory-core', 'llama-cpp'], tools: ['call-agent'],
};

function containerFiles() {
  const home = mkdtempSync(join(tmpdir(), 'hb-capability-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, '.local/bin'), shim = join(home, 'shim');
  mkdirSync(bin, { recursive: true });
  mkdirSync(shim);
  symlinkSync(process.execPath, join(shim, 'node'));
  for (const file of ['node', 'openclaw']) writeFileSync(join(bin, file), '#!/bin/sh\necho invoked >> "$HOME/shadow-log"\n', { mode: 0o755 });
  writeFileSync(join(shim, 'openclaw'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
require('node:fs').appendFileSync(process.env.HOME + '/cli-log', args + '\\n');
const fs = require('node:fs');
const worker = process.ppid;
const parent = fs.readFileSync('/proc/' + worker + '/status', 'utf8').match(/^PPid:\\s+(\\d+)/m)[1];
const argv = pid => fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').slice(0, -1);
fs.writeFileSync(process.env.HOME + '/inner-argv', JSON.stringify([argv(parent), argv(worker)]));
const outputs = JSON.parse(process.env.FIXTURE);
if (!(args in outputs)) process.exit(1);
process.stdout.write(JSON.stringify(outputs[args]));
`, { mode: 0o755 });
  writeFileSync(join(bin, 'call-agent'), '', { mode: 0o755 });
  symlinkSync('call-agent', join(bin, 'garden-notes'));
  return { home, bin, shim };
}

function imageFixture(script: string, shim: string) {
  const image = putPath(putPath(script, '/usr/local/bin/node', join(shim, 'node')), '/usr/local/bin/openclaw', join(shim, 'openclaw'));
  return putPath(image, '--wait 1 /home/node ', '--wait 1 ' + shim + ' ');
}

// The health and registry fixtures use the shapes in health/coreLiveHelpers.test.
function fixture(container?: ReturnType<typeof containerFiles>) {
  const channels = Object.fromEntries(settings.channels.map(({ kind, accountId }) => [kind, { accounts: { [accountId]: {} } }]));
  const bindings = settings.channels.map(({ kind, accountId }) => ({ match: { channel: kind, accountId }, agentId: 'kitchen' }));
  const health = { ok: true, plugins: { loaded: [...settings.plugins, 'brave'], errors: [] as string[] },
    channels: Object.fromEntries(settings.channels.map(({ kind }) => [kind, { connected: true, running: true }])) };
  const config = { tools: { web: { search: { enabled: true } } }, channels, bindings };
  const registry = { plugins: [{ id: 'brave', enabled: true, status: 'loaded' }] };
  function run(snapshot: object, h: object = health, inventory: object = registry, input = settings, keys = ['BRAVE_API_KEY']) {
    if (!container) {
      const tools = { 'tool.call-agent': true, 'tool.garden-notes': true, addedTools: ['call-agent', 'garden-notes'] };
      return JSON.parse(JSON.stringify(observe(input, h, activeConfig(snapshot), inventory, keys, tools)));
    }
    const { home, shim, bin } = container;
    const outputs = { 'health --json --timeout 8000': h, 'gateway call config.get --params {} --json': snapshot, 'plugins list --json': inventory };
    const out = execFileSync('/bin/bash', ['-p', '-s'], { input: imageFixture(capabilityShell(input), shim), timeout: 10000, cwd: home, env: scriptEnv(home, pathEntry(bin), {
      FIXTURE: JSON.stringify(outputs), ...Object.fromEntries(keys.map(key => [key, 'fixture'])),
    }), encoding: 'utf8' });
    return JSON.parse(out);
  }
  return { run, config, health };
}

it.each(['2026.7', '2026.9.8'])('reads the %s layout and distinguishes present, missing and unread pieces', generation => {
  const { run, config, health } = fixture();
  const layout = (provider: string) => generation === '2026.7'
    ? { agents: { list: [{ id: 'kitchen' }], defaults: { memorySearch: { provider } } } }
    : { agents: { entries: { kitchen: {} } }, memory: { search: { provider } } };
  const snapshot = (changes: object) => ({ valid: true, config: { ...config, ...changes } });
  const keys = ['search', 'searchInstalled', 'memory', ...settings.plugins.map(p => 'plugin.' + p), ...settings.channels.flatMap(c => ['route.' + c.kind, 'connected.' + c.kind]),
    'tool.call-agent', 'tool.garden-notes'];
  const all = (value: boolean) => Object.fromEntries(keys.map(k => [k, value]));
  const registry = (rows: object[]) => generation === '2026.7' ? rows : { plugins: rows };
  const recent = generation === '2026.9.8';
  const healthy = recent ? { ...health, plugins: { loaded: settings.plugins, errors: [] } } : health;
  const present = all(true);
  if (recent) delete present.search; // The running 2026.9.8 gateway omits both search plugins.
  expect(run(snapshot(layout('openai-compatible')), healthy, registry([{ id: 'brave', status: 'loaded' }]))).toEqual({ ...present, addedTools: ['call-agent', 'garden-notes'] });
  // Leave the route pointing elsewhere, a loaded plugin with an error, other plugins absent,
  // and the channels disconnected. Only our own piece names may leave.
  const wrong = config.bindings.map(b => ({ ...b, agentId: 'other-agent' }));
  const down = { plugins: { loaded: ['telegram', 'browser'], errors: generation === '2026.7' ? ['telegram: private detail', 'brave: failed'] : [{ id: 'telegram', error: 'private detail' }, { id: 'brave', error: 'failed' }] },
    channels: Object.fromEntries(settings.channels.map(c => [c.kind, { connected: false }])) };
  expect(run(snapshot({ ...layout('local'), bindings: wrong }), down, registry([])))
    .toEqual({ ...all(false), 'plugin.browser': true, 'tool.call-agent': true, 'tool.garden-notes': true, addedTools: ['call-agent', 'garden-notes'] });
  const unknown = run({ valid: false }, { plugins: { loaded: [{}], errors: {} }, channels: {} }, {});
  for (const key of keys.filter(k => !k.startsWith('tool.'))) expect(unknown).not.toHaveProperty([key]);
});

it('reads a configured keyless provider and leaves malformed or unapplied settings unknown', () => {
  const { run, config, health } = fixture();
  const input = { ...settings, search: 'duckduckgo' as const };
  const snapshot = { valid: true, config: { ...config, tools: { web: { search: { provider: 'duckduckgo' } } } } };
  const inventory = { plugins: [{ id: 'duckduckgo', enabled: true, status: 'loaded' }] };
  const unreported = { ...health, plugins: { loaded: settings.plugins, errors: [] } };
  const keyless = (version: string) => JSON.parse(capabilityContainer(capabilityShell(input), {
    'health --json --timeout 8000': unreported, 'gateway call config.get --params {} --json': snapshot, 'plugins list --json': inventory,
  }, {}, version).stdout);
  expect(keyless('2026.9.8')).toMatchObject({ searchInstalled: true, searchActivationUnreported: true });
  expect(keyless('2026.9.8').search).toBeUndefined();
  expect(keyless('2026.7.1').searchActivationUnreported).toBeUndefined();
  expect(run(snapshot, unreported, inventory).search).toBe(false);
  const partial = run(snapshot, unreported, { plugins: [{}] }, input, []);
  expect(partial.search).toBeUndefined();
  expect(partial.searchInstalled).toBeUndefined();
  expect(run({ ...snapshot, configRevisionHash: 'next', appliedConfigHash: 'old' }, health, inventory, input, []).search).toBeUndefined();
});

it('keeps automatic search unknown with competing keys but detects an absent Brave plugin', () => {
  const { run, config, health } = fixture();
  const snapshot = { valid: true, config };
  for (const competing of ['EXA_API_KEY', 'FIRECRAWL_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'KIMI_API_KEY', 'MINIMAX_API_KEY', 'MOONSHOT_API_KEY', 'PERPLEXITY_API_KEY', 'TAVILY_API_KEY', 'XAI_API_KEY']) {
    const keys = ['BRAVE_API_KEY', competing];
    const out = capabilityContainer(capabilityShell(settings), {
      'health --json --timeout 8000': health, 'gateway call config.get --params {} --json': snapshot,
      'plugins list --json': [{ id: 'brave', enabled: true, status: 'loaded' }],
    }, Object.fromEntries(keys.map(key => [key, 'fixture'])));
    expect(JSON.parse(out.stdout).search, competing).toBeUndefined();
    expect(run(snapshot, {}, { plugins: [] }, settings, keys).searchInstalled).toBe(false);
    expect(run(snapshot, health, { plugins: [] }, settings, keys).searchInstalled).toBe(true);
  }
});

it('reads the attached chat account even when another account is connected', () => {
  const { run } = fixture();
  const check = (accounts: object[]) => run({}, { channels: { telegram: { connected: true, accounts } } })['connected.telegram'];
  const other = { accountId: 'other', connected: true };
  expect(check([other, { accountId: 'garden', running: true }])).toBe(true);
  expect(check([other, { accountId: 'garden', running: false }])).toBe(false);
  expect(check([other, { accountId: 'garden' }])).toBeUndefined();
});

it('runs the shipped shell once and checks actual executable files and broken links on the container PATH', () => {
  const container = containerFiles();
  const { run, config } = fixture(container);
  const snapshot = { valid: true, config: { ...config, agents: { entries: { kitchen: {} } }, memory: { search: { provider: 'openai-compatible' } } } };
  const expected = {
    search: true, searchInstalled: true, memory: true,
    ...Object.fromEntries(settings.plugins.map(id => ['plugin.' + id, true])),
    ...Object.fromEntries(settings.channels.flatMap(({ kind }) => [['connected.' + kind, true], ['route.' + kind, true]])),
    addedTools: ['call-agent', 'garden-notes', 'node', 'openclaw'],
    'tool.call-agent': true, 'tool.garden-notes': true, 'tool.node': true, 'tool.openclaw': true,
  };
  expect(run(snapshot)).toEqual(expected);
  rmSync(join(container.bin, 'call-agent'));
  expect(run(snapshot)).toEqual({ ...expected, addedTools: ['garden-notes', 'node', 'openclaw'],
    'tool.call-agent': false, 'tool.garden-notes': false });
  expect(existsSync(join(container.home, 'shadow-log'))).toBe(false);
  const [supervisorArgv, workerArgv] = JSON.parse(readFileSync(join(container.home, 'inner-argv'), 'utf8'));
  const supervisor = capabilityShell(settings).split(" -e '")[1]!.split("' <<")[0];
  expect(supervisorArgv.slice(1)).toEqual(['-e', supervisor]);
  expect(workerArgv.slice(1)).toEqual(['--input-type=commonjs', '-']);
  const commands = ['health --json --timeout 8000', 'gateway call config.get --params {} --json', 'plugins list --json'];
  expect(readFileSync(join(container.home, 'cli-log'), 'utf8').trim().split('\n')).toEqual([...commands, ...commands]);
});

it('uses only executable files on PATH, and treats an unread PATH as unknown', () => {
  const { home, bin } = containerFiles();
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', pathEntry(bin));
  try {
    expect(toolPaths(['call-agent', 'absent'], home, bin)).toEqual({
      addedTools: ['call-agent', 'garden-notes', 'node', 'openclaw'], 'tool.call-agent': true, 'tool.garden-notes': true, 'tool.node': true, 'tool.openclaw': true, 'tool.absent': false,
    });
    chmodSync(join(bin, 'call-agent'), 0o644);
    expect(toolPaths([], home, bin)).toMatchObject({ 'tool.call-agent': false, 'tool.garden-notes': false });
    vi.stubEnv('PATH', undefined);
    expect(toolPaths(['call-agent'])['tool.call-agent']).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it('a live DuckDuckGo choice alone gives no Brave load verdict (HB-1606)', () => {
  const { run } = fixture();
  const config = { valid: true, config: { tools: { web: { search: { provider: 'duckduckgo' } } } } };
  expect(run(config, {}, [{ id: 'brave' }]).search).toBeUndefined();
  expect(run(config, { plugins: { errors: ['brave: failed'] } }, [{ id: 'brave' }]).search).toBe(false);
});

it('requires gateway evidence of activation and respects its error even beside a loaded registry entry', () => {
  const { run, config } = fixture();
  const snapshot = { valid: true, config };
  const plugin = { id: 'brave', enabled: true, status: 'loaded' };
  for (const inventory of [[plugin], { plugins: [plugin] }]) {
    expect(run(snapshot, { plugins: { loaded: [], errors: ['brave: failed'] } }, inventory).search).toBe(false);
    expect(run(snapshot, { plugins: { loaded: [], errors: [] } }, inventory).search).toBeUndefined();
    expect(run(snapshot, { plugins: { loaded: [], errors: [] } }, [{ ...plugin, status: 'error' }]).search).toBeUndefined();
    expect(run(snapshot, { plugins: { loaded: ['brave'], errors: [] } }, inventory).search).toBe(true);
  }
  for (const empty of [[], { plugins: [] }]) expect(run(snapshot, {}, empty)).toMatchObject({ searchInstalled: false });
  for (const broken of [[{}], { plugins: [{}] }]) expect(run(snapshot, {}, broken).search).toBeUndefined();
});

it('matches a structured search error by ID beside a working browser', () => {
  const { run, config } = fixture();
  const errors = [{ id: 'brave', error: 'browser: private detail' }, { id: '@fixture/example', error: 'unrelated' }];
  const report = run({ valid: true, config }, { plugins: { loaded: ['browser'], errors } }, [{ id: 'brave' }]);
  expect(report.search).toBe(false);
  expect(report['plugin.browser']).toBe(true);
});

it('leaves absence unknown when plugin discovery failed beside valid rows', () => {
  const { run, config } = fixture();
  const report = run({ valid: true, config }, {}, {
    plugins: [{ id: 'browser' }], diagnostics: [{ level: 'error', message: 'fixture discovery failed' }],
  });
  expect(report.search).toBeUndefined();
  expect(report.searchInstalled).toBeUndefined();
});

it('treats a truncated bin inventory as unknown while checking declared tools', () => {
  const { home, bin } = containerFiles();
  for (let i = 0; i < 100; i++) writeFileSync(join(bin, 'tool' + i), '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', pathEntry(bin));
  try { expect(toolPaths(['call-agent'], home, bin)).toEqual({ 'tool.call-agent': true }); }
  finally { vi.unstubAllEnvs(); }
});

it('the shipped shell ends a stuck CLI and its child inside the deadline', () => {
  const { home, shim, bin } = containerFiles();
  // A child with independent stdio can survive its parent and Docker client.
  writeFileSync(join(shim, 'openclaw'), `const { spawn } = require('node:child_process');
process.on('SIGTERM', () => {});
spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {});require('fs').writeFileSync('ready',String(process.pid));setTimeout(() => {}, 9000)"], {stdio: 'ignore'});
setTimeout(() => {}, 9000);`);
  const script = imageFixture(capabilityShell(settings), shim).replace('setTimeout(stop, 36000)', 'setTimeout(stop, 3500)');
  const r = spawnSync('/bin/bash', ['-p', '-s'], { input: script, cwd: home, env: scriptEnv(home, pathEntry(bin)), timeout: 7000 });
  if (r.error) throw r.error;
  expect(r.status).toBe(1);
  const pid = Number(readFileSync(join(home, 'ready'), 'utf8'));
  return vi.waitFor(() => {
    try { expect(readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1]![0]).toBe('Z'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  });
}, 8000);

it('uses the current bot beside the stale bot and leaves unfamiliar account shapes unknown', () => {
  const { run } = fixture();
  const summary = staleTelegramChannel('garden');
  const check = (accounts: unknown) => run({}, { channels: { telegram: { ...summary, accounts } } })['connected.telegram'];
  expect(check(summary.accounts)).toBe(true);
  expect(check({ OldBot: summary.accounts[0], garden: { running: true } })).toBe(true);
  expect(check([{ id: 'garden' }])).toBeUndefined();
  expect(check({ other: 1 })).toBeUndefined();
  expect(run({}, { channels: { telegram: { accountId: 'other', connected: true } } })['connected.telegram']).toBeUndefined();
});

it('keeps per-agent input off the supervisor argv and persistence-only identities out of stdin', () => {
  const make = (slug: string, identity: string) => capabilityShell({
    ...settings, slug, channels: [{ kind: 'slack', accountId: 'hatchabot', identity }],
  });
  const script = make('garden', 'private-identity');
  expect(script).toBe(make('garden', 'replacement-identity'));
  const command = (value: string) => value.split(" <<'HB_CAPABILITY_READ'")[0];
  expect(command(script)).toBe(command(make('kitchen', 'private-identity')));
  expect(script).not.toBe(make('kitchen', 'private-identity'));
});

it('starts a trusted interpreter and enforces the group deadline independently of the Docker client', () => {
  const script = capabilityShell(settings);
  expect(script).toContain('PATH=/usr/local/bin:/usr/bin:/bin /usr/bin/flock --no-fork --wait 1 /home/node /usr/local/bin/node -e');
  const supervisor = script.split(" -e '")[1]!.split("' ")[0]!;
  const worker = { pid: 42, on: vi.fn() };
  const spawn = vi.fn(() => worker);
  const kill = vi.fn();
  const timer = vi.fn();
  runInNewContext(supervisor, { process: { argv: ['node', 'input'], execPath: '/usr/local/bin/node', kill },
    require: () => ({ spawn }), setTimeout: timer, clearTimeout: vi.fn() });
  expect(spawn.mock.calls).toEqual([['/usr/local/bin/node', ['--input-type=commonjs', '-'], { detached: true, stdio: 'inherit' }]]);
  expect(timer.mock.calls[0]![1]).toBeLessThan(40000);
  timer.mock.calls[0]![0]();
  expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL');
});
