import { describe, expect, it, vi } from "vitest";
import { parseUlid } from "@ohmyhost/platform";
import { createControlApi } from "../src/app.js";
import {
  decodeBridgeValue as decodePreviewValue,
  encodeBridgeValue as encodePreviewValue,
  type LocalRuntimeScopeRecord,
} from "../src/local-runtime-bridge.js";
import {
  BEARER,
  ORGANIZATION_ID as ORG_ID,
  PROJECT_ID,
  routeDependencies,
} from "./helpers/app-routes-fixture.js";

const DEV_ENV_ID = parseUlid("01J0000000000000000000ENV1");
const PROD_ENV_ID = parseUlid("01M86PRYGH1168CQPQ2ZV519Z6");
const PHYS_ENV_ID = parseUlid("01M86PRYGH1168CQPQ2ZV519Z7");
const TICKET_KEY = Buffer.alloc(32, 9).toString("base64");

function createBridgeApp(overrides?: {
  readonly scope?: LocalRuntimeScopeRecord | null;
  readonly allowedActions?: readonly string[];
  readonly denyAll?: boolean;
}) {
  const baseDeps = routeDependencies();
  const baseScope: LocalRuntimeScopeRecord =
    overrides?.scope === undefined
      ? {
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: DEV_ENV_ID,
          environmentName: "dev",
          region: "eu",
          activeDeploymentId: "01M86PRYGH1168CQPQ2ZV519Z8",
          database: {
            physicalEnvironmentId: PHYS_ENV_ID,
            registrationVersion: 3,
            region: "eu",
          },
          storage: {
            bucketName: "omh-bucket-dev",
            jurisdiction: "eu",
            quotaBytes: 1_073_741_824,
            dataEnvironmentId: DEV_ENV_ID,
            blocked: false,
          },
          mail: { domain: "mail.example.test" },
          browser: {
            organizationId: ORG_ID,
            projectId: PROJECT_ID,
            environmentId: DEV_ENV_ID,
            keySha256: "a".repeat(64),
            keyRevision: 1,
            deploymentId: "01M86PRYGH1168CQPQ2ZV519Z8",
            revisionId: "01M86PRYGH1168CQPQ2ZV519Z9",
            ownershipVersion: 1,
            billingEpochId: "01M86PRYGH1168CQPQ2ZV519ZA",
          },
          lockedAiJurisdiction: null,
        }
      : (overrides.scope as LocalRuntimeScopeRecord);

  const databaseEu = {
    query: vi.fn(async () => ({ command: "SELECT", rows: [{ ok: 1 }], rowCount: 1 })),
    transaction: vi.fn(async () => [{ command: "SELECT", rows: [{ tx: 1 }], rowCount: 1 }]),
    fetch: vi.fn(async () => new Response("ws-upgraded", { status: 200 })),
  };
  const storage = {
    fetchTrusted: vi.fn(async (req: Request) => {
      expect(req.headers.get("authorization")).toBeNull();
      return Response.json({ state: "ready", capability: { url: "https://r2.test" } });
    }),
  };
  const mail = {
    send: vi.fn(async (req: Request) => {
      expect(req.headers.get("authorization")).toBeNull();
      return Response.json(
        { state: "accepted", request_id: "01M86PRYGH1168CQPQ2ZV519Z9" },
        { status: 202 },
      );
    }),
    downloadAttachment: vi.fn(async () => new Response("attachment-bytes", { status: 200 })),
  };
  const ai = {
    fetchTrusted: vi.fn(async (_req: Request, scope: { jurisdiction: string }) =>
      Response.json({ id: "cmpl_1", jurisdiction: scope.jurisdiction }),
    ),
  };
  const browser = {
    fetchTrusted: vi.fn(
      async () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 }),
    ),
  };
  const jobs = {
    fetchTrusted: vi.fn(async () => Response.json({ quote_id: "01M86PRYGH1168CQPQ2ZV519ZA" })),
  };
  const nativeAuthEu = {
    validateLocalSession: vi.fn(async (input: { cookie: string }) =>
      input.cookie.includes("__Host-ohmyhost-session=valid")
        ? {
            user: { id: "user_1", email: "owner@example.test" },
            session: { id: "sess_1", expiresAt: "2026-12-01T00:00:00.000Z" },
          }
        : null,
    ),
  };
  const resolveScope = vi.fn(async (input: { environment?: "dev" | "prod" }) => {
    if (overrides?.scope === null) return null;
    if (input.environment === "prod") {
      return { ...baseScope, environmentId: PROD_ENV_ID, environmentName: "prod" as const };
    }
    return baseScope;
  });

  const allowedSet = overrides?.allowedActions ? new Set(overrides.allowedActions) : null;
  const app = createControlApi({
    ...baseDeps,
    authorization: {
      check: async (input) => {
        if (overrides?.denyAll) return "deny";
        if (allowedSet !== null) return allowedSet.has(input.action) ? "allow" : "deny";
        return input.action === "projects:write" || input.action === "runtime:use"
          ? "allow"
          : "deny";
      },
    },
    localRuntimeBridge: {
      publicOrigin: "https://app.ohmyho.st",
      ticketSigningKeyBase64: TICKET_KEY,
      resolveScope,
      databaseEu,
      storage,
      mail,
      ai,
      browser,
      jobs,
      nativeAuthEu,
    },
  });

  return { app, databaseEu, storage, mail, ai, browser, jobs, nativeAuthEu, resolveScope };
}

