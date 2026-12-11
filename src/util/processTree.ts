import { serviceEnvironment } from '../config/liveSettings.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { remainingCleanupMs } from './appShutdown.js';

/**
 * Every process below `root` now, by the process table (`ps`): its children,
 * theirs, and so on. Empty when the table cannot be read. A process that has
 * left the tree (a daemon whose parent has gone) is not in it. The base
 * build's stop and a derived build's read it (HB-1186, HB-1506).
 */
export function descendants(root: number): number[] {
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => existsSync(p));
  const timeout = Math.min(5000, remainingCleanupMs());
  if (!ps || timeout <= 0) return [];
  let table: string;
  try { table = execFileSync(ps, ['-A', '-o', 'pid=,ppid='], { env: serviceEnvironment(), encoding: 'utf8', timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return []; }
  const children = new Map<number, number[]>();
  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !Number.isInteger(ppid)) continue;
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid]);
  }
  const found: number[] = [];
  for (let todo = [root]; todo.length;) {
    for (const pid of children.get(todo.pop()!) ?? []) {
      if (pid === process.pid || found.includes(pid)) continue;
      found.push(pid);
      todo.push(pid);
    }
  }
  return found;
}
