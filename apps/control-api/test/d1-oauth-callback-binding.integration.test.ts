import { createHash } from "node:crypto";
import { parseUlid } from "@ohmyhost/platform";
import { afterEach, expect, it, vi } from "vitest";
import {
  CloudflareDomainRuntime,
  ScopedDnsRuntime,
  ApplicationIdentityRuntime,
  MailDnsRuntime,
} from "../../control-store/src/worker-main.js";
import { newUlid } from "../../control-store/src/catalog/common.js";
import { createTestControl } from "../../control-store/test/support/control-d1.js";
import { bytes } from "../../control-store/test/support/platform-fixtures.js";
import { closeBrowserSession } from "../src/browser-session.js";
import { createD1ExtendedPorts } from "../src/d1-extended-ports.js";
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
// The Cloudflare provider is the only fake: the Control API, the management Worker and the Core are real.
// control-api does not depend on the provider package, so the mock names the built entry the management Worker resolves.
vi.mock("../../../packages/provider-cloudflare/dist/index.js", async (original) => {
  const fake = await import("../../cloudflare-domain-management/test/support/cloudflare-fake.js");
  return {
    ...(await original<Record<string, unknown>>()),
    CloudflareCustomerDnsProvider: fake.FakeCustomerDnsProvider,
    createCloudflarePlatformDomainProvider: fake.fakePlatformDomains,
    createCloudflareWorkerRouteProvider: fake.fakeRoutes,
    createCloudflareCustomHostnameProvider: fake.fakeCustomHostnames,
  };
});

const password = "portal-session-password-0123456789abcdef";
const INITIATOR = "user_mcpnative";
const VICTIM = "user_victim";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The real Control API Worker over the real Core, with a sealed portal cookie for any user. `session.mode` controls
 * what the WorkOS session-status check answers: a live session, an ended one, or an outage.
 */
async function harness(control: Awaited<ReturnType<typeof createTestControl>>, extra: object = {}) {
  const f = await remoteMcpFixture(control),
    session = { mode: "live" as "live" | "ended" | "outage" },
    bindings = {
      ...f.bindings,
      AUTH_STATUS: {
        fetch: async (request: Request) =>
          request.url.endsWith("/session-status") && session.mode !== "live"
            ? Response.json(
                { active: false },
                {
                  status: session.mode === "outage" ? 503 : 200,
                  headers: { "cache-control": "no-store" },
                },
              )
            : f.bindings.AUTH_STATUS.fetch(request),
      },
      PRODUCT_API_RUNTIME: f.store.productApi,
      GITHUB_RUNTIME: f.store.github,
      SOURCE_INSPECTOR: {},
      BROWSER_LOGIN_ENABLED: "true",
      PORTAL_SESSION_PASSWORD: password,
      ENVIRONMENT_SECRET_KEY_BASE64: Buffer.alloc(32, 0x63).toString("base64"),
      ENVIRONMENT_SECRET_KEY_VERSION: "1",
      ...extra,
    },
    fetch = (request: Request) =>
      f.worker.fetch(request, bindings as never, { waitUntil: () => undefined });
  /** A WorkOS session access token, fresh or already expired while the session is live. */
  const accessToken = (userId: string, expired = false) => {
    const now = Math.floor(Date.now() / 1000);
    return f.sign({
      iss: f.workosIssuer,
      sub: userId,
      client_id: "client_host",
      org_id: f.workosOrganizationId,
      sid: `session_${userId}`,
      iat: expired ? now - 3600 : now,
      exp: expired ? now - 1800 : now + 300,
    });
  };
  /** A portal cookie sealing such a token. */
  const cookie = async (userId: string, expired = false) => {
    return (
      (
        await closeBrowserSession(
          {
            accessToken: await accessToken(userId, expired),
            refreshToken: "refresh-token",
            csrf: "c".repeat(43),
            origin: connect.origin,
            createdAt: Date.now() - 1000,
            organizationId: null,
          },
          password,
        )
      ).split(";")[0] ?? ""
    );
  };
  return { f, bindings, fetch, cookie, accessToken, session };
}

