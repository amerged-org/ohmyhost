import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  JobFilesRuntime,
  JobTransferRuntime,
  JobDispatchRuntime,
  JobPublication,
} from "../src/worker-main.js";
import worker from "../src/worker-main.js";
import type { DispatchEnv } from "../src/dispatch.js";
import type { FileLocation, TransferEnv } from "../src/file-transfers.js";
import { cleanExpired, transferRequest } from "../src/file-transfers.js";

vi.mock("cloudflare:workers", () => {
  class Service<Env> {
    constructor(
      _ctx: unknown,
      protected readonly env: Env,
    ) {}
  }
  return { WorkerEntrypoint: Service, WorkflowEntrypoint: Service, DurableObject: Service };
});
vi.mock("../src/build.js", () => ({
  JobBuild: vi.fn(),
  JobImagePublisher: vi.fn(),
  BuildDependencyEgress: vi.fn(),
  buildAndRegisterVersion: vi.fn(async () => ({
    outcome: "succeeded",
    imageDigest: "sha256:" + "a".repeat(64),
    imageName: "pin",
    elapsedMs: 12,
  })),
}));
vi.mock("../src/retirement.js", () => ({ maintainRetiredJobs: async () => {} }));

const id = "01M89JSNBZH0Y3RV4VTA85R700",
  other = "01M89JSNBZH0Y3RV4VTA85R711";
