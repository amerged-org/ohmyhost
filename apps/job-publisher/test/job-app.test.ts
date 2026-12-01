import { expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => {
  class Service {
    protected readonly env: unknown;
    constructor(_context: unknown, env: unknown) {
      this.env = env;
    }
  }
  return { WorkerEntrypoint: Service, WorkflowEntrypoint: Service, DurableObject: Service };
});
import { signJobAppToken } from "@ohmyhost/platform";
import worker, { JobsLocalBridgeEntrypoint } from "../src/worker-main.js";
import { handleAuthenticatedJobAppRequest, type JobAppGatewayEnv } from "../src/job-app.js";

const ORG = "00000000000000000000000001";
const PROJECT = "00000000000000000000000002";
const ENV = "00000000000000000000000003";
const DEPLOYMENT = "00000000000000000000000015";
const VERSION = "00000000000000000000000011";
const QUOTE = "00000000000000000000000012";
const RUN = "00000000000000000000000010";
const FILE = "00000000000000000000000016";
const ORIGIN = "https://jobs.dev.ohmyho.st";
const TRANSFER_ORIGIN = "https://job-files.dev.ohmyho.st";
const SECRET = "j".repeat(48);
const NOW = "2026-11-25T20:00:00.000Z";

function createCore() {
  const futureExpiry = () => new Date(Date.now() + 60_000).toISOString();
  const runView = {
    runId: RUN,
    versionId: VERSION,
    generation: 1,
    state: "queued",
    createdAt: NOW,
    startedAt: null,
    finishedAt: null,
    cancelledAt: null,
    maxCreditMicros: "153378",
    chargedMicros: null,
    outputRefs: [] as string[],
  };
  return {
    runView,
    core: {
      quoteRun: vi.fn(async () => ({
        quoteId: QUOTE,
        versionId: VERSION,
        rateCardId: "rate-01",
        maxCreditMicros: "153378",
        expiresAt: futureExpiry(),
      })),
      startRun: vi.fn(async () => ({
        runId: RUN,
        versionId: VERSION,
        generation: 1,
        state: "queued",
        maxCreditMicros: "153378",
      })),
      getRun: vi.fn(async () => runView),
      cancelRun: vi.fn(async () => ({ ...runView, state: "cancelling" })),
      requestUpload: vi.fn(async () => ({ fileId: FILE, expiresAt: futureExpiry() })),
      requestDownload: vi.fn(async () => ({ fileId: FILE, expiresAt: futureExpiry() })),
    },
  };
}

function makeEnv(core: ReturnType<typeof createCore>["core"]): JobAppGatewayEnv {
  return {
    JOB_GATEWAY_ORIGIN: ORIGIN,
    JOB_TRANSFER_ORIGIN: TRANSFER_ORIGIN,
    JOB_APP_TOKEN_SECRET: SECRET,
    JOB_APP_RUNTIME: core,
    JOB_AUTH_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    JOB_PROJECT_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
  };
}

