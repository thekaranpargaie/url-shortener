// Load tests a running server. Needs BENCH_URL and BENCH_TOKEN.
import autocannon from "autocannon";

const base = process.env.BENCH_URL;
const token = process.env.BENCH_TOKEN;
if (!base || !token) throw new Error("Set BENCH_URL and BENCH_TOKEN");

const LINKS = 200;
const codes = await Promise.all(
  Array.from({ length: LINKS }, async (_, i) => {
    const response = await fetch(`${base}/api/links`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: `https://example.com/page/${i}` }),
    });
    if (response.status !== 201) throw new Error(`create failed: ${response.status}`);
    return ((await response.json()) as { code: string }).code;
  }),
);

const run = (duration: number) =>
  autocannon({ url: base, connections: 50, duration, requests: codes.map((code) => ({ path: `/${code}` })) });

await run(3); // warm up
const result = await run(20);

console.log(`redirects per second  ${Math.round(result.requests.average)}`);
console.log(`latency p50           ${result.latency.p50} ms`);
console.log(`latency p99           ${result.latency.p99} ms`);
console.log(`redirects             ${result["3xx"]}`);
console.log(`other responses       ${result["2xx"] + result["4xx"] + result["5xx"]}`);
console.log(`errors                ${result.errors}`);
if (result.errors || result["3xx"] === 0 || result["2xx"] + result["4xx"] + result["5xx"] > 0) process.exit(1);
