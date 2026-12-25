import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathEntry, fixtureBin, fixtureToolPath, readerHome, scriptEnv, putPath } from './helpers/scriptEnv.js';
import { privateConfigBatch } from '../src/openclaw/configWriter.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import * as liveSettings from '../src/config/liveSettings.js';
import { CONSOLE_USER_HEADER, OWNER_ROLE, consoleIdentity } from '../src/openclaw/consoleIdentity.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { consoleConfigBatch } from './helpers/consoleConfigBatch.js';
import { CONSOLE_STATE_SCRIPT, ConsoleAccess, gatewayCallAs } from '../src/orchestrator/console/consoleAccess.js';
import type { Agent } from '../src/domain/types.js';

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const agent = { id: 'a1', ownerId: 'owner-1', hostId: 'h1', state: 'RUNNING', runtimeRef: 'docker://hatchabot-fixture',
  updatedAt: 'now', gatewayToken: 'made-up-gateway-secret' } as Agent;
const names = [consoleIdentity(agent.gatewayToken!, 'owner', agent.ownerId), consoleIdentity(agent.gatewayToken!, 'guest', 'guest-2')];
const ownerProfile = randomUUID(), formerProfile = 'gateway-owner';
const runner = 'ssh://fixture.invalid';

function fixtureGateway(mode: string, admin: () => boolean) {
  // Exercise the real handshake without binding a port. The fixture grants
  // admin only after the provider's users.setRole command has succeeded.
  vi.stubGlobal('WebSocket', class {
    onmessage?: (e: { data: string }) => void;
    onclose?: (e: { code: number; reason: string }) => void;
    identity: string;
    constructor(_url: string, opts: { headers: Record<string, string> }) {
      this.identity = opts.headers[CONSOLE_USER_HEADER]!;
      queueMicrotask(() => this.frame({ type: 'event', event: 'connect.challenge' }));
    }
    frame(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
    send(text: string) {
      const { id } = JSON.parse(text);
      if (mode === 'gateway closed') this.onclose?.({ code: 1008, reason: this.identity });
      else if (mode === 'gateway refused by code') this.frame({ type: 'res', id, ok: false, error: { code: this.identity } });
      else if (mode === 'gateway refused') this.frame({ type: 'res', id, ok: false, error: { message: this.identity } });
      else this.frame({ type: 'res', id, ok: true, payload: { auth: {
        scopes: this.identity === names[0] && admin() ? ['operator.admin'] : [],
      } } });
    }
    close() {}
  });
}

function syncFixture(remote: boolean, mode = 'success') {
  const home = readerHome('hb-console-sync-'); homes.push(home);
  const bin = fixtureBin(home, homes);
  const path = fixtureToolPath(bin, []);
  const docker = join(bin, 'docker');
  const write = (name: string, data: string) => writeFileSync(join(home, name), data);
  const read = (name: string) => readFileSync(join(home, name), 'utf8');
  const json = (name: string) => JSON.parse(read(name));
  const install = (to: string, from: string) => {
    const source = readFileSync(new URL(`./fixtures/console-sync/${from}.cjs`, import.meta.url), 'utf8');
    writeFileSync(to, '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  };
  mkdirSync(join(home, 'image')); mkdirSync(join(home, 'tmp'));
  install(docker, 'docker');
  for (const name of ['mktemp', 'rm', 'rmdir', 'openclaw.cjs']) install(join(home, 'image', name), 'tool');
  const env = scriptEnv(home, path, { TMPDIR: join(home, 'missing'), NODE_OPTIONS: '--no-warnings', NODE_PATH: bin,
    FIXTURE_NODE: process.execPath, FIXTURE_IMAGE_PATH: join(bin, 'tools'), NODE_V8_COVERAGE: '' });
  vi.spyOn(liveSettings, 'serviceEnvironment').mockReturnValue(env);
  write('mode', mode);
  write('expected-program', [
    '{\n( umask 077', 'export PATH=/usr/local/bin:/usr/bin:/bin TMPDIR=/tmp', 'unset NODE_OPTIONS NODE_PATH',
    '__hb_dir=$(/usr/bin/mktemp -d /tmp/hb-config.XXXXXXXX)', 'exec 3<>"$__hb_dir/batch"',
    '/usr/bin/rm -- "$__hb_dir/batch"', '/usr/bin/rmdir -- "$__hb_dir"', 'builtin printf %s BATCH >&3',
    '/usr/local/bin/node /usr/local/bin/openclaw config set --batch-file "/proc/$BASHPID/fd/3" --replace 3>&-; exit $? )\n} </dev/null\n',
  ].join(' && '));
  const state = { mode: 'trusted-proxy', roles: true, allowUsers: [] as string[], trustedProxies: [] as string[], route: '172.18.0.1' };
  write('state', JSON.stringify(state));
  const profiles = [{ id: ownerProfile, emails: [names[0]] }, { id: formerProfile, emails: [], role: OWNER_ROLE }];
  write('profiles', JSON.stringify({ profiles }));

  fixtureGateway(mode, () => existsSync(join(home, 'admin')));
  const provider = new LocalDockerProvider({ docker, volumeEvent: () => {}, ...(remote && { host: runner, reachProbe: async () => true }) });
  const store = { getAgent: () => agent, listMemberships: () => [{ userId: 'guest-2', status: 'active', webChat: true }] };
  const trace = vi.fn();
  const access = new ConsoleAccess({ store: store as never, providerFor: () => provider, trace: () => trace,
    gatewayAddr: async () => ({ host: 'fixture.invalid', port: 1 }) });
  const calls = (): Array<{ tool: string; argv: string[]; env: Record<string, string> }> => read('calls').trim().split('\n').map(l => JSON.parse(l));
  return { home, bin, docker, provider, env, state, profiles, write, read, json, calls, trace, sync: () => access.ensureReady(agent, 'grant') };
}

function expectWriterCommands(f: ReturnType<typeof syncFixture>, remote: boolean, roles: string[][]) {
  const calls = f.calls();
  const { path } = f.json('batch-stat');
  const prefix = remote ? ['-H', runner, 'exec'] : ['exec'];
  const container = 'hatchabot-fixture';
  expect(calls.filter(c => c.tool === 'docker').map(c => c.argv)).toEqual([
    [...prefix, container, 'bash', '-c', `node - <<'HB_CONSOLE_STATE_JS'\n${CONSOLE_STATE_SCRIPT}\nHB_CONSOLE_STATE_JS`],
    [...prefix, '-i', container, '/bin/bash', '-p', '-s'],
    ...roles.map(args => [...prefix, container, 'openclaw', ...args]),
  ]);
  const directory = calls.find(c => c.tool === 'rmdir')!.argv[1]!;
  expect(directory).toMatch(/^\.\/tmp\/hb-config\.[a-zA-Z0-9]{8}$/);
  expect(calls.filter(c => c.tool !== 'docker').map(c => [c.tool, ...c.argv])).toEqual([
    ['mktemp', '-d', './tmp/hb-config.XXXXXXXX'], ['rm', '--', directory + '/batch'], ['rmdir', '--', directory],
    ['openclaw', 'config', 'set', '--batch-file', path, '--replace'], ...roles.map(args => ['openclaw', ...args]),
  ]);
  const imageEnv = { ...f.env, PATH: join(f.bin, 'tools'), TMPDIR: '/tmp' } as Record<string, string>;
  delete imageEnv.NODE_OPTIONS;
  delete imageEnv.NODE_PATH;
  for (const c of calls) {
    if (c.tool === 'docker' || c.argv[0] === 'gateway') {
      expect(c.env).toEqual(f.env);
    } else {
      // Bash supplies its working directory, nesting level and last command itself.
      const { PWD, SHLVL, _, ...inherited } = c.env;
      expect(PWD).toBe(f.home);
      expect(SHLVL).toMatch(/^\d+$/);
      expect(inherited).toEqual(imageEnv);
    }
  }
  for (const name of names) expect(JSON.stringify(calls)).not.toContain(name);
}

it.each([false, true])('completes the membership sync and role repair with only the allowed child commands (runner=%s)', async remote => {
  const f = syncFixture(remote);
  expect(await f.sync()).toEqual({ mode: 'identity' });
  expect(f.json('batch')).toEqual([
    { path: 'gateway.auth.trustedProxy.allowUsers', value: names },
    { path: 'gateway.trustedProxies', value: ['172.18.0.1'] },
  ]);
  const { path } = f.json('batch-stat');
  expect(path).toMatch(/^\/proc\/\d+\/fd\/3$/);
  expect(f.json('batch-stat')).toMatchObject({ regular: true, mode: 0o600, links: 0 });
  expect(existsSync(path)).toBe(false);
  const list = ['gateway', 'call', 'users.list', '--params', '{}', '--json'];
  const set = (profileId: string, role: string | null) => ['gateway', 'call', 'users.setRole', '--params', JSON.stringify({ profileId, role }), '--json'];
  const roles = [list, set(formerProfile, null), set(ownerProfile, OWNER_ROLE)];
  expectWriterCommands(f, remote, roles);
  expect(f.trace.mock.calls).toEqual([
    ['console.names_synced', { ok: true, names: 2, paths: ['gateway.auth.trustedProxy.allowUsers', 'gateway.trustedProxies'], why: 'grant' }],
    ['console.owner_role', { ok: true }],
  ]);
});

it.each(['gateway refused', 'gateway refused by code', 'gateway closed'])('discards the peer-supplied text when the %s', async mode => {
  fixtureGateway(mode, () => false);
  const reason = mode === 'gateway closed' ? 'the gateway closed the connection' : 'the gateway refused the console handshake';
  await expect(gatewayCallAs({ host: 'fixture.invalid', port: 1 }, names[0]!, [])).rejects.toEqual(new Error(reason));
});

it.each(['gateway refused', 'gateway refused by code', 'gateway closed'])('uses a fixed diagnostic for a runner whose %s with the owner identity', async mode => {
  const f = syncFixture(true, mode);
  f.write('state', JSON.stringify({ ...f.state, allowUsers: names, trustedProxies: [f.state.route] }));
  const reason = mode === 'gateway closed' ? 'the gateway closed the connection' : 'the gateway refused the console handshake';
  expect(await f.sync()).toEqual({ mode: 'unavailable', identity: true, reason: `its gateway refused the console (${reason})` });
  expect(f.trace.mock.calls).toEqual([['console.unavailable', { reason }]]);
});

it.each([0, 1])('refuses an invalid role target before copying profile ids into argv (%i)', async index => {
  const f = syncFixture(true);
  f.profiles[index]!.id = names[index]!;
  f.write('profiles', JSON.stringify({ profiles: f.profiles }));
  expect(await f.sync()).toMatchObject({ mode: 'unavailable', reason: 'the owner role could not be set on its gateway' });
  expect(f.calls().filter(c => c.argv.includes('users.setRole'))).toEqual([]);
});

it.each(['write refused', 'unlink fails', 'kill writer'])('fails the runner write safely when the fixture reports %s', async mode => {
  const f = syncFixture(true, mode);
  expect(await f.sync()).toEqual({ mode: 'unavailable', reason: 'its gateway would not take the list of people', identity: true });
  expect(f.trace.mock.calls).toEqual([
    ['console.names_synced', { ok: false, names: 2, paths: ['gateway.auth.trustedProxy.allowUsers', 'gateway.trustedProxies'], why: 'grant' }],
  ]);
  if (mode === 'write refused') {
    expectWriterCommands(f, true, []);
    expect(f.json('refusal-bytes')).toEqual(names.map(name => Buffer.byteLength(name)));
  }
  if (mode === 'unlink fails') {
    expect(f.calls().some(c => c.tool === 'openclaw')).toBe(false);
    const file = f.calls().find(c => c.tool === 'rm')!.argv[1]!;
    expect(f.read(file)).toBe('');
  } else {
    const { path } = f.json('batch-stat');
    expect(f.json('batch')[0].value).toEqual(names);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(join(f.home, 'tmp'))).toEqual([]);
  }
});

it.each(['stdout', 'stderr'] as const)('caps %s independently on runner Docker stdin writes', async stream => {
  const f = syncFixture(true);
  const limit = 8 * 1024 * 1024;
  writeFileSync(f.docker, '#!' + process.execPath + `
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const fd = ${stream === 'stdout' ? 1 : 2};
fs.writeFileSync(3 - fd, 'other pipe');
fs.writeFileSync(fd, Buffer.alloc(${limit}, 'x'));
if (input.includes('overflow')) fs.writeFileSync(fd, 'x');
`);
  const run = (script: string) => f.provider.execShell(agent.runtimeRef!, script, { secret: true, imageShell: true });
  const result = await run('true');
  expect(result.code).toBe(0);
  expect(Buffer.byteLength(result[stream])).toBe(limit);
  expect(result[stream === 'stdout' ? 'stderr' : 'stdout']).toBe('other pipe');
  // One more byte loses the reply. A partial diagnostic could end inside a credential.
  expect(await run('echo overflow')).toEqual({
    code: 1, incomplete: true, stdout: '', stderr: 'Docker output exceeded its capture limit.',
  });
});

it('reports Docker unavailable when the runner client disappears before the stdin write', async () => {
  const f = syncFixture(true);
  rmSync(f.docker);
  await expect(f.provider.execShell(agent.runtimeRef!, 'true', { secret: true, imageShell: true })).rejects.toMatchObject({ message: expect.stringContaining('docker unavailable'), userMessage: expect.stringContaining('cannot find') });
});

it('records only the membership operation when the mock runtime is unavailable', async () => {
  const provider = new MockProvider();
  const batch = [{ path: 'gateway.auth.trustedProxy.allowUsers', value: names }];
  expect((await provider.execShell('mock://absent', privateConfigBatch(JSON.stringify(batch)), { secret: true })).code).not.toBe(0);
  expect(provider.execLog).toEqual([['sh', 'consoleConfigBatch']]);
  expect(provider.secretShells).toEqual(['consoleConfigBatch']);
});

describe('read-only console state probes', () => {
  it('never overwrites an agent file through a predictable temporary-script symlink', async () => {
    const home = readerHome('hb-console-state-'); homes.push(home);
    const bin = join(home, 'bin'), state = join(home, '.openclaw'), temporary = join(home, 'tmp');
    mkdirSync(bin); mkdirSync(state); mkdirSync(temporary);
    symlinkSync(process.execPath, join(bin, 'node'));
    symlinkSync('/usr/bin/base64', join(bin, 'base64')); symlinkSync('/bin/rm', join(bin, 'rm'));
    const binEntry = pathEntry(bin);
    const protectedFile = join(home, 'agent-notes.md'); writeFileSync(protectedFile, 'Keep these agent notes.');
    symlinkSync(protectedFile, join(temporary, 'hb-console-state.cjs'));
    writeFileSync(join(home, 'route'), 'Iface Destination Gateway\neth0 00000000 010012AC\n');
    writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ gateway: { auth: { mode: 'trusted-proxy', trustedProxy: { allowUsers: ['owner-fixture'] } }, roles: {}, trustedProxies: [] } }));
    // The fixture's own names are bare ones in the folder the shell runs in: its path is never in the source (HB-1771).
    const remap = (code: string) => putPath(putPath(code, '/home/node/.openclaw', '.openclaw'), '/proc/net/route', 'route');
    const provider = { execShell: async (_ref: string, source: string) => {
      const script = remap(source.replace(/echo ([A-Za-z0-9+/=]+) \| base64 -d/, (_all, encoded: string) => `echo ${Buffer.from(remap(Buffer.from(encoded, 'base64').toString('utf8'))).toString('base64')} | base64 -d`))
        .replaceAll('/tmp/hb-console-state.cjs', () => 'tmp/hb-console-state.cjs');
      const result = spawnSync('/bin/sh', ['-c', script], { cwd: home, encoding: 'utf8', timeout: 5000,
        env: scriptEnv(home, binEntry, { TMPDIR: temporary }) });
      return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
    } };
    const access = new ConsoleAccess({ store: {} as never, providerFor: () => provider as never, gatewayAddr: async () => undefined });
    expect(await access.state({ id: 'a1', hostId: 'h1', state: 'RUNNING', runtimeRef: 'mock://agent', updatedAt: 'now' } as Agent))
      .toMatchObject({ mode: 'identity', allowUsers: ['owner-fixture'], route: '172.18.0.1' });
    expect(readFileSync(protectedFile, 'utf8')).toBe('Keep these agent notes.');
  });
});

