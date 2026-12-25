import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { fixtureShell } from './helpers/scriptEnv.js';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { savedGatewayMatches } from '../src/orchestrator/provisioning/adoptedGateway.js';
import { GATEWAY_CREDENTIAL_PROBE } from '../src/openclaw/gatewayCredentialProbe.js';
import { gatewayHealthReply } from './helpers/gatewayHealthReply.js';

it.each(['token', 'password'] as const)('the in-container health check requires the gateway hello for its own %s', mode => {
  const value = 'fixture replacement';
  const credential = { instanceRef: 'fixture instance', mode, value };
  for (const answer of ['refused', 'retryable', 'wrong payload', 'missing payload', 'hello-ok']) {
    const error = answer === 'retryable' ? { code: 'RATE_LIMITED', retryable: true, message: 'unauthorized: temporarily limited' }
      : answer === 'refused' ? { code: 'UNAUTHORIZED' } : undefined;
    const payload = answer === 'missing payload' ? undefined : { type: answer };
    expect(gatewayHealthReply(credential, { ok: !error, error, payload })).toBe(answer === 'hello-ok' ? 0 : answer === 'refused' ? 42 : 1);
  }
});

it.each([
  { path: '', auth: {}, mode: 'missing', value: '' },
  { path: '/home/node/other/openclaw.json', auth: { token: 'selected fixture' }, mode: 'token', value: 'selected fixture' },
  { path: '/home/node/openclaw.json', auth: { token: 'fixture shared' }, mode: 'token', value: 'fixture shared' },
  { path: '/home/node/.openclaw/openclaw.json', auth: { mode: 'trusted-proxy', password: 'fixture private' }, mode: 'trusted-proxy', value: 'fixture private' },
  { path: '/home/node/.openclaw/openclaw.json', auth: { mode: 'token', token: 'active fixture', password: 'other fixture' }, mode: 'token', value: 'active fixture' },
  { path: '/home/node/.openclaw/openclaw.json', auth: { mode: 'none' }, mode: 'none', value: '' },
])('reads $mode from the saved config and returns only its mode and fingerprint', ({ path, auth, mode, value }) => {
  const write = vi.fn();
  const fs = { realpathSync: (file: string) => file, readFileSync: (file: string) => {
    if (file === path) return JSON.stringify({ gateway: { auth } });
    if (file === '/home/node/.openclaw/openclaw.json') return JSON.stringify({ gateway: { auth: { token: 'default fixture' } } });
    throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
  } };
  runInNewContext(GATEWAY_CREDENTIAL_PROBE.split('\n').slice(1, -1).join('\n'), {
    require: (module: string) => module === 'node:crypto' ? { createHash } : fs,
    process: { env: { HB_GATEWAY_CONFIG: path || '/home/node/missing' }, stdout: { write } },
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ mode, hash: value ? createHash('sha256').update(value).digest('hex') : '',
    maskable: path === '/home/node/.openclaw/openclaw.json' && mode === 'trusted-proxy' }));
});

it('selects the config mounted by the target container, including legacy volume layouts', async () => {
  const { gatewayConfigOnVolume } = await import('../src/providers/gatewayConfigPath.js');
  const volume = 'fixture-volume';
  const mount = { Name: volume, Destination: '/home/node', Type: 'volume' };
  const inspect = (env: string[], mounts = [mount]) => [JSON.stringify(mounts), ...env.map(e => JSON.stringify(e)), 'end'].join('\n');
  const overrides = ['OPENCLAW_STATE_DIR=/home/node/state', 'OPENCLAW_CONFIG_PATH=/home/node/current/config.json'];
  expect(gatewayConfigOnVolume(inspect(overrides), volume)).toBe('/home/node/current/config.json');
  expect(gatewayConfigOnVolume(inspect(overrides.slice(0, 1)), volume)).toBe('/home/node/state/openclaw.json');
  expect(gatewayConfigOnVolume(inspect(['HOME=/home/node'], [{ ...mount, Destination: '/home/node/.openclaw' }]), volume)).toBe('/home/node/openclaw.json');
  for (const output of ['', 'malformed', inspect([]), JSON.stringify([mount]), inspect(['OPENCLAW_CONFIG_PATH=relative']), inspect(['OPENCLAW_STATE_DIR=/elsewhere']),
    inspect(overrides, [mount, { Name: '', Destination: '/home/node/current', Type: 'bind' }])]) {
    expect(gatewayConfigOnVolume(output, volume)).toBeUndefined();
  }
});

