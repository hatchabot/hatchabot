import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import { SSH_UNDER_WATCH, tunnelFolderBase } from '../src/providers/localDockerProvider.js';
import { SshClientTooOldError } from '../src/providers/provider.js';
import { groupExited } from './helpers/heldStep.js';
import { until } from './helpers/until.js';
import { routesWorld } from './helpers/routesWorld.js';
import { scriptEnv, systemTool } from './helpers/scriptEnv.js';
import { alive, firstWords, FORWARDS, tunnelSandbox, writeSshShim } from './helpers/sshTunnelShims.js';

/**
 * A runner console tunnel's life (HB-0525 review): an opening cancelled while
 * its socket folder is made, a socket gone under a live ssh, a service killed
 * outright, an ssh too old for a forward to a socket, a temp folder whose name
 * is long in bytes. No real ssh and no network: an ssh shim in a sandbox
 * (`tunnelSandbox`), the runner's reach a stub.
 */

/** The next tunnel folder's making, held until released (`gate.next`). Every other mkdtemp as it is. */
const gate = vi.hoisted(() => ({ next: undefined as undefined | { reached: () => void; release: Promise<void> } }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    mkdtemp: async (...a: Parameters<typeof real.mkdtemp>) => {
      const held = String(a[0]).includes('hb-tunnel-') ? gate.next : undefined;
      if (held) {
        gate.next = undefined;
        held.reached();
        await held.release;
      }
      return real.mkdtemp(...a);
    },
  };
});

// Each sandbox lets go of itself, its providers first, when its test is finished (tunnelSandbox).
afterEach(() => { gate.next = undefined; });

const KITCHEN = 'docker://hatchabot-kitchen-a1b2c3d4', GARDEN = 'docker://hatchabot-garden-e5f6a7b8';
const socketOf = (spec: string) => spec.slice(0, spec.indexOf(':127.0.0.1:'));
/** This user's folder of tunnel socket folders, in a sandbox's own temp folder (`tmp`), and what is in it. */
const tunnelsIn = (root: string) => join(root, `hatchabot-tunnels-${process.getuid?.() ?? 'user'}`);
const tunnelFolders = (root: string) => readdirSync(tunnelsIn(root)).filter((n) => n.startsWith('hb-tunnel-')).sort();

