import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
 * Whether every process of process group `pgid` has exited, as `exited` asks
 * of one: none left in it, or only zombies not reaped yet. A signal 0 to the
 * group still reaches a zombie, so on a runner whose init reaps slowly a wait
 * for the group's end by it waited on processes long gone (HB-2020). By /proc
 * where there is one (each process's group is its stat's fifth field);
 * elsewhere only a signal 0 that finds no process says so.
 *
 * Only ESRCH says the group is empty: EPERM says a process of another user's
 * is in it. A look is trusted only when its members are the zombies the look
 * before it saw (one alive when the list was read, that forked and is a
 * zombie by its stat, left its child out of the look, and was no zombie in
 * the look before), and when every process it could not read was read by
 * the look before (one new since, gone before its stat was read, may have
 * forked first). Otherwise it looks again, and in doubt says "not yet", for
 * the caller's `until` to ask again.
 */
export function groupExited(pgid: number): boolean {
  try { process.kill(-pgid, 0); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }
  if (!existsSync('/proc/self/stat')) return false;
  // Each process a look read: whether it is one of the group's (a zombie, or the look ended).
  let before: Map<string, boolean> | undefined;
  const zombies = (look: Map<string, boolean>) => [...look].filter(([, member]) => member).map(([pid]) => pid).join(' ');
  for (let look = 0; look < 5; look++) {
    const read = new Map<string, boolean>();
    let whole = true;
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { if (!before?.has(name)) whole = false; continue; }
      // "pid (comm) S ppid pgrp ...": the fields follow the last ')', as comm may hold one.
      const [state = '', , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const member = Number(pgrp) === pgid;
      if (member && !/^[ZX]/.test(state)) return false;
      read.set(name, member);
    }
    if (whole && before && zombies(read) === zombies(before)) return true;
    before = read;
  }
  return false;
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
