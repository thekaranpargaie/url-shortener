/** Counts events per key in fixed windows, in this process's memory. */
export class Limiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private counts = new Map<string, number>();
  private windowEnds = 0;

  constructor(max: number, windowMs = 60_000, maxKeys = 50_000) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  blocked(key: string): boolean {
    this.roll();
    return (this.counts.get(key) ?? 0) >= this.max;
  }

  hit(key: string): void {
    this.roll();
    const count = this.counts.get(key);
    // Stop tracking new keys when full, so many addresses cannot exhaust memory.
    if (count === undefined && this.counts.size >= this.maxKeys) return;
    this.counts.set(key, (count ?? 0) + 1);
  }

  retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this.windowEnds - Date.now()) / 1000));
  }

  private roll(): void {
    const now = Date.now();
    if (now < this.windowEnds) return;
    this.counts = new Map();
    this.windowEnds = now + this.windowMs;
  }
}
