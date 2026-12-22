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
  has(key: string): boolean;
  /** Every waiter with a wait limit still waiting is refused now, as its limit would refuse it, and never runs. One with none waits on. */
  stop(): void;
  /** How many keys have a turn held or waited for: an idle key is forgotten. */
  readonly size: number;
}

/** What the keyed locks and the rounds of this process have under way (queuesForTests). */
const underWayCount = { turns: 0, waiting: 0, runs: 0 };
/**
 * Tests (HB-1631): of every keyedLock, the turns not yet ended (`turns`) and,
 * of those, the ones that wait behind another turn of their key (`waiting`);
 * of every rounds(), the runs under way (`runs`). A test that holds a turn
 * sees a second come and wait for it, or waits until nothing is under way
 * before it finds that something did not happen, where nothing else shows
 * either: a sleep "long enough" was too short on a loaded machine. Counting
 * only; nothing here changes what the locks do.
 */
export function queuesForTests(): Readonly<{ turns: number; waiting: number; runs: number }> {
  return { ...underWayCount };
}

/**
 * Turns per key, one at a time (docs/architecture.md, "In-memory state,
 * sorted": each lock made is a row there, under the name it is kept as).
 * FIFO per key; a waiter may have a wait limit, and one that gave up never
 * runs; a key is forgotten once idle; a failure is its caller's alone, and
 * nothing is left unhandled. `refusal`: what a waiter that gave up is
 * refused with.
 */
export function keyedLock(opts: { name?: string; refusal?: () => Error } = {}): KeyedLock {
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
      const behind = tails.get(key);
      const before = behind ?? Promise.resolve();
      // Counted for queuesForTests: waiting until its turn comes or it gives up, a turn until it ends.
      let waiting = !!behind;
      underWayCount.turns++;
      if (waiting) underWayCount.waiting++;
      const begun = (): void => { if (waiting) { waiting = false; underWayCount.waiting--; } };
      let tail: Promise<void>;
      const ended = (): void => {
        // A refused waiter still has its predecessor ahead of it. Its tail
        // releases the key once that predecessor finishes.
        if (!waiting && tails.get(key) === tail) tails.delete(key);
        begun();
        underWayCount.turns--;
      };
      if (waitMs === undefined) {
        const mine = before.then(() => { begun(); return fn(); });
        tail = mine.then(ended, ended);
        tails.set(key, tail);
        return mine;
      }
      const turn = new Promise<void>((resolve, reject) => {
        const refuse = () => reject(refusal());
        const wait = { late: setTimeout(() => { waits.delete(wait); refuse(); }, waitMs), refuse };
        waits.add(wait);
        void before.then(() => { clearTimeout(wait.late); waits.delete(wait); begun(); resolve(); }, () => {});
      });
      const mine = turn.then(() => fn());
      void mine.then(ended, ended);
      // The next waits for the ones before this too: one that gave up does
      // not let it in while they still run.
      tail = before.then(() => mine).then(() => {}, () => {});
      keep(key, tail);
      // A refusal comes while those still run, before the line above takes
      // `mine` up: handled here, as a failure is, it is its caller's alone.
      void mine.catch(() => {});
      return mine;
    },
    stop(): void {
      for (const wait of waits) { clearTimeout(wait.late); wait.refuse(); }
      waits.clear();
    },
    has: key => tails.has(key),
    get size() { return tails.size; },
  };
}

