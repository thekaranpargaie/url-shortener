// Runs the real server process against real Postgres and Redis. Needs DATABASE_URL and REDIS_URL.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { AUTH, TOKEN } from "./helpers.ts";

const PORTS = [4101, 4102] as const;
const servers: ChildProcess[] = [];
const url = (replica: 0 | 1, path: string) => `http://127.0.0.1:${PORTS[replica]}${path}`;
const visit = (replica: 0 | 1, code: string) => fetch(url(replica, `/${code}`), { redirect: "manual" });

async function create(replica: 0 | 1): Promise<string> {
  const response = await fetch(url(replica, "/api/links"), {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.com/" }),
  });
  assert.ok(response.ok);
  return ((await response.json()) as { code: string }).code;
}

before(async () => {
  assert.ok(process.env.DATABASE_URL && process.env.REDIS_URL, "Set DATABASE_URL and REDIS_URL");
  // Started together on purpose: both run the migration at the same time.
  for (const port of PORTS) {
    servers.push(
      spawn(process.execPath, ["src/server.ts"], {
        stdio: "inherit",
        env: {
          ...process.env,
          PORT: String(port),
          PUBLIC_BASE_URL: "https://sho.rt",
          API_TOKEN_HASH: createHash("sha256").update(TOKEN).digest("hex"),
        },
      }),
    );
  }
  for (const replica of [0, 1] as const) {
    for (let i = 0; ; i++) {
      try {
        await visit(replica, "ready-check");
        break;
      } catch (error) {
        if (i === 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});
after(() => servers.forEach((server) => server.kill("SIGKILL")));

test("a link made on one replica works on the other, and stops when deleted", async () => {
  const code = await create(0);
  assert.equal((await visit(1, code)).headers.get("location"), "https://example.com/");
  assert.equal((await fetch(url(0, `/api/links/${code}`), { method: "DELETE", headers: AUTH })).status, 204);
  assert.equal((await visit(0, code)).status, 404);
  // The other replica may answer from memory for up to 5 seconds.
  await new Promise((resolve) => setTimeout(resolve, 5_200));
  assert.equal((await visit(1, code)).status, 404);
});

test("both replicas give one link for the same url, even at the same moment", async () => {
  const codes = await Promise.all(Array.from({ length: 20 }, (_, i) => create(i % 2 ? 1 : 0)));
  assert.equal(new Set(codes).size, 1);
});

test("clicks are saved when a server is told to stop", async () => {
  const code = await create(0);
  for (let i = 0; i < 5; i++) assert.equal((await visit(1, code)).status, 302);
  servers[1]!.kill("SIGTERM");
  const [exitCode] = await once(servers[1]!, "exit");
  assert.equal(exitCode, 0);
  const stats = (await (await fetch(url(0, `/api/links/${code}`), { headers: AUTH })).json()) as { clicks: number };
  assert.equal(stats.clicks, 5);
});
