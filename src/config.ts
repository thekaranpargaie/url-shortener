export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string | undefined;
  tokenHash: string;
  publicBaseUrl: string;
  clientIpHeader: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };

  const tokenHash = required("API_TOKEN_HASH").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
    throw new Error("API_TOKEN_HASH must be a SHA-256 hash in hex. Run: npm run token");
  }

  const base = new URL(required("PUBLIC_BASE_URL"));
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new Error("PUBLIC_BASE_URL must start with http:// or https://");
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT is not valid");

  return {
    port,
    databaseUrl: required("DATABASE_URL"),
    redisUrl: env.REDIS_URL?.trim() || undefined,
    tokenHash,
    publicBaseUrl: base.origin,
    clientIpHeader: env.CLIENT_IP_HEADER?.trim().toLowerCase() || undefined,
  };
}