/** One coalescer (coalescer): one run per key at a time, which everyone asking meanwhile shares. */
export interface Coalescer<T, A = undefined> {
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
   * disowned does not become the cached answer. A run that must be let go
   * in the same step as its last check (an ask after it would join a run
   * that has finished) does it itself: `if (current()) forget(key)`.
   *
   * `about`: what this run is for, kept with it (`about(key)`), when an ask
   * is to share it only if it is for the same thing: the caller compares,
   * and for another thing lets it go (`forget`) and starts its own. An
   * object is the run's own, which an ask that joins it may change (a
   * newer ask it is to serve). An ask that joins leaves it as it was.
   */
  run(key: string, fn: (current: () => boolean) => Promise<T>, about?: A): Promise<T>;
  /** The run under way for `key`, if any. */
  get(key: string): Promise<T> | undefined;
  /** What the run under way for `key` is for (run's `about`), if any. */
  about(key: string): A | undefined;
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
export function coalescer<T, A = undefined>(_name?: string): Coalescer<T, A> {
  const runs = new Map<string, { run: Promise<T>; about: A | undefined }>();
  return {
    run(key: string, fn: (current: () => boolean) => Promise<T>, about?: A): Promise<T> {
      const under = runs.get(key);
      if (under) return under.run;
      let mine: { run: Promise<T>; about: A | undefined } | undefined;
      try {
        mine = { run: Promise.resolve(fn(() => mine !== undefined && runs.get(key) === mine)), about };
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
      void kept.run.then(done, done);
      return kept.run;
    },
    get: (key) => runs.get(key)?.run,
    about: (key) => runs.get(key)?.about,
    has: (key) => runs.has(key),
    forget: (key) => { runs.delete(key); },
    clear: () => { runs.clear(); },
    get size() { return runs.size; },
  };
}

/** What a run of rounds is asked (rounds().run): whether to go round once more. */
export interface Asked {
  again: boolean;
}

/** One run per key that goes round again (rounds): every ask is served by a round that begins after it. */
export interface Rounds {
  /**
   * A run of `round` for `key`, started now (its first round is called
   * before this returns), or, while one is under way, that run asked to go
   * round once more once its round in hand ends: the run's promise either
   * way, which settles when its last round has. A run goes round while it
   * was asked again since its round in hand began (`asked.again`, which a
   * round may set itself, to go round again), and is let go in the same
   * step that finds it was not, so no ask falls between the two: one after
   * it starts a run of its own. A round that throws ends the run: its
   * failure is every waiter's, and nothing is left unhandled. A round that
   * must end the run however it was asked sets `asked.again` to false.
   *
   * Not re-entrant: a round that asks for its own key, before its first
   * wait or after it, gets this run's promise (it is made before the first
   * round is called) and asks it round once more; a round that awaits that
   * promise waits for itself.
   */
  run(key: string, round: (asked: Asked) => Promise<unknown>): Promise<void>;
  /** The run of `key` under way, its promise as `run` gives it, without asking it round again; undefined when none is. */
  get(key: string): Promise<void> | undefined;
  /** Whether a run of `key` is under way. */
  has(key: string): boolean;
  /** How many keys have a run under way. */
  readonly size: number;
}

/**
 * One run per key at a time, and every ask served by a round that begins
 * after it (docs/architecture.md, "In-memory state, sorted": each one made
 * is a row there, under the name it is kept as): for work that reads what
 * its askers stored, where joining a run that read before an ask's change
 * would leave the change unseen (a budget told, a waiting app installed, a
 * pass over the agents). Asks made while a round runs are one more round,
 * not one each.
 *
 * Unlike `coalescer`, a joiner is not answered by the round in hand; unlike
 * `keyedLock`, asks made meanwhile do not queue a round each.
 */
export function rounds(): Rounds {
  const runs = new Map<string, { asked: Asked; done: Promise<void> }>();
  return {
    run(key: string, round: (asked: Asked) => Promise<unknown>): Promise<void> {
      const under = runs.get(key);
      if (under) { under.asked.again = true; return under.done; }
      // The run's promise is made, and kept, before its first round is
      // called: an ask that round makes of its own key before it first
      // waits gets this run, as any other ask meanwhile does.
      let resolve!: () => void, reject!: (err: unknown) => void;
      const entry = { asked: { again: true }, done: new Promise<void>((y, n) => { resolve = y; reject = n; }) };
      // Handled here, so a run nobody waits for leaves nothing unhandled.
      void entry.done.catch(() => {});
      runs.set(key, entry);
      underWayCount.runs++;
      (async () => {
        try {
          while (entry.asked.again) { entry.asked.again = false; await round(entry.asked); }
        } finally {
          // In the same step as the check that found no ask.
          if (runs.get(key) === entry) runs.delete(key);
          underWayCount.runs--;
        }
      })().then(resolve, reject);
      return entry.done;
    },
    get: (key) => runs.get(key)?.done,
    has: (key) => runs.has(key),
    get size() { return runs.size; },
  };
}

/** One guard of the work under way (underWay): what holds each key, and how many. */
export interface UnderWay {
  /**
   * `key` taken unless something holds it: the release, or undefined when
   * it is held already, for the caller to refuse or skip ("already
   * running"). Take it where the work starts and call the release in the
   * `finally` that ends it, in the same function, so it is let go in the
   * same step as the work's end. With no key: one flag, a pass at a time.
   */
  tryEnter(key?: string): (() => void) | undefined;
  /** A hold on `key` beside any others it has (counted): its release, as tryEnter's. */
  enter(key?: string): () => void;
  /** `fn` under a hold on `key` (`enter`), let go however `fn` ends. */
  whileHeld<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Whether anything holds `key`. */
  has(key?: string): boolean;
  /** How many holds `key` has. */
  count(key?: string): number;
  /** How many keys are held. */
  readonly size: number;
  /** How many holds there are, every key's together. */
  readonly total: number;
  /** Every hold forgotten (a restart, in a test): a release from before does nothing, and never lets go of a newer hold. */
  clear(): void;
}

/**
 * The work under way, per key (docs/architecture.md, "In-memory state,
 * sorted": each one made is a row there, under the name it is kept as): the
 * guard for "already running: refuse or skip" (`tryEnter`), one pass at a
 * time (`tryEnter()` with no key), and holds that others ask about while
 * they last (`enter`, `whileHeld`: counted, so a source held by two switches
 * stays held until both end). A release lets go of its own hold, once,
 * however often it is called, so a late or doubled release never frees a
 * later holder's key; a key is forgotten when its last hold goes.
 *
 * Not a lock: nothing waits here (that is `keyedLock`), and nothing is
 * shared (that is `coalescer`).
 */
export function underWay(): UnderWay {
  const holds = new Map<string, number>();
  let total = 0;
  /** Moved on by clear: a hold taken before it is not counted any more. */
  let era = 0;
  const enter = (key = ''): (() => void) => {
    holds.set(key, (holds.get(key) ?? 0) + 1);
    total++;
    let held = true;
    const mine = era;
    return () => {
      if (!held || mine !== era) return;
      held = false;
      total--;
      const left = (holds.get(key) ?? 1) - 1;
      if (left > 0) holds.set(key, left); else holds.delete(key);
    };
  };
  return {
    tryEnter: (key = '') => (holds.has(key) ? undefined : enter(key)),
    enter,
    async whileHeld<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const leave = enter(key);
      try { return await fn(); } finally { leave(); }
    },
    has: (key = '') => holds.has(key),
    count: (key = '') => holds.get(key) ?? 0,
    get size() { return holds.size; },
    get total() { return total; },
    clear: () => { holds.clear(); total = 0; era++; },
  };
}

