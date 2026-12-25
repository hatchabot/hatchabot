import { redactConsoleIdentities } from '../domain/consoleIdentityShape.js';
import { currentShutdown } from '../util/appShutdown.js';
import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { serviceEnvironment } from '../config/liveSettings.js';
import { CommandNotStartedError, ProviderError, type ExecResult } from './provider.js';
import { dockerConnArgs } from './runnerEndpoint.js';

const execFileP = promisify(execFile);
/** Bound for volume import/export and seeding (large tarballs, slow runners). */
export const IO_TIMEOUT_MS = Number(process.env.HATCHABOT_DOCKER_IO_TIMEOUT_MS ?? 15 * 60_000);
export const UNREACHABLE_WORDS = "the machine isn't answering (asleep or offline)";
/** Docker's words for a container that is not there, from `rm -f` or `container inspect`. */
export const NO_SUCH_CONTAINER = /no such (container|object)/i;

/** One provider's Docker CLI connection, shared by its capabilities. */
export class DockerClient {
  readonly connection: readonly string[];

  constructor(
    private readonly docker: string,
    host: string | undefined,
    private readonly platform: NodeJS.Platform,
    private readonly reachable: () => Promise<boolean>,
  ) {
    this.connection = host ? dockerConnArgs(host) : [];
  }

  /** Full argv for a docker call: connection args first, then the command. */
  argv(args: string[]): string[] {
    return [...this.connection, ...args];
  }

  async must(args: string[], userMessage: string): Promise<ExecResult> {
    const res = await this.run(args);
    if (res.code !== 0) {
      throw new ProviderError(
        `docker ${args[0]} failed: ${redactConsoleIdentities(res.stderr).slice(-2000)}`,
        userMessage,
      );
    }
    return res;
  }

  /**
   * `childEnv`: the Docker client's full environment. Omit to inherit the pinned service environment.
   * `merged`: the client's stderr is its stdout, one pipe, so what it writes to
   * the two comes back in the order it wrote it (logs, HB-1107); a client that
   * could not be run is told by its shell's 126 or 127.
   */
  async run(args: string[], timeoutMs?: number, childEnv?: NodeJS.ProcessEnv, o: { merged?: boolean; input?: string } = {}): Promise<ExecResult> {
    if (!(await this.reachable())) return { code: 1, stdout: '', stderr: `cannot connect: ${UNREACHABLE_WORDS}`, timedOut: true, unreachable: true };
    // A caller may have supplied its child environment before the reachability wait.
    currentShutdown()?.deadlineSignal.throwIfAborted();
    const [file, argv] = o.merged ? ['sh', ['-c', 'exec "$0" "$@" 2>&1', this.docker, ...this.argv(args)]] : [this.docker, this.argv(args)];
    let child: ChildProcess | undefined;
    try {
      const result = execFileP(file, argv, {
        env: childEnv ?? serviceEnvironment(),
        maxBuffer: 8 * 1024 * 1024,
        // A hung daemon must fail this call, not freeze the control plane.
        timeout: timeoutMs ?? Number(process.env.HATCHABOT_DOCKER_TIMEOUT_MS ?? 60_000),
        killSignal: 'SIGKILL',
      });
      child = result.child;
      if (o.input !== undefined) {
        // A Docker process that exits early can close stdin before the write completes.
        result.child.stdin?.on('error', () => {});
        result.child.stdin?.end(o.input);
      }
      const { stdout, stderr } = await result;
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      let stdout = String(err?.stdout ?? '');
      // A bounded or interrupted log read can end inside an identity. Discard
      // that unfinished line before any caller can shorten or display it.
      if (o.merged) {
        stdout = stdout.slice(0, stdout.lastIndexOf('\n') + 1);
        if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && args[0] !== 'exec') return { code: 1, stdout, stderr: '' };
      }
      // An exec's partial output could end inside a credential: none of it is kept.
      if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return { code: 1, incomplete: true, stdout: '', stderr: 'Docker output exceeded its capture limit.' };
      }
      // execFile's timeout kill surfaces as killed+signal with empty streams —
      // indistinguishable from "exited 1, said nothing" unless flagged here.
      if (err?.killed && err?.signal) {
        return {
          code: 1,
          timedOut: true, incomplete: true,
          stdout: args[0] === 'exec' ? '' : stdout,
          stderr: `docker ${args[0]} timed out`,
        };
      }
      // A missing pid covers all pre-spawn failures, including a host process limit.
      if (child?.pid === undefined) throw this.notStarted(err);
      // The client ran but the far side could not run docker: say what it said, masked.
      if (o.merged && (err?.code === 126 || err?.code === 127)) {
        throw new CommandNotStartedError(`docker unavailable: ${redactConsoleIdentities(stdout).trim().slice(0, 300)}`, clientUnrunWords(this.docker, err.code, this.platform));
      }
      if (args[0] === 'exec' && (err?.code === 255 || err?.signal)) {
        return { code: typeof err.code === 'number' ? err.code : 1, incomplete: true, signalled: !!err.signal, stdout: '', stderr: 'Docker output was incomplete.' };
      }
      if (typeof err?.code === 'number' || err?.stdout !== undefined) {
        return {
          code: typeof err.code === 'number' ? err.code : 1,
          stdout,
          stderr: String(err.stderr ?? err.message ?? ''),
          ...(err?.signal ? { signalled: true, incomplete: true } : {}),
        };
      }
      throw new ProviderError(
        `docker unavailable: ${String(err)}`,
        'Docker is not available on this host.',
      );
    }
  }

  notStarted(err: unknown): CommandNotStartedError {
    const code = (err as NodeJS.ErrnoException)?.code;
    return new CommandNotStartedError(`docker unavailable: ${code ?? 'client could not start'}`, clientUnrunWords(this.docker, code, this.platform));
  }
}

/**
 * What a person is told when this process could not run the docker client at
 * all (ENOENT: not on the service's PATH, as under launchd or a hand-made
 * unit; EACCES: not executable for its user): nothing reaches Docker then,
 * whatever Docker is doing, so "Docker did not answer" sent them to start a
 * Docker that was running (HB-1721). The service's PATH is written by
 * scripts/install-service.sh on Linux (its systemd unit) and by
 * scripts/setup-host.sh on a Mac (its launchd job, which it loads again):
 * `platform` is this machine's, where the client runs (review 1 #4).
 */
export function clientUnrunWords(docker: string, code: unknown, platform: NodeJS.Platform = process.platform): string {
  if (code === 'EAGAIN') return 'The service could not start Docker because the host has too many processes. Try again when resources are available.';
  if (code !== 'ENOENT' && code !== 'EACCES' && code !== 126 && code !== 127) {
    return `The service could not start the docker command ("${docker}"). Check the service log and retry.`;
  }
  const why = code === 'EACCES' || code === 126 ? 'is not allowed to run' : 'cannot find';
  const way = platform === 'darwin'
    ? 'Run scripts/setup-host.sh again, in a Terminal where docker works, which writes the launchd job\'s PATH and starts Hatchabot again.'
    : 'Run scripts/install-service.sh again, which writes the service\'s PATH, then restart Hatchabot.';
  return `Hatchabot's service ${why} the docker command ("${docker}"), so it cannot reach Docker at all. ${way}`;
}
