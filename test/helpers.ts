import { createHash } from "node:crypto";
import { buildApp } from "../src/app.ts";
import { ClickCounter } from "../src/clicks.ts";
import { Resolver, type Redis } from "../src/resolver.ts";
import { type Db, Store } from "../src/store.ts";

export const TOKEN = "test-token";
export const AUTH = { authorization: `Bearer ${TOKEN}` };

export class FakeRedis implements Redis {
  readonly data = new Map<string, string>();
  down = false;

  async get(key: string): Promise<string | null> {
    if (this.down) throw new Error("redis is down");
    return this.data.get(key) ?? null;
  }

  async set(key: string, value: string, _px: "PX", _ms: number, nx?: "NX"): Promise<unknown> {
    if (this.down) throw new Error("redis is down");
    if (nx && this.data.has(key)) return null;
    this.data.set(key, value);
    return "OK";
  }
}

let pages = 0;
/** A url no other test has used, because the same url gives the same link. */
export const fresh = () => `https://example.com/fresh/${pages++}`;

/** Each call is one replica: its own memory, sharing whatever database and Redis it is given. */
export function replica(db: Db, redis?: Redis) {
  const store = new Store(db);
  const errors: unknown[] = [];
  const clicks = new ClickCounter(store, (error) => errors.push(error));
  const app = buildApp({
    store,
    resolver: new Resolver(store, redis),
    clicks,
    tokenHash: createHash("sha256").update(TOKEN).digest("hex"),
    publicBaseUrl: "https://sho.rt",
    clientIpHeader: "x-real-ip",
  });
  const create = (payload: object) => app.inject({ method: "POST", url: "/api/links", headers: AUTH, payload });
  return { app, store, clicks, errors, create };
}
