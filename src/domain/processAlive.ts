import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';

/**
 * Whether a process with this id is running on this machine. Signal 0 tests
 * without sending anything; EPERM means it runs as another user, so it is
 * alive. One copy, used by the one-shot sweep, the backup lock, the
 * embedder's part files and the mark of an Off of public access nothing
 * could keep: copies of their own could drift apart.
 */
export function processAlive(pid: number, keepIfUnknown = false): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM' || (keepIfUnknown && code !== 'ESRCH');
  }
}

/** Stable for the machine's boot, including adjustments to the wall clock. */
function readBootId(): string {
  try {
    const id = process.platform === 'darwin'
      ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] })
      : readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
    if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id.trim())) return id.trim().toLowerCase();
  } catch { /* The platform has no readable boot id. */ }
  return 'unknown';
}

let bootId: string | undefined;
export const machineBootId = (): string => bootId ??= readBootId();

/** A boot-stamped writer survives clock steps. Older files have only their mtime. */
export function writerAlive(pid: number, writtenMs?: number, writerBootId?: string, keepIfUnknown = false): boolean {
  if (writerBootId !== undefined) {
    const boot = machineBootId();
    if (boot !== 'unknown' && writerBootId !== 'unknown' && writerBootId !== boot) return false;
    return processAlive(pid);
  }
  return (writtenMs === undefined || writtenMs >= Date.now() - uptime() * 1000) && processAlive(pid, keepIfUnknown);
}
