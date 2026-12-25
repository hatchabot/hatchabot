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
   * `waitMs`: the longest it waits for its turn, on the monotonic clock
   * (`performance.now()`). Then it gives up: it is refused (the lock's
   * `refusal`), `fn` never runs, it leaves the line at once (nothing of it
   * is kept on the turn before it), and the one behind it still waits for
   * the ones before it. A turn that comes past the limit, before the timer
   * that would refuse it has run (an event loop held up), is refused too,
   * and goes to the next. A turn that is free is taken even with no time
   * left. With no `waitMs`, or one past what a timer counts (about 24
   * days; Infinity), it waits as long as it takes. One that is no number
   * (NaN, worked out from a bad value) is no time left: refused once its
   * timer runs, a millisecond on, as a timer of NaN refused it before.
   *
   * `signal`: a waiter whose signal aborts (its job stopped) leaves the line
   * at once, refused with the signal's reason when that is an Error (else
   * the lock's `refusal`), and `fn` never runs. One aborted already is
   * refused before it takes even a free turn. A turn taken is not ended by it.
   *
   * Not re-entrant: a holder that asks for its own key's turn waits for itself.
   */
  run<T>(key: string, fn: () => Promise<T>, waitMs?: number, signal?: AbortSignal): Promise<T>;
  /**
   * `fn` in `key`'s turn if that turn is free now, taken in the same step as
   * the look (`fn` a tick later, as `run`'s); undefined when the turn is held
   * or waited for, and then nothing joins its line. After `close`, refused.
   */
  tryRun<T>(key: string, fn: () => Promise<T>): Promise<T> | undefined;
  has(key: string): boolean;
  /** Every waiter with a wait limit still waiting is refused now, as its limit would refuse it, and never runs. One with none waits on. */
  stop(): void;
  /**
   * Every waiter refused now, with a wait limit or none, and every later
   * `run` or `tryRun`, a free key's too, until `open` (`why`, else its
   * `refusal`). Turns already taken run to their end.
   */
  close(why?: () => Error): void;
  /** Takes let in again after `close` (a service started again in one process). */
  open(): void;
  /** How many keys have a turn held or waited for: an idle key is forgotten. */
  readonly size: number;
  /** How many wait for a turn of `key` now (a turn held is not counted): tests ask it. */
  waiting(key: string): number;
}

/** The longest wait a timer counts (2^31 - 1 ms); Node runs a longer one at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** What an aborted signal refuses a waiter with: its reason when that is an Error. */
const abortedWith = (signal: AbortSignal, otherwise: () => Error): Error =>
  signal.reason instanceof Error ? signal.reason : otherwise();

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
 * runs and is gone from its key's line at once; a key is forgotten once
 * idle; a failure is its caller's alone, and nothing is left unhandled.
 * `refusal`: what a waiter that gave up is refused with. `nests`: for a lock
 * one of whose turns is taken inside another of its turns, whether `inner`
 * may be waited for while `outer` is held; nothing here asks it, the
 * lock-order check of the tests does (test/helpers/checkLocks.ts), which
 * otherwise holds such turns to the order of their keys.
 */
