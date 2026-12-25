import { onTestFinished, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDockerProvider, tunnelFolderBase } from '../../src/providers/localDockerProvider.js';
import { exited } from './heldStep.js';
import { fixtureBin, fixtureToolPath, shellWord, systemTool } from './scriptEnv.js';

/**
 * A folder of the fixture's own for the tunnels' socket folders (its TMPDIR),
 * short enough that the provider makes them there (`tunnelFolderBase`) for
 * any uid and a pid of up to 7 digits (a service the test starts has its own):
 * in the tests' temp folder, or, when that is too long, in /tmp. Never /tmp
 * itself, where the provider would fall back to, and where this user's real
 * tunnels are (`hatchabot-tunnels-<uid>`, which an opening sweeps) (HB-1979
 * review).
 */
function socketRoot(prefix: string): string {
  const tail = join(`hatchabot-tunnels-${process.getuid?.() ?? 'user'}`, 'hb-tunnel-4194304-XXXXXX', 'gw');
  for (const base of [tmpdir(), '/tmp']) {
    if (Buffer.byteLength(join(base, `${prefix}XXXXXX`, tail)) > 100) continue;
    const dir = mkdtempSync(join(base, prefix));
    if (tunnelFolderBase(dir) === dir) return dir;
    rmSync(dir, { recursive: true, force: true });
  }
  throw new Error(`No folder short enough for a tunnel's socket under ${tmpdir()} or /tmp`);
}

/** What a node the shims start runs first (NODE_OPTIONS): it ends itself when its sandbox lets go (`tunnelSandbox`). */
const LEASH_WATCH = [
  "'use strict';",
  '// fd 9 is the read end of the sandbox\'s leash, a pipe only the test holds open',
  '// for writing (test/helpers/sshTunnelShims.ts). Its end, the test done or its',
  '// worker gone, ends this process: nothing is signalled.',
  'let leash;',
  "try { leash = new (require('node:net').Socket)({ fd: 9, readable: true, writable: false }); }",
  "catch { process.stderr.write('ssh shim: no leash on fd 9\\n'); process.exit(255); }",
  'const go = () => process.exit(255);',
  "leash.on('end', go).on('close', go).on('error', go);",
  'leash.resume();',
  'leash.unref();',
  '',
].join('\n');

/** A leash of a sandbox's: the shims that took it end when it is cut. */
export type Leash = { cut(): void };

/**
 * One runner-console test's sandbox (HB-0525 review): a temp folder with its
 * own HOME, a TMPDIR of its own (`tmp`, where the tunnels' socket folders are
 * made: `socketRoot`), and a PATH of only its shims (`bin`) and the few system
 * tools they use, so no real ssh is ever found. The provider spawns with the
 * service's environment, which is this process's: stubbed until `done`.
 *
 * Its shims are on its leash (HB-2003): a pipe (`bin/leash`, a fifo) whose
 * only writer is this process. Each ssh shim opens it for reading before
 * its body runs, and every node it starts reads it (`LEASH_WATCH`) and ends
 * itself at its end: when the sandbox is done, a leash is cut, or this worker
 * ends however it ends. Nothing is signalled by the sandbox, by pid or by
 * group: a pid in the shims' log may be another process's by then.
 *
 * Its providers (`runner`, `track`) are disposed when it is done, and every
 * opening they began is waited for, before the environment is put back: one
 * that went on after would read the real temp folder, or run the machine's
 * ssh (review of HB-2003). `done` is registered with Vitest as the sandbox
 * is made (onTestFinished, so it runs after whatever the test registers
 * later), and runs once however often it is called.
 */
export function tunnelSandbox(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = [root];
  const bin = fixtureBin(root, cleanup);
  const path = fixtureToolPath(bin, ['bash', 'dirname', 'sleep']);
  const home = join(root, 'home');
  mkdirSync(home);
  const tmp = socketRoot(prefix);
  cleanup.push(tmp);
  vi.stubEnv('PATH', path);
  vi.stubEnv('HOME', home);
  vi.stubEnv('TMPDIR', tmp);
  writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'leash.cjs'), LEASH_WATCH);
  const held = new Set<number>();
  const fifo = join(bin, 'leash');
  /**
   * A new leash, for the shims that start from now on: the one before holds
   * the shims that took it until it is cut, or the sandbox is done.
   */
  const leash = (): Leash => {
    rmSync(fifo, { force: true });
    execFileSync(systemTool('mkfifo'), ['-m', '600', fifo]);
    // Read and write: opening never waits for a reader, and this end is the pipe's only writer.
    const fd = openSync(fifo, 'r+');
    held.add(fd);
    return {
      cut: () => {
        if (!held.delete(fd)) return;
        closeSync(fd);
      },
    };
  };
  leash();
  const providers: LocalDockerProvider[] = [];
  const openings: Array<Promise<unknown>> = [];
  /** A provider the sandbox lets go of when it is done, and whose openings it waits for. */
  const track = (provider: LocalDockerProvider): LocalDockerProvider => {
    providers.push(provider);
    const open = provider.gatewayEndpoint.bind(provider);
    provider.gatewayEndpoint = (...a: Parameters<LocalDockerProvider['gatewayEndpoint']>) => {
      const opening = open(...a);
      openings.push(opening);
      return opening;
    };
    return provider;
  };
  /** A provider for a runner over ssh, with this sandbox's docker and a reach probe that says yes. */
  const runner = (options: Partial<ConstructorParameters<typeof LocalDockerProvider>[0]> = {}) =>
    track(new LocalDockerProvider({ volumeEvent: () => {}, host: 'ssh://runner@fixture-host', docker: join(bin, 'docker'), reachProbe: async () => true, ...options }));
  /** Each ssh shim that ran: its pid (logged first thing), and the remote port of its forward. */
  const opened = () => (existsSync(join(bin, 'log')) ? readFileSync(join(bin, 'log'), 'utf8').trim().split('\n').filter(Boolean) : [])
    .map((l) => {
      // The pid, then all the rest: a forward's socket path may hold a space (a TMPDIR with one).
      const at = l.indexOf(' ');
      const spec = at < 0 ? '' : l.slice(at + 1);
      return { pid: Number(at < 0 ? l : l.slice(0, at)), spec, remote: Number(spec.split(':').pop()) };
    });
  let finished: Promise<void> | undefined;
  /**
   * Lets go: its providers disposed and every opening they began settled, its
   * leashes cut (each shim still running ends itself, with what it started),
   * and only then the environment put back and its folders removed. Once.
   */
  const done = () => finished ??= (async () => {
    for (const provider of providers) provider.dispose();
    // Disposed, each opening ends without an ssh; one that started an ssh had it ended by the provider.
    await Promise.allSettled(openings);
    rmSync(fifo, { force: true });
    for (const fd of [...held]) { held.delete(fd); closeSync(fd); }
    vi.unstubAllEnvs();
    for (const c of cleanup) rmSync(c, { recursive: true, force: true });
  })();
  onTestFinished(() => done());
  return { root, tmp, bin, home, path, docker: join(bin, 'docker'), opened, pids: () => opened().map((o) => o.pid), leash, track, runner, done };
}

