import { createHash, randomBytes } from "node:crypto";

const token = randomBytes(32).toString("base64url");
console.log(`Token, keep it in your password manager:  ${token}`);
console.log(`API_TOKEN_HASH, set it on the server:     ${createHash("sha256").update(token).digest("hex")}`);
