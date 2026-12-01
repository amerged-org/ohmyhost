import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { CatalogContext } from "../../control-store/src/catalog/common.js";
import {
  advanceWorkosSignupSweep,
  claimWorkosOnboardingMembership,
  claimWorkosOnboardingOrganization,
  isPendingWorkosOnboardingMembership,
  readWorkosSignupSweep,
  recordWorkosSignupRetry,
} from "../../control-store/src/catalog/identity/workos-onboarding.js";
import type { D1Database } from "../../control-store/src/d1-types.js";

import type { WorkosPollResult } from "../src/poller.js";
import type {
  OnboardingCompleteInput,
  OnboardingPrepareInput,
} from "../src/onboarding-persistence.js";
import worker, {
  createWorkosManagementWorkerEntrypoint,
  SCHEDULED_POLL_BUDGET_MS,
  SCHEDULED_POLL_MAX_CONSECUTIVE_FAILURES,
  SCHEDULED_POLL_MAX_EVENTS,
  SignupFeedbackRecipientsService,
} from "../src/worker-main.js";

// Host-runtime adapter only; the entrypoint is exercised with real parsing and composition.
vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      _context: unknown,
      protected readonly env: unknown,
    ) {}
  },
}));

const capabilityBindings = {
  WORKOS_DEPLOYMENT: "development",
  MANAGEMENT_ARTIFACT_SHA256: "a".repeat(64),
  CF_VERSION_METADATA: {
    id: "095f00a7-23a7-43b7-a227-e4c97cab5f22",
    tag: "a".repeat(64),
    timestamp: "2026-08-19T10:00:00.000Z",
  },
  WORKOS_AUTHKIT_DOMAIN: "https://sandbox.authkit.app",
  WORKOS_CONNECT_APPLICATION_ID: "app_test",
  WORKOS_CONNECT_CLIENT_ID: "client_test",
  WORKOS_CONNECT_CLIENT_SECRET: "connect_test_private_value",
  CONTROL_RUNTIME: {},
} as const;

const scheduledAt = Date.parse("2026-08-19T10:01:00.000Z");
const sweepAt = Date.parse("2026-08-19T04:00:00.000Z");
const fixtureClaimToken = [8, 4, 4, 4, 12]
  .map((length, index) => (index === 2 ? "4" : index === 3 ? "8" : "").padEnd(length, "0"))
  .join("-");

