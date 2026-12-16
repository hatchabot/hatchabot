import type Database from 'better-sqlite3';
import { currentShutdown } from './appShutdown.js';

const installed = Symbol('service SQL fence');
type Connection = Database.Database & { [installed]?: boolean };

function checkDeadline(): void {
  currentShutdown()?.deadlineSignal.throwIfAborted();
}

// A proxy can implement get by forwarding to target[method]. Defining a
// wrapper through it replaces the target property, so capture the method
// from its descriptor before replacing it, including host overrides.
function methodToWrap(target: object, method: string) {
  for (let owner: object | null = target; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, method);
    if (descriptor) return descriptor.get ? descriptor.get.call(target) : descriptor.value;
  }
  throw new TypeError(`Missing SQLite method ${method}`);
}

/** Preserve the native receiver and return value, including SQLite's fluent statement API. */
function guardCall(target: object, method: string): void {
  const call = methodToWrap(target, method);
  Object.defineProperty(target, method, { configurable: true, writable: true, value(this: object, ...args: unknown[]) {
    checkDeadline();
    return Reflect.apply(call, this, args);
  } });
}

/** Install once when opening the Store, before services can cache a statement.
 * Check at execution as well as preparation. A stopped mount may retain the same
 * native handle as a live sibling, including when an iterator prevented close. */
export function fenceServingWrites(db: Connection): void {
  if (db[installed]) return;
  const prepare: Database.Database['prepare'] = methodToWrap(db, 'prepare').bind(db);
  db.prepare = ((sql: string) => {
    checkDeadline();
    const statement = prepare(sql);
    if (!statement.readonly) {
      for (const method of ['run', 'get', 'all']) guardCall(statement, method);
      const iterate = statement.iterate.bind(statement);
      Object.defineProperty(statement, 'iterate', { value(...args: unknown[]) {
        checkDeadline();
        const rows = iterate(...args);
        guardCall(rows, 'next');
        return rows;
      } });
    }
    return statement;
  }) as Database.Database['prepare'];
  for (const method of ['exec', 'pragma', 'backup']) guardCall(db, method);
  db[installed] = true;
}