export function keyedLock(opts: { name?: string; refusal?: () => Error; nests?: (outer: string, inner: string) => boolean } = {}): KeyedLock {
  const refusal = opts.refusal ?? (() => new Error('It waited too long for its turn.'));
  /** A turn waited for: let in when the turns before it have ended, or refused. `off`: its signal's listener taken away. */
  interface Waiter { key: string; enter: () => void; refuse: (err?: Error) => void; deadline?: number; late?: NodeJS.Timeout; off?: () => void }
  /** Set by `close`: what every take is refused with from then on. */
  let closed: (() => Error) | undefined;
  const aborted = (signal: AbortSignal): Error => abortedWith(signal, refusal);
  /** Each key whose turn is held: the waiters behind it, in the order they asked. An idle key is not here. */
  const lines = new Map<string, Waiter[]>();
  /** The waiters with a wait limit still in a line (`stop`). */
  const limited = new Set<Waiter>();
  /** `w` out of its line and its timer: it will be let in or refused by the caller. */
  const leave = (w: Waiter): void => {
    const line = lines.get(w.key);
    const at = line ? line.indexOf(w) : -1;
    if (at >= 0) line!.splice(at, 1);
    limited.delete(w);
    if (w.late) clearTimeout(w.late);
    w.off?.();
  };
  /** `key`'s turn has ended: the first waiter still in time takes it; with none, the key is forgotten. */
  const pass = (key: string): void => {
    const line = lines.get(key);
    if (!line) return;
    for (let w = line.shift(); w; w = line.shift()) {
      limited.delete(w);
      if (w.late) clearTimeout(w.late);
      w.off?.();
      // Its limit passed while the turn was held, and its timer has not run yet.
      if (w.deadline !== undefined && performance.now() >= w.deadline) { w.refuse(); continue; }
      w.enter();
      return;
    }
    lines.delete(key);
  };
  /** A refusal handed back, handled here as a failure is. */
  const refused = <T>(err: Error): Promise<T> => {
    const p = Promise.reject(err);
    void p.catch(() => {});
    return p;
  };
  /**
   * run, and tryRun once it found the turn free (the same function, so the
   * tests' lock-order check, which wraps both, sees one take).
   */
  function runTurn<T>(key: string, fn: () => Promise<T>, waitMs?: number, signal?: AbortSignal): Promise<T> {
    // Shut, or its job stopped already: refused before it is counted or takes anything.
    if (closed) return refused(closed());
    if (signal?.aborted) return refused(aborted(signal));
    // Counted for queuesForTests: a turn until it ends or is refused, waiting until it comes.
    underWayCount.turns++;
    /** The turn is this one's: `fn` a tick later, never before run returns; the next goes once it ends. */
    const take = (): Promise<T> => {
      const mine = Promise.resolve().then(fn);
      const ended = (): void => { underWayCount.turns--; pass(key); };
      // Handled here, as a failure is: it is its caller's alone.
      void mine.then(ended, ended);
      return mine;
    };
    const line = lines.get(key);
    if (!line) {
      lines.set(key, []);
      return take();
    }
    underWayCount.waiting++;
    const turn = new Promise<T>((resolve, reject) => {
      const w: Waiter = {
        key,
        enter: () => { underWayCount.waiting--; take().then(resolve, reject); },
        refuse: (err) => { underWayCount.waiting--; underWayCount.turns--; reject(err ?? refusal()); },
      };
      // Past what a timer can count (Infinity among it, which Node runs at once), it is no limit; NaN is none left.
      const limit = Number.isNaN(waitMs) ? 0 : waitMs;
      if (limit !== undefined && limit <= MAX_TIMER_MS) {
        w.deadline = performance.now() + limit;
        w.late = setTimeout(() => { leave(w); w.refuse(); }, Math.max(0, limit));
        limited.add(w);
      }
      if (signal) {
        const quit = (): void => { leave(w); w.refuse(aborted(signal)); };
        signal.addEventListener('abort', quit, { once: true });
        w.off = () => signal.removeEventListener('abort', quit);
      }
      line.push(w);
    });
    // A refusal nobody waits for is handled here, as a failure is.
    void turn.catch(() => {});
    return turn;
  }
  return {
    run: runTurn,
    tryRun<T>(key: string, fn: () => Promise<T>): Promise<T> | undefined {
      if (closed) return refused(closed());
      if (lines.has(key)) return undefined;
      // Free: taken in this step, as run takes a free turn.
      return runTurn(key, fn);
    },
    stop(): void {
      for (const w of [...limited]) { leave(w); w.refuse(); }
    },
    close(why?: () => Error): void {
      const shut = why ?? refusal;
      closed = shut;
      for (const line of [...lines.values()]) for (const w of [...line]) { leave(w); w.refuse(shut()); }
    },
    open(): void { closed = undefined; },
    has: key => lines.has(key),
    get size() { return lines.size; },
    waiting: key => lines.get(key)?.length ?? 0,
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