function signupFixture(failMembershipFor?: string, failOrganizationFor?: string) {
  // Run the real signup checkpoint commands on SQLite without a listening Miniflare server.
  const sqlite = new DatabaseSync(":memory:");
  onTestFinished(() => sqlite.close());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(scheduledAt);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  sqlite.exec(
    readFileSync(
      new URL("../../control-store/migrations/core/0977_workos_signup_sweep.sql", import.meta.url),
      "utf8",
    ),
  );
  sqlite.exec(`CREATE TABLE user_signup (workos_user_id TEXT PRIMARY KEY, first_request_id TEXT);
    CREATE TABLE onboarding_requests (request_id TEXT PRIMARY KEY, workos_user_id TEXT,
      workos_organization_id TEXT, organization_attempted INTEGER, membership_attempted INTEGER,
      organization_id TEXT);`);
  function prepare(sql: string, bindings: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    const named = /\?[1-9]/u.test(sql)
      ? Object.fromEntries(bindings.map((value, index) => [`?${index + 1}`, value]))
      : null;
    const execute = () => {
      if (statement.columns().length > 0) {
        const results = named ? statement.all(named) : statement.all(...bindings);
        return { success: true, results, meta: { changes: 0 } };
      }
      const result = named ? statement.run(named) : statement.run(...bindings);
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    };
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: async () => (named ? statement.get(named) : statement.get(...bindings)) ?? null,
      run: async () => execute(),
      execute,
    };
  }
  const db = {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  const context = {
    directory: db,
    router: { routeShard: async () => ({ db }) },
  } as unknown as CatalogContext;
  const state = () => readWorkosSignupSweep(context, { limit: 20 });
  const events: { id: string; created_at: string; event: string; data: { user_id: string } }[] = [];
  const eventQueries: URLSearchParams[] = [];
  const userReads: string[] = [];
  const prepareErrors = new Map<string, string>();
  const requestIds = new Map<string, string>();
  const organizationKeys: (string | null)[] = [];
  const membershipKeys: (string | null)[] = [];
  const organizations = new Map<string, object>();
  const memberships = new Map<string, { organization_id: string; user_id: string }>();
  const completeWorkosOnboarding = vi.fn(
    async ({ request, requestId }: OnboardingCompleteInput) => {
      sqlite
        .prepare("UPDATE onboarding_requests SET organization_id=? WHERE request_id=?")
        .run(requestId, requestId);
      return { id: requestId, name: request.name };
    },
  );
  const entrypoint = createWorkosManagementWorkerEntrypoint({
    fetcher: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/events") {
        eventQueries.push(url.searchParams);
        const after = url.searchParams.get("after");
        const start = after === null ? 0 : events.findIndex((event) => event.id === after) + 1;
        const firstEvent = events[start];
        if (firstEvent?.id === "event_missing_id") {
          return Response.json({
            data: [{ ...firstEvent, id: null }],
            list_metadata: { after: firstEvent.id },
          });
        }
        const limit = Number(url.searchParams.get("limit"));
        // A page can include a malformed record in addition to the requested items.
        const end = start + limit + (firstEvent?.id === "invalid cursor" ? 1 : 0);
        return Response.json({
          data: events.slice(start, end),
          list_metadata: { after: end < events.length ? events[end - 1]?.id : null },
        });
      }
      const id = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.startsWith("/user_management/users/")) {
        userReads.push(id);
        return Response.json({ id, email_verified: id !== "user_unverified" });
      }
      if (url.pathname.startsWith("/organizations/external_id/")) {
        const organization = organizations.get(id);
        return organization ? Response.json(organization) : new Response(null, { status: 404 });
      }
      if (url.pathname === "/organizations" && request.method === "POST") {
        const body = (await request.json()) as { external_id: string };
        organizationKeys.push(request.headers.get("Idempotency-Key"));
        if (
          failOrganizationFor &&
          body.external_id === requestIds.get(failOrganizationFor) &&
          organizationKeys.length === 1
        )
          return new Response(null, { status: 503 });
        const organization = { ...body, id: `org_${body.external_id}` };
        organizations.set(body.external_id, organization);
        return Response.json(organization);
      }
      if (url.pathname === "/user_management/organization_memberships") {
        if (request.method === "GET") {
          const membership = memberships.get(url.searchParams.get("user_id") ?? "");
          return Response.json({
            data: membership ? [membership] : [],
            list_metadata: { after: null },
          });
        }
        const body = (await request.json()) as {
          organization_id: string;
          user_id: string;
          role_slug: string;
        };
        membershipKeys.push(request.headers.get("Idempotency-Key"));
        const membership = {
          ...body,
          status: "active",
          roles: [{ slug: body.role_slug }],
          updated_at: new Date(scheduledAt).toISOString(),
        };
        memberships.set(body.user_id, membership);
        return body.user_id === failMembershipFor
          ? Response.json({ detail: "provider-private-detail" }, { status: 503 })
          : Response.json(membership);
      }
      throw new Error(`Unexpected provider fixture path: ${url.pathname}`);
    },
    runtimeFactory: () => ({
      graph: {
        poller: {
          pollOne: async () => ({ outcome: "idle" }),
          recoverOneExpiredFinalClaim: async () => null,
        },
      },
      handler: { fetch: vi.fn() },
    }),
  });
  const bindings = {
    ...capabilityBindings,
    WORKOS_MANAGEMENT_CREDENTIAL: "sk_test_private_management_value",
    CONTROL_RUNTIME: {
      readWorkosSignupSweep: (input: unknown) => readWorkosSignupSweep(context, input),
      advanceWorkosSignupSweep: (input: unknown) => advanceWorkosSignupSweep(context, input),
      recordWorkosSignupRetry: (input: unknown) => recordWorkosSignupRetry(context, input),
      isPendingWorkosOnboardingMembership: (input: unknown) =>
        isPendingWorkosOnboardingMembership(context, input),
      prepareWorkosOnboarding: async ({ request }: OnboardingPrepareInput) => {
        const code = prepareErrors.get(request.userId);
        if (code !== undefined) throw new Error(code);
        const requestId =
          requestIds.get(request.userId) ?? String(requestIds.size + 1).padStart(26, "0");
        requestIds.set(request.userId, requestId);
        sqlite
          .prepare("INSERT OR IGNORE INTO user_signup VALUES (?, ?)")
          .run(request.userId, requestId);
        sqlite
          .prepare("INSERT OR IGNORE INTO onboarding_requests VALUES (?, ?, NULL, 0, 0, NULL)")
          .run(requestId, request.userId);
        const row = sqlite
          .prepare(
            `SELECT workos_organization_id, organization_id, organization_attempted, membership_attempted
             FROM onboarding_requests WHERE request_id=?`,
          )
          .get(requestId);
        if (!row) throw new Error("Missing fixture onboarding request");
        return {
          request,
          row: {
            ...row,
            organization_attempted: row["organization_attempted"] === 1,
            membership_attempted: row["membership_attempted"] === 1,
            request_id: requestId,
            name: request.name,
            signup_source: request.signupSource,
            request_digest: "a".repeat(64),
          },
        };
      },
      claimWorkosOnboardingOrganization: (input: unknown) =>
        claimWorkosOnboardingOrganization(context, input),
      recordWorkosOnboardingOrganization: async ({
        requestId,
        workosOrganizationId,
      }: {
        requestId: string;
        workosOrganizationId: string;
      }) => {
        sqlite
          .prepare("UPDATE onboarding_requests SET workos_organization_id=? WHERE request_id=?")
          .run(workosOrganizationId, requestId);
      },
      claimWorkosOnboardingMembership: (input: unknown) =>
        claimWorkosOnboardingMembership(context, input),
      completeWorkosOnboarding,
    },
  };
  return {
    addEvent: (
      id: string,
      userId: string,
      event = "authentication.oauth_succeeded",
      createdAt = scheduledAt - 4 * 60_000,
    ) =>
      events.push({
        id,
        event,
        data: { user_id: userId },
        created_at: new Date(createdAt).toISOString(),
      }),
    scheduled: () =>
      entrypoint.scheduled({ cron: "*/1 * * * *", scheduledTime: sweepAt }, bindings),
    state,
    eventQueries,
    completeWorkosOnboarding,
    prepareErrors,
    userReads,
    organizationKeys,
    membershipKeys,
  };
}