/**
 * An ssh shim, no real ssh and no network. Asked whether it takes
 * `-o ForkAfterAuthentication=no` (`-V` after it, `sshKnowsNoFork`), it says
 * yes as OpenSSH 8.7 and later do, or with `old`, no as an older one does.
 * Otherwise it logs its pid and the forward (`-L <local>:127.0.0.1:<remote>`),
 * and all it was given (`argv`), then does what `body` says with the
 * forward's local end (`$local`) and remote port (`$remote`); `$NODE` is
 * this Node.
 *
 * Before the body it takes its sandbox's leash (`tunnelSandbox`) as fd 9,
 * which what it starts inherits, and every node it starts watches it
 * (NODE_OPTIONS, `LEASH_WATCH`): when the sandbox lets go, each of those ends
 * itself. Opened for reading and writing first, then for reading alone, so the
 * opening never waits on a leash already cut; a shim whose sandbox is done
 * finds none and ends. A body that runs on in bash, not in `$NODE`, ends of
 * itself.
 */
export function writeSshShim(bin: string, body: string, { old = false }: { old?: boolean } = {}): void {
  writeFileSync(join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    'case " $* " in *" -V "*)',
    old ? '  case " $* " in *ForkAfterAuthentication*) echo "command-line line 0: Bad configuration option: forkafterauthentication" >&2; exit 255;; esac' : '',
    '  echo "OpenSSH_fixture" >&2; exit 0;;',
    'esac',
    'echo "$*" >> "$(dirname "$0")/argv"',
    'spec=""',
    'for a in "$@"; do case "$a" in *:127.0.0.1:*) spec="$a";; esac; done',
    'echo "$$ $spec" >> "$(dirname "$0")/log"',
    'leash="$(dirname "$0")/leash"',
    '[ -p "$leash" ] && exec 8<>"$leash" 9<"$leash" 8>&- || { echo "ssh shim: its sandbox has let go" >&2; exit 255; }',
    `export NODE_OPTIONS=${shellWord(`--require ${JSON.stringify(join(bin, 'leash.cjs'))}`)}"\${NODE_OPTIONS:+ $NODE_OPTIONS}"`,
    'local="${spec%%:127.0.0.1:*}" remote="${spec##*:}"',
    `NODE=${JSON.stringify(process.execPath)}`,
    body,
    '',
  ].join('\n'), { mode: 0o755 });
}

/** A forward as ssh makes one: it listens on the socket it was given, and each connection is told "FORWARD <remote port>". */
export const FORWARDS = [
  'case "$local" in',
  `  /*) exec "$NODE" -e 'require("node:net").createServer((s) => { s.on("error", () => {}); s.end("FORWARD " + process.argv[2]); }).listen(process.argv[1])' "$local" "$remote" ;;`,
  'esac',
  'exit 255',
].join('\n');

/**
 * Whether process `pid` still runs: a zombie, whose files are closed, counts
 * as ended (`exited`, read from /proc where there is one). Nothing is
 * signalled, so a pid given to another process since is never harmed.
 */
export const alive = (pid: number) => !exited(pid);

/** What the listener at `at` (a port on this machine's loopback, or a socket's path) says first, or why nothing did. */
export const firstWords = (at: number | string) => new Promise<string>((resolve) => {
  const s = typeof at === 'number' ? connect({ host: '127.0.0.1', port: at }) : connect({ path: at });
  let said = '';
  s.setTimeout(3000, () => { s.destroy(); resolve(said || 'no answer'); });
  s.on('data', (d) => { said += String(d); });
  s.once('end', () => resolve(said));
  s.once('error', (err: NodeJS.ErrnoException) => resolve(`refused (${err.code})`));
});
