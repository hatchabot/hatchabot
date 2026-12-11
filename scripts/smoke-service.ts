import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { SHUTDOWN_DEADLINE_MS } from '../src/util/appShutdown.js';

// Allow the service's drain to expire and its finalizers to finish before escalation.
export async function stopSmokeService(child: ChildProcess, graceMs = SHUTDOWN_DEADLINE_MS + 2000): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    try { await exited; }
    finally { clearTimeout(timer); }
  }
  if (child.exitCode !== 0) {
    throw new Error(`Smoke service stopped with ${child.signalCode ?? 'exit ' + child.exitCode}`);
  }
}
