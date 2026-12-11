import { serviceEnvironment } from '../config/liveSettings.js';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import type { AppShutdown } from '../util/appShutdown.js';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./checkpoint.mjs', import.meta.url));

async function checkpointFile(path: string, lockWaitMs: number, signal: AbortSignal): Promise<void> {
  try {
    await run(process.execPath, [helper, path, String(lockWaitMs)], { env: serviceEnvironment(), signal, killSignal: 'SIGKILL' });
  } catch (err) { if (!signal.aborted) throw err; }
}

export function registerDatabaseShutdown(owner: AppShutdown, db: Database.Database, checkpoint = checkpointFile): void {
  const timeout = Number(db.pragma('busy_timeout', { simple: true }));
  let reader: Database.Database | undefined;
  owner.onStop('database drain', () => {
    db.pragma('busy_timeout = 0');
    if (db.memory) return;
    // An admitted commit can cross the normal WAL threshold during the drain.
    // Leave checkpoint I/O to the child that the deadline can interrupt.
    db.pragma('wal_autocheckpoint = 0');
    // SQLite checkpoints implicitly when its last writable connection closes.
    // Keep a read-only connection attached (without a read transaction) so
    // the writer can close even when the optional checkpoint ran out of time.
    reader = new Database(db.name, { readonly: true, timeout: 0 });
    reader.pragma('schema_version');
  });
  owner.last('checkpoint', (signal) => {
    const remaining = owner.remainingMs();
    if (db.memory || !remaining || signal.aborted) return;
    return checkpoint(db.name, Math.min(timeout, remaining), signal);
  });
  owner.last('database', () => {
    try { db.close(); } finally { reader?.close(); }
  });
}
