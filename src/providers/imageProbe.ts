import { serviceEnvironment } from '../config/liveSettings.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/**
 * The docker calls of finding out what an image can do (HB-1629): the id
 * its tag names now, and one throwaway container that runs a script.
 * runtimeCaps.ts probeImageCapabilities owns the rest (the script, the
 * sandbox it runs in, the cache by image id and what it makes of the
 * output); docker runs here, inside the provider boundary, with the
 * arguments and time limits it had there.
 */

/** The id `image` names now (`docker image inspect`), or '' when docker cannot say. */
export function imageIdNow(docker: string, image: string): Promise<string> {
  return execFileP(docker, ['image', 'inspect', '--format', '{{.Id}}', image], { env: serviceEnvironment(), timeout: 15_000, killSignal: 'SIGKILL' })
    .then((r) => r.stdout.trim(), () => '');
}

/**
 * `bash -c <script>` in a throwaway container of `image` named `name`,
 * started with `runArgs` (its sandbox); what it printed. One that fails or
 * outlasts `timeoutMs` is removed (`docker rm -f <name>`) before its error is
 * thrown: killing the docker client leaves the container running on the
 * daemon, and `--rm` only acts once it exits.
 */
export async function runThrowaway(docker: string, image: string, name: string, runArgs: readonly string[], script: string, timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await execFileP(docker, ['run', '--rm', '--name', name, ...runArgs, '--entrypoint', 'bash', image, '-c', script], { env: serviceEnvironment(), timeout: timeoutMs, killSignal: 'SIGKILL' });
    return stdout;
  } catch (err) {
    await execFileP(docker, ['rm', '-f', name], { env: serviceEnvironment(), timeout: 15_000, killSignal: 'SIGKILL' }).catch(() => {});
    throw err;
  }
}
