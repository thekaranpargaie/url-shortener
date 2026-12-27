import { randomInt } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const CODE_LENGTH = 7;
const CODE_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const MAX_URL_LENGTH = 2048;
const RESERVED = new Set(["api", "health"]);

export class InvalidInput extends Error {}

/** 62^7 is about 3.5 trillion codes, drawn from a cryptographic source so they cannot be predicted. */
export function randomCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export const isCode = (value: string): boolean => CODE_PATTERN.test(value);

export function parseAlias(value: string): string {
  if (!isCode(value)) {
    throw new InvalidInput("alias must be 3 to 32 letters, digits, hyphens or underscores");
  }
  if (RESERVED.has(value.toLowerCase())) throw new InvalidInput("alias is reserved");
  return value;
}

export function parseDestination(value: string, ownHost: string): string {
  if (value.length > MAX_URL_LENGTH) throw new InvalidInput("url is too long");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidInput("url is not valid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new InvalidInput("url must start with http:// or https://");
  }
  // https://google.com@evil.example reads as Google but goes to evil.example.
  if (url.username || url.password) throw new InvalidInput("url must not contain a username or password");
  // Linking to ourselves allows redirect loops.
  if (url.host === ownHost) throw new InvalidInput("url must not point to this service");
  // Escaping can make the parsed form longer than what was sent.
  if (url.href.length > MAX_URL_LENGTH) throw new InvalidInput("url is too long");
  return url.href;
}

export function parseExpiry(value: string, now: number): Date {
  // Require a time zone, so the same input never means different moments.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new InvalidInput("expiresAt must be an ISO 8601 date and time with a time zone");
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new InvalidInput("expiresAt is not a real date");
  if (time <= now) throw new InvalidInput("expiresAt must be in the future");
  return new Date(time);
}
