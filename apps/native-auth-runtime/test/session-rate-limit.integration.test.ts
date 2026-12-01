import { createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { startTestPostgres } from "../../control-api/test/postgres.js";
import { createNativePasswordHandler } from "../src/password-handler.js";
import {
  createNativePasswordRateLimiter,
  nativeSessionRateAddress,
  nativeSessionRateIdentity,
} from "../src/rate-limit.js";

it("keys private session checks to the decoded session cookie and ignores siblings", () => {
  const session = "__Host-omh_native.session_token=fixture.signature%3D"; // gitleaks:allow -- disposable local test cookie
  const otherCookies = `__Secure-omh_native.session_token=sibling; analytics=changed; ${session}; theme=dark`;
  const toRequest = (cookie: string) =>
    new Request("https://native-auth.example.test", { headers: { cookie } });
  expect(nativeSessionRateIdentity(toRequest(otherCookies))).toBe(
    nativeSessionRateIdentity(toRequest(session)),
  );
  expect(nativeSessionRateAddress(otherCookies)).toBe(nativeSessionRateAddress(session));
  expect(nativeSessionRateAddress(session.replace("%3D", "="))).toBe(
    nativeSessionRateAddress(session),
  );
  expect(nativeSessionRateAddress(session.replace("fixture", "different"))).not.toBe(
    nativeSessionRateAddress(session),
  );
  for (const alias of ["__Secure-omh_native", "omh_native"])
    expect(nativeSessionRateAddress(session.replace("__Host-omh_native", alias))).toBe(
      nativeSessionRateAddress(session),
    );
});

it("rejects unsigned and invalid session cookies before limiter or pool access", async () => {
  const pool = new Pool();
  const connect = vi.spyOn(pool, "connect").mockImplementation(() => {
    throw new Error("unexpected_database_access");
  });
  const admitAttempt = vi.fn(async () => false);
  const fixtureKey = "a".repeat(32);
  const handler = createNativePasswordHandler({
    pool,
    canonicalOrigin: "https://native-auth.example.test",
    applicationName: "Test",
    secret: fixtureKey,
    ports: {
      admitAttempt,
      deliverMail: async () => {},
      currentAuthority: async () => null,
      sealMail: async () => new Uint8Array([1]),
    },
  });
  for (const value of [
    "unsigned",
    "malformed.%ZZ",
    `invalid.${Buffer.alloc(32).toString("base64")}`,
  ])
    await expect(
      handler.validateSession(`__Host-omh_native.session_token=${value}; theme=blue`),
    ).resolves.toBeNull();
  expect(admitAttempt).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();

  const sessionId = "signed-session-fixture";
  const signature = createHmac("sha256", fixtureKey).update(sessionId).digest("base64");
  admitAttempt.mockResolvedValue(true);
  await expect(
    handler.validateSession(
      `__Host-omh_native.session_token=${encodeURIComponent(`${sessionId}.${signature}`)}; theme=green`,
    ),
  ).rejects.toThrow("unexpected_database_access");
  expect(admitAttempt).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledOnce();
});

it("keeps private session checks of one realm from sharing one rate-limit identity", async () => {
  const db = await startTestPostgres();
  const schema = `native_session_limit_${randomUUID().replaceAll("-", "")}`;
  const connectionString = db.pool.options.connectionString;
  if (!connectionString) throw new Error("missing_test_postgres_url");
  await db.pool.query(`create schema ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  try {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    await pool.query(
      await readFile(new URL("../migrations/003-social-flow.sql", import.meta.url), "utf8"),
    );
    await pool.query(
      "insert into native_realm_policy (enabled, revocation_epoch, configuration_revision) values (true, 1, 1)",
    );
    const origin = "https://native-auth.example.test";
    const limiter = createNativePasswordRateLimiter({
      pool,
      secret: "private-rate-limit-secret-32-characters",
      // Each private session check is charged to the cookie it presents, as in production.
      trustedClientIdentity: async (request) => nativeSessionRateIdentity(request),
    });
    const fixtureKey = "a".repeat(32);
    const handler = createNativePasswordHandler({
      pool,
      canonicalOrigin: origin,
      applicationName: "Test",
      secret: fixtureKey,
      ports: {
        admitAttempt: (request) => limiter.admitAttempt(request),
        isProviderUsable: async () => true,
        deliverMail: async () => {},
        currentAuthority: async () => ({
          enabled: true,
          revocationEpoch: 1,
          configurationRevision: 1,
          signupMode: "open",
        }),
        sealMail: async () => new Uint8Array([1]),
      },
    });
    // Simulate signatures from already-expired sessions without provisioning 150 accounts.
    for (let check = 0; check < 150; check++) {
      const sessionId = randomUUID();
      const signature = createHmac("sha256", fixtureKey).update(sessionId).digest("base64");
      expect(
        await handler.validateSession(
          `__Host-omh_native.session_token=${encodeURIComponent(`${sessionId}.${signature}`)}`,
        ),
      ).toBeNull();
    }
  } finally {
    await pool.end();
    await db.pool.query(`drop schema ${schema} cascade`);
    await db.stop();
  }
}, 60_000);
