import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Limiter } from "../src/limiter.ts";
import { randomCode } from "../src/validate.ts";

const env = {
  DATABASE_URL: "postgres://localhost/x",
  API_TOKEN_HASH: "a".repeat(64),
  PUBLIC_BASE_URL: "https://sho.rt/",
};

test("config refuses to start with missing or unsafe values", () => {
  assert.equal(loadConfig(env).publicBaseUrl, "https://sho.rt");
  assert.throws(() => loadConfig({ ...env, API_TOKEN_HASH: "" }), /API_TOKEN_HASH/);
  assert.throws(() => loadConfig({ ...env, API_TOKEN_HASH: "plain-token" }), /SHA-256/);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: undefined }), /DATABASE_URL/);
});

test("limiter resets after its window and caps how many keys it tracks", async () => {
  const limiter = new Limiter(1, 50, 2);
  for (const key of ["a", "b", "c"]) limiter.hit(key);
  assert.equal(limiter.blocked("a"), true);
  assert.equal(limiter.blocked("c"), false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(limiter.blocked("a"), false);
});

test("random codes do not repeat in a large sample", () => {
  assert.equal(new Set(Array.from({ length: 20_000 }, randomCode)).size, 20_000);
});
