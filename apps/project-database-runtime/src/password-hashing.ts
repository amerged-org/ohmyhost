import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { CustomerPasswordUnavailable } from "@ohmyhost/customer-runtime";

export const PASSWORD_HASH_UNAVAILABLE: CustomerPasswordUnavailable = Object.freeze({
  status: 503,
  code: "password_hash_unavailable",
  retry_after_seconds: 60,
});

const SCRYPT = { N: 16384, r: 16, p: 1, maxmem: 64 * 1024 * 1024 };
const PBKDF2_PREFIX = "pbkdf2-sha256-v1$160000$";
// Only these final base64url characters encode zero padding bits for 16 and 32 bytes.
const PBKDF2_FIELDS = /^[A-Za-z0-9_-]{21}[AQgw]\$[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export function isSupportedPasswordHash(hash: string): boolean {
  if (hash.length === 161) return /^[0-9a-f]{32}:[0-9a-f]{128}$/u.test(hash);
  return (
    hash.length === PBKDF2_PREFIX.length + 22 + 1 + 43 &&
    hash.startsWith(PBKDF2_PREFIX) &&
    PBKDF2_FIELDS.test(hash.slice(PBKDF2_PREFIX.length))
  );
}

function derive(password: string, salt: string): Buffer {
  return scryptSync(password.normalize("NFKC"), salt, 64, SCRYPT);
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${derive(password, salt).toString("hex")}`;
}

/** ProjectDatabaseService admits only the two canonical stored representations. */
export function verifyPassword(password: string, hash: string): boolean {
  if (hash.startsWith(PBKDF2_PREFIX)) {
    const fields = hash.slice(PBKDF2_PREFIX.length);
    const salt = Buffer.from(fields.slice(0, 22), "base64url");
    const expected = Buffer.from(fields.slice(23), "base64url");
    // Hosted Workers restrict native PBKDF2 to 100,000 iterations. Keep the stored work factor.
    const digest = pbkdf2(sha256, password.normalize("NFKC"), salt, { c: 160000, dkLen: 32 });
    return timingSafeEqual(digest, expected);
  }
  const salt = hash.slice(0, 32);
  return timingSafeEqual(derive(password, salt), Buffer.from(hash.slice(33), "hex"));
}