const scope = { organizationId: id, projectId: other, environmentId: id };
const attempt = { scope, runId: id, generation: 1 };
const origin = "https://job-files.dev.ohmyho.st";
const actor = { principalId: "user:example" };
const grant = { fileId: id, expiresAt: "2026-11-25T19:00:00.000Z" };
const sampleEtag = "a".repeat(32);
function asStream(bytes: Uint8Array) {
  return new Blob([new Uint8Array(bytes).buffer]).stream();
}
const input: FileLocation = {
  scope,
  fileId: id,
  region: "eu",
  sizeBytes: 3,
  etag: sampleEtag,
  state: "ready",
  mediaType: "image/png",
};
const request = { scope, actor, kind: "input" as const, sizeBytes: 3, mediaType: "image/png" };
beforeEach(() =>
  vi.stubGlobal(
    "FixedLengthStream",
    class extends TransformStream {
      constructor(expected: number) {
        let count = 0;
        super({
          transform(chunk, controller) {
            count += chunk.length;
            if (count > expected) throw new RangeError("overflow");
            controller.enqueue(chunk);
          },
          flush() {
            if (count !== expected) throw new RangeError("incomplete");
          },
        });
      }
    },
  ),
);
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const payload = Uint8Array.of(1, 2, 3),
    out = { ...input, fileId: other };
  const bytes = new Map<string, Uint8Array>();
  const bucket = {
    head: vi.fn(async (key: string) =>
      bytes.has(key) ? { etag: sampleEtag, size: bytes.get(key)?.length ?? 0 } : null,
    ),
    put: vi.fn(async (key: string, body: ReadableStream<Uint8Array> | Uint8Array) => {
      const stored = new Uint8Array(
        await new Response(
          body instanceof Uint8Array ? new Uint8Array(body).buffer : body,
        ).arrayBuffer(),
      );
      bytes.set(key, stored);
      return { size: stored.length, etag: sampleEtag };
    }),
    get: vi.fn(async (key: string) => {
      const stored = bytes.get(key);
      return stored
        ? {
            size: stored.length,
            etag: sampleEtag,
            body: asStream(stored),
          }
        : null;
    }),
    delete: vi.fn(async (key: string) => {
      bytes.delete(key);
    }),
  };
  const core = {
    requestUpload: vi.fn(async () => grant),
    requestDownload: vi.fn(async () => grant),
    redeemGrant: vi.fn(async () => input),
    completeUpload: vi.fn(async () => ({ fileId: id })),
    resolveAttemptFile: vi.fn<TransferEnv["FILE_CORE"]["resolveAttemptFile"]>(async () => ({
      ...input,
      kind: "temporary",
    })),
    reserveOutput: vi.fn(async () => out),
    completeOutput: vi.fn(async () => ({ fileRef: other })),
    expiredFiles: vi.fn(async () => [{ ...scope, fileId: id, region: "eu" as const }]),
    retireFile: vi.fn(async () => {}),
  };
  const env = {
    JOB_FILES_EU: bucket,
    JOB_FILES_US: bucket,
    JOB_TRANSFER_ORIGIN: origin,
    FILE_CORE: core,
    JOB_PROJECT_STORAGE: { readInput: vi.fn(async () => new Response("project")) },
    JOB_STAGE: "development" as const,
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_JOB_PUBLISH_TOKEN: "only-for-fixture",
    JOB_SOURCE: { readArchive: vi.fn(async () => new Response("source")) },
    JOB_AUTHORITY: {
      getAttempt: vi.fn(async () => ({ state: "succeeded", versionId: other, generation: 1 })),
      listDispatches: vi.fn<DispatchEnv["JOB_AUTHORITY"]["listDispatches"]>(async () => []),
      claimBuild: vi.fn(async () => ({
        ...attempt,
        versionId: other,
        state: "building",
        dockerfile: "Dockerfile",
      })),
      finishBuild: vi.fn(async () => ({ state: "ready" })),
    },
    JOB_PUBLICATIONS: { create: vi.fn(async () => ({})), get: vi.fn(async () => ({})) },
  };
  return { env, core, bucket, payload };
}
it("streams private upload and result grants, withholds a changed/wrong transfer and cleans expired files", async () => {
  const { env, core, payload, bucket } = fixture();
  const service = new JobTransferRuntime({}, env as never),
    files = new JobFilesRuntime({}, env as never);
  const stopped = await worker.fetch(
    new Request("https://job-files.dev.ohmyho.st/v1/transfers/invalid", { method: "PUT" }),
    { ...env, OMH_DATABASE_CUTOVER_MAINTENANCE: "on" } as never,
  );
  expect(stopped.status).toBe(503);
  expect(stopped.headers.get("retry-after")).toBe("60");
  expect(core.redeemGrant).not.toHaveBeenCalled();
  const upload = await service.requestUpload(request),
    download = await service.requestDownload({ scope, actor, runId: id, fileId: id });
  expect(upload.url).not.toBe(download.url);
  expect(upload.method).toBe("PUT");
  expect(core.requestUpload.mock.calls[0]).not.toContain(upload.url);
  expect((await transferRequest(env, new Request(upload.url, { method: "OPTIONS" }))).status).toBe(
    204,
  );
  expect(
    (
      await worker.fetch(
        new Request(upload.url, {
          method: "PUT",
          headers: { "content-type": "image/png", "content-length": "3" },
          body: payload,
        }),
        env as never,
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await transferRequest(
        env,
        new Request(upload.url, {
          method: "PUT",
          headers: { "content-type": "image/png" },
          body: payload,
        }),
      )
    ).status,
  ).toBe(204);
  expect(bucket.put).toHaveBeenCalledTimes(1);
  expect(
    new Uint8Array(await (await transferRequest(env, new Request(download.url))).arrayBuffer()),
  ).toEqual(payload);
  expect(
    (await (await files.readInput({ ...attempt, fileRef: id })).arrayBuffer()).byteLength,
  ).toBe(3);
  await files.readParameters({ ...attempt, parametersRef: id });
  core.resolveAttemptFile.mockResolvedValueOnce({ kind: "project" });
  expect(await (await files.readInput({ ...attempt, fileRef: id })).text()).toBe("project");
  expect(
    await files.stageOutput(
      { ...attempt, ordinal: 0, sizeBytes: 3, mediaType: "image/png" },
      asStream(payload),
    ),
  ).toEqual({ fileRef: other });
  core.redeemGrant.mockRejectedValueOnce(new Error("job_scope_denied"));
  expect((await transferRequest(env, new Request(download.url))).status).toBe(404);
  await cleanExpired(env);
  expect(core.retireFile).toHaveBeenCalledWith({ organizationId: id, fileId: id });
});
it("wakes accepted work under its durable identity and returns an immutable publication receipt", async () => {
  const { env } = fixture();
  const dispatched = new JobDispatchRuntime({}, env as never);
  await dispatched.wakeBuild({ scope, versionId: other });
  await dispatched.wakeRun({ ...attempt, action: "start" });
  expect(env.JOB_PUBLICATIONS.create).toHaveBeenCalledWith({
    id: other,
    params: { scope, versionId: other },
  });
  const publication = new JobPublication({}, env as never);
  await publication.run(
    { payload: { scope, versionId: other } },
    { do: async (_name, _policy, call) => call() },
  );
  expect(env.JOB_AUTHORITY.finishBuild).toHaveBeenCalledWith(
    expect.objectContaining({ versionId: other, outcome: "succeeded" }),
  );
  env.JOB_AUTHORITY.listDispatches.mockResolvedValueOnce([
    { scope, region: "eu", kind: "build", resourceId: other, generation: 1 },
    { scope, region: "eu", kind: "stop", resourceId: id, generation: 1 },
  ]);
  let pending: Promise<unknown> | undefined;
  worker.scheduled({}, env as never, {
    waitUntil(task) {
      pending = task;
    },
  });
  await pending;
  expect(env.JOB_AUTHORITY.listDispatches).toHaveBeenCalledTimes(2);
  expect(env.JOB_PUBLICATIONS.create).toHaveBeenCalledTimes(2);
  expect(env.JOB_AUTHORITY.getAttempt).toHaveBeenCalledTimes(2);
});