it("authenticates signed deployment tokens and serves all 6 container job app endpoints directly", async () => {
  const { core, runView } = createCore();
  const env = makeEnv(core);
  const token = await signJobAppToken(
    {
      organizationId: ORG,
      projectId: PROJECT,
      environmentId: ENV,
      deploymentId: DEPLOYMENT,
      origin: ORIGIN,
    },
    SECRET,
  );
  const authHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "cf-connecting-ip": "203.0.113.10",
  };
  const scope = { organizationId: ORG, projectId: PROJECT, environmentId: ENV };
  const expectedActor = {
    principalId: `deployment:${DEPLOYMENT}`,
    appScope: { deploymentId: DEPLOYMENT, origin: ORIGIN },
  };

  // Never exposes publish/version routes.
  expect(
    (
      await worker.fetch(
        new Request(`${ORIGIN}/v1/job-definitions/merge/versions`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        }),
        env as never,
      )
    ).status,
  ).toBe(404);

  // Upload grant
  const upload = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-inputs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ kind: "input", size_bytes: 64, media_type: "image/jpeg" }),
    }),
    env as never,
  );
  expect(upload.status).toBe(201);
  expect(await upload.json()).toMatchObject({
    file_id: FILE,
    method: "PUT",
    url: expect.stringMatching(new RegExp(`^${TRANSFER_ORIGIN}/v1/transfers/${ORG}/[a-f0-9]{64}$`)),
  });
  expect(core.requestUpload).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ scope, actor: expectedActor, kind: "input", sizeBytes: 64 }),
  );

  // Quote
  const quote = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-quotes`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        version_id: VERSION,
        input_refs: [FILE],
        parameters_ref: null,
        max_runtime_seconds: 15,
      }),
    }),
    env as never,
  );
  expect(quote.status).toBe(200);
  expect(await quote.json()).toMatchObject({ quote_id: QUOTE, max_credit_micros: "153378" });

  // Start
  const started = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-runs`, {
      method: "POST",
      headers: { ...authHeaders, "idempotency-key": "run-key-1" },
      body: JSON.stringify({ quote_id: QUOTE, max_credit_micros: "153378" }),
    }),
    env as never,
  );
  expect(started.status).toBe(202);
  expect(await started.json()).toMatchObject({ run_id: RUN, state: "queued" });

  // Status
  const status = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    }),
    env as never,
  );
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ run_id: RUN, next_poll_after_seconds: 2 });

  // Cancel
  const cancelled = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-runs/${RUN}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env as never,
  );
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({ state: "cancelling" });

  // Download (refused while non-succeeded, allowed when succeeded)
  expect(
    (
      await worker.fetch(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}/outputs/${FILE}/download`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        env as never,
      )
    ).status,
  ).toBe(404);

  core.getRun.mockResolvedValueOnce({ ...runView, state: "succeeded", outputRefs: [FILE] });
  const download = await worker.fetch(
    new Request(`${ORIGIN}/v1/job-runs/${RUN}/outputs/${FILE}/download`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env as never,
  );
  expect(download.status).toBe(200);
  expect(await download.json()).toMatchObject({
    method: "GET",
    url: expect.stringMatching(new RegExp(`^${TRANSFER_ORIGIN}/v1/transfers/${ORG}/[a-f0-9]{64}$`)),
  });
});

it("enforces bearer auth, cross-env origin binding, rate limits, maintenance and configuration guards", async () => {
  const { core } = createCore();
  const env = makeEnv(core);
  const prodToken = await signJobAppToken(
    {
      organizationId: ORG,
      projectId: PROJECT,
      environmentId: ENV,
      deploymentId: DEPLOYMENT,
      origin: "https://jobs.ohmyho.st",
    },
    SECRET,
  );
  const devToken = await signJobAppToken(
    {
      organizationId: ORG,
      projectId: PROJECT,
      environmentId: ENV,
      deploymentId: DEPLOYMENT,
      origin: ORIGIN,
    },
    SECRET,
  );

  // Maintenance mode blocks before auth
  expect(
    (
      await worker.fetch(new Request(`${ORIGIN}/v1/job-runs/${RUN}`), {
        ...env,
        OMH_DATABASE_CUTOVER_MAINTENANCE: "on",
      } as never)
    ).status,
  ).toBe(503);

  // Missing or wrong-environment token -> 401 without calling Core
  expect(
    (await handleAuthenticatedJobAppRequest(new Request(`${ORIGIN}/v1/job-runs/${RUN}`), env))
      .status,
  ).toBe(401);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${prodToken}` },
        }),
        env,
      )
    ).status,
  ).toBe(401);
  expect(core.getRun).not.toHaveBeenCalled();

  // Auth rate-limit 429 & failure 503
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${devToken}` },
        }),
        { ...env, JOB_AUTH_LIMITER: { limit: async () => ({ success: false }) } },
      )
    ).status,
  ).toBe(429);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${devToken}` },
        }),
        {
          ...env,
          JOB_AUTH_LIMITER: {
            limit: async () => {
              throw new Error("down");
            },
          },
        },
      )
    ).status,
  ).toBe(503);

  // Project rate-limit 429 & unconfigured 503
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${devToken}` },
        }),
        { ...env, JOB_PROJECT_LIMITER: { limit: async () => ({ success: false }) } },
      )
    ).status,
  ).toBe(429);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${devToken}` },
        }),
        { ...env, JOB_APP_TOKEN_SECRET: "short" },
      )
    ).status,
  ).toBe(503);

  // Rejects query string, encoded body, bad content-type, oversized body, unexpected body on GET
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}?foo=1`, {
          headers: { authorization: `Bearer ${devToken}` },
        }),
        env,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-inputs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${devToken}`,
            "content-type": "application/json",
            "content-encoding": "gzip",
          },
          body: "{}",
        }),
        env,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-inputs`, {
          method: "POST",
          headers: { authorization: `Bearer ${devToken}`, "content-type": "text/plain" },
          body: "{}",
        }),
        env,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-inputs`, {
          method: "POST",
          headers: { authorization: `Bearer ${devToken}`, "content-type": "application/json" },
          body: JSON.stringify({ pad: "a".repeat(20_000) }),
        }),
        env,
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${devToken}` },
          body: "unexpected",
        }),
        env,
      )
    ).status,
  ).toBe(400);
});

it("maps Core job refusal codes accurately and fails closed on malformed Core responses", async () => {
  const { core } = createCore();
  const env = makeEnv(core);
  const token = await signJobAppToken(
    {
      organizationId: ORG,
      projectId: PROJECT,
      environmentId: ENV,
      deploymentId: DEPLOYMENT,
      origin: ORIGIN,
    },
    SECRET,
  );
  const cases: readonly [string, number][] = [
    ["job_scope_denied", 404],
    ["job_idempotency_conflict", 409],
    ["job_input_too_large", 413],
    ["job_invalid_inputs", 400],
    ["job_quote_expired", 409],
    ["job_rate_limited", 429],
    ["insufficient_organization_credits", 402],
    ["project_budget_exceeded", 402],
    ["paid_plan_required", 402],
    ["unexpected_error", 503],
  ];
  for (const [errCode, expectedStatus] of cases) {
    core.getRun.mockRejectedValueOnce(new Error(errCode));
    const res = await handleAuthenticatedJobAppRequest(
      new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
    );
    expect(res.status).toBe(expectedStatus);
  }
  core.getRun.mockResolvedValueOnce({ bad: true } as never);
  expect(
    (
      await handleAuthenticatedJobAppRequest(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
        env,
      )
    ).status,
  ).toBe(503);
});

it("serves JobsLocalBridgeEntrypoint.fetchTrusted with cutover fencing", async () => {
  const { core } = createCore();
  const env = makeEnv(core);
  const identity = {
    organizationId: ORG,
    projectId: PROJECT,
    environmentId: ENV,
    deploymentId: DEPLOYMENT,
  };
  const fenced = new JobsLocalBridgeEntrypoint(
    {} as never,
    { ...env, OMH_DATABASE_CUTOVER_MAINTENANCE: "on" } as never,
  );
  expect(
    (
      await fenced.fetchTrusted(
        new Request(`${ORIGIN}/v1/job-runs/${RUN}`, { method: "GET" }),
        identity,
      )
    ).status,
  ).toBe(503);

  const bridge = new JobsLocalBridgeEntrypoint({} as never, env as never);
  const res = await bridge.fetchTrusted(
    new Request(`${ORIGIN}/v1/job-runs/${RUN}`, { method: "GET" }),
    identity,
  );
  expect(res.status).toBe(200);
  expect(core.getRun).toHaveBeenCalledOnce();
});
