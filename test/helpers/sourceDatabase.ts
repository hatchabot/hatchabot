import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { holdInstanceLock } from '../../src/store/instanceLock.js';
import { Store } from '../../src/store/store.js';

/** Independent connections to one temporary AI-source database, including after a restart. */
export function sourceDatabase(options?: { sharedServingLock: true }) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-sources-'));
  const path = join(dir, 'sources.sqlite');
  const instanceLock = options?.sharedServingLock ? holdInstanceLock(path, 0) : undefined;
  const connections: Database.Database[] = [];
  onTestFinished(() => {
    for (const db of connections) if (db.open) db.close();
    instanceLock?.release();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const db = new Database(path, { timeout: 0 });
    connections.push(db);
    return new Store(db, undefined, { instanceLock });
  }
  return { store: open(), open };
}
