import type { Store } from "./store.ts";

/**
 * Counts clicks in memory and writes totals in batches, so a redirect never waits for
 * a database write and a busy link costs one row update per flush, not one per visit.
 */
export class ClickCounter {
  private readonly store: Store;
  private readonly onError: (error: unknown) => void;
  private counts = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> = Promise.resolve();

  constructor(store: Store, onError: (error: unknown) => void) {
    this.store = store;
    this.onError = onError;
  }

  start(everyMs: number): void {
    this.timer = setInterval(() => void this.flush(), everyMs);
    this.timer.unref();
  }

  add(code: string): void {
    this.counts.set(code, (this.counts.get(code) ?? 0) + 1);
  }

  /** Flushes run one after another. A failed batch is kept for the next one. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (this.counts.size === 0) return;
      const batch = this.counts;
      this.counts = new Map();
      try {
        await this.store.addClicks(batch);
      } catch (error) {
        for (const [code, n] of batch) this.counts.set(code, (this.counts.get(code) ?? 0) + n);
        this.onError(error);
      }
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}