/** One cache of reads (cachedReads): each key's read, shared while it runs and kept a while after. */
export interface CachedReads<T> {
  /**
   * `key`'s answer: the read kept for it, or else `read`'s, started now
   * (`read` is called before this returns; one that throws is kept nothing
   * and throws here) and kept for `key`. A read is kept `keepMs`, counted
   * from its start, or from its answer (`from: 'answer'`: shared however
   * long it runs, then kept that long). A failure, or an answer `keep` says
   * no to (or throws on), is forgotten as it comes, and only if it is still
   * the key's, so the next ask reads again.
   */
  get(key: string, read: () => Promise<T>): Promise<T>;
  /**
   * Let go of `key`'s read: the next ask reads again, and its end never
   * forgets the newer one. Given `read` (a promise `get` gave), only while
   * that is still the key's: one found wanting is let go, never a newer one
   * that someone else started meanwhile.
   */
  forget(key: string, read?: Promise<T>): void;
  /** `forget` for every key. */
  clear(): void;
  /** How many keys have a read kept. */
  readonly size: number;
}

/**
 * Each key's read, shared by everyone asking while it runs and kept a
 * little while after (docs/architecture.md, "In-memory state, sorted": each
 * one made is a row there, under the name it is kept as): one look at a
 * machine's default image, its containers' use, a container's inspect, for
 * every viewer polling at once. A failure is every waiter's and is not
 * kept; nothing is left unhandled. Made inside one call with `keepMs:
 * Infinity`, it is that call's memo (each machine asked once in a pass):
 * gone when the call is.
 */
export function cachedReads<T>(opts: { keepMs: number; from?: 'start' | 'answer'; keep?: (answer: T) => boolean }): CachedReads<T> {
  const kept = new Map<string, { read: Promise<T>; at?: number }>();
  const fromAnswer = opts.from === 'answer';
  return {
    get(key: string, read: () => Promise<T>): Promise<T> {
      const hit = kept.get(key);
      if (hit && (hit.at === undefined || Date.now() - hit.at < opts.keepMs)) return hit.read;
      const p = read();
      const entry: { read: Promise<T>; at?: number } = fromAnswer ? { read: p } : { read: p, at: Date.now() };
      kept.set(key, entry);
      const forget = () => { if (kept.get(key) === entry) kept.delete(key); };
      void p.then((answer) => {
        // A `keep` that throws is a no: the answer is not kept, and its throw is not left unhandled.
        let keepIt: boolean;
        try { keepIt = !opts.keep || opts.keep(answer); } catch { keepIt = false; }
        if (!keepIt) forget();
        else if (fromAnswer) entry.at = Date.now();
      }, forget);
      return p;
    },
    forget: (key, read) => { if (read === undefined || kept.get(key)?.read === read) kept.delete(key); },
    clear: () => { kept.clear(); },
    get size() { return kept.size; },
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
export const semaphore = (initial: number, _name?: string) => {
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
