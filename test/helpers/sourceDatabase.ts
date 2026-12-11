import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { Store } from '../../src/store/store.js';

/** Independent connections to one temporary AI-source database, including after a restart. */
export function sourceDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-sources-'));
  const connections: Database.Database[] = [];
  onTestFinished(() => {
    for (const db of connections) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const db = new Database(join(dir, 'sources.sqlite'), { timeout: 0 });
    connections.push(db);
    return new Store(db);
  }
  return { store: open(), open };
}