describe('one run per agent at a time (HB-1622)', () => {
  function membershipProvider(read: () => string[], write: (next: string[]) => number | Promise<number>) {
    return {
      execShell: async (_ref: string, script: string) => {
        const next = consoleConfigBatch(script)?.find(edit => edit.path === 'gateway.auth.trustedProxy.allowUsers')?.value;
        if (next) return { code: await write(next), stdout: '', stderr: '' };
        return { code: 0, stdout: JSON.stringify({ mode: 'trusted-proxy', roles: true, allowUsers: read(), trustedProxies: [] }), stderr: '' };
      },
    };
  }

  it.each(['success', 'nonzero exit', 'exception'])('removes a guest revoked during the grant write (%s)', async outcome => {
    const guest = { userId: 'guest-2', status: 'active', webChat: false };
    const store = { getAgent: () => agent, listMemberships: () => [guest] };
    let allowUsers = names.slice(0, 1);
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const provider = membershipProvider(() => allowUsers, async next => {
      const granting = next.includes(names[1]!);
      if (granting) { entered(); await resume; }
      // The gateway may have applied the write before the client reports failure.
      allowUsers = next;
      if (granting && outcome === 'exception') throw new Error('fixture lost the reply');
      return granting && outcome === 'nonzero exit' ? 1 : 0;
    });
    fixtureGateway('success', () => true);
    const access = new ConsoleAccess({ store: store as never, providerFor: () => provider as never,
      gatewayAddr: async () => ({ host: 'fixture.invalid', port: 1 }) });
    expect(await access.ensureReady(agent)).toEqual({ mode: 'identity' });
    guest.webChat = true;
    const grant = access.ensureReady(agent, 'grant');
    await writing;
    guest.webChat = false;
    const removal = access.ensureReady(agent, 'removal');
    release();
    if (outcome === 'exception') await expect(grant).rejects.toThrow('fixture lost the reply');
    else expect(await grant).toMatchObject({ mode: 'unavailable' });
    expect(await removal).toEqual({ mode: 'identity' });
    expect(allowUsers).toEqual([names[0]]);
  });

  it('calls for the list a run was started for share it; one for a newer list waits for it, runs, and is shared in turn; then the next call runs afresh', async () => {
    const agent = { id: 'a1', ownerId: 'owner-1', hostId: 'h1', state: 'RUNNING', runtimeRef: 'mock://a1', updatedAt: 'now', gatewayToken: 'made-up-gateway-secret' } as Agent;
    const members: Array<{ userId: string; status: string; webChat: boolean; displayName?: string }> = [];
    const store = { getAgent: () => agent, listMemberships: () => members };
    let written: string[] = [];
    const sets: string[][] = [];
    const provider = membershipProvider(() => written, next => {
      written = next;
      sets.push(next);
      return 0;
    });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let runs = 0;
    // Each run ends at the gateway's address: none, so nothing is kept as ready.
    const access = new ConsoleAccess({ store: store as never, providerFor: () => provider as never, gatewayAddr: async () => { runs++; await gate; return undefined; } });
    const tick = () => new Promise((r) => setTimeout(r, 5));

    const first = access.ensureReady(agent);
    const same = access.ensureReady(agent);
    await tick();
    expect(runs).toBe(1);
    members.push({ userId: 'guest-2', status: 'active', webChat: true, displayName: 'Bob' });
    const newer = access.ensureReady(agent);
    const newerToo = access.ensureReady(agent);
    await tick();
    expect(runs).toBe(1); // the newer list waits for the run under way
    expect(sets).toHaveLength(1);
    open();
    const unreachable = { mode: 'unavailable', reason: 'its gateway is not reachable', identity: true };
    expect(await Promise.all([first, same, newer, newerToo])).toEqual([unreachable, unreachable, unreachable, unreachable]);
    expect(runs).toBe(2);
    expect(sets.map((s) => s.length)).toEqual([1, 2]);
    // Both over: the next call is a run of its own.
    expect(await access.ensureReady(agent)).toEqual(unreachable);
    expect(runs).toBe(3);
  });
});
