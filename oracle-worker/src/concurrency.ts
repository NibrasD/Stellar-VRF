/**
 * concurrency.ts — two small primitives for handling several requests at once.
 *
 * Why: requests used to be handled strictly one after another. Each one waits
 * ~9–12 s for its drand round and then a ledger for its transaction, so the
 * worker served only ~3–4 requests per minute and everything behind a burst
 * was late. With the contract's hard fulfillment deadline, "late" means the
 * request can only be refunded, so a few cheap requests could push other
 * users' requests past the window.
 *
 * Now the waiting (drand round, proof) runs concurrently, bounded by
 * `TaskPool`, and only the on-chain submission is serialized, per signing
 * account, by `KeyedMutex`: a Stellar account's transactions must use
 * consecutive sequence numbers, so two sends from one account must not
 * overlap.
 *
 * The pool runs in the background: submitting work never waits for it. The
 * listener therefore keeps polling while earlier requests are still being
 * handled, and one slow request delays nobody else (finding L-3 in
 * docs/SECURITY_REVIEW_2026-12.md).
 */

export type SubmitResult = "accepted" | "duplicate";

/**
 * Background work with at most `limit` tasks in flight; the rest wait in FIFO
 * order. `submit()` returns at once. A key that is already queued or running is
 * not added twice, so the event listener and reconciliation can both offer the
 * same request.
 *
 * The queue lives in memory only. That is safe here because every listener
 * session starts by rediscovering open requests from the chain.
 */
export class TaskPool {
  private readonly width: number;
  private readonly keys = new Set<string>();
  private readonly waiting: Array<{ key: string; fn: () => Promise<void> }> = [];
  private active = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(limit: number, private readonly onError: (key: string, err: unknown) => void = () => {}) {
    if (!Number.isFinite(limit)) throw new RangeError(`TaskPool: limit must be a finite number, got ${limit}`);
    this.width = Math.max(1, Math.floor(limit));
  }

  /** Tasks waiting for a free slot (not counting the ones running). */
  get queued(): number {
    return this.waiting.length;
  }

  get running(): number {
    return this.active;
  }

  submit(key: string, fn: () => Promise<void>): SubmitResult {
    if (this.keys.has(key)) return "duplicate";
    this.keys.add(key);
    this.waiting.push({ key, fn });
    this.pump();
    return "accepted";
  }

  /**
   * Forget the tasks that have not started. Called when a listener session
   * begins: work queued by an older session would only check that its session is
   * over and return, while its key kept the new session from adding the request.
   */
  dropQueued(): number {
    const dropped = this.waiting.splice(0);
    for (const { key } of dropped) this.keys.delete(key);
    return dropped.length;
  }

  /** Resolves once nothing is queued or running. */
  onIdle(): Promise<void> {
    if (this.active === 0 && this.waiting.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.active < this.width && this.waiting.length > 0) {
      const task = this.waiting.shift()!;
      this.active++;
      void this.runTask(task);
    }
  }

  private async runTask({ key, fn }: { key: string; fn: () => Promise<void> }): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.onError(key, err); // one failing task must not stop the others
    } finally {
      this.active--;
      this.keys.delete(key);
      this.pump();
      if (this.active === 0 && this.waiting.length === 0) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const wake of waiters) wake();
      }
    }
  }
}

/** FIFO mutual exclusion per key (e.g. per signing account). */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
