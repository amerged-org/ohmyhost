import { expect, it, vi } from "vitest";
import {
  createTestControl,
  type TestControl,
} from "../../control-store/test/support/control-d1.js";
import { seedProject } from "../../control-store/test/support/platform-fixtures.js";
import { connect, remoteMcpFixture } from "./helpers/d1-remote-mcp-fixture.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    readonly adapter = true;
  },
  WorkerEntrypoint: class {
    readonly env: unknown;
    constructor(_context: unknown, environment: unknown) {
      this.env = environment;
    }
  },
}));

/** The real Worker and Core; only the provider's auth-status answers are the test's to change. */
async function rig(control: TestControl) {
  const f = await remoteMcpFixture(control);
  const provider = {
    session: "active" as "active" | "ended" | "unavailable",
    keyPermissions: ["secrets:write", "projects:read"] as string[],
    key: "valid" as "valid" | "revoked",
    failCompletions: 0,
    sessionRequests: [] as Record<string, unknown>[],
  };
  const keyToken = `sk_${"k".repeat(32)}`;
  const keyMetadata = () => ({
    id: "api_key_cli",
    userId: f.userId,
    organizationId: f.workosOrganizationId,
    permissions: provider.keyPermissions,
    expiresAt: null,
  });
  const headers = { "cache-control": "no-store" };
  const authStatus = {
    fetch: async (request: Request) => {
      if (request.url.endsWith("/session-status")) {
        provider.sessionRequests.push((await request.clone().json()) as Record<string, unknown>);
        if (provider.session === "unavailable")
          return Response.json({ active: false }, { status: 503, headers });
        return Response.json({ active: provider.session === "active" }, { headers });
      }
      if (request.url.endsWith("/api-key-validate") || request.url.endsWith("/api-key-observe"))
        return Response.json({ key: provider.key === "valid" ? keyMetadata() : null }, { headers });
      return f.bindings.AUTH_STATUS.fetch(request);
    },
  };
  const core = f.bindings.CONTROL_RUNTIME as unknown as Record<string, unknown>;
  // The Core answers as it does, except that the record of a form's results can fail a few times first.
  const flakyCore = new Proxy(core, {
    get(target, property, receiver) {
      const member: unknown = Reflect.get(target, property, receiver);
      if (property !== "completeSecretInputRequest" || typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        if (provider.failCompletions > 0) {
          provider.failCompletions -= 1;
          throw new Error("core unavailable");
        }
        return Reflect.apply(member, target, args);
      };
    },
  });
  const bindings = {
    ...f.bindings,
    CONTROL_RUNTIME: flakyCore,
    AUTH_STATUS: authStatus,
    PRODUCT_API_RUNTIME: f.store.productApi,
    SOURCE_INSPECTOR: {},
    PORTAL_SESSION_PASSWORD: "portal-session-password-0123456789abcdef",
    ENVIRONMENT_SECRET_KEY_BASE64: Buffer.alloc(32, 0x63).toString("base64"),
    ENVIRONMENT_SECRET_KEY_VERSION: "1",
  };
  const fetch = (request: Request) =>
    f.worker.fetch(request, bindings as never, { waitUntil: () => undefined });
  const base = `${connect.origin}/v1/projects/${f.project.projectId}/environments/${f.project.devEnvironmentId}/secret-input-requests`;
  const api = (path: string, token: string, body?: unknown) =>
    fetch(
      new Request(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const create = async (token: string, names: string[]) => {
    const response = await api("", token, { names });
    return { response, body: (await response.clone().json()) as Record<string, string> };
  };
  const submit = (url: string, values: Record<string, string>) =>
    fetch(
      new Request(url.split("?")[0] ?? url, {
        method: "POST",
        headers: { origin: connect.origin, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          request: new URL(url).searchParams.get("request") ?? "",
          ...values,
        }),
      }),
    );
  const stored = async (name: string) =>
    (await control.core
      .prepare("SELECT name FROM environment_secrets WHERE project_id=? AND name=?")
      .bind(f.project.projectId, name)
      .first()) !== null;
  return { f, provider, keyToken, fetch, api, create, submit, stored, bindings };
}

it("gives a signed-in CLI a protected form, saves its values and reads the outcome only for its user", async () => {
  const control = await createTestControl();
  try {
    const { f, provider, keyToken, fetch, api, create, submit, stored } = await rig(control);
    const session = await f.sessionToken();
    const made = await create(session, ["CLI_ONE", "CLI_TWO"]);
    expect(made.response.status).toBe(201);
    expect(made.body["url"]).toMatch(/^https:\/\/dev\.app\.ohmyho\.st\/mcp\/secrets\?request=/u);
    const id = made.body["request_id"] as string;

    // A caller of another workspace, a token without secrets:write and an environment of
    // another project each get no form and no state.
    const other = await seedProject(control);
    const foreign = (project: string, environment: string) =>
      fetch(
        new Request(
          `${connect.origin}/v1/projects/${project}/environments/${environment}/secret-input-requests`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
            body: JSON.stringify({ names: ["NOT_MINE"] }),
          },
        ),
      );
    expect((await foreign(other.projectId, other.devEnvironmentId)).status).toBe(404);
    expect((await foreign(f.project.projectId, other.devEnvironmentId)).status).toBe(404);
    provider.keyPermissions = ["projects:read"];
    expect((await create(keyToken, ["CLI_ONE"])).response.status).toBe(404);
    provider.keyPermissions = ["secrets:write"];
    expect((await create(keyToken, ["CLI_THREE"])).response.status).toBe(201);

    expect(await (await api(`/${id}`, session)).json()).toMatchObject({ state: "pending" });
    expect((await submit(made.body["url"] as string, { value_0: "a", value_1: "b" })).status).toBe(
      200,
    );
    expect(await (await api(`/${id}`, session)).json()).toMatchObject({
      state: "saved",
      secrets: [
        { name: "CLI_ONE", state: "saved" },
        { name: "CLI_TWO", state: "saved" },
      ],
    });
    expect([await stored("CLI_ONE"), await stored("CLI_TWO")]).toEqual([true, true]);
    // The link is spent once.
    expect((await submit(made.body["url"] as string, { value_0: "c", value_1: "d" })).status).toBe(
      404,
    );

    // Another member with the same permission reads nothing of this user's request.
    await control.core.batch([
      control.core
        .prepare(
          "INSERT INTO organization_memberships(organization_id,workos_user_id,role,state,mapping_revision,snapshot_sha256,effective_at,trigger_event_id) VALUES(?1,'user_other','owner','active',1,zeroblob(32),'2026-10-28T10:00:00.000000Z','event_other')",
        )
        .bind(f.project.organizationId),
      control.core
        .prepare(
          "INSERT INTO local_authorization_grants(organization_id,grant_id,project_id,environment_id,principal_kind,principal_id,role,created_at) VALUES(?1,'01ARZ3NDEKTSV4RRFFQ69G5FAV',NULL,NULL,'user','user:user_other','owner','2026-10-28T10:00:00.000000Z')",
        )
        .bind(f.project.organizationId),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const otherToken = await f.sign({
      iss: f.workosIssuer,
      sub: "user_other",
      client_id: "client_host",
      org_id: f.workosOrganizationId,
      sid: "session_other",
      iat: now,
      exp: now + 300,
    });
    expect((await api(`/${id}`, otherToken)).status).toBe(404);
  } finally {
    await control.dispose();
  }
}, 120000);

it("refuses a spent form when its token, session or user lost authority, and keeps it when the provider cannot answer", async () => {
  const control = await createTestControl();
  try {
    const { f, provider, keyToken, api, create, submit, stored } = await rig(control);
    const session = await f.sessionToken();

    provider.key = "valid";
    const revoked = await create(keyToken, ["REVOKED_KEY"]);
    provider.key = "revoked";
    expect((await submit(revoked.body["url"] as string, { value_0: "x" })).status).toBe(409);
    expect(await stored("REVOKED_KEY")).toBe(false);

    const ended = await create(session, ["ENDED_SESSION"]);
    provider.session = "ended";
    provider.sessionRequests.length = 0;
    expect((await submit(ended.body["url"] as string, { value_0: "x" })).status).toBe(409);
    // Spending the link asks the provider afresh, never from the answer cached at sign-in.
    expect(provider.sessionRequests).toEqual([expect.objectContaining({ fresh: true })]);
    provider.session = "active";
    expect(await stored("ENDED_SESSION")).toBe(false);

    const demoted = await create(session, ["LOST_ROLE"]);
    await control.core
      .prepare("UPDATE organization_memberships SET role='member' WHERE workos_user_id=?1")
      .bind(f.userId)
      .run();
    expect((await submit(demoted.body["url"] as string, { value_0: "x" })).status).toBe(409);
    await control.core
      .prepare("UPDATE organization_memberships SET role='owner' WHERE workos_user_id=?1")
      .bind(f.userId)
      .run();
    expect(await stored("LOST_ROLE")).toBe(false);

    // When the provider cannot be asked nothing is consumed: the same link saves once it answers again.
    const waiting = await create(session, ["LATER_KEY"]);
    provider.session = "unavailable";
    const unavailable = await submit(waiting.body["url"] as string, { value_0: "x" });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).toContain("still valid");
    provider.session = "active";
    expect(await (await api(`/${waiting.body["request_id"]}`, session)).json()).toMatchObject({
      state: "pending",
    });
    expect((await submit(waiting.body["url"] as string, { value_0: "x" })).status).toBe(200);
    expect(await stored("LATER_KEY")).toBe(true);

    // The values are written even when recording the results fails twice: the record is retried for the same submission.
    const flaky = await create(session, ["FLAKY_KEY"]);
    provider.failCompletions = 2;
    expect((await submit(flaky.body["url"] as string, { value_0: "x" })).status).toBe(200);
    expect(await (await api(`/${flaky.body["request_id"]}`, session)).json()).toMatchObject({
      state: "saved",
      secrets: [{ name: "FLAKY_KEY", state: "saved" }],
    });

    // A link that expires unused reports each requested name as unconfirmed.
    const idle = await create(session, ["IDLE_ONE", "IDLE_TWO"]);
    await control.core.prepare("DROP TRIGGER secret_input_request_identity_immutable").run();
    await control.core
      .prepare(
        "UPDATE secret_input_requests SET expires_at='2020-01-01T00:00:00.000000Z' WHERE request_hash=?1",
      )
      .bind(idle.body["request_id"])
      .run();
    expect(await (await api(`/${idle.body["request_id"]}`, session)).json()).toMatchObject({
      state: "expired",
      secrets: [
        { name: "IDLE_ONE", state: "unconfirmed" },
        { name: "IDLE_TWO", state: "unconfirmed" },
      ],
    });
  } finally {
    await control.dispose();
  }
}, 120000);
