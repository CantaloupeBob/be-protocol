/**
 * Runs work for one Hyperliquid Account at a time, in arrival order; different
 * Accounts run in parallel. Share one instance between everything that signs
 * for an Account (trigger executor, command worker) so a trigger firing and a
 * user command never interleave leverage updates and orders.
 */
export class AccountQueue {
  private tails = new Map<string, Promise<void>>();

  /** Queues `fn` behind earlier work for `account`. Resolves/rejects with `fn`'s result. */
  run<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const key = account.toLowerCase();
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn);
    // The tail never rejects, so one failure can't break the chain behind it.
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Whether any work is queued or running. */
  get busy(): boolean {
    return this.tails.size > 0;
  }

  /** Resolves once everything queued so far (and anything queued meanwhile) has finished. */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all([...this.tails.values()]);
  }
}
