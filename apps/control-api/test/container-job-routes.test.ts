import { expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => {
  class WithBindings {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return { DurableObject: WithBindings, WorkerEntrypoint: WithBindings };
});
import { createControlApi } from "../src/app.js";
import type { ContainerJobServices } from "../src/container-jobs.js";
import {
  API,
  BEARER,
  ENVIRONMENT_ID,
  JSON_BEARER,
  NOW,
  ORGANIZATION_ID,
  PROJECT_ID,
  routeDependencies,
} from "./helpers/app-routes-fixture.js";

it("authorizes each finite job in its environment, records an idempotent start, and observes without waking it", async () => {
  const base = `${API}/v1/projects/${PROJECT_ID}/environments/${ENVIRONMENT_ID}`;
  const runId = "00000000000000000000000010",
    versionId = "00000000000000000000000011";
  const scope = {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    environmentId: ENVIRONMENT_ID,
  };
  const run = {
    runId,
    versionId,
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
  const getRun = vi.fn(async () => run),
    startRun = vi.fn(async () => ({
      runId,
      versionId,
      generation: 1,
      state: "queued",
      maxCreditMicros: "153378",
    })),
    wakeRun = vi.fn();
  const jobs = {
    core: { getRun, startRun },
    dispatch: { wakeRun },
    transfers: {},
  } as unknown as ContainerJobServices;
  const app = createControlApi(routeDependencies({ containerJobs: jobs }));
  expect((await app.request(`${base}/job-runs/${runId}`)).status).toBe(401);
  const denied = createControlApi(
    routeDependencies({ containerJobs: jobs, authorization: { check: async () => "deny" } }),
  );
  expect((await denied.request(`${base}/job-runs/${runId}`, { headers: BEARER })).status).toBe(404);
  expect(getRun).not.toHaveBeenCalled();
  const status = await app.request(`${base}/job-runs/${runId}`, { headers: BEARER });
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({
    run_id: runId,
    version_id: versionId,
    state: "queued",
    outputs: [],
  });
  expect(wakeRun).not.toHaveBeenCalled();
  const body = { quote_id: "00000000000000000000000012", max_credit_micros: "153378" };
  const send = (value: unknown) =>
    app.request(`${base}/job-runs`, {
      method: "POST",
      headers: { ...JSON_BEARER, "Idempotency-Key": "job-once" },
      body: JSON.stringify(value),
    });
  expect((await send({ ...body, principalId: "deployment:foreign" })).status).toBe(400);
  expect((await send(body)).status).toBe(202);
  expect(startRun).toHaveBeenCalledExactlyOnceWith({
    scope,
    principalId: "user:user_1",
    quoteId: body.quote_id,
    idempotencyKey: "job-once",
    maxCreditMicros: body.max_credit_micros,
  });
  expect(wakeRun).toHaveBeenCalledWith({ scope, runId, versionId, generation: 1, action: "start" });
  const revision = "1".repeat(40),
    name = "merge",
    quoteId = "00000000000000000000000012",
    fileId = "00000000000000000000000013";
  const wakeBuild = vi.fn(async () => undefined),
    cancelRun = vi.fn(async () => ({ ...run, state: "cancelling" }));
  const transferOrigin = "https://job-files.dev.ohmyho.st";
  const ready = createControlApi(
    routeDependencies({
      containerJobs: {
        transferOrigin,
        core: {
          ...jobs.core,
          publishVersion: async () => ({
            name,
            versionId,
            state: "queued",
            maxBuildCreditMicros: "1000",
          }),
          getVersion: async () => ({
            name,
            versionId,
            sourceRevision: revision,
            maxRuntimeSeconds: 60,
            region: "eu",
            state: "ready",
            chargedMicros: "2",
          }),
          quoteRun: async () => ({
            versionId,
            quoteId,
            rateCardId: "rate-01",
            maxCreditMicros: "153378",
            expiresAt: NOW,
          }),
          cancelRun,
        },
        dispatch: { wakeBuild, wakeRun },
        transfers: {
          ...jobs.transfers,
          requestDownload: async () => ({
            fileId,
            method: "GET",
            url: transferOrigin + "/v1/transfers/" + scope.organizationId + "/" + "c".repeat(64),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        },
      },
    }),
  );
  const publish = await ready.request(base + "/job-definitions/merge/versions", {
    method: "POST",
    headers: { ...JSON_BEARER, "Idempotency-Key": "pub-1" },
    body: JSON.stringify({
      source_revision: revision,
      context_path: ".",
      dockerfile: "jobs/Dockerfile",
      entrypoint: ["node", "/run.js"],
      max_runtime_seconds: 60,
      max_build_credit_micros: "1000",
    }),
  });
  expect(publish.status).toBe(202);
  expect(wakeBuild).toHaveBeenCalledExactlyOnceWith({ scope, versionId });
  expect(
    await (
      await ready.request(base + "/job-definitions/merge/versions/" + versionId, {
        headers: BEARER,
      })
    ).json(),
  ).toMatchObject({ name, state: "ready", source_revision: revision });
  expect(
    await (
      await ready.request(base + "/job-quotes", {
        method: "POST",
        headers: JSON_BEARER,
        body: JSON.stringify({
          version_id: versionId,
          input_refs: [fileId],
          max_runtime_seconds: 60,
        }),
      })
    ).json(),
  ).toMatchObject({ quote_id: quoteId, max_credit_micros: "153378" });
  const emptyStream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  expect(
    (
      await ready.request(base + "/job-runs/" + runId + "/cancel", {
        method: "POST",
        headers: BEARER,
        body: emptyStream(),
        duplex: "half",
      } as RequestInit)
    ).status,
  ).toBe(200);
  expect(
    (
      await ready.request(base + "/job-runs/" + runId + "/cancel", {
        method: "POST",
        headers: JSON_BEARER,
        body: "{}",
      })
    ).status,
  ).toBe(400);
  expect(wakeRun).toHaveBeenLastCalledWith({
    scope,
    runId,
    versionId,
    generation: 1,
    action: "cancel",
  });
  const download = (init?: RequestInit) =>
    ready.request(base + "/job-runs/" + runId + "/outputs/" + fileId + "/download", {
      method: "POST",
      headers: BEARER,
      ...init,
    });
  expect((await download()).status).toBe(404);
  expect((await download({ headers: JSON_BEARER, body: "{}" })).status).toBe(400);
  getRun.mockResolvedValueOnce({ ...run, state: "succeeded", outputRefs: [fileId] });
  expect(
    await (
      await download({
        body: emptyStream(),
        duplex: "half",
      } as RequestInit)
    ).json(),
  ).toMatchObject({
    method: "GET",
    url: expect.stringMatching(/^https:\/\/job-files\.dev\.ohmyho\.st\/v1\/transfers\//u),
  });
});
