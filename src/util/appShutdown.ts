import { AsyncLocalStorage } from 'node:async_hooks';

import type { AdoptionBarrier } from './adoptionBarrier.js';

export const SHUTDOWN_DEADLINE_MS = 10_000;

type Cleanup = () => void | Promise<unknown>;
type Step = readonly [string, Cleanup];
type Finalizer = (deadline: AbortSignal) => void | Promise<unknown>;

interface Work {
  owner: AppShutdown;
  resources: Set<object>;
}
const current = new AsyncLocalStorage<Work>();
const cleanup = new AsyncLocalStorage<AppShutdown>();
const serving = new AsyncLocalStorage<AppShutdown>();

/** Synchronous subprocess calls in a stop callback share its absolute deadline. */
export const remainingCleanupMs = (): number => cleanup.getStore()?.remainingMs() ?? Infinity;

export const currentShutdown = (): AppShutdown | undefined => current.getStore()?.owner ?? serving.getStore();

/** Run every part of a composite service stop even if a sibling fails. */
export function stopEach(...stops: Array<() => void>): void {
  const errors: unknown[] = [];
  for (const stop of stops) { try { stop(); } catch (err) { errors.push(err); } }
  if (errors.length) throw new AggregateError(errors, errors.map(String).join(', '));
}

/** A timer invokes this synchronously. Its async pass belongs to the app until settlement. */
export function servicePass(owner: AppShutdown | undefined, start: () => Promise<unknown>, adoption?: AdoptionBarrier): () => void | Promise<unknown> {
  return () => {
    if (owner?.stopping) return;
    const barrier = adoption ?? owner?.adoption;
    const run = () => {
      if (owner?.stopping) return Promise.resolve();
      return owner ? owner.during(start) : start();
    };
    const pass = barrier ? barrier.reader(run, true) : run();
    return pass.catch((err) => {
      if (owner) owner.report('background pass', err);
      else console.error('background pass failed', err);
    });
  };
}

/** A detached owner-sensitive job has a reader even in a standalone service. */
export function ownerJob<T>(barrier: AdoptionBarrier, start: () => Promise<T>, owner = currentShutdown()): Promise<T> {
  return barrier.reader(() => owner ? owner.during(start) : start());
}

/** A detached operation takes its own place in the drain even after its request answers. */
export function trackedWork<T>(start: () => Promise<T>): Promise<T> {
  const owner = currentShutdown();
  return owner ? owner.run(start) : start();
}

/** A bounded wait can finish before the job. The job still belongs to the drain. */
export async function waitAtMost<T>(start: () => Promise<T>, ms: number): Promise<T | undefined> {
  const owner = currentShutdown();
  const wait = owner ? owner.delay(ms) : delay(ms);
  try { return await Promise.race([trackedWork(start), wait.done.then(() => undefined)]); }
  finally { wait.cancel(); }
}

function delay(ms: number, waits?: Set<() => void>) {
  let cancel!: () => void;
  const done = new Promise<void>((resolve) => {
    cancel = () => { clearTimeout(timer); waits?.delete(cancel); resolve(); };
    const timer = setTimeout(cancel, ms).unref();
    waits?.add(cancel);
  });
  return { done, cancel };
}

