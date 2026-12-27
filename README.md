# URL shortener

An API for short links that only its owner can create. Anyone can follow a link; making, listing and deleting them needs a token.

TypeScript on Node 22, Fastify, Postgres and Redis. Built to run on Railway. There is no build step: Node runs the TypeScript directly.

## API

Everything under `/api` needs `Authorization: Bearer <token>`.

| Request | What it does |
| --- | --- |
| `GET /:code` | Redirects (302) to the destination |
| `GET /health` | 200 when Postgres answers, 503 when it does not. For an uptime monitor |
| `POST /api/links` | Creates a link. Body: `url`, optional `alias`, optional `expiresAt` |
| `GET /api/links?limit=50&before=<next>` | Lists links, newest first |
| `GET /api/links/:code` | One link, with total clicks and its last 30 active days |
| `DELETE /api/links/:code` | Turns a link off for good |

```sh
curl -X POST https://your-domain/api/links \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/my-cv","alias":"cv"}'
```

An alias is 3 to 32 letters, digits, hyphens or underscores. Without one you get a random 7-character code, and asking again for the same `url` returns the same link (200 instead of 201). Links with an alias or an expiry are always new.

## How it works

**Speed.** A redirect looks in the process's own memory, then Redis, then Postgres. Popular links are answered from memory. Clicks are counted in memory and saved every 5 seconds, so a visitor never waits for a database write.

**Scale.** Servers share nothing but Postgres and Redis, so you can add replicas. A busy link costs one row update per server every 5 seconds, however many visits it gets. When many requests miss on the same code at once, they share one lookup.

**Security.**
- The server only holds a SHA-256 hash of the token. The token is 256 random bits, so a fast hash is enough.
- Destinations must be `http` or `https`, with no embedded username or password (`https://google.com@evil.example`), and cannot point back at this service.
- Random codes come from a cryptographic source. An address that asks for 60 unknown codes in a minute is blocked from new lookups for the rest of it.
- A deleted code is never reused, so an old link cannot be pointed somewhere new.
- Visits are not logged, and visitor addresses are never stored.

## Trade-offs

- **A deleted link can work for up to 5 more seconds** on other replicas, until their memory expires.
- **A crash can lose up to 5 seconds of clicks.** A normal stop or deploy saves them first.
- **If Redis is unreachable, redirects still work** from Postgres. Deleting returns an error so you know to retry, because Redis may still hold the link for up to an hour.
- **Rate limits are per replica**, so two replicas allow twice as many attempts.
- **Click counts include bots.**
- **A reused link has one click count**, however many times it was shared.

## Run it locally

```sh
npm ci
npm run token            # prints a token and its hash
cp .env.example .env     # then put the hash in it
node --env-file=.env src/server.ts
```

You need Postgres running. Redis is optional: remove `REDIS_URL` to go without.

## Tests

`npm test` needs nothing installed: it uses an embedded Postgres and a stand-in for Redis. `npm run test:integration` starts two real servers against real Postgres and Redis. CI runs both, then load tests the Docker image and puts the numbers in the run summary.

## Load test

One container on a shared GitHub Actions runner, with Postgres, Redis and the load generator on the same machine. 50 connections for 20 seconds across 200 links, on 27 December 2026:

| Redirects per second | Median | 99th percentile | Errors |
| --- | --- | --- | --- |
| 10,265 | 4 ms | 11 ms | 0 of 205,286 |

This measures the server answering mostly from memory. It leaves out the visitor's network, and Railway will give different numbers.

## Deploy to Railway

1. Create a project from this repo, and add Postgres and Redis to it.
2. Set these variables on the service:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `PUBLIC_BASE_URL` | Your short domain, such as `https://example.link` |
| `API_TOKEN_HASH` | The hash from `npm run token` |
| `CLIENT_IP_HEADER` | `x-real-ip`, or `cf-connecting-ip` when the domain goes through Cloudflare's proxy |

Tables are created on first start.
