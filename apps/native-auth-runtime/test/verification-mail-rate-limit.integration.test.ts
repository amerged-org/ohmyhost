import { createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { startTestPostgres } from "../../control-api/test/postgres.js";
import { createNativePasswordRateLimiter } from "../src/rate-limit.js";

it("limits verification mail per normalized email and applies strict mutation budgets", async () => {
  const db = await startTestPostgres();
  const schema = `native_verification_limit_${randomUUID().replaceAll("-", "")}`;
  const connectionString = db.pool.options.connectionString;
  if (!connectionString) throw new Error("missing_test_postgres_url");
  await db.pool.query(`create schema ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  try {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    await pool.query(
      await readFile(new URL("../migrations/003-social-flow.sql", import.meta.url), "utf8"),
    );
    const origin = "https://native-auth.example.test";
    const secret = "private-rate-limit-secret-32-characters";
    const limiter = createNativePasswordRateLimiter({
      pool,
      secret,
      trustedClientIdentity: async (request) => request.headers.get("x-test-client") ?? "",
    });
    const send = (client: string, email = "pending@example.test") =>
      limiter.admitAttempt(
        new Request(`${origin}/api/auth/v1/send-verification-email`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-client": client },
          body: JSON.stringify({ email }),
        }),
      );
    const admitted = [];
    for (let attempt = 0; attempt < 4; attempt++) admitted.push(await send("client-a"));
    expect(admitted).toEqual([true, true, true, false]);
    expect(await send("client-b", " Pending@Example.Test ")).toBe(false);
    expect(await send("client-b", "different@example.test")).toBe(true);
    for (const [path, maximum] of [
      ["/change-password", 5],
      ["/reauthenticate", 5],
      ["/enroll-recovery", 3],
    ] as const) {
      const attempts = [];
      for (let number = 0; number <= maximum; number++)
        attempts.push(
          await limiter.admitAttempt(
            new Request(`${origin}/api/auth/v1${path}`, {
              method: "POST",
              headers: { "x-test-client": "client-c" },
            }),
          ),
        );
      expect(attempts).toEqual([...Array<boolean>(maximum).fill(true), false]);
    }
    const token = randomUUID();
    const signature = createHmac("sha256", secret).update(token).digest("base64");
    const cookie = `__Host-omh_native.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
    const enroll = (client: string) =>
      limiter.admitAttempt(
        new Request(`${origin}/api/auth/v1/enroll-recovery`, {
          method: "POST",
          headers: { cookie: `${cookie}; theme=${client}`, "x-test-client": client },
        }),
      );
    expect(await enroll("client-one")).toBe(true);
    expect(await enroll("client-two")).toBe(true);
    expect(await enroll("client-three")).toBe(true);
    expect(await enroll("client-four")).toBe(false);
  } finally {
    await pool.end();
    await db.pool.query(`drop schema ${schema} cascade`);
    await db.stop();
  }
}, 60_000);
