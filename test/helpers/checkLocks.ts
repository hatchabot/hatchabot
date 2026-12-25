import { promiseHooks } from 'node:v8';
import { AsyncLocalStorage } from 'node:async_hooks';
import { LOCK_ORDER, type OrderedLock } from '../../src/orchestrator/coordination/lockOrder.js';
import type * as queues from '../../src/util/queues.js';
import type * as reservations from '../../src/orchestrator/coordination/reservations.js';

interface Hold { name: OrderedLock; key?: string; active: () => boolean }
interface Context { holds: Hold[]; paths: Set<string>; violations: string[] }
const contexts = new AsyncLocalStorage<Context>();
const locks = new Set<string>(LOCK_ORDER.flat());

// Include every ordered pair on each path. For example, a definition slot
// stays outside the reservation even though the intervening files turn tries it.
const innerLocks = new Map<OrderedLock, Set<OrderedLock>>();
for (const path of LOCK_ORDER) {
  path.forEach((outer, index) => {
    const inner = innerLocks.get(outer) ?? new Set<OrderedLock>();
    for (const lock of path.slice(index + 1)) inner.add(lock);
    innerLocks.set(outer, inner);
  });
}

/** A documented cycle may close only by trying the reservation. */
const reverseTry = (from: OrderedLock, to: OrderedLock) =>
  to === 'reservation' && innerLocks.get(from)?.has(to) && innerLocks.get(to)?.has(from);

/** Walking the wait edges excludes the reverse try and the ordered class keys. */
function precedes(outer: OrderedLock, inner: OrderedLock, visited = new Set<OrderedLock>()): boolean {
  if (visited.has(outer)) return false;
  visited.add(outer);
  for (const next of innerLocks.get(outer) ?? []) {
    if (next === outer || reverseTry(outer, next)) continue;
    if (next === inner || precedes(next, inner, visited)) return true;
  }
  return false;
}

function lockName(name: string): OrderedLock {
  if (!locks.has(name)) throw Error(`Unknown ordered lock: ${name}`);
  return name as OrderedLock;
}

function holds(): Hold[] { return contexts.getStore()?.holds.filter(h => h.active()) ?? []; }
export function heldLocks(): OrderedLock[] { return holds().map(h => h.name); }

/** A lock's own judge of its turns taken inside one another (keyedLock's `nests`); without one, keys in ascending order. */
type Nests = (outer: string, inner: string) => boolean;

/** Check before joining the queue, while a reversed wait can still be refused. */
function check(name: OrderedLock, key?: string, mode: 'take' | 'wait' = 'take', nests?: Nests) {
  const context = contexts.getStore();
  if (!context) return;
  for (const outer of holds()) {
    if (mode === 'take' && reverseTry(outer.name, name)) continue;
    if (outer.name === name && name === 'reservation' && (mode === 'take' || outer.key !== key)) continue; // Real take either refuses or takes a different agent.
    const inverted = outer.name === name
      ? key === undefined || outer.key === undefined || (nests ? !nests(outer.key, key) : outer.key >= key)
      : precedes(name, outer.name);
    if (inverted) {
      const message = `Lock order: ${outer.name} already held while taking ${name}`;
      context.violations.push(message);
      throw Error(message);
    }
  }
}

function nested(hold: Hold): Context | undefined {
  const ctx = contexts.getStore();
  if (!ctx) return;
  const stack = [...holds(), hold];
  ctx.paths.add(stack.map(h => h.name).join(' > '));
  return { ...ctx, holds: stack };
}

async function scoped<T>(name: OrderedLock, key: string | undefined, fn: (release: () => void) => Promise<T>, stillHeld?: () => boolean) {
  let active = true;
  const release = () => { active = false; };
  const ctx = nested({ name, key, active: () => active && (stillHeld?.() ?? true) });
  try { return await (ctx ? contexts.run(ctx, fn, release) : fn(release)); }
  finally { release(); }
}

/** Only the suites mocking the factories install these observers. Production
 * uses the original reservation, FIFO and slots, with no async-context lookup. */