it('reads the state folder and the settings file in one parse, and a portable copy takes only the file Hatchabot set (HB-1855)', async () => {
  const { gatewayPaths, portableConfig } = await import('../src/providers/gatewayConfigPath.js');
  const volume = 'fixture-volume';
  const modern = { Name: volume, Destination: '/home/node', Type: 'volume' };
  const legacy = { ...modern, Destination: '/home/node/.openclaw' };
  const inspect = (env: string[], mounts: object[] = [modern]) => [JSON.stringify(mounts), ...['HOME=/home/node', ...env].map(e => JSON.stringify(e)), 'end'].join('\n');
  const paths = gatewayPaths(inspect(['OPENCLAW_CONFIG_PATH=~/garden.json']), volume)!;
  expect(paths).toMatchObject({ state: '/home/node/.openclaw', config: '/home/node/garden.json' });
  expect(paths.onVolume('/home/node/garden.json')).toBe('/home/node/garden.json');
  expect(gatewayPaths(inspect([], [legacy]), volume)).toMatchObject({ state: '/home/node', config: '/home/node/openclaw.json' });
  expect(gatewayPaths(inspect(['OPENCLAW_CONFIG_PATH=/home/node/.openclaw/next.json'], [legacy]), volume)?.config).toBe('/home/node/next.json');
  for (const output of ['', 'malformed', inspect([], null as never), JSON.stringify([modern]), `[null]\n"OPENCLAW_CONFIG_PATH=/home/node/x.json"\nend`]) {
    expect(gatewayPaths(output, volume)?.config).toBeUndefined();
  }
  const copy = (env: string[], setting?: string, mounts?: object[]) => portableConfig(gatewayPaths(inspect(env, mounts), volume)!, setting);
  // The same file, however it is spelled: the helper is told it by its place on the volume, and only for Hatchabot's setting.
  expect(copy([])).toEqual({ selector: undefined });
  expect(copy(['OPENCLAW_CONFIG_PATH=~/.openclaw/openclaw.json'])).toEqual({ selector: undefined });
  expect(copy([], '/home/node/.openclaw/openclaw.json')).toEqual({ selector: '/home/node/.openclaw/openclaw.json' });
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/garden.json'], '~/garden.json')).toEqual({ selector: '/home/node/garden.json' });
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/.openclaw/next.json'], '/home/node/.openclaw/next.json', [legacy])).toEqual({ selector: '/home/node/next.json' });
  // A file Hatchabot did not set: its image's ENV, a setting not built yet, changed, or removed.
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/garden.json'])).toEqual({ refused: 'differs' });
  expect(copy([], '/home/node/garden.json')).toEqual({ refused: 'differs' });
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/old.json'], '/home/node/garden.json')).toEqual({ refused: 'differs' });
  // An image's choice off the volume, or relative, with no Hatchabot setting: the image chose, so its words say so.
  expect(copy(['OPENCLAW_CONFIG_PATH=/etc/garden.json'])).toEqual({ refused: 'differs' });
  expect(copy(['OPENCLAW_CONFIG_PATH=garden.json'])).toEqual({ refused: 'differs' });
  // Hatchabot's own choice is judged first: a relative one is never copied, built or not (one round trip).
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/garden.json'], 'garden.json')).toEqual({ refused: 'outside' });
  expect(copy([], 'garden.json')).toEqual({ refused: 'outside' });
  expect(copy([], '/home/node/shared/garden.json', [modern, { Destination: '/home/node/shared', Type: 'bind' }])).toEqual({ refused: 'outside' });
  // Not on the volume: relative, under another mount, or `~` with no HOME to read it by.
  expect(copy(['OPENCLAW_CONFIG_PATH=garden.json'], 'garden.json')).toEqual({ refused: 'outside' });
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/shared/garden.json'], '/home/node/shared/garden.json',
    [modern, { Destination: '/home/node/shared', Type: 'bind' }])).toEqual({ refused: 'outside' });
  expect(copy(['OPENCLAW_CONFIG_PATH=/home/node/garden.json'], undefined, [{ ...modern, Name: 'another-volume' }])).toEqual({ refused: 'outside' });
  const noHome = [JSON.stringify([modern]), JSON.stringify('OPENCLAW_STATE_DIR=/home/node/.openclaw'), JSON.stringify('OPENCLAW_CONFIG_PATH=~/garden.json'), 'end'].join('\n');
  expect(portableConfig(gatewayPaths(noHome, volume)!, '~/garden.json')).toEqual({ refused: 'outside' });
});

