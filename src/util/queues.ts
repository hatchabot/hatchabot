/**
 * `fn` over every item, six at a time, results in order: a docker exec per
 * running agent, all at once, measurably slows the box (the pairing sweep
 * learned this at 26 agents; HB-0058).
 */
export async function sixAtATime<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += 6) out.push(...(await Promise.all(items.slice(i, i + 6).map(fn))));
  return out;
}

/**
 * `fn` for each item once `ready(item)` has settled (failed or not), at most
 * six at a time among those that are ready: one whose wait is long (its
 * agent's own operation still being settled after a restart, HB-0839) holds
 * up none of the others, as a batch of six would. Results in order.
 */
export async function sixAtATimeWhenReady<T, R>(items: T[], ready: (item: T) => Promise<unknown>, fn: (item: T) => Promise<R>): Promise<R[]> {
  const slots = semaphore(6);
  return Promise.all(items.map(async (item) => {
    await ready(item).catch(() => undefined);
    await slots.acquire();
    try { return await fn(item); } finally { slots.release(); }
  }));
}

/** One keyed lock (keyedLock): each key's turns, one at a time. */
export interface KeyedLock {
  /**
   * `fn` in `key`'s turn: once every earlier `run` on that key has settled,
   * failed or not, in the order they were asked for. Its result or its error
   * is the answer; the next waiter runs either way.
   *
   * `waitMs`: the longest it waits for its turn. Then it gives up: it is
   * refused (the lock's `refusal`), `fn` never runs, and the one behind it
   * still waits for the ones before it. A turn that is free is taken even
   * with no time left. With no `waitMs` it waits as long as it takes.
   *
   * Not re-entrant: a holder that asks for its own key's turn waits for itself.
   */
  run<T>(key: string, fn: () => Promise<T>, waitMs?: number): Promise<T>;
  /** Every waiter with a wait limit still waiting is refused now, as its limit would refuse it, and never runs. One with none waits on. */
  stop(): void;
  /** How many keys have a turn held or waited for: an idle key is forgotten. */
  readonly size: number;
}

/**
 * Turns per key, one at a time (docs/architecture.md, "In-memory state,
 * sorted": each lock made is a row there, under the name it is kept as).
 * FIFO per key; a waiter may have a wait limit, and one that gave up never
 * runs; a key is forgotten once idle; a failure is its caller's alone, and
 * nothing is left unhandled. `refusal`: what a waiter that gave up is
 * refused with.
 */
export function keyedLock(opts: { refusal?: () => Error } = {}): KeyedLock {
  const refusal = opts.refusal ?? (() => new Error('It waited too long for its turn.'));
  /** Each key's last turn, settled once it and every turn before it have. Never rejects. */
  const tails = new Map<string, Promise<void>>();
  /** The waits with a limit under way: each one's deadline, and its refusal. */
  const waits = new Set<{ late: NodeJS.Timeout; refuse: () => void }>();
  const keep = (key: string, tail: Promise<void>): void => {
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  };
  return {
    run<T>(key: string, fn: () => Promise<T>, waitMs?: number): Promise<T> {
      const before = tails.get(key) ?? Promise.resolve();
      if (waitMs === undefined) {
        const mine = before.then(() => fn());
        keep(key, mine.then(() => {}, () => {}));
        return mine;
      }
      const turn = new Promise<void>((resolve, reject) => {
        const refuse = () => reject(refusal());
        const wait = { late: setTimeout(() => { waits.delete(wait); refuse(); }, waitMs), refuse };
        waits.add(wait);
        void before.then(() => { clearTimeout(wait.late); waits.delete(wait); resolve(); }, () => {});
      });
      const mine = turn.then(() => fn());
      // The next waits for the ones before this too: one that gave up does
      // not let it in while they still run.
      keep(key, before.then(() => mine).then(() => {}, () => {}));
      // A refusal comes while those still run, before the line above takes
      // `mine` up: handled here, as a failure is, it is its caller's alone.
      void mine.catch(() => {});
      return mine;
    },
    stop(): void {
      for (const wait of waits) { clearTimeout(wait.late); wait.refuse(); }
      waits.clear();
    },
    get size() { return tails.size; },
  };
}

