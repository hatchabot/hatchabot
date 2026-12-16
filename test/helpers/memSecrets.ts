import type Database from 'better-sqlite3';
import { SecretNotFoundError, type SecretStore } from '../../src/secrets/secretStore.js';

/** One call on the secret store, as a test's hook sees it. */
export type SecretCall = { op: 'put' | 'get' | 'delete'; ref: string; value?: string };

export interface MemSecretsOptions {
  /** What is stored before the test starts. Kept, not copied: the test may read and change it as the store does. */
  map?: Map<string, string>;
  /**
   * Runs as each call begins, a get that will be refused too: a store that counts, waits or fails does it
   * here (throw to fail the call, return a promise to hold it).
   */
  before?: (call: SecretCall) => void | Promise<void>;
  /**
   * Runs once a call has taken effect (a put stored, a get answered, a delete done), before it answers.
   * It only observes. It returns nothing: an async one does not type-check, as its promise would be
   * dropped. A refused get never reaches it, so count every call, misses too, in `before`. To fail or
   * hold a call use `before`: an `after` that throws has the call undone, so the store has written
   * nothing (as a real store either writes or fails), and the call fails saying so.
   */
  after?: (call: SecretCall) => undefined;
}

/**
 * The secret store in memory, the test world's (test/helpers/testWorld.ts):
 * a ref with nothing stored under it is refused with SecretNotFoundError, as
 * the real stores refuse it, since the code branches on that error. A test
 * that needs a store that counts, holds or fails gives it `before` or
 * `after` (both may be set or changed later), never a store of its own.
 */
export class MemSecrets implements SecretStore {
  putWithRow(_db: Database.Database, ref: string, value: string, save: () => void) {
    const snapshot = new Map(this.map);
    try {
      if (this.before?.({ op: 'put', ref, value })) throw new Error('A row transaction cannot wait for an asynchronous hook.');
      this.map.set(ref, value);
      this.after?.({ op: 'put', ref, value });
      save();
    } catch (error) {
      this.map.clear();
      for (const [key, previous] of snapshot) this.map.set(key, previous);
      throw error;
    }
  }
  deleteOn(_db: Database.Database, ref: string) {
    this.before?.({ op: 'delete', ref });
    this.map.delete(ref);
    this.after?.({ op: 'delete', ref });
  }
  readonly map: Map<string, string>;
  before?: MemSecretsOptions['before'];
  after?: MemSecretsOptions['after'];
  constructor(options: MemSecretsOptions = {}) {
    this.map = options.map ?? new Map<string, string>();
    this.before = options.before;
    this.after = options.after;
  }
  async put(ref: string, value: string) {
    const held = this.before?.({ op: 'put', ref, value });
    if (held) await held;
    const undo = this.undoFor(ref);
    this.map.set(ref, value);
    this.observed({ op: 'put', ref, value }, undo);
  }
  async get(ref: string) {
    const held = this.before?.({ op: 'get', ref });
    if (held) await held;
    const value = this.map.get(ref);
    if (value === undefined) throw new SecretNotFoundError(ref);
    this.observed({ op: 'get', ref, value }, () => {});
    return value;
  }
  async deleteIfValue(ref: string, expected: string) {
    if (this.map.get(ref) === expected) this.map.delete(ref);
  }
  async delete(ref: string) {
    const held = this.before?.({ op: 'delete', ref });
    if (held) await held;
    const undo = this.undoFor(ref);
    this.map.delete(ref);
    this.observed({ op: 'delete', ref }, undo);
  }
  /** Puts back what `ref` held, or nothing. */
  private undoFor(ref: string) {
    const had = this.map.has(ref), was = this.map.get(ref);
    return () => { if (had) this.map.set(ref, was!); else this.map.delete(ref); };
  }
  private observed(call: SecretCall, undo: () => void) {
    try {
      this.after?.(call);
    } catch (error) {
      undo();
      throw new Error(`MemSecrets: an \`after\` hook threw on ${call.op} ${call.ref}, so the call is undone. \`after\` only observes: to fail or hold a call, use \`before\`.`, { cause: error });
    }
  }
}