it("completes a GitHub organization connection only in the browser of the user who started it", async () => {
  const control = await createTestControl();
  try {
    let exchanges = 0;
    const callbackUri = `${connect.origin}/v1/github/oauth/callback`,
      provider = {
        beginOrganizationAuthorization: async (value: unknown) => {
          const { state, codeChallenge } = value as Record<string, string>;
          return {
            installationUrl: `https://github.com/apps/test-app/installations/new?state=${state}`,
            authorizationUrl: `https://github.com/login/oauth/authorize?client_id=c&code_challenge=${codeChallenge}&code_challenge_method=S256&prompt=select_account&redirect_uri=${encodeURIComponent(callbackUri)}&state=${state}`,
          };
        },
        // The victim's administrator approves; this is the proof an attacker wants bound to tenant A.
        completeOrganizationAuthorization: async () => {
          exchanges += 1;
          return {
            installationId: 42,
            accountId: 7,
            accountLogin: "victim-org",
            accountType: "Organization",
            repositorySelection: "all",
            settingsUrl: "https://github.com/organizations/victim-org/settings/installations/42",
            userId: 5,
            userLogin: "victim-admin",
          };
        },
        observeOrganizationInstallation: async () => ({
          installationId: 42,
          accountId: 7,
          accountType: "Organization",
        }),
        validateOrganizationRepository: async () => ({
          installationId: 42,
          owner: "victim-org",
          name: "private-repo",
          permission: "contents:read",
          externalRepositoryId: "78",
        }),
      },
      { f, fetch, cookie, accessToken, session } = await harness(control, {
        SOURCE_INSPECTOR: provider,
      }),
      organizationId = f.project.organizationId,
      initiator = await cookie(INITIATOR),
      initiatorExpired = await cookie(INITIATOR, true),
      victim = await cookie(VICTIM);

    const begun = await fetch(
      new Request(`${connect.origin}/v1/organizations/${organizationId}/github:connect`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await f.sessionToken()}`,
          "content-type": "application/json",
          "idempotency-key": "connect-1",
        },
        body: "{}",
      }),
    );
    expect(begun.status, await begun.clone().text()).toBe(201);
    const state = new URL(
      ((await begun.json()) as { authorization_url: string }).authorization_url,
    ).searchParams.get("state") as string;
    const callback = (query: string, cookieHeader?: string) =>
      fetch(
        new Request(`${connect.origin}/v1/github/oauth/callback?state=${state}&${query}`, {
          headers: { accept: "text/html", ...(cookieHeader ? { cookie: cookieHeader } : {}) },
        }),
      );
    const stored = () =>
      control.core
        .prepare(
          "SELECT state, installation_id, flow FROM github_connection_authorizations WHERE authorization_id=?",
        )
        .bind(state.slice(0, 26))
        .first<{ state: string; installation_id: string | null; flow: string }>();
    const connections = async () =>
      (
        await control.core
          .prepare("SELECT count(*) n FROM github_organization_connections WHERE organization_id=?")
          .bind(organizationId)
          .first<{ n: number }>()
      )?.n;
    const rejected = "/github/authorization-failed?reason=state_unknown";
    const row = () =>
      control.core
        .prepare("SELECT * FROM github_connection_authorizations WHERE authorization_id=?")
        .bind(state.slice(0, 26))
        .first();
    let before = await row();
    /** A browser that is not the initiator's, signed out or signed in as someone else, changes nothing on any branch. */
    const refuse = async (queries: string[]) => {
      for (const stranger of [undefined, victim])
        for (const query of queries) {
          const response = await callback(query, stranger);
          expect({ status: response.status, to: response.headers.get("location") }).toEqual({
            status: 303,
            to: rejected,
          });
        }
      expect(await row()).toEqual(before);
    };

    // The installation hop, a denial and a request for approval arrive in a browser that is not the initiator's.
    await refuse([
      "installation_id=42&setup_action=install",
      "error=access_denied",
      "setup_action=request",
    ]);
    expect(await stored()).toMatchObject({ state: "pending", installation_id: null });
    // The initiator's own session continues the flow: the rejected attempts consumed nothing.
    const advanced = await callback("installation_id=42&setup_action=install", initiator);
    expect(advanced.headers.get("location")).toContain("https://github.com/login/oauth/authorize");
    expect(await stored()).toMatchObject({
      state: "pending",
      installation_id: "42",
      flow: "oauth",
    });
    before = await row();
    await refuse(["code=victim-code", "error=access_denied", "setup_action=request"]);
    expect(await stored()).toMatchObject({ state: "pending" });
    expect(exchanges).toBe(0);
    expect(await connections()).toBe(0);

    // Fail closed: an outage of the session check is a 503 even for the initiator, an ended session is nobody,
    // and neither touches the attempt.
    session.mode = "outage";
    const down = await fetch(
      new Request(`${connect.origin}/v1/github/oauth/callback?state=${state}&code=initiator-code`, {
        headers: { accept: "application/json", cookie: initiator },
      }),
    );
    expect(down.status).toBe(503);
    expect((await callback("code=initiator-code", initiator)).headers.get("location")).toBe(
      "/github/authorization-failed?reason=provider_unavailable",
    );
    session.mode = "ended";
    expect((await callback("code=initiator-code", initiator)).headers.get("location")).toBe(
      rejected,
    );
    session.mode = "live";
    expect(await row()).toEqual(before);
    expect(exchanges).toBe(0);

    // A repository of an installation that was never legitimately bound still cannot be linked.
    const link = async () =>
      fetch(
        new Request(`${connect.origin}/v1/projects/${f.project.projectId}/source:link`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${await f.sessionToken()}`,
            "content-type": "application/json",
            "idempotency-key": "link-1",
          },
          body: JSON.stringify({ repository_owner: "victim-org", repository_name: "private-repo" }),
        }),
      );
    const disconnected = await link();
    expect(disconnected.status).toBe(409);
    expect(await disconnected.json()).toMatchObject({ code: "github_connection_required" });

    // The initiator finishes, even with an access token that expired while GitHub was open.
    const done = await callback("code=initiator-code", initiatorExpired);
    expect(done.headers.get("location")).toBe("/github/authorized");
    expect(exchanges).toBe(1);
    expect(await connections()).toBe(1);

    // A valid GitHub installation does not allow a link over an existing managed source.
    const sourceConnectionId = newUlid(),
      commit = "a".repeat(40),
      at = "2026-10-28T10:00:00.000000Z";
    const binding = control.core
      .prepare(
        "SELECT source_connection_id, provider, generation, commit_sha FROM project_source_bindings WHERE organization_id=?1 AND project_id=?2",
      )
      .bind(organizationId, f.project.projectId);
    await control.core.batch([
      control.core
        .prepare(
          "INSERT INTO source_connections(organization_id,source_connection_id,project_id,billing_epoch_id,provider,external_repository_id,created_at) VALUES(?1,?2,?3,?4,'managed','omh/fixture',?5)",
        )
        .bind(
          organizationId,
          sourceConnectionId,
          f.project.projectId,
          f.project.billingEpochId,
          at,
        ),
      control.core
        .prepare(
          "INSERT INTO project_source_bindings(organization_id,project_id,source_connection_id,provider,generation,commit_sha,updated_at) VALUES(?1,?2,?3,'managed',1,?4,?5)",
        )
        .bind(organizationId, f.project.projectId, sourceConnectionId, commit, at),
    ]);
    const refused = await link();
    const problem = await refused.json();
    expect({ status: refused.status, problem }).toMatchObject({
      status: 409,
      problem: {
        code: "source_switch_unsupported",
        retryable: false,
        suggested_action: expect.stringContaining("GitHub-backed project"),
      },
    });
    expect(await binding.first()).toEqual({
      source_connection_id: sourceConnectionId,
      provider: "managed",
      generation: 1,
      commit_sha: commit,
    });
    expect(
      await control.core
        .prepare(
          "SELECT count(*) n FROM product_command_intents WHERE project_id=?1 AND event_type='SourceLinkRequestedV1'",
        )
        .bind(f.project.projectId)
        .first(),
    ).toEqual({ n: 0 });

    // Replays complete nothing again; a stranger learns nothing about the finished state either.
    for (const [who, expected] of [
      [initiator, "/github/authorized"],
      [victim, rejected],
      [undefined, rejected],
    ] as const) {
      const replay = await callback("code=initiator-code", who);
      expect(replay.headers.get("location")).toBe(expected);
    }
    expect(exchanges).toBe(1);
    expect(await connections()).toBe(1);

    // The seven-day session policy belongs to the cookie reader alone: the same expired token is no API credential.
    const api = await fetch(
      new Request(`${connect.origin}/v1/organizations/${organizationId}/github`, {
        headers: { authorization: `Bearer ${await accessToken(INITIATOR, true)}` },
      }),
    );
    expect(api.status).toBe(401);
  } finally {
    await control.dispose();
  }
}, 180_000);

