import type { Store, Target } from "./store.ts";

/** The Redis commands we use, matching ioredis. */
export interface Redis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, px: "PX", ms: number): Promise<unknown>;
  set(key: string, value: string, px: "PX", ms: number, nx: "NX"): Promise<unknown>;
}

const LOCAL_TTL_MS = 5_000;
const LOCAL_MAX = 10_000;
const REDIS_TTL_MS = 60 * 60 * 1000;
const GONE = "gone";

const key = (code: string): string => `link:${code}`;

/**
 * Finds where a code goes: this process's memory, then Redis, then Postgres.
 * Redis is optional. If it fails, lookups carry on from Postgres.
 */
export class Resolver {
  private readonly store: Store;
  private readonly redis: Redis | undefined;
  private readonly local = new Map<string, { target: Target | null; until: number }>();
  private readonly pending = new Map<string, Promise<Target | null>>();

  constructor(store: Store, redis?: Redis) {
    this.store = store;
    this.redis = redis;
  }

  /** Memory only. Undefined means "not known here", null means "known not to exist". */
  peek(code: string): Target | null | undefined {
    const hit = this.local.get(code);
    if (!hit) return undefined;
    if (hit.until <= Date.now()) {
      this.local.delete(code);
      return undefined;
    }
    return hit.target;
  }

  /** Requests that miss on the same code at the same time share one lookup. */
  load(code: string): Promise<Target | null> {
    const running = this.pending.get(code);
    if (running) return running;
    const lookup: Promise<Target | null> = this.fetch(code)
      .then((target) => {
        // Skip if a create or delete replaced this lookup while it ran.
        if (this.pending.get(code) === lookup) this.remember(code, target);
        return target;
      })
      .finally(() => {
        if (this.pending.get(code) === lookup) this.pending.delete(code);
      });
    this.pending.set(code, lookup);
    return lookup;
  }

  async created(code: string, target: Target): Promise<void> {
    this.pending.delete(code);
    this.remember(code, target);
    await this.redis?.set(key(code), JSON.stringify(target), "PX", REDIS_TTL_MS).catch(() => {});
  }

  /**
   * Leaves a marker in Redis instead of deleting the key. Lookups only fill empty keys,
   * so one that read Postgres just before the delete cannot bring the link back.
   */
  async removed(code: string): Promise<void> {
    this.pending.delete(code);
    this.remember(code, null);
    await this.redis?.set(key(code), GONE, "PX", REDIS_TTL_MS);
  }

  private async fetch(code: string): Promise<Target | null> {
    const cached = await this.redis?.get(key(code)).catch(() => null);
    if (cached === GONE) return null;
    if (cached) return JSON.parse(cached) as Target;

    const target = await this.store.target(code);
    // Unknown codes are not written to Redis, or guessing codes would fill it.
    if (target) this.redis?.set(key(code), JSON.stringify(target), "PX", REDIS_TTL_MS, "NX").catch(() => {});
    return target;
  }

  private remember(code: string, target: Target | null): void {
    this.local.delete(code);
    if (this.local.size >= LOCAL_MAX) {
      const oldest = this.local.keys().next().value;
      if (oldest !== undefined) this.local.delete(oldest);
    }
    this.local.set(code, { target, until: Date.now() + LOCAL_TTL_MS });
  }
}