it('verifies the selected file on the mounted volume even when the default file has the expected token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-gateway-path-'));
  try {
    const shell = fixtureShell(dir, ['node']);
    const docker = join(dir, 'docker');
    writeFileSync(docker, '#!' + process.execPath + '\n' + `
      process.env.HOME = __dirname; process.env.PATH = __dirname + '/bin';
      const fs = require('node:fs'), args = process.argv.slice(2);
      if (args[0] === 'volume' && args[1] === 'inspect') process.exit(0);
      if (args[0] === 'container' && args[1] === 'inspect') {
        process.stdout.write(fs.readFileSync(__dirname + '/inspect'));
      } else if (args[0] === 'run') {
        const env = args.find(arg => arg.startsWith('HB_GATEWAY_CONFIG='));
        const path = env?.slice('HB_GATEWAY_CONFIG='.length);
        const program = args.at(-1).split('\\n').slice(1, -1).join('\\n');
        const volume = {
          realpathSync: file => fs.realpathSync(__dirname + file.slice('/home/node'.length)).replace(__dirname, '/home/node'),
          readFileSync: file => fs.readFileSync(__dirname + file.slice('/home/node'.length), 'utf8')
        };
        require('node:vm').runInNewContext(program, {
          process: { env: { HB_GATEWAY_CONFIG: path }, stdout: process.stdout, exit: process.exit },
          require: name => name === 'node:fs' ? volume : require(name)
        });
      } else process.exit(1);`, { mode: 0o700 });
    const provider = new LocalDockerProvider({ docker, image: 'fixture', env: shell.env, volumeEvent: () => {} });
    const ref = 'docker://hatchabot-fixture';
    const mounts = [{ Destination: '/home/node', Type: 'volume', Name: provider.volumeName(ref) }];
    const put = (path: string, token: string) => writeFileSync(path, JSON.stringify({ gateway: { auth: { mode: 'token', token } } }));
    mkdirSync(join(dir, '.openclaw'));
    mkdirSync(join(dir, 'other'));
    put(join(dir, '.openclaw/openclaw.json'), 'current fixture');
    put(join(dir, 'other/openclaw.json'), 'inherited fixture');
    for (const setting of ['OPENCLAW_CONFIG_PATH=/home/node/other/openclaw.json', 'OPENCLAW_STATE_DIR=/home/node/other']) {
      writeFileSync(join(dir, 'inspect'), [JSON.stringify(mounts), JSON.stringify(setting), 'end'].join('\n'));
      expect(await savedGatewayMatches(provider, ref, 'current fixture')).toBe(false);
      expect(await savedGatewayMatches(provider, ref, 'inherited fixture')).toBe(true);
    }
    writeFileSync(join(dir, 'inspect'), 'incomplete');
    await expect(savedGatewayMatches(provider, ref, 'current fixture')).rejects.toThrow(/could not be checked/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
