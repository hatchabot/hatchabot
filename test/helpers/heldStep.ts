import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellWord } from './scriptEnv.js';
import { until } from './until.js';

/**
 * A step of a backup or drill script that outlives the script's time limit,
 * as one under a plain GNU `timeout` does: timeout makes a process group of
 * its own, which the limit's TERM and KILL (sent to the script's group) never
 * reach, and the step holds the script's output open after the script is
 * gone. It holds until the test lets it go (`release`), or 30 s at most, so
 * none outlives a failed test.
 *
 * `line` is the shell line to put in the script; `ended()` waits until the
 * step and its timeout have exited. Their ends of the output are closed at
 * their exit, so the end of the output is waiting for the app by then, and
 * the app reads it, and runs the 'close' that follows, within a few turns of
 * its event loop (loopTurns). The tests that used a real `timeout 2 sleep 2`
 * slept 2.3 s and assumed all that had happened; on a loaded machine it might
 * not have, and the test passed without the late close it was there to see
 * (HB-1631).
 */
export function heldStep(dir: string, timeout: string) {
  const outer = join(dir, 'step-timeout.pid'), inner = join(dir, 'step.pid'), go = join(dir, 'step-go');
  // Each path is one single-quoted word, and the inner shell gets its two as arguments: a folder named with a space, `$HOME`,
  // `$(…)` or `$$` is that name in the line and never run (HB-1771).
  const line = `${shellWord(timeout)} 30 bash -c 'echo $$ > "$1"; n=0; until [ -e "$2" ] || [ "$n" -ge 600 ]; do sleep 0.05; n=$((n + 1)); done' _ ${shellWord(inner)} ${shellWord(go)} & echo $! > ${shellWord(outer)}; wait $!`;
  const pidIn = (f: string) => (existsSync(f) ? Number(readFileSync(f, 'utf8').trim()) || 0 : 0);
  return {
    line,
    /** Waits until the step has begun (both its pids written). */
    begun: () => until('the held step to begin', () => pidIn(outer) > 0 && pidIn(inner) > 0),
    release: () => writeFileSync(go, ''),
    ended: () => until('the held step and its timeout to exit', () => exited(pidIn(outer)) && exited(pidIn(inner))),
  };
}

/**
 * Whether process `pid` has exited: gone, or a zombie not reaped yet (its
 * files, the output it held among them, are closed at its exit). By /proc
 * where there is one; elsewhere by a signal 0, which a zombie still takes.
 */
export function exited(pid: number): boolean {
  if (existsSync('/proc/self/stat')) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // "pid (comm) S ...": the state follows the last ')', as comm may hold one.
      return /^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2));
    } catch { return true; }
  }
  try { process.kill(pid, 0); return false; } catch { return true; }
}

/**
 * `n` turns of the event loop, each through its poll for I/O: what the app
 * needs to read an end of output already waiting for it, and to run the
 * 'close' handlers that follow (its stream's end, the handle's close, the
 * child's close: two or three turns). Turns, not milliseconds: a loaded
 * machine makes each turn slower, never more of them needed.
 */
export async function loopTurns(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}
