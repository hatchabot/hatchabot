import { serviceEnvironment } from '../config/liveSettings.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { IMAGE_FACTS_FORMAT } from './provider.js';
import { descendants } from '../util/processTree.js';

/**
 * The docker processes of a derived image's build on this machine (HB-1629):
 * the commands beside the build (`step`: an inspect, a tag, an rmi), the
 * build itself with its output streamed, and the stop of all of them.
 * derivedImage.ts buildDerivedImage decides everything else (the build
 * context, the log, the time limit, a stop that waits out a naming, whether
 * the image is used) and words every outcome; the docker CLI runs here,
 * inside the provider boundary, with the arguments it had there.
 *
 * Not the provider's buildImage (dockerImages.ts), which a recipe's
 * build on any machine uses: this one streams docker's output to a log as it
 * comes, leads a process group of its own so a stop ends all it started, is
 * stopped by its caller's signal and time limit across its steps (an inspect
 * before, a tag and an rmi after), and gives back docker's exit and output
 * rather than throwing. The two build different contexts too: a derived
 * image's lines over its base, a recipe's Dockerfile.
 *
 * `ended`: the build has ended, and a step asked for then runs no docker.
 */
export function derivedBuildDocker(docker: string, ended: () => boolean) {
  let proc: ChildProcess | undefined;
  /** One docker command beside the build: its output read, never logged. `failed`: docker could not be run. */
  const step = (args: string[]) => new Promise<{ code: number | null; out: string; err: string; failed?: string }>((done) => {
    if (ended()) return done({ code: null, out: '', err: '' });
    let p: ChildProcess;
    try { p = spawn(docker, args, { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (err) { const m = err instanceof Error ? err.message : String(err); return done({ code: null, out: '', err: m, failed: m }); }
    proc = p;
    let said = '', whined = '';
    p.stdout?.on('data', (d: Buffer) => { said = (said + d.toString()).slice(-4000); });
    p.stderr?.on('data', (d: Buffer) => { whined = (whined + d.toString()).slice(-4000); });
    p.on('error', (e) => done({ code: null, out: said, err: whined || e.message, failed: e.message }));
    p.on('close', (code) => done({ code, out: said, err: whined }));
  });
  return {
    inspectImage: (ref: string) => step(['image', 'inspect', '--format', IMAGE_FACTS_FORMAT, ref]),
    tagImage: (id: string, to: string) => step(['tag', id, to]),
    removeImageTag: (ref: string) => step(['rmi', ref]),
    /**
     * Start `docker build -t <tag> --label k=v … <contextDir>`, its output
     * piped for the caller to read. Throws what spawn throws (a bad argument,
     * E2BIG, ENOMEM); one that could not start (EMFILE) has no output streams
     * and emits its error.
     */
    build: (tag: string, labels: Record<string, string>, contextDir: string): ChildProcess => {
      const built = spawn(docker, ['build', '-t', tag, ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), contextDir], { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      proc = built;
      return built;
    },
    /**
     * Stop the build and all it started: docker leads a process group of its
     * own, as the base build's script does (HB-0883). And every process below
     * it, as the table has them just before, first, while those above them
     * still stand: a step that starts a session of its own (setsid) is in no
     * group of docker's, and outlived the group's kill (HB-1506, as HB-1186
     * was for the base build).
     */
    stopAll: () => {
      const p = proc;
      // Only while it has not been reaped: its number is its own until then.
      const below = p?.pid && p.exitCode === null && p.signalCode === null ? descendants(p.pid) : [];
      for (const pid of below) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
      try { if (p?.pid) process.kill(-p.pid, 'SIGKILL'); else p?.kill('SIGKILL'); } catch { p?.kill('SIGKILL'); }
    },
  };
}

/** Remove one image name (`docker rmi`). A name already gone is removed; else docker's last words, or its exit. */
export function removeImageName(docker: string, ref: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn(docker, ['rmi', ref], { env: serviceEnvironment() });
    let tail = '';
    proc.stderr.on('data', (d) => (tail += d.toString()));
    proc.on('close', (code) => {
      if (code === 0 || /No such image|reference does not exist/i.test(tail)) resolve({ ok: true });
      else resolve({ ok: false, error: tail.trim().slice(-400) || `docker rmi exited ${code}` });
    });
    proc.on('error', (err) => resolve({ ok: false, error: err.message }));
  });
}