export function checkedKeyedLock(make: typeof queues.keyedLock): typeof queues.keyedLock {
  return opts => {
    const lock = make(opts);
    if (!opts?.name) return lock;
    const name = lockName(opts.name);
    const run = lock.run.bind(lock);
    lock.run = (key, fn, limit, signal) => {
      check(name, key, 'take', opts.nests);
      return run(key, () => scoped(name, key, fn), limit, signal);
    };
    // A try never waits, but it is held to the same order: a take out of
    // order, or a second take of a key this context holds, fails here.
    const tryRun = lock.tryRun.bind(lock);
    lock.tryRun = (key, fn) => {
      check(name, key, 'take', opts.nests);
      return tryRun(key, () => scoped(name, key, fn));
    };
    return lock;
  };
}

// Only the continuation awaiting this particular acquire inherits its slot.
// enterWith at the call to acquire would also mark siblings launched by its caller.
const acquisitions = new WeakMap<Promise<unknown>, Context>();
function observeAcquires() {
  const continuations = new WeakMap<Promise<unknown>, Context>();
  return promiseHooks.createHook({
    init(promise, parent) {
      const ctx = parent && acquisitions.get(parent);
      if (ctx) continuations.set(promise, ctx);
    },
    before(promise) {
      const ctx = continuations.get(promise);
      if (ctx) contexts.enterWith(ctx);
    },
  });
}

export function checkedSlots(make: typeof queues.semaphore): typeof queues.semaphore {
  return (limit, label) => {
    const slots = make(limit, label);
    if (!label) return slots;
    const name = lockName(label);
    const acquire = slots.acquire, release = slots.release;
    slots.acquire = () => {
      check(name);
      const p = acquire();
      const hold = { name, active: () => true };
      const ctx = nested(hold);
      if (ctx) acquisitions.set(p, ctx);
      return p;
    };
    slots.release = () => {
      const held = holds().findLast(h => h.name === name);
      if (held) held.active = () => false;
      release();
    };
    return slots;
  };
}

export function checkedCoalescer(make: typeof queues.coalescer): typeof queues.coalescer {
  return <T, A>(label?: string) => {
    const shared = make<T, A>(label);
    if (!label) return shared;
    const name = lockName(label);
    const get = shared.get.bind(shared);
    shared.get = key => {
      const current = get(key);
      if (current) check(name, key);
      return current;
    };
    const run = shared.run.bind(shared);
    shared.run = (key, fn, about) => {
      check(name, key);
      return run(key, current => scoped(name, key, () => fn(current)), about);
    };
    return shared;
  };
}

export function checkedReservations(actual: typeof reservations): Pick<typeof reservations, 'reserve' | 'whileReserved' | 'whenFree' | 'freeWithin'> {
  return {
    whenFree: (id, signal) => {
      if (!signal?.aborted && actual.isReserved(id)) check('reservation', id, 'wait');
      return actual.whenFree(id, signal);
    },
    freeWithin: (id, ms, signal) => {
      if (!signal?.aborted && actual.isReserved(id)) check('reservation', id, 'wait');
      return actual.freeWithin(id, ms, signal);
    },
    whileReserved: (id, purpose, fn, opts) => {
      if (opts?.reuse && actual.ownsReservation(id, opts.reuse)) return actual.whileReserved(id, purpose, fn, opts);
      check('reservation', id);
      return actual.whileReserved(id, purpose, held => scoped('reservation', id, () => fn(held), () => held.held), opts);
    },
    reserve: (id, purpose) => {
      check('reservation', id);
      const held = actual.reserve(id, purpose);
      const ctx = nested({ name: 'reservation', key: id, active: () => held.held });
      if (ctx) contexts.enterWith(ctx);
      return held;
    },
  };
}

export async function checkLocks(fn: () => Promise<unknown>): Promise<string[]> {
  const ctx: Context = { holds: [], paths: new Set(), violations: [] };
  const stop = observeAcquires();
  try { await contexts.run(ctx, fn); } finally { stop(); }
  // A service can catch a thrown error and turn it into a retry or failed operation.
  if (ctx.violations.length) throw Error(`Unexpected lock violations: ${ctx.violations.join(', ')}`);
  return [...ctx.paths];
}
