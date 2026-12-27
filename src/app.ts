import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { ClickCounter } from "./clicks.ts";
import { Limiter } from "./limiter.ts";
import type { Resolver } from "./resolver.ts";
import type { Link, Store } from "./store.ts";
import { InvalidInput, isCode, parseAlias, parseDestination, parseExpiry, randomCode } from "./validate.ts";

export interface AppOptions {
  store: Store;
  resolver: Resolver;
  clicks: ClickCounter;
  tokenHash: string;
  publicBaseUrl: string;
  /** Header the hosting proxy sets to the visitor's address. Only set it behind that proxy. */
  clientIpHeader?: string | undefined;
  logger?: boolean;
}

const MISSES_PER_MINUTE = 60;
const FAILED_LOGINS_PER_MINUTE = 10;
const CREATE_ATTEMPTS = 5;
const HEALTH_TTL_MS = 5_000;

export function buildApp(options: AppOptions): FastifyInstance {
  const { store, resolver, clicks, publicBaseUrl } = options;
  const ownHost = new URL(publicBaseUrl).host;
  const tokenHash = Buffer.from(options.tokenHash, "hex");
  const misses = new Limiter(MISSES_PER_MINUTE);
  const failedLogins = new Limiter(FAILED_LOGINS_PER_MINUTE);

  const app = Fastify({
    logger: options.logger ?? false,
    // One log line per redirect is slow, and would record who visited what.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 8 * 1024,
    requestTimeout: 10_000,
    // Reject wrong types and unknown fields instead of quietly converting or dropping them.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  const clientIp = (request: FastifyRequest): string => {
    const header = options.clientIpHeader && request.headers[options.clientIpHeader];
    return typeof header === "string" && header ? header : request.ip;
  };

  const tooMany = (reply: FastifyReply, limiter: Limiter) =>
    reply.code(429).header("retry-after", limiter.retryAfterSeconds()).send({ error: "too many requests" });

  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not found" });

  const present = (link: Link) => ({
    code: link.code,
    shortUrl: `${publicBaseUrl}/${link.code}`,
    url: link.url,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
  });

  app.addHook("onRequest", async (_request, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
    });
  });

  app.setNotFoundHandler((_request, reply) => notFound(reply));

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof InvalidInput) return reply.code(400).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: error.message });
    request.log.error(error);
    return reply.code(500).send({ error: "internal error" });
  });

  // Anyone can ask, so everyone shares one answer for a few seconds instead of each reaching Postgres.
  let health: { ok: Promise<boolean>; until: number } | undefined;
  app.get("/health", async (_request, reply) => {
    if (!health || health.until <= Date.now()) {
      health = { ok: store.ping().then(() => true, () => false), until: Date.now() + HEALTH_TTL_MS };
    }
    const ok = await health.ok;
    return reply.code(ok ? 200 : 503).send({ ok });
  });

  app.get<{ Params: { code: string } }>("/:code", async (request, reply) => {
    const { code } = request.params;
    if (!isCode(code)) return notFound(reply);

    let target = resolver.peek(code);
    if (target === undefined) {
      // Links already in memory keep working for a blocked address; only new lookups stop.
      if (misses.blocked(clientIp(request))) return tooMany(reply, misses);
      target = await resolver.load(code);
    }

    if (!target || (target.expiresAt !== null && target.expiresAt <= Date.now())) {
      misses.hit(clientIp(request));
      return notFound(reply);
    }

    if (request.method === "GET") clicks.add(code);
    // Temporary, so browsers ask again and a deleted link really stops.
    return reply.redirect(target.url, 302);
  });

  app.register(
    async (api) => {
      api.addHook("onRequest", async (request, reply) => {
        const ip = clientIp(request);
        const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
        const valid = timingSafeEqual(createHash("sha256").update(token).digest(), tokenHash);
        if (valid) return;
        // Checked after the token, so someone sharing your address cannot lock you out.
        if (failedLogins.blocked(ip)) return tooMany(reply, failedLogins);
        failedLogins.hit(ip);
        return reply.code(401).header("www-authenticate", "Bearer").send({ error: "unauthorized" });
      });

      api.post<{ Body: { url: string; alias?: string; expiresAt?: string } }>(
        "/links",
        {
          schema: {
            body: {
              type: "object",
              required: ["url"],
              additionalProperties: false,
              properties: {
                url: { type: "string" },
                alias: { type: "string" },
                expiresAt: { type: "string" },
              },
            },
          },
        },
        async (request, reply) => {
          const { alias, expiresAt } = request.body;
          const url = parseDestination(request.body.url, ownHost);
          const expiry = expiresAt === undefined ? null : parseExpiry(expiresAt, Date.now());
          const fixedCode = alias === undefined ? null : parseAlias(alias);

          const reusable = !fixedCode && !expiry;

          let link: Link | null = null;
          for (let i = 0; !link && i < (fixedCode ? 1 : CREATE_ATTEMPTS); i++) {
            // Looked up on every try: when two requests race, the one that loses finds the winner's link.
            const existing = reusable ? await store.findReusable(url) : null;
            if (existing) return present(existing);
            link = await store.insert(fixedCode ?? randomCode(), url, expiry, reusable);
          }
          if (!link) {
            if (fixedCode) return reply.code(409).send({ error: "alias is already taken" });
            throw new Error("could not find a free code");
          }

          await resolver.created(link.code, { url: link.url, expiresAt: link.expiresAt?.getTime() ?? null });
          return reply.code(201).send(present(link));
        },
      );

      api.get<{ Querystring: { limit?: string; before?: string } }>(
        "/links",
        {
          schema: {
            querystring: {
              type: "object",
              additionalProperties: false,
              properties: {
                limit: { type: "string", pattern: "^([1-9]|[1-9][0-9]|100)$" },
                before: { type: "string", pattern: "^[0-9]{1,18}$" },
              },
            },
          },
        },
        async (request) => {
          const limit = Number(request.query.limit ?? 50);
          const links = await store.list(limit, request.query.before ?? null);
          return { links: links.map(present), next: links.length === limit ? links.at(-1)!.id : null };
        },
      );

      api.get<{ Params: { code: string } }>("/links/:code", async (request, reply) => {
        const link = isCode(request.params.code) ? await store.get(request.params.code) : null;
        if (!link) return notFound(reply);
        return { ...present(link), clicks: link.clicks, daily: link.daily };
      });

      api.delete<{ Params: { code: string } }>("/links/:code", async (request, reply) => {
        const { code } = request.params;
        if (!isCode(code)) return notFound(reply);
        const removed = await store.remove(code);
        // Runs even if it was already deleted, so a retry can finish clearing the cache.
        await resolver.removed(code);
        return removed ? reply.code(204).send() : notFound(reply);
      });
    },
    { prefix: "/api" },
  );

  return app;
}