describe("local runtime bridge routes", () => {
  it("resolves environment and relays DB, Storage, Mail, AI (default any + locked eu), Browser and Jobs", async () => {
    const { app, databaseEu, storage, mail, ai, browser, jobs } = createBridgeApp();
    const auth = BEARER;
    const base = `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime`;

    const resolved = await app.request(`${base}/resolve`, { headers: auth });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      project_id: PROJECT_ID,
      environment_id: DEV_ENV_ID,
      environment_name: "dev",
      capabilities: {
        database: true,
        storage: true,
        mail: true,
        ai: true,
        browser: true,
        jobs: true,
      },
    });

    const queryRes = await app.request(`${base}/database/query`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: encodePreviewValue({ text: "SELECT 1", values: [new Uint8Array([1, 2, 3])] }),
    });
    expect(queryRes.status).toBe(200);
    expect(decodePreviewValue(await queryRes.text())).toEqual({
      command: "SELECT",
      rows: [{ ok: 1 }],
      rowCount: 1,
    });
    expect(databaseEu.query).toHaveBeenCalledOnce();

    // Single-use WS ticket supports Unicode identity, requires Upgrade: websocket, and rejects replays.
    const sessionRes = await app.request(`${base}/database/session`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: encodePreviewValue({
        mode: "openRls",
        identity: { subject: "José", claims: { city: "München" } },
      }),
    });
    expect(sessionRes.status).toBe(200);
    const { ws_url } = (await sessionRes.json()) as { ws_url: string };
    expect(ws_url).not.toContain("valid");
    const wsHttpUrl = ws_url.replace(/^wss:/u, "https:");
    expect((await app.request(wsHttpUrl)).status).toBe(426);
    expect((await app.request(wsHttpUrl, { headers: { upgrade: "websocket" } })).status).toBe(200);
    expect((await app.request(wsHttpUrl, { headers: { upgrade: "websocket" } })).status).toBe(401);

    expect(
      (
        await app.request(`${base}/storage/v1/downloads`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ projectId: PROJECT_ID, environmentId: DEV_ENV_ID }),
        })
      ).status,
    ).toBe(200);
    expect(storage.fetchTrusted).toHaveBeenCalledOnce();

    expect(
      (
        await app.request(`${base}/mail/v1/send`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json", "idempotency-key": "k1" },
          body: JSON.stringify({ project_id: PROJECT_ID, to: "a@b.test", subject: "s", text: "t" }),
        })
      ).status,
    ).toBe(202);
    expect(mail.send).toHaveBeenCalledOnce();
    expect(
      (
        await app.request(`${base}/mail/v1/attachments/download`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ project_id: PROJECT_ID, attachment_id: "att_1" }),
        })
      ).status,
    ).toBe(200);
    expect(mail.downloadAttachment).toHaveBeenCalledOnce();

    const aiRes = await app.request(`${base}/ai/any/v1/chat/completions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    });
    expect(aiRes.status).toBe(200);
    expect(await aiRes.json()).toMatchObject({ jurisdiction: "any" });
    expect(ai.fetchTrusted).toHaveBeenCalledOnce();

    expect(
      (
        await app.request(`${base}/browser/v1/pdf`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ html: "<h1>Hi</h1>" }),
        })
      ).status,
    ).toBe(200);
    expect(browser.fetchTrusted).toHaveBeenCalledOnce();

    expect(
      (
        await app.request(`${base}/jobs/v1/job-quotes`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ version_id: DEV_ENV_ID }),
        })
      ).status,
    ).toBe(200);
    expect(jobs.fetchTrusted).toHaveBeenCalledOnce();

    const authOk = await app.request(`${base}/native-auth/session`, {
      method: "POST",
      headers: { ...auth, cookie: "__Host-ohmyhost-session=valid" },
    });
    expect(authOk.status).toBe(200);
    expect(decodePreviewValue(await authOk.text())).toEqual({
      user: { id: "user_1", email: "owner@example.test" },
      session: { id: "sess_1", expiresAt: "2026-12-01T00:00:00.000Z" },
    });
    const authEmpty = await app.request(`${base}/native-auth/session`, {
      method: "POST",
      headers: { ...auth, cookie: "other=1" },
    });
    expect(authEmpty.status).toBe(200);
    expect(decodePreviewValue(await authEmpty.text())).toBeNull();
  });

  it("enforces narrow runtime:use permission, denies unauthorized callers, and enforces active EU AI lock", async () => {
    const narrow = createBridgeApp({
      allowedActions: ["runtime:use"],
      scope: {
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        environmentId: PROD_ENV_ID,
        environmentName: "prod",
        region: "eu",
        activeDeploymentId: null,
        database: null,
        storage: null,
        mail: null,
        browser: null,
        lockedAiJurisdiction: "eu",
      },
    });
    const base = `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime`;
    const auth = BEARER;
    const aiLocked = await narrow.app.request(`${base}/ai/any/v1/chat/completions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(aiLocked.status).toBe(200);
    expect(await aiLocked.json()).toMatchObject({ jurisdiction: "eu" });

    // Unprovisioned storage/mail/db return explicit 403 gateway_not_enabled.
    expect(
      (await narrow.app.request(`${base}/storage/v1/downloads`, { method: "POST", headers: auth }))
        .status,
    ).toBe(403);
    expect(
      (await narrow.app.request(`${base}/mail/v1/send`, { method: "POST", headers: auth })).status,
    ).toBe(403);

    // Denied caller (e.g. Member or foreign org) gets 404.
    const denied = createBridgeApp({ denyAll: true });
    expect((await denied.app.request(`${base}/resolve`, { headers: auth })).status).toBe(404);
  });
});
