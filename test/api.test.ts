import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Db } from "../src/store.ts";
import { Store } from "../src/store.ts";
import { AUTH, FakeRedis, fresh, replica } from "./helpers.ts";

let pglite: PGlite;
let db: Db;

before(async () => {
  pglite = new PGlite();
  db = {
    query: (text, params) => pglite.query(text, params as any[]),
    exec: (text) => pglite.exec(text),
  };
  await new Store(db).migrate();
  await new Store(db).migrate(); // running it again must be harmless
});
after(() => pglite.close());

test("creates a link and redirects to it", async () => {
  const { app, create } = replica(db);
  const created = await create({ url: "https://example.com/a?b=c" });
  assert.equal(created.statusCode, 201);
  const { code, shortUrl } = created.json();
  assert.match(code, /^[A-Za-z0-9]{7}$/);
  assert.equal(shortUrl, `https://sho.rt/${code}`);

  const visit = await app.inject(`/${code}`);
  assert.equal(visit.statusCode, 302);
  assert.equal(visit.headers.location, "https://example.com/a?b=c");
  assert.equal(visit.headers["cache-control"], "no-store");
  assert.equal(visit.headers["x-content-type-options"], "nosniff");
});

test("every API route needs the token", async () => {
  const { app } = replica(db);
  const routes = [
    ["POST", "/api/links"],
    ["GET", "/api/links"],
    ["GET", "/api/links/abc"],
    ["DELETE", "/api/links/abc"],
  ] as const;
  for (const [method, url] of routes) {
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "Bearer " }]) {
      const response = await app.inject({ method, url, headers: { ...headers, "x-real-ip": `${method}${url}` } });
      assert.equal(response.statusCode, 401, `${method} ${url}`);
    }
  }
});

test("repeated wrong tokens are limited, but the right one still works", async () => {
  const { app } = replica(db);
  const attempt = (token: string) =>
    app.inject({ url: "/api/links", headers: { authorization: `Bearer ${token}`, "x-real-ip": "1.1.1.1" } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt("wrong")).statusCode, 401);
  const limited = await attempt("wrong");
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal((await attempt("test-token")).statusCode, 200);
});

test("rejects bad input", async () => {
  const { create } = replica(db);
  const bad: object[] = [
    {},
    { url: 5 },
    { url: "not a url" },
    { url: "javascript:alert(1)" },
    { url: "data:text/html,hi" },
    { url: "https://google.com@evil.example" },
    { url: "https://sho.rt/abc" },
    { url: `https://example.com/${"a".repeat(2048)}` },
    { url: "https://example.com", alias: "no spaces" },
    { url: "https://example.com", alias: "API" },
    { url: "https://example.com", expiresAt: "2020-01-01T00:00:00Z" },
    { url: "https://example.com", expiresAt: "tomorrow" },
    { url: "https://example.com", extra: true },
  ];
  for (const body of bad) {
    assert.equal((await create(body)).statusCode, 400, JSON.stringify(body).slice(0, 80));
  }
});

test("line breaks cannot reach the redirect header", async () => {
  const { app, create } = replica(db);
  const created = await create({ url: "https://example.com/\r\nset-cookie: a=b" });
  assert.equal(created.statusCode, 201);
  const visit = await app.inject(`/${created.json().code}`);
  assert.equal(visit.headers["set-cookie"], undefined);
  assert.doesNotMatch(String(visit.headers.location), /[\r\n]/);
});

test("an alias can be used once, even after it is deleted", async () => {
  const { app, create } = replica(db);
  assert.equal((await create({ url: "https://example.com/1", alias: "my-cv" })).statusCode, 201);
  assert.equal((await create({ url: "https://example.com/2", alias: "my-cv" })).statusCode, 409);
  assert.equal((await app.inject("/my-cv")).headers.location, "https://example.com/1");
  await app.inject({ method: "DELETE", url: "/api/links/my-cv", headers: AUTH });
  assert.equal((await create({ url: "https://example.com/2", alias: "my-cv" })).statusCode, 409);
});