describe("a runner console tunnel's life (HB-0525 review)", () => {
  it('its agent stopped while its socket folder is being made, a second opening for the same port meanwhile: the first starts no ssh and leaves no folder, the second is the tunnel', async () => {
    const sb = tunnelSandbox('hb-ssh-cancel-');
    writeSshShim(sb.bin, FORWARDS);
    let reached!: () => void;
    const making = new Promise<void>((r) => { reached = r; });
    let release!: () => void;
    gate.next = { reached, release: new Promise<void>((r) => { release = r; }) };
    onTestFinished(() => release());
    const provider = sb.runner();
    const first = provider.gatewayEndpoint(18789, KITCHEN);
    await making;
    // Stopped (Stop, archive, sleep): the opening is cancelled while its folder is made.
    await provider.stop(KITCHEN);
    const endpoint = await provider.gatewayEndpoint(18789, KITCHEN);
    expect(endpoint?.host).toBe('127.0.0.1');
    release();
    expect(await first).toBeUndefined();
    expect(sb.opened()).toHaveLength(1);
    // The second is still the tunnel: not overwritten, not closed.
    expect(await firstWords(endpoint!.port)).toBe('FORWARD 18789');
    expect(await provider.gatewayEndpoint(18789, KITCHEN)).toEqual(endpoint);
    expect(tunnelFolders(sb.tmp)).toEqual([socketOf(sb.opened()[0]!.spec).split('/').at(-2)]);
  });

  it('a tunnel whose socket is gone while its ssh lives is not handed out again: one opens afresh, and the old ssh ends', async () => {
    const sb = tunnelSandbox('hb-ssh-gone-');
    writeSshShim(sb.bin, FORWARDS);
    const provider = sb.runner();
    const before = await provider.gatewayEndpoint(18789, KITCHEN);
    expect(await firstWords(before!.port)).toBe('FORWARD 18789');
    const { pid, spec } = sb.opened()[0]!;
    // A cleaner of the temp folder takes the socket; ssh goes on, forwarding from nowhere.
    rmSync(socketOf(spec));
    expect(await firstWords(before!.port)).not.toBe('FORWARD 18789');
    const after = await provider.gatewayEndpoint(18789, KITCHEN);
    expect(sb.opened()).toHaveLength(2);
    expect(await firstWords(after!.port)).toBe('FORWARD 18789');
    await until('the first ssh to end', () => !alive(pid));
  });

  it.skipIf(process.getuid?.() === 0)("a socket folder that cannot be removed ends neither the service nor a Stop: the tunnel closes when its ssh ends, and at dispose (release review of wave 4)", async () => {
    const sb = tunnelSandbox('hb-ssh-stuck-');
    writeSshShim(sb.bin, FORWARDS);
    const thrown: unknown[] = [];
    const catcher = (err: unknown) => { thrown.push(err); };
    process.on('uncaughtException', catcher);
    const stuck: string[] = [];
    try {
      for (const [n, ref] of [[18789, KITCHEN], [18790, GARDEN]] as const) {
        const provider = sb.runner();
        // Its ssh on a leash of its own, so it can be ended alone.
        const leash = sb.leash();
        const at = await provider.gatewayEndpoint(n, ref);
        expect(await firstWords(at!.port)).toBe(`FORWARD ${n}`);
        const { spec } = sb.opened().at(-1)!;
        // A folder inside the socket's that this user may not empty.
        const held = join(socketOf(spec), '..', 'held');
        mkdirSync(held);
        writeFileSync(join(held, 'kept'), '');
        chmodSync(held, 0o500);
        stuck.push(held);
        if (n === 18789) {
          // Its ssh ends of itself, as one whose connection drops does: its
          // leash let go, nothing signalled. The tunnel's close runs as the
          // provider sees it exit, and its port is closed then: the folder's
          // removal has been tried by the time that port refuses.
          leash.cut();
          await until('the tunnel to close with its ssh', async () => (await firstWords(at!.port)).startsWith('refused'));
        } else {
          expect(() => provider.dispose()).not.toThrow();
        }
        expect(existsSync(held)).toBe(true);
      }
      expect(thrown).toEqual([]);
    } finally {
      process.off('uncaughtException', catcher);
      for (const held of stuck) chmodSync(held, 0o700);
    }
  });

  it("a service killed outright takes its tunnels' ssh with it; the next opening removes the folders it left, and keeps a live process's", async () => {
    const sb = tunnelSandbox('hb-ssh-killed-');
    writeSshShim(sb.bin, FORWARDS);
    // The service, in a process of its own (its source run as the service runs it), with two consoles open.
    const code = [
      `const { LocalDockerProvider } = await import(${JSON.stringify(resolve('src/providers/localDockerProvider.ts'))});`,
      `const p = new LocalDockerProvider({ volumeEvent: () => {}, host: 'ssh://runner@fixture-host', docker: ${JSON.stringify(sb.docker)}, reachProbe: async () => true });`,
      `const a = await p.gatewayEndpoint(18789, ${JSON.stringify(KITCHEN)});`,
      `const b = await p.gatewayEndpoint(18790, ${JSON.stringify(GARDEN)});`,
      'process.stdout.write(JSON.stringify([a, b]) + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const service = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: resolve('.'), env: { ...scriptEnv(sb.home, sb.path, { TMPDIR: sb.tmp }), NODE_V8_COVERAGE: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Ended by its handle, whatever happens below; nothing once it has ended.
    onTestFinished(() => { service.kill('SIGKILL'); });
    let out = '', err = '';
    service.stdout.on('data', (d) => { out += String(d); });
    service.stderr.on('data', (d) => { err += String(d); });
    await until('the service to open its two consoles', () => out.includes('\n') || service.exitCode !== null, { ms: 60_000 });
    const [a, b] = JSON.parse(out) as [{ port: number } | undefined, { port: number } | undefined];
    expect(a?.port && b?.port, err).toBeTruthy();
    const ssh = sb.pids();
    expect(ssh).toHaveLength(2);
    const left = tunnelFolders(sb.tmp);
    expect(left).toHaveLength(2);
    expect(service.exitCode ?? service.signalCode, err).toBeNull();
    const ended = new Promise<void>((done) => { service.once('exit', () => done()); });
    service.kill('SIGKILL');
    // Its exit cleanup never ran: its ssh ends all the same.
    for (const pid of ssh) await until(`its ssh ${pid} to end with it`, () => !alive(pid));
    expect(tunnelFolders(sb.tmp)).toEqual(left);
    // Reaped: until its exit is taken, its pid is a zombie's, which a signal 0
    // finds running, so its folders would rightly be kept (HB-2080). Its
    // parent here is this test; a service's is the service manager.
    await ended;
    // Another process's tunnel folder, still running (the test runner's own parent), and a folder not a tunnel's.
    const live = `hb-tunnel-${process.ppid}-Live01`;
    mkdirSync(join(tunnelsIn(sb.tmp), live));
    mkdirSync(join(tunnelsIn(sb.tmp), 'hb-tunnel-notes'));
    // The next start opens a console: what the killed one left is removed.
    const next = sb.runner();
    const garden = await next.gatewayEndpoint(18790, GARDEN);
    expect(await firstWords(garden!.port)).toBe('FORWARD 18790');
    const mine = socketOf(sb.opened()[2]!.spec).split('/').at(-2)!;
    expect(tunnelFolders(sb.tmp)).toEqual([live, mine, 'hb-tunnel-notes'].sort());
  });

  it('an ssh too old for a forward to a socket says so plainly; any other failure is "unavailable" as before', async () => {
    const sb = tunnelSandbox('hb-ssh-old-');
    // OpenSSH before 6.7 knows neither StreamLocalBindMask nor a socket's -L, and says so as it ends.
    writeSshShim(sb.bin, 'echo "command-line line 0: Bad configuration option: StreamLocalBindMask" >&2\nexit 255', { old: true });
    const provider = sb.runner();
    await expect(provider.gatewayEndpoint(18789, KITCHEN)).rejects.toMatchObject({
      name: 'SshClientTooOldError', userMessage: expect.stringContaining('OpenSSH 6.7 or later'),
    });
    writeSshShim(sb.bin, 'echo "ssh: connect to host fixture-host port 22: Connection refused" >&2\nexit 255');
    await expect(provider.gatewayEndpoint(18789, KITCHEN)).resolves.toBeUndefined();
  });

  it("the console page says the ssh client is too old, not that the runner isn't answering", async () => {
    const w = await routesWorld({ hostKind: 'cloud' });
    w.agent('con');
    w.store.rawDb().prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(18789, 'fixture-token', 'con');
    w.provider.containers = { gatewayEndpoint: async () => { throw new SshClientTooOldError('command-line line 0: Bad configuration option: StreamLocalBindMask'); } } as never;
    const r = await w.f.inject({ method: 'GET', url: '/v1/agents/con/console-ui/', headers: { 'x-hatchabot-owner': 'user-owner' } });
    expect(r.statusCode).toBe(503);
    expect(r.body).toContain('OpenSSH 6.7 or later');
    expect(r.body).not.toContain("isn't answering");
    await w.f.close();
  });

  it('a temp folder whose path is short in characters but too long in bytes for a socket: the socket is made under /tmp instead', () => {
    const base = '/tmp/hb-ssh-bytes-fixture';
    const tail = `/hatchabot-tunnels-${process.getuid?.() ?? 'user'}/hb-tunnel-${process.pid}-XXXXXX/gw`;
    // Exactly 100 characters to the socket, past 100 bytes (each "é" is two).
    const long = `${base}/${'é'.repeat(100 - base.length - 1 - tail.length)}`;
    expect((long + tail).length).toBe(100);
    expect(tunnelFolderBase(long)).toBe('/tmp');
    // The same length in plain letters is short enough.
    const plain = `${base}/${'e'.repeat(100 - base.length - 1 - tail.length)}`;
    expect(tunnelFolderBase(plain)).toBe(plain);
  });
});

describe('ssh under its watch, at each moment of its start (HB-1979)', () => {
  const lines = SSH_UNDER_WATCH.split('\n');
  /** The watch with `line` run just before its line `at`: that moment, made to happen. */
  const withStep = (at: number, line: string) => [...lines.slice(0, at), line, ...lines.slice(at)].join('\n');
  /**
   * The shells the watch must work in: this machine's /bin/sh, and bash with
   * errexit taken from an exported SHELLOPTS, as an unprivileged macOS Bash 3.2
   * (its /bin/sh) starts (HB-1979 review).
   */
  const SHELLS: Array<{ name: string; file: string; env: Record<string, string> }> = [
    { name: '/bin/sh', file: '/bin/sh', env: {} },
    { name: 'bash with errexit from SHELLOPTS', file: systemTool('bash'), env: { SHELLOPTS: 'errexit' } },
  ];
  /**
   * An ssh that holds on as a forward does, with a child of its own (ssh may
   * have helpers): the child reads the test's end of a pipe (fd 4), so it
   * ends by itself once the test lets go, whatever the watch did. Their pids
   * go in `running`. It logs nothing the sandbox's `done` would signal.
   */
  const writeSshWithHelper = (bin: string) => writeFileSync(join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    '( while read -r _; do :; done <&4 ) &',
    'echo "$$ $!" > "$(dirname "$0")/running"',
    'wait',
    '',
  ].join('\n'), { mode: 0o755 });
  /** The ssh and its child, once both run. */
  const running = (bin: string) => {
    const at = join(bin, 'running');
    if (!existsSync(at)) return undefined;
    const [ssh, helper] = readFileSync(at, 'utf8').trim().split(' ').map(Number);
    return ssh && helper ? { ssh, helper } : undefined;
  };
  /**
   * The watch, run as the provider runs it, its ssh the sandbox's shim: in a
   * process group of its own, so what it leaves (its ssh and that one's child,
   * its watcher, the shell) can be counted. Its fd 5 is a pipe to the test, for
   * a step that waits on the test (`AT_THE_TEST`).
   */
  const startWatch = (sh: (typeof SHELLS)[number], sb: { home: string; path: string }, script: string, stdin: 'pipe' | Readable) =>
    spawn(sh.file, ['-c', script, 'hb-ssh-tunnel', 'ssh'], { env: scriptEnv(sb.home, sb.path, sh.env), detached: true, stdio: [stdin, 'ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  /** A step that tells the test it is there (a line on fd 5), and goes on once the test answers. */
  const AT_THE_TEST = 'echo here >&5; read -r _ <&5';
  /** A process group of the test's own, apart from the watch's: it must outlive the watch's end. */
  const bystander = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
  /**
   * After a step: nothing of the watch runs, its ssh's child included (it
   * ends only by the watch's TERM to the group, or once the test lets go), and
   * the bystander lives. On a failure only what the test holds is signalled
   * (the watch's own process, by its handle); the rest ends as the test lets
   * go of its pipes. Never a group or a pid by number.
   */
  const settle = async (watch: ChildProcess, sb: { bin: string }, moment: string, others: ChildProcess) => {
    let ok = false;
    try {
      // Nothing left running in the process group the watch led: none of it, or zombies not reaped
      // yet. Asked with a signal 0 to the group, a zombie counted, and on a runner whose init reaps
      // slowly the wait ran on past the watch's end (HB-2020).
      await until(`nothing left running of a watch ${moment}`, () => groupExited(watch.pid!));
      const ran = running(sb.bin);
      if (ran) expect(alive(ran.helper), `its ssh's child, ${moment}`).toBe(false);
      expect(others.exitCode === null && others.signalCode === null, `another process group, ${moment}`).toBe(true);
      ok = true;
    } finally {
      if (!ok) watch.kill('SIGKILL');
      for (const fd of [4, 5]) (watch.stdio[fd] as Readable | null)?.destroy();
    }
  };

  for (const sh of SHELLS) {
    it(`a TERM that reaches it before any one of its lines (a Stop as the tunnel spawns), or its ssh as the tunnel closes, then the service's end of its pipe closing, leaves no ssh, no child of its and no watcher running: ${sh.name}`, async () => {
      const sb = tunnelSandbox('hb-ssh-term-');
      writeSshWithHelper(sb.bin);
      const others = bystander();
      try {
        for (let at = 0; at <= lines.length; at++) {
          rmSync(join(sb.bin, 'running'), { force: true });
          const moment = at < lines.length ? `told to end before its line ${at + 1} (${JSON.stringify(lines[at])})` : 'whose ssh was told to end as the tunnel closed';
          const watch = startWatch(sh, sb, at < lines.length ? withStep(at, 'kill -s TERM $$') : SSH_UNDER_WATCH, 'pipe');
          const exited = new Promise((r) => watch.once('exit', r));
          if (at === lines.length) {
            await until('its ssh and its child to run', () => !!running(sb.bin));
            watch.kill('SIGTERM');
          }
          // The TERM ended the shell there, or what it ran; then the tunnel closes its end.
          await exited;
          watch.stdin!.destroy();
          await settle(watch, sb, moment, others);
        }
      } finally { others.kill('SIGKILL'); }
    });

    it(`the service's end of its pipe closing before any one of its lines (the service killed as the tunnel spawns), or once its ssh runs, leaves no ssh, no child of its and no watcher running: ${sh.name}`, async () => {
      const sb = tunnelSandbox('hb-ssh-gone-');
      writeSshWithHelper(sb.bin);
      const others = bystander();
      try {
        for (let at = 0; at <= lines.length; at++) {
          rmSync(join(sb.bin, 'running'), { force: true });
          // The service's end of the pipe, in a process of its own that ends at that moment: by its handle, the watch waiting there.
          const service = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { env: scriptEnv(sb.home, sb.path), stdio: ['ignore', 'pipe', 'ignore'] });
          const serviceEnded = new Promise((r) => service.once('exit', r));
          const moment = at < lines.length ? `whose service ended before its line ${at + 1} (${JSON.stringify(lines[at])})` : 'whose service ended with its ssh and that one\'s child running';
          const watch = startWatch(sh, sb, at < lines.length ? withStep(at, AT_THE_TEST) : SSH_UNDER_WATCH, service.stdout!);
          try {
            if (at === lines.length) {
              await until('its ssh and its child to run', () => !!running(sb.bin));
              service.kill('SIGKILL');
            } else {
              const step = (watch.stdio as unknown as Duplex[])[5]!;
              // Once its watcher runs, the watch's group may end as the service does, before the answer is read.
              step.on('error', () => {});
              await new Promise((r) => step.once('data', r));
              service.kill('SIGKILL');
              // Its files are closed by its exit, its end of the watch's stdin with them.
              await serviceEnded;
              step.write('go\n');
            }
            await settle(watch, sb, moment, others);
          } finally {
            service.kill('SIGKILL');
            service.stdout?.destroy();
          }
        }
      } finally { others.kill('SIGKILL'); }
    });
  }
});