describe("Cloudflare workos-management entrypoint", () => {
  it("creates a verified user's workspace across pages and skips malformed events", async () => {
    const fixture = signupFixture();
    fixture.addEvent("event_missing_id", "user_missing_id");
    fixture.addEvent("invalid cursor", "user_skipped");
    for (let event = 0; event < 20; event++)
      fixture.addEvent(`event_unverified_${event}`, "user_unverified");
    fixture.addEvent(
      "event_signed_in",
      "user_signup",
      "authentication.email_verification_succeeded",
    );
    fixture.addEvent("event_duplicate_user", "user_signup");

    expect(await fixture.scheduled()).toMatchObject({ ok: true });
    expect(fixture.completeWorkosOnboarding).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        request: {
          initial: true,
          userId: "user_signup",
          sessionId: null,
          name: "My workspace",
          signupSource: "direct",
          idempotencyKey: "initial-workspace:user_signup",
        },
      }),
    );
    expect(fixture.userReads).toEqual(["user_unverified", "user_signup"]);
    expect(fixture.eventQueries[0]?.has("after")).toBe(false);
    expect(fixture.eventQueries[0]?.get("events")?.split(",")).toEqual([
      "authentication.magic_auth_succeeded",
      "authentication.oauth_succeeded",
      "authentication.password_succeeded",
      "authentication.passkey_succeeded",
      "authentication.sso_succeeded",
      "authentication.mfa_succeeded",
      "authentication.email_verification_succeeded",
    ]);
    expect(fixture.eventQueries[1]?.get("after")).toBe("event_missing_id");
    expect(fixture.eventQueries[2]?.get("after")).toBe("event_unverified_19");
    expect(await fixture.state()).toEqual({ cursor: "event_duplicate_user", retries: [] });

    expect(await fixture.scheduled()).toMatchObject({ ok: true });
    expect(fixture.eventQueries.at(-1)?.get("after")).toBe("event_duplicate_user");
    expect(fixture.completeWorkosOnboarding).toHaveBeenCalledOnce();
  });

  it("keeps recent sign-ins behind the cursor until their referral grace period passes", async () => {
    const fixture = signupFixture();
    fixture.addEvent("event_first", "user_signup", "authentication.oauth_succeeded", scheduledAt);
    await fixture.scheduled();
    expect(await fixture.state()).toEqual({ cursor: null, retries: [] });
    expect(fixture.userReads).toEqual([]);

    vi.setSystemTime(scheduledAt + 3 * 60_000 + 1);
    fixture.addEvent(
      "event_second",
      "user_second",
      "authentication.email_verification_succeeded",
      scheduledAt + 60_000,
    );
    await fixture.scheduled();
    expect(await fixture.state()).toEqual({ cursor: "event_first", retries: [] });
    expect(fixture.userReads).toEqual(["user_signup"]);

    vi.setSystemTime(scheduledAt + 4 * 60_000 + 1);
    await fixture.scheduled();
    expect(fixture.eventQueries.at(-1)?.get("after")).toBe("event_first");
    expect(await fixture.state()).toEqual({ cursor: "event_second", retries: [] });
    expect(fixture.userReads).toEqual(["user_signup", "user_second"]);
  });

  it("retries transient failures and clears retries that become final", async () => {
    const fixture = signupFixture("user_signup_retry");
    for (const code of ["forbidden", "invalid_request", "idempotency_key_reused"]) {
      fixture.prepareErrors.set(`user_${code}`, code);
      fixture.addEvent(`event_${code}`, `user_${code}`);
    }
    fixture.addEvent("event_retry", "user_signup_retry");
    fixture.prepareErrors.set("user_signup_final", "service_unavailable");
    fixture.addEvent("event_final", "user_signup_final");
    fixture.addEvent("event_healthy", "user_signup_healthy");
    expect(await fixture.scheduled()).toMatchObject({ ok: true });
    expect(await fixture.state()).toEqual({
      cursor: "event_healthy",
      retries: [
        expect.objectContaining({ userId: "user_signup_final" }),
        expect.objectContaining({ userId: "user_signup_retry" }),
      ],
    });
    expect(
      fixture.completeWorkosOnboarding.mock.calls.map(([input]) => input.request.userId),
    ).toEqual(["user_signup_healthy"]);

    fixture.prepareErrors.set("user_signup_final", "forbidden");
    expect(await fixture.scheduled()).toMatchObject({ ok: true });
    expect(fixture.eventQueries[1]?.get("after")).toBe("event_healthy");
    expect(fixture.userReads).toEqual([
      "user_forbidden",
      "user_invalid_request",
      "user_idempotency_key_reused",
      "user_signup_retry",
      "user_signup_final",
      "user_signup_healthy",
      "user_signup_final",
      "user_signup_retry",
    ]);
    expect(
      fixture.completeWorkosOnboarding.mock.calls.map(([input]) => input.request.userId),
    ).toEqual(["user_signup_healthy", "user_signup_retry"]);
    expect((await fixture.state()).retries).toEqual([]);
  });

  it("retries claimed provider writes on the next signup sweep with stable idempotency keys", async () => {
    const userId = "user_signup_claimed";
    const requestId = "00000000000000000000000001";
    const fixture = signupFixture(undefined, userId);
    fixture.addEvent("event_claimed", userId);

    await fixture.scheduled();
    expect((await fixture.state()).retries).toEqual([expect.objectContaining({ userId })]);
    expect(fixture.completeWorkosOnboarding).not.toHaveBeenCalled();

    await fixture.scheduled();
    expect(fixture.organizationKeys).toEqual([requestId, requestId]);
    expect(fixture.membershipKeys).toEqual([`${requestId}:membership`]);
    expect(fixture.completeWorkosOnboarding).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId, workosOrganizationId: `org_${requestId}` }),
    );
    expect((await fixture.state()).retries).toEqual([]);
  });

  it("resolves feedback recipients only through the exact private claim capability", async () => {
    const claim = { userId: "user_123", claimToken: fixtureClaimToken };
    const isSignupFeedbackClaim = vi.fn().mockResolvedValue(true);
    const fetcher = vi.fn(async () =>
      Response.json({
        object: "user",
        id: claim.userId,
        email_verified: true,
        email: "person@example.test",
        first_name: "Sam",
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      const Entry = SignupFeedbackRecipientsService as unknown as new (
        context: unknown,
        env: unknown,
      ) => SignupFeedbackRecipientsService;
      const service = new Entry(
        {},
        {
          ...capabilityBindings,
          WORKOS_MANAGEMENT_CREDENTIAL: "sk_test_private_management_value",
          CONTROL_RUNTIME: { isSignupFeedbackClaim },
        },
      );
      await expect(service.resolve(claim)).resolves.toEqual({
        eligible: true,
        email: "person@example.test",
        firstName: "Sam",
      });
      expect(isSignupFeedbackClaim).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("composes the read-only WorkOS transport and the private RPC over the service binding", async () => {
    const secret = "sk_test_private_management_value";
    const entrypoint = createWorkosManagementWorkerEntrypoint({
      fetcher: async (request) => {
        expect(request.headers.get("authorization")).toBe(`Bearer ${secret}`);
        return request.url.includes("organization_memberships")
          ? new Response(
              JSON.stringify({ object: "list", data: [], list_metadata: { after: null } }),
            )
          : new Response(
              JSON.stringify({
                id: "org_01",
                name: "Example",
                created_at: "2026-08-19T08:00:00.000Z",
                updated_at: "2026-08-19T09:00:00.000Z",
              }),
            );
      },
    });
    const response = await entrypoint.fetch(
      new Request("https://internal/rpc", {
        method: "POST",
        body: JSON.stringify({
          method: "organizations.get_current_snapshot",
          requestId: "request_1",
          payload: { workosOrganizationId: "org_01" },
        }),
      }),
      { WORKOS_MANAGEMENT_CREDENTIAL: secret, ...capabilityBindings },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-ohmyhost-management-artifact-sha256")).toBe("a".repeat(64));
    expect(response.headers.get("x-ohmyhost-cloudflare-version-id")).toBe(
      "095f00a7-23a7-43b7-a227-e4c97cab5f22",
    );
    expect(await response.text()).not.toContain(secret);
  });

  it("drains a bounded batch of durable poll claims per scheduled invocation, recovery first", async () => {
    const acknowledged = { outcome: "acknowledged" as const, eventId: "event", changedScope: "o" };
    const failed = {
      outcome: "retry_scheduled" as const,
      eventId: "event",
      errorCode: "WORKOS_UNAVAILABLE",
    };
    const run = async (results: (() => WorkosPollResult) | readonly WorkosPollResult[]) => {
      const recoverOneExpiredFinalClaim = vi.fn(async () => ({
        outcome: "reconciliation_required" as const,
        eventId: "event_expired",
        errorCode: "WORKOS_LEASE_EXPIRED",
      }));
      let index = 0;
      const pollOne = vi.fn(async () =>
        typeof results === "function"
          ? results()
          : (results[index++] ?? ({ outcome: "idle" } as const)),
      );
      const entrypoint = createWorkosManagementWorkerEntrypoint({
        fetcher: async () => Response.json({ data: [] }),
        runtimeFactory: vi.fn(() => ({
          graph: { poller: { pollOne, recoverOneExpiredFinalClaim } },
          handler: { fetch: vi.fn() },
        })),
      });
      const outcome = await entrypoint.scheduled(
        { cron: "*/1 * * * *", scheduledTime: scheduledAt },
        {
          WORKOS_MANAGEMENT_CREDENTIAL: "sk_test_private_management_value",
          ...capabilityBindings,
          CONTROL_RUNTIME: { readWorkosSignupSweep: async () => ({ cursor: null, retries: [] }) },
        },
      );
      expect(recoverOneExpiredFinalClaim.mock.invocationCallOrder[0]).toBeLessThan(
        pollOne.mock.invocationCallOrder[0] ?? 0,
      );
      return { outcome, polls: pollOne.mock.calls.length };
    };

    // An idle queue is one claim; a queue with work is drained until it is idle.
    expect(await run([])).toEqual({
      outcome: {
        ok: true,
        recovery: {
          outcome: "reconciliation_required",
          eventId: "event_expired",
          errorCode: "WORKOS_LEASE_EXPIRED",
        },
        poll: { outcome: "idle" },
        polled: 0,
      },
      polls: 1,
    });
    expect(await run([acknowledged, acknowledged, acknowledged])).toMatchObject({
      outcome: { poll: acknowledged, polled: 3 },
      polls: 4,
    });
    // Never more than the event budget, however deep the queue is.
    expect(await run(() => acknowledged)).toMatchObject({
      outcome: { polled: SCHEDULED_POLL_MAX_EVENTS },
      polls: SCHEDULED_POLL_MAX_EVENTS,
    });
    // A provider outage stops the run after a few failures instead of spending an attempt of every queued event;
    // an acknowledgement in between resets the count, so a single poisoned event never stops the drain.
    expect(await run(() => failed)).toMatchObject({
      outcome: { poll: failed, polled: SCHEDULED_POLL_MAX_CONSECUTIVE_FAILURES },
      polls: SCHEDULED_POLL_MAX_CONSECUTIVE_FAILURES,
    });
    expect(
      await run([failed, failed, acknowledged, failed, failed, acknowledged, acknowledged]),
    ).toMatchObject({ outcome: { polled: 7 }, polls: 8 });
    // The run ends when its time budget is spent, so it never overlaps the next minute's run.
    vi.useFakeTimers({ toFake: ["Date"], now: scheduledAt });
    try {
      expect(
        await run(() => {
          vi.setSystemTime(Date.now() + SCHEDULED_POLL_BUDGET_MS / 2 + 1);
          return acknowledged;
        }),
      ).toMatchObject({ outcome: { polled: 2 }, polls: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls every minute and sweeps signups only in the 04:00 UTC tick", async () => {
    const secret = "sk_test_private_management_value";
    const pollOne = vi.fn(async () => {
      throw new Error(`provider rejected ${secret}`);
    });
    const fetcher = vi.fn(async () => Response.json({ data: [] }));
    const entrypoint = createWorkosManagementWorkerEntrypoint({
      fetcher,
      runtimeFactory: () => ({
        graph: { poller: { pollOne, recoverOneExpiredFinalClaim: async () => null } },
        handler: { fetch: vi.fn() },
      }),
    });

    const bindings = {
      ...capabilityBindings,
      WORKOS_MANAGEMENT_CREDENTIAL: secret,
      CONTROL_RUNTIME: { readWorkosSignupSweep: async () => ({ cursor: null, retries: [] }) },
    };
    const minute = await entrypoint.scheduled(
      { cron: "*/1 * * * *", scheduledTime: scheduledAt },
      bindings,
    );
    expect(minute).toEqual({ ok: false, error: { code: "unavailable" } });
    expect(JSON.stringify(minute)).not.toContain(secret);
    expect(pollOne).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();

    const daily = await entrypoint.scheduled(
      { cron: "*/1 * * * *", scheduledTime: sweepAt },
      bindings,
    );
    expect(daily).toMatchObject({ ok: true });
    expect(pollOne).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringMatching(/^https:\/\/api\.workos\.com\/events\?/u),
      }),
    );
  });

  it("does not claim new work when the bounded recovery scan fails", async () => {
    const pollOne = vi.fn(async () => ({ outcome: "idle" as const }));
    const entrypoint = createWorkosManagementWorkerEntrypoint({
      fetcher: async () => new Response("{}"),
      runtimeFactory: () => ({
        graph: {
          poller: {
            pollOne,
            recoverOneExpiredFinalClaim: async () => {
              throw new Error("database detail must not escape");
            },
          },
        },
        handler: { fetch: vi.fn() },
      }),
    });

    await expect(
      entrypoint.scheduled(
        { cron: "*/1 * * * *", scheduledTime: scheduledAt },
        { WORKOS_MANAGEMENT_CREDENTIAL: "sk_test_private_management_value", ...capabilityBindings },
      ),
    ).resolves.toEqual({ ok: false, error: { code: "unavailable" } });
    expect(pollOne).not.toHaveBeenCalled();
  });

  it("keeps the default Worker entrypoint private and read-only", async () => {
    const secret = "sk_test_default_worker_value";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (request: Request) => {
        const url = new URL(request.url);
        if (url.origin === "https://sandbox.authkit.app") {
          if (url.pathname === "/.well-known/openid-configuration") {
            return new Response(
              JSON.stringify({ issuer: url.origin, token_endpoint: `${url.origin}/oauth2/token` }),
            );
          }
          return new Response(
            JSON.stringify({ access_token: "opaque", expires_in: 300, token_type: "bearer" }),
          );
        }
        expect(request.method).toBe("GET");
        expect(request.headers.get("authorization")).toBe(`Bearer ${secret}`);
        if (url.pathname === "/connect/applications/app_test") {
          return new Response(JSON.stringify({ object: "connect_application", id: "app_test" }));
        }
        if (url.pathname.endsWith("/client_secrets")) return new Response(JSON.stringify([]));
        return new Response(JSON.stringify({ object: "list", data: [] }));
      }),
    );
    try {
      const response = await worker.fetch(
        new Request("https://internal/rpc", {
          method: "POST",
          body: JSON.stringify({
            method: "capabilities.probe_read_only",
            requestId: "request_default",
            payload: {},
          }),
        }),
        { WORKOS_MANAGEMENT_CREDENTIAL: secret, ...capabilityBindings },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("x-ohmyhost-management-artifact-sha256")).toBe("a".repeat(64));
      expect(response.headers.get("x-ohmyhost-cloudflare-version-id")).toBe(
        "095f00a7-23a7-43b7-a227-e4c97cab5f22",
      );
      expect(await response.json()).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
