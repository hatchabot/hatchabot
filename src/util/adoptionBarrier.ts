import { AsyncLocalStorage } from 'node:async_hooks';

export class AdoptionBusyError extends Error {
  readonly statusCode = 503;
  readonly userMessage = this.message;
  constructor() { super('Account handover is busy. Finish active work or close open consoles, then try again.'); }
}

type ServeWork = <T>(start: () => T) => T;

interface Admission { holds: number; finished: boolean; generation: number }

/** One install changes ownership as a unit, including its machine and shared credentials.
 * Each HTTP request holds admission through its streams. Tracked child jobs hold their own admission.
 * The sign-in request can upgrade its own admission before handing control to a data handler. */
export class AdoptionBarrier {
  readonly #request = new AsyncLocalStorage<Admission>();
  #readers = 0;
  readonly #permission = new AsyncLocalStorage<symbol>();
  #writer?: symbol;
  #upgrading?: Admission;
  #generation = 0;
  #drained?: () => void;
  #reopened?: Promise<void>;
  readonly #onIdle: Array<() => void> = [];

  /** Standalone reads and handovers use the serving mount's deadline without an HTTP parent. */
  readonly #mounts: ServeWork[] = [];
  serveWork(enter: ServeWork): () => void {
    this.#mounts.push(enter);
    return () => {
      const i = this.#mounts.indexOf(enter);
      if (i >= 0) this.#mounts.splice(i, 1);
    };
  }

  #bindMount<T>(start: () => T): () => T {
    const enter = this.#mounts[0];
    return enter ? () => enter(start) : start;
  }

  get activeReader(): boolean { return !!this.#request.getStore()?.holds; }

  get busy(): boolean { return this.#writer !== undefined; }

  admit<T>(start: () => T): T {
    if (this.#writer) throw new AdoptionBusyError();
    return this.#request.run({ holds: 0, finished: false, generation: this.#generation }, this.#bindMount(start));
  }

  /** A job leases admission through publication, even without an HTTP request or shutdown owner. */
  async reader<T>(start: () => Promise<T>, scheduled = false): Promise<T> {
    const held = async () => {
      const release = this.holdWork()!;
      try { return await start(); } finally { release(); }
    };
    if (scheduled) return this.#bindMount(() => this.service(held))();
    if (!this.#request.getStore()) return this.admit(held);
    return this.child(held);
  }

  /** Timer callbacks may inherit a finished HTTP context. Start their work in the current generation. */
  async service<T>(start: () => Promise<T>): Promise<T> {
    while (this.#writer) await this.#reopened;
    return this.admit(start);
  }

  /** A detached operation is a separate reader, even when its parent requests adoption.
   * Already admitted work can hand off a restore while the writer is waiting. */
  child<T>(start: () => T): T {
    const parent = this.#request.getStore();
    if (!parent) return start();
    if (parent === this.#upgrading) throw new AdoptionBusyError();
    if (parent.finished && (this.#writer || parent.generation !== this.#generation)) throw new AdoptionBusyError();
    return this.#request.run({ holds: 0, finished: false, generation: parent.generation }, start);
  }

  /** AppShutdown calls this for each piece of work, from admission through settlement. */
  holdWork(): (() => void) | undefined {
    const request = this.#request.getStore();
    if (!request) return;
    if (request.finished && (this.#writer || request.generation !== this.#generation)) throw new AdoptionBusyError();
    if (request.holds++ === 0) { request.finished = false; this.#readers++; }
    return () => {
      if (--request.holds === 0) {
        request.finished = true;
        this.#readers--;
        this.#drained?.();
        this.#releaseIdle();
      }
    };
  }

  /** Include standalone readers and a pending handover in the shutdown drain. */
  whenIdle(release: () => void): void {
    if (this.#readers || this.#writer) this.#onIdle.push(release);
    else release();
  }

  #releaseIdle(): void {
    if (!this.#readers && !this.#writer) for (const release of this.#onIdle.splice(0)) release();
  }

  /** Synchronous store callers cannot wait inside a SQLite transaction. */
  assertWritable(): void {
    if (this.#writer && this.#permission.getStore() === this.#writer) return;
    if (this.#writer || this.#readers) throw new AdoptionBusyError();
  }

  /** Stop admissions before checking for readers. Refuse a long drain before changing any data. */
  exclusive<T>(change: () => T | Promise<T>, deadlineMs = 5_000): T | Promise<T> {
    if (this.#writer) throw new AdoptionBusyError();
    const permit = Symbol();
    this.#writer = permit;
    const expires = performance.now() + deadlineMs;
    let reopen!: () => void;
    this.#reopened = new Promise(resolve => { reopen = resolve; });
    const commit = this.#bindMount(change);
    const run = () => { this.#generation++; return this.#permission.run(permit, commit); };
    const own = this.#request.getStore();
    this.#upgrading = own;
    const ready = () => this.#readers === (own && own.holds > 0 ? 1 : 0);
    const release = () => {
      this.#drained = undefined;
      this.#upgrading = undefined;
      this.#writer = undefined;
      this.#reopened = undefined;
      this.#releaseIdle();
      reopen();
    };
    if (ready()) {
      try {
        const result = run();
        if (result instanceof Promise) return result.finally(release);
        release();
        return result;
      } catch (err) { release(); throw err; }
    }
    let timer: NodeJS.Timeout;
    const drained = new Promise<void>((resolve, reject) => {
      this.#drained = () => { if (ready()) resolve(); };
      timer = setTimeout(() => reject(new AdoptionBusyError()), deadlineMs);
    });
    return drained.then(() => {
      if (performance.now() >= expires) throw new AdoptionBusyError();
      return run();
    }).finally(() => { clearTimeout(timer); release(); });
  }
}
