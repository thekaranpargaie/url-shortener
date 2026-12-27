import { Redis } from "ioredis";
import pg from "pg";
import { buildApp } from "./app.ts";
import { ClickCounter } from "./clicks.ts";
import { loadConfig } from "./config.ts";
import { Resolver } from "./resolver.ts";
import { Store } from "./store.ts";

const CLICK_FLUSH_MS = 5_000;

const config = loadConfig(process.env);

const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 5_000,
});

const redis = config.redisUrl
  ? new Redis(config.redisUrl, {
      // Fail fast and use Postgres instead of making visitors wait for a broken cache.
      commandTimeout: 250,
      connectTimeout: 2_000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      // Railway's private network can be IPv6 only.
      family: 0,
    })
  : undefined;

const store = new Store({
  query: (text, params) => pool.query(text, params),
  exec: (text) => pool.query(text),
});
const clicks = new ClickCounter(store, (error) => app.log.error(error, "could not save clicks, will retry"));
const app = buildApp({
  store,
  resolver: new Resolver(store, redis),
  clicks,
  tokenHash: config.tokenHash,
  publicBaseUrl: config.publicBaseUrl,
  clientIpHeader: config.clientIpHeader,
  logger: true,
});

// Without these listeners a dropped connection would crash the process.
pool.on("error", (error) => app.log.error(error, "postgres connection error"));
redis?.on("error", (error) => app.log.warn({ message: error.message }, "redis connection error"));

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await app.close();
  await clicks.stop();
  redis?.disconnect();
  await pool.end();
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stop().then(
      () => process.exit(0),
      (error) => {
        app.log.error(error, "could not shut down cleanly");
        process.exit(1);
      },
    );
  });
}

await store.migrate();
clicks.start(CLICK_FLUSH_MS);
await app.listen({ port: config.port, host: "::" });