test("the same url reuses one link, until that link is deleted", async () => {
  const { app, create } = replica(db);
  const url = `${fresh()}#student.screens.6`;
  const first = await create({ url });
  assert.equal(first.statusCode, 201);
  const again = await create({ url });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  assert.equal((await app.inject(`/${first.json().code}`)).headers.location, url);

  await app.inject({ method: "DELETE", url: `/api/links/${first.json().code}`, headers: AUTH });
  const replaced = await create({ url });
  assert.equal(replaced.statusCode, 201);
  assert.notEqual(replaced.json().code, first.json().code);
});

test("people sharing the same url at the same moment get one link", async () => {
  const url = fresh();
  const links = await Promise.all(Array.from({ length: 10 }, () => replica(db).create({ url })));
  assert.equal(new Set(links.map((link) => link.json().code)).size, 1);
  assert.equal(links.filter((link) => link.statusCode === 201).length, 1);
});

test("links with an alias or an expiry are never reused", async () => {
  const { create } = replica(db);
  const url = fresh();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const codes = [];
  for (const more of [{ alias: "special" }, { expiresAt }, { expiresAt }, {}]) {
    const link = await create({ url, ...more });
    assert.equal(link.statusCode, 201);
    codes.push(link.json().code);
  }
  assert.equal(new Set(codes).size, 4);
});

test("an expired link stops working", async () => {
  const { app, create } = replica(db);
  const expiresAt = new Date(Date.now() + 300).toISOString();
  const { code } = (await create({ url: fresh(), expiresAt })).json();
  assert.equal((await app.inject(`/${code}`)).statusCode, 302);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal((await app.inject(`/${code}`)).statusCode, 404);
  assert.equal((await replica(db).app.inject(`/${code}`)).statusCode, 404);
});

test("a deleted link stops working on replicas that read it from Redis", async () => {
  const redis = new FakeRedis();
  const first = replica(db, redis);
  const { code } = (await first.create({ url: fresh() })).json();
  assert.equal((await replica(db, redis).app.inject(`/${code}`)).statusCode, 302);
  assert.equal((await first.app.inject({ method: "DELETE", url: `/api/links/${code}`, headers: AUTH })).statusCode, 204);
  assert.equal((await first.app.inject(`/${code}`)).statusCode, 404);
  assert.equal((await replica(db, redis).app.inject(`/${code}`)).statusCode, 404);
});

test("a lookup that overlaps a delete does not bring the link back", async () => {
  const redis = new FakeRedis();
  const setup = replica(db);
  const { code } = (await setup.create({ url: fresh() })).json();

  // Hold the slow replica's answer from Postgres until the delete is done.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reading = () => {};
  const started = new Promise<void>((resolve) => (reading = resolve));
  const slowDb: Db = {
    ...db,
    query: async (text, params) => {
      const result = await db.query(text, params);
      reading();
      await held;
      return result;
    },
  };
  const visit = replica(slowDb, redis).app.inject(`/${code}`);
  await started;
  await replica(db, redis).app.inject({ method: "DELETE", url: `/api/links/${code}`, headers: AUTH });
  release();
  await visit;
  assert.equal((await replica(db, redis).app.inject(`/${code}`)).statusCode, 404);
});

test("redirects and new links keep working when Redis is down", async () => {
  const redis = new FakeRedis();
  redis.down = true;
  const { create } = replica(db, redis);
  const created = await create({ url: fresh() });
  assert.equal(created.statusCode, 201);
  assert.equal((await replica(db, redis).app.inject(`/${created.json().code}`)).statusCode, 302);
});

