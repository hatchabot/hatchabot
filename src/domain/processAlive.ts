import { uptime } from 'node:os';

/**
 * Whether a process with this id is running on this machine. Signal 0 tests
 * without sending anything; EPERM means it runs as another user, so it is
 * alive. One copy, used by the one-shot sweep, the backup lock, the
 * embedder's part files and the mark of an Off of public access nothing
 * could keep: copies of their own could drift apart.
 */
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Whether the process that last wrote a file at `writtenMs` (its mtime) is
 * still running. Never when the file was written before this machine
 * started: process ids start again at each boot, so its id is any process's
 * since, another user's included (schemaCopy.ts `writerRunning` reads a
 * copy's writer the same way). Else, or when the time it was written is not
 * known, as `processAlive` says.
 */
export function writerAlive(pid: number, writtenMs?: number): boolean {
  return (writtenMs === undefined || writtenMs >= Date.now() - uptime() * 1000) && processAlive(pid);
}
