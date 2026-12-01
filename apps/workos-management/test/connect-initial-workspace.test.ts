import { expect, it } from "vitest";
import { createWorkosOrganizationOnboarding } from "../src/organization-onboarding.js";
import { createPrivateServiceBindingHandler } from "../src/service-binding.js";

it("creates My workspace for a verified Connect user with no organizations and skips existing or unverified users", async () => {
  const preparedCalls: unknown[] = [];
  const completedCalls: unknown[] = [];
  let emailVerified = true;
  let existingMemberships: unknown[] = [];
  const requestId = "01M21T9VB6J0P0QWQJ4J3086ZJ";

  const onboarding = createWorkosOrganizationOnboarding({
    credential: "test-workos-management",
    clock: { now: () => new Date("2026-11-25T10:00:00.000Z") },
    ids: { next: () => requestId },
    persistence: {
      isPendingMembership: async () => false,
      isSessionEligible: async () => {
        throw new Error("Connect initial workspace must not require a browser session");
      },
      prepare: async (input) => {
        preparedCalls.push(input.request);
        return {
          request: input.request,
          row: {
            request_id: requestId,
            request_sha256: Buffer.alloc(32),
            name: input.request.name,
            signup_source: input.request.signupSource,
            organization_attempted: false,
            membership_attempted: false,
            workos_organization_id: null,
            organization_id: null,
          },
        };
      },
      claimOrganization: async () => true,
      recordOrganization: async () => {},
      claimMembership: async () => true,
      complete: async (input) => {
        completedCalls.push(input);
        return { id: requestId, name: input.request.name };
      },
    },
    fetcher: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/user_management/users/user_connect01") {
        return Response.json({
          id: "user_connect01",
          email: "new@example.test",
          email_verified: emailVerified,
        });
      }
      if (
        url.pathname === "/user_management/organization_memberships" &&
        request.method === "GET"
      ) {
        if (url.searchParams.has("organization_id")) {
          return Response.json({ data: [], list_metadata: { before: null, after: null } });
        }
        return Response.json({
          data: existingMemberships,
          list_metadata: { before: null, after: null },
        });
      }
      if (url.pathname === `/organizations/external_id/${requestId}`) {
        return new Response(null, { status: 404 });
      }
      if (url.pathname === "/organizations" && request.method === "POST") {
        return Response.json({
          id: "org_connect01",
          external_id: requestId,
          name: "My workspace",
          metadata: { ohmyhost_creator: "user_connect01" },
        });
      }
      if (
        url.pathname === "/user_management/organization_memberships" &&
        request.method === "POST"
      ) {
        return Response.json({
          id: "om_connect01",
          organization_id: "org_connect01",
          user_id: "user_connect01",
          status: "active",
          roles: [{ slug: "admin" }],
          updated_at: "2026-11-25T10:00:00.000Z",
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
    },
  });

  const handler = createPrivateServiceBindingHandler({
    rpc: { dispatch: async () => ({ status: 200, body: { ok: true } }) } as never,
    organizationOnboarding: onboarding,
  });

  const createdResp = await handler.fetch(
    new Request("https://auth-status.internal/connect-initial-workspace", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "user_connect01" }),
    }),
  );
  expect(createdResp.status).toBe(200);
  expect(await createdResp.json()).toEqual({
    status: "created",
    id: requestId,
    name: "My workspace",
  });
  expect(preparedCalls).toEqual([
    {
      initial: true,
      userId: "user_connect01",
      sessionId: null,
      name: "My workspace",
      signupSource: "direct",
      idempotencyKey: "initial-workspace:user_connect01",
    },
  ]);
  expect(completedCalls).toHaveLength(1);

  emailVerified = false;
  const unverified = await onboarding.ensureConnectInitialWorkspace({ userId: "user_connect01" });
  expect(unverified).toEqual({ status: "unverified" });

  emailVerified = true;
  existingMemberships = [{ id: "om_existing", organization_id: "org_existing", status: "active" }];
  const existing = await onboarding.ensureConnectInitialWorkspace({ userId: "user_connect01" });
  expect(existing).toEqual({ status: "existing" });

  const badResp = await handler.fetch(
    new Request("https://auth-status.internal/connect-initial-workspace", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "bad" }),
    }),
  );
  expect(badResp.status).toBe(400);
});