test("a delete that cannot clear Redis reports failure, and a retry finishes it", async () => {
  const redis = new FakeRedis();
  const { app, create } = replica(db, redis);
  const { code } = (await create({ url: fresh() })).json();
  const remove = () => app.inject({ method: "DELETE", url: `/api/links/${code}`, headers: AUTH });
  redis.down = true;
  assert.equal((await remove()).statusCode, 500);
  redis.down = false;
  assert.equal((await remove()).statusCode, 404);
  assert.equal((await replica(db, redis).app.inject(`/${code}`)).statusCode, 404);
});

test("guessing codes is limited per address, and does not fill Redis", async () => {
  const redis = new FakeRedis();
  const { app, create } = replica(db, redis);
  const { code } = (await create({ url: fresh() })).json();
  const visit = (path: string, ip: string) => app.inject({ url: path, headers: { "x-real-ip": ip } });
  for (let i = 0; i < 60; i++) assert.equal((await visit(`/guess${i}`, "2.2.2.2")).statusCode, 404);
  assert.equal((await visit("/guess-more", "2.2.2.2")).statusCode, 429);
  assert.equal((await visit("/guess-more", "3.3.3.3")).statusCode, 404);
  assert.equal((await visit(`/${code}`, "2.2.2.2")).statusCode, 302);
  assert.equal(redis.data.size, 1);
});

test("counts clicks in batches, and keeps them when a save fails", async () => {
  let failing = true;
  const flaky: Db = {
    ...db,
    query: (text, params) =>
      failing && text.includes("insert into clicks") ? Promise.reject(new Error("db down")) : db.query(text, params),
  };
  const { app, create, clicks, errors } = replica(flaky);
  const { code } = (await create({ url: fresh() })).json();
  for (let i = 0; i < 3; i++) await app.inject(`/${code}`);
  await app.inject({ method: "HEAD", url: `/${code}` }); // link previews are not visits
  await clicks.flush();
  assert.equal(errors.length, 1);
  failing = false;
  await clicks.flush();
  await app.inject(`/${code}`);
  await clicks.flush();
  await clicks.flush(); // nothing left to save

  const stats = (await app.inject({ url: `/api/links/${code}`, headers: AUTH })).json();
  assert.equal(stats.clicks, 4);
  assert.deepEqual(stats.daily, [{ day: new Date().toISOString().slice(0, 10), clicks: 4 }]);
});

test("lists links newest first, in pages", async () => {
  const { app, create } = replica(db);
  const codes: string[] = [];
  for (let i = 0; i < 3; i++) codes.unshift((await create({ url: fresh() })).json().code);
  const page = async (query: string) =>
    (await app.inject({ url: `/api/links?${query}`, headers: AUTH })).json() as { links: any[]; next: string };
  const first = await page("limit=2");
  assert.deepEqual(first.links.map((link) => link.code), codes.slice(0, 2));
  const second = await page(`limit=1&before=${first.next}`);
  assert.equal(second.links[0].code, codes[2]);
  assert.equal((await app.inject({ url: "/api/links?limit=101", headers: AUTH })).statusCode, 400);
});

test("health follows the database, and many requests share one check", async () => {
  let up = true;
  let checks = 0;
  const flaky: Db = {
    query: async () => {
      checks++;
      if (!up) throw new Error("secret-host refused");
      return { rows: [] };
    },
    exec: async () => {},
  };
  const { app } = replica(flaky);
  const answers = await Promise.all(Array.from({ length: 20 }, () => app.inject("/health")));
  for (const answer of answers) assert.equal(answer.statusCode, 200);
  assert.equal(checks, 1);

  up = false;
  const down = await replica(flaky).app.inject("/health");
  assert.equal(down.statusCode, 503);
  assert.deepEqual(down.json(), { ok: false });

  const { create } = replica(db);
  assert.equal((await create({ url: fresh(), alias: "Health" })).statusCode, 400);
});

test("server errors do not leak details", async () => {
  const broken: Db = { ...db, query: () => Promise.reject(new Error("password=hunter2")) };
  const response = await replica(broken).app.inject("/abcdefg");
  assert.equal(response.statusCode, 500);
  assert.doesNotMatch(response.body, /hunter2/);
});