/** One process (or test app) owns admission, timers, the drain, and ordered final cleanup. */
export class AppShutdown {
  readonly #work = new Set<Work>();
  readonly #retired = new Map<object, () => void>();
  readonly #timers = new Set<NodeJS.Timeout>();
  readonly #stops: Step[] = [];
  readonly #disposals: Step[] = [];
  readonly #last: Array<readonly [string, Finalizer]> = [];
  #stopped?: Promise<void>;
  #drained?: () => void;
  #closed = false;
  readonly #budget = new AbortController();
  get deadlineSignal(): AbortSignal { return this.#budget.signal; }
  #deadline = Infinity;
  remainingMs(): number { return Math.max(0, Math.floor(this.#deadline - performance.now())); }
  constructor(readonly report: (name: string, error: unknown) => void, readonly deadlineMs = SHUTDOWN_DEADLINE_MS) {}

  adoption?: AdoptionBarrier;

  /** A standalone barrier lease counts toward its own drain. Give its work the
   * mount's deadline, preserving the owner of a request on a shared Store. */
  servingWork<T>(start: () => T): T {
    const owner = currentShutdown() ?? this;
    owner.deadlineSignal.throwIfAborted();
    return serving.run(owner, start);
  }

  /** An HTTP request or console upgrade begins a fresh admission, including nested internal requests. */
  async request<T>(start: () => Promise<T>, nested = false): Promise<T> {
    if (nested) return this.run(start);
    return this.adoption ? this.adoption.admit(() => this.during(start)) : this.during(start);
  }

  get stopping(): boolean { return !!this.#stopped; }

  assertRunning(): void {
    if (this.stopping) throw new Error('Hatchabot is stopping');
  }

  onStop(name: string, fn: Cleanup): () => void {
    const step: Step = [name, fn];
    this.#stops.push(step);
    return () => {
      const index = this.#stops.indexOf(step);
      if (index >= 0) this.#stops.splice(index, 1);
    };
  }
  stopServices(services: Record<string, { stop(): void }>): void {
    for (const [name, service] of Object.entries(services)) this.onStop(name, () => service.stop());
  }
  /** Fastify can also close this service directly when its host shuts down. */
  stopServiceOnce(name: string, service: { stop(): void }): () => void {
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      service.stop();
    };
    this.onStop(name, stop);
    return stop;
  }
  onDispose(name: string, fn: Cleanup): void {
    if (this.#closed) this.#clean(name, fn);
    else this.#disposals.push([name, fn]);
  }
  last(name: string, fn: Finalizer): void { this.#last.push([name, fn]); }

  timer(timer: NodeJS.Timeout): NodeJS.Timeout {
    if (this.stopping) clearTimeout(timer);
    else this.#timers.add(timer);
    return timer;
  }

  clearTimer(timer: NodeJS.Timeout): void {
    this.#timers.delete(timer);
    clearTimeout(timer);
  }

  /** Cancel a background polling wait when stopping, so its loop can leave the durable hold for boot. */
  readonly #cancelWaits = new Set<() => void>();
  delay(ms: number) {
    const wait = delay(ms, this.#cancelWaits);
    if (this.stopping) wait.cancel();
    return wait;
  }

  sleep(ms: number): Promise<void> { return this.delay(ms).done; }

  later(start: () => void, ms: number): void {
    if (this.stopping) return;
    const timer = this.timer(setTimeout(() => { this.#timers.delete(timer); start(); }, ms).unref());
  }

  /** Enter synchronously, so work started before the first await belongs to this app too. */
  async run<T>(start: () => Promise<T>): Promise<T> {
    return this.adoption ? this.adoption.child(() => this.during(start)) : this.during(start);
  }

  /** Also supports a synchronous HTTP handler that sends its response later. */
  during<T>(start: () => T): T {
    const parent = current.getStore();
    // Work already admitted can hand off part of its operation during the drain.
    if (this.#closed || (this.stopping && !(parent && this.#work.has(parent)))) throw new Error('Hatchabot is stopping');
    const releaseAdoption = this.adoption?.holdWork();
    const work: Work = { owner: this, resources: new Set() };
    this.#work.add(work);
    const done = () => {
      releaseAdoption?.();
      this.#work.delete(work);
      for (const resource of work.resources) this.#releaseIfUnused(resource);
      work.resources.clear();
      if (!this.#work.size) this.#drained?.();
    };
    try {
      const result = current.run(work, start);
      if (result instanceof Promise) void result.then(done, done);
      else done();
      return result;
    } catch (err) { done(); throw err; }
  }

  use(resource: object): void {
    const work = current.getStore();
    if (work && this.#work.has(work)) work.resources.add(resource);
  }

  /** An old endpoint leaves the cache now. Only work that used it delays disposal. */
  retire(resource: object, dispose: () => void): void {
    this.#retired.set(resource, dispose);
    this.#releaseIfUnused(resource);
  }

  #releaseIfUnused(resource: object): void {
    const dispose = this.#retired.get(resource);
    if (!dispose) return;
    for (const work of this.#work) if (work.resources.has(resource)) return;
    this.#retired.delete(resource);
    this.#clean('provider', dispose);
  }

  #clean(name: string, fn: Cleanup): void | Promise<unknown> {
    try {
      const result = this.stopping ? cleanup.run(this, fn) : fn();
      if (result) return Promise.resolve(result).catch((err) => { this.report(name, err); });
    } catch (err) { this.report(name, err); }
  }

  stop(): Promise<void> {
    if (this.#stopped) return this.#stopped;
    this.#deadline = performance.now() + this.deadlineMs;
    let finish!: () => void;
    this.#stopped = new Promise<void>((resolve) => { finish = resolve; });
    const budget = this.#budget;
    let expire!: () => void;
    const expired = new Promise<void>((resolve) => {
      expire = () => {
        if (budget.signal.aborted) return;
        budget.abort();
        this.report('drain', new Error('shutdown deadline reached'));
        resolve();
      };
    });
    const deadline = setTimeout(expire, this.remainingMs());
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    for (const cancel of this.#cancelWaits) cancel();
    const waits = this.#stops.splice(0).map(([name, fn]) => this.#clean(name, fn));
    // A standalone job can hold the Store's barrier without an HTTP work item.
    const barrier = this.adoption;
    if (barrier) waits.push(new Promise<void>(resolve => barrier.whenIdle(resolve)));
    if (this.#work.size) waits.push(new Promise<void>((resolve) => { this.#drained = resolve; }));

    const close = async () => {
      this.#closed = true;
      this.#drained = undefined;
      for (const dispose of this.#retired.values()) this.#clean('provider', dispose);
      this.#retired.clear();
      for (const [name, fn] of [...this.#disposals, ...this.#last]) {
        if (!this.remainingMs()) expire();
        const pending = this.#clean(name, () => fn(budget.signal));
        if (pending) await Promise.race([pending, expired]);
      }
      if (!this.remainingMs()) expire();
      clearTimeout(deadline);
      finish();
    };
    void Promise.race([Promise.all(waits), expired]).then(close, close);
    return this.#stopped;
  }
}