it("completes a project source authorization only in the browser of the user who started it", async () => {
  const control = await createTestControl();
  try {
    let exchanges = 0;
    const callbackUri = `${connect.origin}/v1/github/oauth/callback`,
      provider = {
        beginRepositoryAuthorization: async (value: unknown) => {
          const { state, codeChallenge } = value as Record<string, string>;
          return {
            installationUrl: "https://github.com/apps/test-app/installations/new",
            authorizationUrl: `https://github.com/login/oauth/authorize?client_id=c&code_challenge=${codeChallenge}&code_challenge_method=S256&prompt=select_account&redirect_uri=${encodeURIComponent(callbackUri)}&state=${state}`,
          };
        },
        // The victim reads the repository; this is the consent an attacker wants attached to the project.
        completeRepositoryAuthorization: async () => {
          exchanges += 1;
          return {
            installationId: 42,
            owner: "victim-org",
            permission: "contents:read",
            repository: "private-repo",
            repositoryId: 77,
            userId: 5,
          };
        },
      },
      { f, bindings, fetch, cookie } = await harness(control, { SOURCE_INSPECTOR: provider }),
      initiator = await cookie(INITIATOR),
      victim = await cookie(VICTIM);

    // The project flow is begun through the Core-backed port, as source:link did before organization connections.
    const begun = await createD1ExtendedPorts({
      bindings: bindings as never,
      publicOrigin: connect.origin,
      clock: { now: () => new Date() },
      ids: { next: () => parseUlid(newUlid()) },
    }).githubSourceAuthorization.begin({
      organizationId: f.organizationId,
      projectId: parseUlid(f.project.projectId),
      principalId: `user:${INITIATOR}`,
      requestId: "req_source",
      idempotencyKey: "source-1",
      canonicalRequestDigest: new Uint8Array(32).fill(7),
      repositoryOwner: "victim-org",
      repositoryName: "private-repo",
      session: {
        sessionId: `session_${INITIATOR}`,
        userId: INITIATOR,
        organizationId: f.workosOrganizationId,
        tokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
      },
    });
    expect(begun.status).toBe("pending");
    const state = new URL(begun.authorization_url as string).searchParams.get("state") as string;
    const callback = (query: string, cookieHeader?: string) =>
      fetch(
        new Request(`${connect.origin}/v1/github/oauth/callback?state=${state}&${query}`, {
          headers: { accept: "text/html", ...(cookieHeader ? { cookie: cookieHeader } : {}) },
        }),
      );
    const row = () =>
      control.core
        .prepare("SELECT * FROM github_source_authorizations WHERE authorization_id=?")
        .bind(state.slice(0, 26))
        .first();
    const before = await row();
    expect(before).toMatchObject({ state: "pending", last_failure: null, installation_id: null });
    const rejected = "/github/authorization-failed?reason=state_unknown";

    // A stranger's code, a stranger's denial and a stranger's request for approval: signed out or signed in as
    // someone else, each is answered as an unknown state and the authorization row is byte for byte unchanged.
    for (const stranger of [undefined, victim])
      for (const query of ["code=victim-code", "error=access_denied", "setup_action=request"]) {
        const response = await callback(query, stranger);
        expect({ status: response.status, to: response.headers.get("location") }).toEqual({
          status: 303,
          to: rejected,
        });
        expect(await row()).toEqual(before);
      }
    expect(exchanges).toBe(0);

    // The refusals consumed nothing: the initiator completes, once, and a replay completes nothing again.
    const done = await callback("code=initiator-code", initiator);
    expect(done.headers.get("location")).toBe("/github/authorized");
    expect(exchanges).toBe(1);
    expect(await row()).toMatchObject({ state: "authorized", installation_id: "42" });
    for (const [who, expected] of [
      [initiator, "/github/authorized"],
      [victim, rejected],
      [undefined, rejected],
    ] as const)
      expect((await callback("code=initiator-code", who)).headers.get("location")).toBe(expected);
    expect(exchanges).toBe(1);
  } finally {
    await control.dispose();
  }
}, 180_000);

