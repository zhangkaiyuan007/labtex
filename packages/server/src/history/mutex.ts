// One async lock per key (ARCH §7.1: git operations of a project run one at a time; different projects
// run in parallel). Tasks for the same key run in call order; a failing task does not block the next.

export class KeyedMutex<K> {
  readonly #tails = new Map<K, Promise<unknown>>();

  /** Runs `fn` once every earlier task for `key` has settled. */
  run<R>(key: K, fn: () => Promise<R>): Promise<R> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.then(() => {}, () => {});
    this.#tails.set(key, tail);
    // Forget the key once nothing is queued behind this task, so the map does not grow forever.
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return result;
  }

  /** Whether a task for `key` is running or queued. */
  busy(key: K): boolean {
    return this.#tails.has(key);
  }

  /** Settles when every task queued so far (for any key) has settled. */
  async idle(): Promise<void> {
    while (this.#tails.size > 0) await Promise.all([...this.#tails.values()]);
  }
}