/** One coalescer (coalescer): one run per key at a time, which everyone asking meanwhile shares. */
export interface Coalescer<T> {
  /**
   * The run under way for `key`, or else `fn`'s, started now: `fn` is called
   * before this returns, and kept for `key` once it has returned its
   * promise; everyone who asks for `key` while it runs gets that promise,
   * its result or its failure. The run is forgotten once it settles, so the
   * next ask starts another. An `fn` that throws before it returns a promise
   * is not kept: this call is refused with what it threw, and the next ask
   * starts afresh.
   *
   * Not re-entrant once `fn` has awaited: a run that then asks for its own
   * key gets its own promise, and waits for itself if it awaits it. (An ask
   * from `fn` before its first wait finds nothing kept yet and starts a run
   * of its own, as each hand-written copy did.)
   *
   * `current()`, given to `fn`: whether this run is still the one kept for
   * its key, not let go by `forget` or `clear` meanwhile; asked after `fn`'s
   * first wait (before it, nothing is kept yet and it says no). A run that
   * fills a cache asks it before it writes, so a read that a change
   * disowned does not become the cached answer.
   */
  run(key: string, fn: (current: () => boolean) => Promise<T>): Promise<T>;
  /** The run under way for `key`, if any. */
  get(key: string): Promise<T> | undefined;
  has(key: string): boolean;
  /**
   * Let go of `key`'s run: it goes on for those who have it, but the next
   * ask starts another, and the older one's end never forgets the newer.
   */
  forget(key: string): void;
  /** `forget` for every key. */
  clear(): void;
  /** How many keys have a run under way. */
  readonly size: number;
}

/**
 * One run per key at a time, shared (docs/architecture.md, "In-memory state,
 * sorted": each one made is a row there, under the name it is kept as). For
 * work that everyone asking for the same thing can wait for together: one
 * probe of an image, one wake of an agent, one read of its knocks. A run is
 * forgotten as it settles, and only if it is still the key's (a `forget`
 * then a newer run in between: the older one's end leaves the newer be); a
 * failure is every waiter's, and nothing is left unhandled.
 *
 * Not a queue: an ask while a run is under way joins it, never waits to run
 * again after it (that is `keyedLock`).
 */
export function coalescer<T>(): Coalescer<T> {
  const runs = new Map<string, Promise<T>>();
  return {
    run(key: string, fn: (current: () => boolean) => Promise<T>): Promise<T> {
      const under = runs.get(key);
      if (under) return under;
      let mine: Promise<T> | undefined;
      try {
        mine = Promise.resolve(fn(() => mine !== undefined && runs.get(key) === mine));
      } catch (err) {
        // Nothing kept: a second ask at once starts afresh rather than joining this failure.
        const refused = Promise.reject(err);
        void refused.catch(() => {});
        return refused;
      }
      const kept = mine;
      runs.set(key, kept);
      const done = () => { if (runs.get(key) === kept) runs.delete(key); };
      // Handled here, so a run nobody waits for leaves nothing unhandled.
      void kept.then(done, done);
      return kept;
    },
    get: (key) => runs.get(key),
    has: (key) => runs.has(key),
    forget: (key) => { runs.delete(key); },
    clear: () => { runs.clear(); },
    get size() { return runs.size; },
  };
}

/** One request's check (revisions().begin). */
export interface Revision {
  /** True until a later `begin` or a `bump` of its key, or until it has ended. */
  current(): boolean;
  /** Done with it: its key is forgotten once its newest check has ended. Called again, or after a newer begin, it does nothing. */
  end(): void;
}

/** "Newest wins" per key (revisions). */
export interface Revisions {
  /**
   * A new request on `key`. Its check stays current until a later `begin`
   * on the same key or a `bump` of it: code that reads, waits, then writes
   * asks it after the wait and drops what it read when a newer request
   * began, or the key changed, meanwhile.
   */
  begin(key: string): Revision;
  /** `key` changed: every check on it so far is no longer current. A key nobody checks keeps nothing. */
  bump(key: string): void;
  /** How many keys have a current check. */
  readonly size: number;
}

/**
 * "Newest wins" per key (docs/architecture.md, "In-memory state, sorted":
 * each one made is a row there, under the name it is kept as): a check per
 * request that a newer request on the same key, or a change of it, makes
 * stale, so an older request finishing last does not write over a newer
 * one's result. A key is kept only while its newest check is current and
 * not ended: an idle key is forgotten, and a bump of one leaves nothing.
 */
export function revisions(): Revisions {
  const newest = new Map<string, object>();
  return {
    begin(key: string): Revision {
      const mine = {};
      newest.set(key, mine);
      return {
        current: () => newest.get(key) === mine,
        end: () => { if (newest.get(key) === mine) newest.delete(key); },
      };
    },
    bump(key: string): void { newest.delete(key); },
    get size() { return newest.size; },
  };
}

/**
 * At most `limit` at a time: `acquire()` waits for a slot, `release()` gives
 * it back. Resizable while some wait (`setLimit`): raising it lets waiters in
 * at once; lowering it lets the running ones finish and admits fewer after.
 * The rebuild queue's two gates (orchestrator/lifecycle/rebuildQueue.ts), and
 * a pushed definition's children four at a time.
 */
export const semaphore = (initial: number) => {
  let limit = initial;
  let used = 0;
  const waiting: Array<() => void> = [];
  const admit = () => { while (used < limit && waiting.length) { used++; waiting.shift()!(); } };
  return {
    acquire: (): Promise<void> => {
      if (used < limit) { used++; return Promise.resolve(); }
      return new Promise((resolve) => waiting.push(resolve));
    },
    release: (): void => { used--; admit(); },
    setLimit: (n: number): void => { limit = n; admit(); },
    get limit() { return limit; },
  };
};