it("binds forwarded Cloudflare DNS consent to the signed-out administrator’s browser and the initiating project", async () => {
  const control = await createTestControl();
  try {
    const { FakeCustomerDnsProvider, providerLog } = await import(
      "../../cloudflare-domain-management/test/support/cloudflare-fake.js"
    );
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    const { CloudflareDomainManagementService } = await import(
      "../../cloudflare-domain-management/src/worker-main.js"
    );
    const service = new CloudflareDomainManagementService(
      {} as never,
      {
        RUNTIME_CONFIGURATION_STATE: "configured" as const,
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_PLATFORM_ZONE_ID: "c".repeat(32),
        CLOUDFLARE_SAAS_ZONE_ID: "b".repeat(32),
        CLOUDFLARE_SAAS_CNAME_TARGET: "customers.omh.st",
        CLOUDFLARE_SAAS_API_TOKEN: "fixture-saas-domain-token-value",
        CLOUDFLARE_OAUTH_CLIENT_ID: "fixture-oauth-client-id",
        CLOUDFLARE_OAUTH_CLIENT_SECRET: "fixture-oauth-client-secret",
        CLOUDFLARE_OAUTH_REDIRECT_URI: `${connect.origin}/v1/cloudflare/oauth/callback`,
        CLOUDFLARE_OAUTH_STATE_FORMAT: "json-v1",
        CLOUDFLARE_OAUTH_TOKEN_CIPHER_KEY_BASE64: Buffer.alloc(32, 0x42).toString("base64"),
        CLOUDFLARE_OAUTH_TOKEN_CIPHER_KEY_VERSION: "1",
        CLOUDFLARE_PLATFORM_WEB_DOMAIN_API_TOKEN: "fixture-platform-web-domain-token",
        GENERAL_CF_RUNTIME: new CloudflareDomainRuntime({} as never, control.bindings as never),
        NATIVE_AUTH_ADMIN_US: { applyRealmPolicy: async () => ({ outcome: "applied" }) },
        NATIVE_AUTH_ADMIN_EU: { applyRealmPolicy: async () => ({ outcome: "applied" }) },
        SCOPED_DNS_RUNTIME: new ScopedDnsRuntime({} as never, control.bindings as never),
        APPLICATION_IDENTITY_RUNTIME: new ApplicationIdentityRuntime(
          {} as never,
          control.bindings as never,
        ),
        MAIL_DNS_RUNTIME: new MailDnsRuntime({} as never, control.bindings as never),
        DEV_ACCESS: { issueRuntimeProbe: async () => ({}) },
        RUNTIME_PROBES: { beginProbe: async () => ({}) },
      } as never,
    );
    const { f, fetch, cookie, accessToken, bindings } = await harness(control, {
        CLOUDFLARE_DOMAIN_MANAGEMENT: service,
        GROWTH_HEALTH: {
          idFromName: () => "health",
          get: () => ({ record: async () => undefined }),
        },
        GROWTH_ANALYTICS: { collect: async () => ({ accepted: true }) },
      }),
      { organizationId, projectId } = f.project,
      initiator = await cookie(INITIATOR);
    const workosFetch = bindings.AUTH_STATUS.fetch;
    let identity: "verified" | "unverified" | "outage" = "verified";
    bindings.AUTH_STATUS.fetch = async (request: Request) => {
      if (!request.url.endsWith("/current-identity")) return workosFetch(request);
      const body = (await request.json()) as {
        user_id: string;
        workos_organization_ids: string[];
        verified_email_only?: boolean;
      };
      expect(body.verified_email_only).toBe(true);
      if (identity === "outage") return new Response(null, { status: 503 });
      return Response.json({
        user_id: body.user_id,
        email: identity === "verified" ? "mcp@example.invalid" : null,
        organizations: body.workos_organization_ids.map((id) => ({
          workos_id: id,
          name: "Chat workspace",
        })),
      });
    };
    const exchange = vi.spyOn(FakeCustomerDnsProvider.prototype, "exchangeAuthorizationCode");
    await control.core
      .prepare(
        "INSERT INTO paid_project_domains(organization_id,project_id,hostname,gateway_script_name,state,configured_by_principal_id,apply_idempotency_sha256,apply_request_sha256,created_at,updated_at,provisioning_started_at) VALUES(?1,?2,'app.victim.test',NULL,'awaiting_deployment',?6,?3,?4,?5,?5,NULL)",
      )
      .bind(
        organizationId,
        projectId,
        bytes(32, 1),
        bytes(32, 2),
        "2026-10-28T10:00:00.000000Z",
        `user:${INITIATOR}`,
      )
      .run();
    const begin = async (key: string) =>
      fetch(
        new Request(`${connect.origin}/v1/projects/${projectId}/cloudflare-dns/authorization`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${await accessToken(INITIATOR)}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ zone: "victim.test" }),
        }),
      );
    expect((await begin("unproven-reservation")).status).toBe(409);
    await control.core
      .prepare("UPDATE paid_project_domains SET hostname_proven_at=created_at WHERE project_id=?")
      .bind(projectId)
      .run();
    const issuance = await begin("forwarded-authorization");
    expect(issuance.status, await issuance.clone().text()).toBe(201);
    type Handoff = {
      authorization_id: string;
      authorization_url: string;
      verification_code: string;
    };
    const begun = (await issuance.json()) as Handoff;
    identity = "unverified";
    expect((await begin("unverified-requester")).status).toBe(403);
    identity = "outage";
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const encoded = begun.authorization_url.replace("/authorize?", "/%61uthorize?");
    const failedLookup = await fetch(new Request(encoded));
    expect(failedLookup.status).toBe(503);
    expect(await failedLookup.text()).toContain("Cloudflare authorization is unavailable");
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    log.mockRestore();
    warn.mockRestore();
    identity = "verified";
    expect(begun.verification_code).toMatch(/^[0-9A-F]{6}$/u);

    const start = async (portalCookie?: string, handoff = begun) => {
      const page = await fetch(
        new Request(handoff.authorization_url, {
          headers: portalCookie ? { cookie: portalCookie } : {},
        }),
      );
      expect(page.status, await page.clone().text()).toBe(200);
      const html = await page.text();
      expect(html).toContain("Requested by");
      expect(html).toContain("mcp@example.invalid");
      expect(html).toContain(handoff.verification_code);
      expect(html).toContain("a channel you trust");
      const confirmationCookie = page.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(confirmationCookie).toMatch(/^__Host-omh-cf-dns-/u);
      const csrf = /name="csrf" value="([^"]+)"/u.exec(html)?.[1] ?? "";
      const confirmed = await fetch(
        new Request(`${connect.origin}/v1/cloudflare/oauth/authorize`, {
          method: "POST",
          headers: {
            cookie: [portalCookie, confirmationCookie].filter(Boolean).join("; "),
            origin: connect.origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            request: new URL(handoff.authorization_url).searchParams.get("request") ?? "",
            csrf,
          }),
        }),
      );
      expect(confirmed.status, await confirmed.clone().text()).toBe(303);
      const providerUrl = new URL(confirmed.headers.get("location") ?? "");
      expect(providerUrl.searchParams.get("code_challenge_method")).toBe("S256");
      return {
        state: providerUrl.searchParams.get("state") ?? "",
        challenge: providerUrl.searchParams.get("code_challenge"),
        cookie: confirmed.headers.get("set-cookie")?.split(";")[0] ?? "",
      };
    };
    const operator = await start(initiator);
    const administrator = await start();
    expect(administrator.challenge).not.toEqual(operator.challenge);
    const callback = (cookieHeader?: string, state = administrator.state) =>
      fetch(
        new Request(
          `${connect.origin}/v1/cloudflare/oauth/callback?code=fixture-zone-code&state=${state}`,
          { headers: cookieHeader ? { cookie: cookieHeader } : {} },
        ),
      );
    const grants = async () =>
      (
        await control.core
          .prepare("SELECT count(*) n FROM cloudflare_project_dns_grants WHERE project_id=?")
          .bind(projectId)
          .first<{ n: number }>()
      )?.n;

    const consumedAt = async () =>
      (
        await control.core
          .prepare(
            "SELECT consumed_at FROM cloudflare_project_authorization_states WHERE authorization_id=?",
          )
          .bind(begun.authorization_id)
          .first<{ consumed_at: string | null }>()
      )?.consumed_at;

    providerLog.length = 0;
    for (const otherBrowser of [undefined, initiator, operator.cookie]) {
      const refused = await callback(otherBrowser);
      expect(refused.status).toBe(409);
    }
    expect(providerLog).toEqual([]);
    expect(await grants()).toBe(0);
    expect(await consumedAt()).toBeNull();

    const tenant = await control.core
      .prepare("SELECT bucket FROM organizations WHERE organization_id=?")
      .bind(organizationId)
      .first<{ bucket: number }>();
    if (!tenant) throw new Error("Expected the initiating organization");
    const fence = (bucket: number) =>
      control.core
        .prepare("INSERT INTO bucket_fences VALUES (?1,'moving',?2,'2026-10-28T10:00:00.000000Z')")
        .bind(bucket, newUlid())
        .run();
    await fence(tenant.bucket);
    expect((await fetch(new Request(begun.authorization_url))).status).toBe(409);
    expect((await callback(administrator.cookie)).status).toBe(409);
    expect(await consumedAt()).toBeNull();
    await control.core
      .prepare("DELETE FROM bucket_fences WHERE bucket=?")
      .bind(tenant.bucket)
      .run();

    await fence((tenant.bucket + 1) % 1024);
    expect((await fetch(new Request(begun.authorization_url))).status).toBe(200);
    await control.core
      .prepare("INSERT INTO cloudflare_general_grant_uses VALUES (?1,?2,?3,?4,?5,?6)")
      .bind(
        organizationId,
        projectId,
        newUlid(),
        begun.authorization_id,
        new Date().toISOString(),
        new Date(Date.now() + 60_000).toISOString(),
      )
      .run();
    const held = await callback(administrator.cookie);
    expect(held.status).toBe(409);
    expect(await held.text()).toContain("open the same link");
    expect(await consumedAt()).toBeNull();
    await control.core
      .prepare("DELETE FROM cloudflare_general_grant_uses WHERE project_id=?")
      .bind(projectId)
      .run();
    const done = await callback(administrator.cookie);
    expect(done.status, await done.clone().text()).toBe(200);
    expect(providerLog).toEqual(["exchange-code", "observe-zone"]);
    expect(exchange).toHaveBeenCalledOnce();
    const [, verifier] = exchange.mock.calls[0] ?? [];
    expect(
      createHash("sha256")
        .update(verifier ?? "")
        .digest("base64url"),
    ).toBe(administrator.challenge);
    expect(await grants()).toBe(1);
    expect(
      await control.core
        .prepare("SELECT principal_id FROM cloudflare_project_dns_grants WHERE project_id=?")
        .bind(projectId)
        .first(),
    ).toEqual({ principal_id: `user:${INITIATOR}` });
    const spent = await callback(administrator.cookie);
    expect(spent.status).toBe(409);
    expect(await spent.text()).toContain("Ask the requester for a new link");
    expect(providerLog).toEqual(["exchange-code", "observe-zone"]);
    expect(await grants()).toBe(1);

    const wrongAccount = (await (await begin("wrong-account")).json()) as Handoff;
    const wrongApproval = await start(undefined, wrongAccount);
    vi.spyOn(FakeCustomerDnsProvider.prototype, "observeZone").mockResolvedValueOnce({
      state: "absent",
      zoneName: "victim.test",
    });
    const revoke = vi
      .spyOn(FakeCustomerDnsProvider.prototype, "revokeRefreshToken")
      .mockRejectedValueOnce(new Error("private provider failure"));
    const operatorLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const wrongZone = await callback(wrongApproval.cookie, wrongApproval.state);
    expect(wrongZone.status).toBe(409);
    const recovery = await wrongZone.text();
    expect(recovery).toContain("Requested Cloudflare zone unavailable");
    expect(recovery).toContain("revoke ohmyho.st");
    expect(revoke).toHaveBeenCalledOnce();
    expect(operatorLog).toHaveBeenCalledWith("CLOUDFLARE_OAUTH_REVOCATION_FAILED", {
      authorizationId: wrongAccount.authorization_id,
      status: "wrong_zone",
    });
    expect(await grants()).toBe(1);
  } finally {
    vi.restoreAllMocks();
    await control.dispose();
  }
}, 180_000);
