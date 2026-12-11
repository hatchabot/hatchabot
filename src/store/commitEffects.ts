/** Synchronous effects of a Store transaction. Each savepoint contributes its
 * effects to its parent only when SQLite releases it successfully. */
export class CommitEffects {
  #pending?: Array<() => void>;

  run<T>(transaction: () => T): T {
    const parent = this.#pending;
    const current: Array<() => void> = [];
    this.#pending = current;
    let result: T;
    try {
      result = transaction();
    } finally {
      this.#pending = parent;
    }
    for (const effect of current) {
      if (parent) parent.push(effect);
      else {
        // SQLite has committed. A failed callback cannot undo the write.
        try { effect(); } catch (err) { console.warn('[store] post-commit effect failed', err); }
      }
    }
    return result;
  }

  afterCommit(effect: () => void): void {
    if (this.#pending) this.#pending.push(effect);
    else effect();
  }
}
