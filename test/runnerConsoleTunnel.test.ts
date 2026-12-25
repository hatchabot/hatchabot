import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { LocalDockerProvider, sshTarget, sshTunnelArgs, tunnelFolderBase } from '../src/providers/localDockerProvider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { parseSshEndpoint } from '../src/orchestrator/machines/runnerSetup.js';
import { until } from './helpers/until.js';
import { testWorld } from './helpers/testWorld.js';
import { scriptEnv, systemTool } from './helpers/scriptEnv.js';
import { alive, firstWords, FORWARDS, tunnelSandbox, writeSshShim } from './helpers/sshTunnelShims.js';

// Every test with ssh in it runs in its own sandbox: a temp HOME and TMPDIR,
// and a PATH of its shims and a few system tools only, never a real ssh (HB-0525 review).
// Each lets go of itself when its test is finished (tunnelSandbox).
const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4';

describe('the sandbox these tests run ssh in (HB-0525 review)', () => {
  it('finds no ssh but its own shim, and its HOME and temp folder are its own', () => {
    const sb = tunnelSandbox('hb-ssh-sandbox-');
    // As the provider's /bin/sh finds ssh: on the service's PATH, this process's.
    const look = () => spawnSync('/bin/sh', ['-c', 'command -v ssh'], { env: process.env, encoding: 'utf8' }).stdout.trim();
    expect(look()).toBe('');
    writeFileSync(join(sb.bin, 'ssh'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
    expect(look()).toBe(join(sb.bin, 'ssh'));
    expect(process.env.HOME).toBe(sb.home);
    expect(process.env.TMPDIR).toBe(sb.tmp);
    expect(tunnelFolderBase()).toBe(sb.tmp);
  });

  it("under a temp folder too long for a tunnel's socket, its tunnels' folders are still made in a folder of its own, never in /tmp, where this user's real ones are (HB-1979 review)", () => {
    const long = mkdtempSync(join(tmpdir(), `hb-long-${'x'.repeat(70)}-`));
    try {
      vi.stubEnv('TMPDIR', long);
      expect(tunnelFolderBase()).toBe('/tmp');
      const sb = tunnelSandbox('hb-ssh-long-');
      expect(tunnelFolderBase()).toBe(sb.tmp);
      expect(sb.tmp).not.toBe('/tmp');
    } finally { rmSync(long, { recursive: true, force: true }); }
  });

  it("a shim on a leash that is cut ends of itself, and what it started too, under no watch of the provider's and with no signal; another leash's shim runs on until the sandbox is done (HB-2003)", async () => {
    const sb = tunnelSandbox('hb-ssh-leash-');
    writeSshShim(sb.bin, [
      // A child of the shim's own, as ssh may have. It says it runs on fd 3, the test's pipe,
      // which it holds as the shim does (and ends once the test lets go of that, whatever else happened).
      `"$NODE" -e 'require("node:fs").writeSync(3, "child runs\\n"); new (require("node:net").Socket)({ fd: 3 }).on("end", () => process.exit(0)).on("error", () => process.exit(0)).resume()' &`,
      FORWARDS,
    ].join('\n'));
    /**
     * A shim the test runs itself, by its handle: in the test's own process
     * group, with no watch of the provider's (SSH_UNDER_WATCH) over it. The
     * test's end of its fd 3 ends only once every process holding the other
     * end, the shim and its child, has exited.
     */
    const run = (remote: number) => {
      const socket = join(sb.tmp, `gw-${remote}`);
      const shim = spawn(join(sb.bin, 'ssh'), ['-N', '-L', `${socket}:127.0.0.1:${remote}`, 'runner@fixture-host'],
        { env: scriptEnv(sb.home, sb.path, { TMPDIR: sb.tmp }), stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
      const fd3 = shim.stdio[3] as Readable;
      onTestFinished(() => { shim.kill('SIGKILL'); fd3.destroy(); });
      let said = '', err = '';
      fd3.on('data', (d) => { said += String(d); });
      shim.stderr!.on('data', (d) => { err += String(d); });
      const exit = new Promise<[number | null, NodeJS.Signals | null]>((r) => shim.once('exit', (code, signal) => r([code, signal])));
      const ended = new Promise<void>((r) => fd3.once('end', () => r()));
      const running = () => until(`the shim for ${remote} and its child to run`, async () => {
        if (shim.exitCode !== null || shim.signalCode !== null) throw new Error(`the shim ended: ${err}`);
        return said.includes('child runs') && (await firstWords(socket)) === `FORWARD ${remote}`;
      });
      return { shim, exit, ended, running, err: () => err };
    };
    const first = sb.leash();
    const one = run(18789);
    await one.running();
    sb.leash();
    const two = run(18790);
    await two.running();
    first.cut();
    // The shim ended itself (its exit, no signal), and so did its child: no one holds fd 3 any more.
    expect(await one.exit, one.err()).toEqual([255, null]);
    await one.ended;
    // The other leash's shim is still there, and forwards.
    expect([two.shim.exitCode, two.shim.signalCode]).toEqual([null, null]);
    expect(await firstWords(join(sb.tmp, 'gw-18790'))).toBe('FORWARD 18790');
    await sb.done();
    expect(await two.exit, two.err()).toEqual([255, null]);
    await two.ended;
  });

  it("never signals a process by a pid in the shims' log: a process of the test's own whose pid is there lives on after the sandbox is done (HB-2003)", async () => {
    const sb = tunnelSandbox('hb-ssh-bystander-');
    writeSshShim(sb.bin, FORWARDS);
    const provider = sb.runner();
    // A process of the test's own, by its handle: it echoes what it is sent.
    const bystander = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { stdio: ['pipe', 'pipe', 'ignore'] });
    onTestFinished(() => { bystander.kill(); });
    const endpoint = await provider.gatewayEndpoint(18789, KITCHEN);
    expect(await firstWords(endpoint!.port)).toBe('FORWARD 18789');
    // Its pid in the log, as the pid of a shim that ended and was given to another process would be.
    appendFileSync(join(sb.bin, 'log'), `${bystander.pid} 127.0.0.1:0:127.0.0.1:18789\n`);
    await sb.done();
    // Asked after done: it answers, so no signal reached it (one that had would have ended it first).
    let said = '';
    bystander.stdout!.on('data', (d) => { said += String(d); });
    bystander.stdin!.write('still here\n');
    await until('the bystander to answer, or to end', () => said.includes('still here') || bystander.exitCode !== null || bystander.signalCode !== null);
    expect([said, bystander.signalCode]).toEqual(['still here\n', null]);
  });

  it('lets go of its providers before it puts the environment back: each one disposed, and each opening settled first, with no tunnel handed out (review of HB-2003)', async () => {
    const sb = tunnelSandbox('hb-ssh-pending-');
    writeSshShim(sb.bin, FORWARDS);
    let asked!: () => void, reach!: () => void;
    const probed = new Promise<void>((r) => { asked = r; });
    const held = new Promise<void>((r) => { reach = r; });
    const provider = sb.runner({ reachProbe: async () => { asked(); await held; return true; } });
    // Whatever the sandbox does, nothing of this opening goes on past the test: disposed by its handle, then let through.
    onTestFinished(() => { provider.dispose(); reach(); });
    const opening = provider.gatewayEndpoint(18789, KITCHEN);
    let settled = false;
    void opening.then(() => { settled = true; }, () => { settled = true; });
    await probed;
    const letGo = sb.done();
    // The opening still waits on the runner's reach: the environment is still the sandbox's.
    expect([process.env.PATH, process.env.TMPDIR]).toEqual([sb.path, sb.tmp]);
    reach();
    await letGo;
    expect(settled).toBe(true);
    expect(await opening).toBeUndefined();
    expect(process.env.PATH).not.toBe(sb.path);
  });

  it("a temp folder with a space in its name: the shim runs on its leash there, and its record is read whole, its forward's remote port too (review of HB-2003)", async () => {
    const sb = tunnelSandbox('hb ssh space-');
    expect(sb.tmp).toContain(' ');
    writeSshShim(sb.bin, FORWARDS);
    const endpoint = await sb.runner().gatewayEndpoint(18789, KITCHEN);
    expect(await firstWords(endpoint!.port)).toBe('FORWARD 18789');
    const { spec, remote } = sb.opened()[0]!;
    expect(spec.startsWith(`${sb.tmp}/`) && spec.endsWith('/gw:127.0.0.1:18789')).toBe(true);
    expect(remote).toBe(18789);
  });

  it('no test here or in its sibling sets PATH by hand, or puts a system folder (where a real ssh is) on it', () => {
    for (const file of ['test/runnerConsoleTunnel.test.ts', 'test/runnerConsoleTunnelLife.test.ts']) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/process\.env\.PATH\s*=/);
      expect(src, file).not.toMatch(/PATH[^\n]*:\/(?:usr\/)?bin\b/);
    }
  });
});

describe("a runner agent's console, through the runner's SSH (2026-09-23)", () => {
  it('no ssh on the service PATH: the console is unavailable, and the service lives (review R21)', async () => {
    // A PATH with no ssh on it, as when the service unit's PATH lacked ssh —
    // and the unhandled 'error' took the service down. No real ssh, no
    // network: the reach probe is a stub.
    const sb = tunnelSandbox('hb-no-ssh-');
    const provider = sb.track(new LocalDockerProvider({ volumeEvent: () => {}, host: 'ssh://runner.invalid', reachProbe: async () => true }));
    await expect(provider.gatewayEndpoint(18789)).resolves.toBeUndefined();
    // Nothing stale kept from the failed attempt: asked again, it tries again and says the same.
    await expect(provider.gatewayEndpoint(18789)).resolves.toBeUndefined();
  });

  it('this machine: the published port itself', async () => {
    expect(await new LocalDockerProvider({ volumeEvent: () => {} }).gatewayEndpoint(19111)).toEqual({ host: '127.0.0.1', port: 19111 });
  });

  it('a tcp:// runner has no tunnel to offer, so no endpoint', async () => {
    expect(await new LocalDockerProvider({ volumeEvent: () => {}, host: 'tcp://10.0.0.5:2376' }).gatewayEndpoint(19111)).toBeUndefined();
  });

  it('reads the ssh destination the docker connection already uses', () => {
    expect(sshTarget('ssh://someone@example.com')).toEqual({ dest: 'someone@example.com', port: undefined });
    expect(sshTarget('ssh://runner:2222')).toEqual({ dest: 'runner', port: '2222' });
    expect(sshTarget('tcp://1.2.3.4:2376')).toBeUndefined();
    expect(sshTarget('ssh://evil -oProxyCommand=x@host')).toBeUndefined(); // no spaces
    expect(sshTarget('ssh://-oProxyCommand=touch')).toBeUndefined();       // nothing ssh reads as an option
    expect(sshTarget('ssh://user@-oProxyCommand=x')).toBeUndefined();
  });

  it('Add and the console tunnel take the same ssh addresses: a name starting with "." opens, one starting with "-" is never added (HB-1258)', () => {
    for (const a of [
      'ssh://runner@fixture-box', 'ssh://.box', 'ssh://runner@.box', 'ssh://.runner@fixture-box:2222/', 'ssh://_x@_y',
      'ssh://-oProxyCommand=touch', 'ssh://runner@-box', 'ssh://-l@fixture-box', 'ssh://runner@fixture-box:222222', 'ssh://runner@fixture-box:',
    ]) expect(!!parseSshEndpoint(a), a).toBe(!!sshTarget(a));
    expect(sshTarget('ssh://runner@.box')).toEqual({ dest: 'runner@.box', port: undefined });
    expect(sshTarget('ssh://.runner@fixture-box:2222/')).toEqual({ dest: '.runner@fixture-box', port: '2222' });
    expect(parseSshEndpoint('ssh://runner@-box')).toBeUndefined();
  });

  it('an ssh alias with an underscore, which Add takes, opens its tunnel by that name (HB-1115)', async () => {
    for (const a of ['ssh://runner@fixture_host', 'ssh://runner@fixture_host:2222/', 'ssh://build_user@fixture-box', 'ssh://box_1']) {
      expect(parseSshEndpoint(a), a).toBeDefined();
      expect(sshTarget(a), a).toBeDefined();
    }
    expect(sshTarget('ssh://runner@fixture_host:2222/')).toEqual({ dest: 'runner@fixture_host', port: '2222' });
    // A shim ssh logs what it was asked, and gives up: no real ssh, no network.
    const { bin, track } = tunnelSandbox('hb-ssh-shim-');
    writeFileSync(join(bin, 'ssh'), '#!/usr/bin/env bash\necho "$*" >> "$(dirname "$0")/args"\nexit 1\n', { mode: 0o755 });
    const provider = track(new LocalDockerProvider({ volumeEvent: () => {}, host: 'ssh://runner@fixture_host', reachProbe: async () => true }));
    await expect(provider.gatewayEndpoint(18789)).resolves.toBeUndefined();
    expect(readFileSync(join(bin, 'args'), 'utf8')).toMatch(/-L \/\S+\/gw:127\.0\.0\.1:18789 runner@fixture_host$/m);
  });

  it('forwards one local socket to the runner loopback, never prompts, and gives up if the forward fails', () => {
    const argv = sshTunnelArgs({ dest: 'me@mac', port: '2222' }, '/tmp/hb-tunnel-fixture/gw', 19111);
    expect(argv).toContain('-N');
    expect(argv.join(' ')).toContain('-L /tmp/hb-tunnel-fixture/gw:127.0.0.1:19111');
    expect(argv.join(' ')).toContain('StreamLocalBindMask=0177');
    expect(argv.join(' ')).toContain('BatchMode=yes');
    expect(argv.join(' ')).toContain('ExitOnForwardFailure=yes');
    expect(argv.slice(-1)).toEqual(['me@mac']);
    expect(argv).toEqual(expect.arrayContaining(['-p', '2222']));
  });
});

describe("a runner console tunnel's ssh is its own, whatever the ssh config says (HB-1979 review)", () => {
  const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4';
  const optionsOf = (argv: string) => [...argv.matchAll(/-o (\S+)/g)].map((m) => m[1]);

  it('never shares a connection or becomes a master; told not to fork where ssh knows the option (OpenSSH 8.7 on), and still opens where it does not', async () => {
    for (const old of [false, true]) {
      const sb = tunnelSandbox(old ? 'hb-ssh-old-fork-' : 'hb-ssh-new-fork-');
      writeSshShim(sb.bin, FORWARDS, { old });
      const provider = sb.runner();
      const endpoint = await provider.gatewayEndpoint(18789, KITCHEN);
      expect(await firstWords(endpoint!.port), old ? 'an ssh before 8.7' : 'an ssh of 8.7 or later').toBe('FORWARD 18789');
      const options = optionsOf(readFileSync(join(sb.bin, 'argv'), 'utf8'));
      expect(options).toEqual(expect.arrayContaining(['ControlMaster=no', 'ControlPath=none']));
      if (old) expect(options.join(' ')).not.toContain('ForkAfterAuthentication');
      else expect(options).toContain('ForkAfterAuthentication=no');
      provider.dispose();
    }
  });

  /** This machine's own ssh, if it has one: asked only for its settings (`-G`), which reads no file but the one given and opens no connection. */
  const realSsh = (() => { try { return systemTool('ssh'); } catch { return undefined; } })();

  it.skipIf(!realSsh)('as this machine\'s ssh reads them: a config that shares connections, keeps a master and forks after connecting is overruled', () => {
    const sb = tunnelSandbox('hb-ssh-real-');
    const env = scriptEnv(sb.home, sb.bin);
    const knows = spawnSync(realSsh!, ['-o', 'ForkAfterAuthentication=no', '-V'], { env }).status === 0;
    const config = join(sb.home, 'config');
    writeFileSync(config, [
      'Host *',
      '  ControlMaster auto',
      `  ControlPath ${join(sb.home, 'cm-%C')}`,
      '  ControlPersist 600',
      ...(knows ? ['  ForkAfterAuthentication yes'] : []),
      '',
    ].join('\n'));
    const said = (args: string[]) => {
      const r = spawnSync(realSsh!, ['-G', '-F', config, ...args], { env, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.split('\n');
    };
    // The config as it is: shared connections, and (where ssh knows the option) a fork.
    const plain = said(['-N', 'runner@fixture-host']);
    expect(plain).toContain('controlmaster auto');
    expect(plain.some((l) => l.startsWith('controlpath '))).toBe(true);
    if (knows) expect(plain).toContain('forkafterauthentication yes');
    // The tunnel's arguments overrule it.
    const tunnel = said(sshTunnelArgs({ dest: 'runner@fixture-host' }, join(sb.tmp, 'gw'), 18789, { noFork: knows }));
    expect(tunnel).toContain('controlmaster false');
    expect(tunnel.some((l) => l.startsWith('controlpath '))).toBe(false);
    if (knows) expect(tunnel).toContain('forkafterauthentication no');
  });
});

describe('a runner console tunnel ends with its agent and with its runner (HB-1030)', () => {
  it('destroying an agent ends its tunnel only; removing the runner (dispose) ends the rest, and none opens after', async () => {
    // No real ssh and no network: an ssh shim listens on the forward's local
    // socket, as a forward does, until it is stopped, and logs its pid and the
    // forward; a docker shim answers every call with nothing.
    const { bin, runner, opened } = tunnelSandbox('hb-ssh-tunnel-');
    writeSshShim(bin, FORWARDS);
    const ended = (pid: number) => until(`the ssh tunnel ${pid} to end`, () => !alive(pid));
    const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4', GARDEN = 'docker://hatchabot-garden-e5f6a7b8';
    {
      const provider = runner();
      const kitchen = await provider.gatewayEndpoint(18789, KITCHEN);
      const garden = await provider.gatewayEndpoint(18790, GARDEN);
      expect(kitchen?.host).toBe('127.0.0.1');
      expect(garden?.host).toBe('127.0.0.1');
      const [k, g] = opened();
      expect([k!.remote, g!.remote]).toEqual([18789, 18790]);
      expect(alive(k!.pid) && alive(g!.pid)).toBe(true);
      // Asked again while it lives: the same tunnel.
      expect(await provider.gatewayEndpoint(18789, KITCHEN)).toEqual(kitchen);
      // The agent deleted (or moved away): its tunnel ends; the other agent's stays.
      await provider.destroy(KITCHEN);
      expect(await ended(k!.pid)).toBe(true);
      expect(alive(g!.pid)).toBe(true);
      // Stopped (Stop, archive, sleep: one call): its tunnel ends too, and opens again on use (HB-1030 review).
      const kitchenAgain = await provider.gatewayEndpoint(18789, KITCHEN);
      const k2 = opened()[2]!;
      expect(kitchenAgain?.host).toBe('127.0.0.1');
      await provider.stop(KITCHEN);
      expect(await ended(k2.pid)).toBe(true);
      expect(alive(g!.pid)).toBe(true);
      expect((await provider.gatewayEndpoint(18789, KITCHEN))?.host).toBe('127.0.0.1');
      const k3 = opened()[3]!;
      await provider.destroy(KITCHEN);
      expect(await ended(k3.pid)).toBe(true);
      // The runner removed: the rest end, and no console opens a new one through it.
      provider.dispose();
      expect(await ended(g!.pid)).toBe(true);
      expect(await provider.gatewayEndpoint(18790, GARDEN)).toBeUndefined();
      expect(opened()).toHaveLength(4);
    }
  });
});

describe('a tunnel still opening when its agent or runner goes (HB-1030 review)', () => {
  /** The ssh shim of the test above, and what it logged: each ssh's pid. */
  const shims = () => {
    const sb = tunnelSandbox('hb-ssh-opening-');
    writeSshShim(sb.bin, FORWARDS);
    return { bin: sb.bin, runner: sb.runner, opened: sb.pids };
  };
  const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4', GARDEN = 'docker://hatchabot-garden-e5f6a7b8';

  for (const how of ['its agent destroyed', 'its runner removed'] as const) {
    it(`${how} while the runner's reach is still being probed: no ssh is started and none is handed out`, async () => {
      const { runner, opened } = shims();
      let reach!: () => void;
      const held = new Promise<void>((r) => { reach = r; });
      onTestFinished(() => reach());
      const provider = runner({ reachProbe: async () => { await held; return true; } });
      const opening = provider.gatewayEndpoint(18789, KITCHEN);
      // A console for the other agent, opening too: only its own agent's going stops it.
      const other = provider.gatewayEndpoint(18790, GARDEN);
      try {
        await new Promise((r) => setTimeout(r, 20));
        const going = how === 'its agent destroyed' ? provider.destroy(KITCHEN) : (provider.dispose(), Promise.resolve());
        reach();
        await going;
        expect(await opening).toBeUndefined();
        if (how === 'its agent destroyed') {
          expect((await other)?.host).toBe('127.0.0.1');
          expect(opened()).toHaveLength(1);
          // Asked for again once it is gone, a console opens afresh, not on the cancelled one.
          expect((await provider.gatewayEndpoint(18789, KITCHEN))?.host).toBe('127.0.0.1');
          expect(opened()).toHaveLength(2);
        } else {
          expect(await other).toBeUndefined();
          expect(opened()).toEqual([]);
        }
      } finally {
        reach();
        await Promise.allSettled([opening, other]); // every ssh it starts is the provider's, ended as the sandbox disposes it
      }
    });
  }
});

describe('removing a runner lets go of its provider (HB-1030)', () => {
  it("the runner's provider is disposed (its console tunnels end) as the host row goes", async () => {
    const { store, f, register } = testWorld({ localOwner: 'user-owner' });
    store.insertHost({ id: 'h2', ownerId: 'user-owner', kind: 'cloud', provider: 'remote-docker', name: 'Runner', settings: { dockerHost: 'ssh://runner@fixture-host' }, createdAt: 'now' });
    // The runner's provider as the routes' cache holds it (resolveProvider's key): a mock, so nothing is reached.
    let disposed = 0;
    const runner = Object.assign(new MockProvider(), { dispose: () => { disposed++; } });
    const remoteProviders = new Map<string, RuntimeProvider>([['h2:ssh://runner@fixture-host', runner]]);
    await register({ remoteProviders: () => remoteProviders });
    try {
      const r = await f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: { 'x-hatchabot-owner': 'user-owner' } });
      expect(r.statusCode, r.body).toBe(200);
      expect(store.getHost('h2')).toBeUndefined();
      expect(disposed).toBe(1);
      expect(remoteProviders.size).toBe(0);
    } finally { await f.close(); }
  });
});

describe("a runner console's local end is the forward's own (HB-0525)", () => {
  const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4';

  it('another process that takes the local port before ssh binds it is never handed out as the tunnel', async () => {
    // As it happened: the port was picked by opening and closing it, then
    // given to ssh. Here another process takes it in between (the shim
    // starts it, as anything on the machine could), and ssh's own bind then
    // fails: ExitOnForwardFailure ends it a moment later. A socket path in a
    // folder only this user can enter cannot be taken so.
    const { bin, runner } = tunnelSandbox('hb-ssh-own-');
    writeSshShim(bin, [
      'case "$local" in',
      '  /*) ;;',
      `  *) "$NODE" -e 'require("node:net").createServer((s) => { s.on("error", () => {}); s.end("INTRUDER"); }).listen(Number(process.argv[1]), "127.0.0.1")' "\${local##*:}" &`,
      '     echo "$! intruder" >> "$(dirname "$0")/log" ;;',
      'esac',
      'sleep 1',
      'exit 255',
    ].join('\n'));
    const provider = runner();
    const endpoint = await provider.gatewayEndpoint(18789, KITCHEN);
    if (endpoint) expect(await firstWords(endpoint.port), 'the console would be proxied to another process').not.toBe('INTRUDER');
    expect(endpoint).toBeUndefined();
  });

  it("the port handed out answers with ssh's forward, and goes with its tunnel: its socket's folder too", async () => {
    // The shim forwards as ssh does: it listens on the local end it was given.
    const { bin, runner, opened, pids } = tunnelSandbox('hb-ssh-own-');
    writeSshShim(bin, FORWARDS);
    const provider = runner();
    const endpoint = await provider.gatewayEndpoint(18789, KITCHEN);
    expect(endpoint?.host).toBe('127.0.0.1');
    expect(await firstWords(endpoint!.port)).toBe('FORWARD 18789');
    // Each connection is its own: a second one is forwarded too.
    expect(await firstWords(endpoint!.port)).toBe('FORWARD 18789');
    const { spec } = opened()[0]!;
    const socket = spec.slice(0, spec.indexOf(':127.0.0.1:'));
    expect(socket.startsWith('/')).toBe(true);
    expect(statSync(dirname(socket)).mode & 0o077).toBe(0);
    await provider.destroy(KITCHEN);
    const [ssh] = pids();
    await until('the tunnel\'s ssh to end', () => !alive(ssh!));
    await until('its local port to close', async () => (await firstWords(endpoint!.port)).startsWith('refused'));
    await until("its socket's folder to go", () => !existsSync(dirname(socket)));
  });
});
