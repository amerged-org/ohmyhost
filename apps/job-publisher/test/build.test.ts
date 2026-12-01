import { afterEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => {
  class Runtime {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  }
  return { DurableObject: Runtime, WorkerEntrypoint: Runtime };
});
vi.mock("../src/executor-template.js", () => ({ executorTemplate: "export default {}" }));
import {
  BuildDependencyEgress,
  JobBuild,
  JobImagePublisher,
  buildAndRegisterVersion,
  jobWorkflowName,
  fenceBuild,
  type BuildEnv,
  type VersionBuild,
} from "../src/build.js";
import * as registration from "../src/build-registration.js";
import * as upload from "../src/build-upload.js";
import {
  publishedDigest,
  registerVersion,
  registryCredentials,
} from "../src/build-registration.js";
const id = "01KB023456789ABCDEFGHJKMNP",
  digest = "sha256:" + "a".repeat(64),
  acc = "e".repeat(32);
const c: VersionBuild = {
  scope: { organizationId: id, projectId: id, environmentId: id },
  versionId: id,
  sourceRevision: "f".repeat(40),
  contextPath: ".",
  dockerfile: "Dockerfile",
  region: "eu",
};
const stream = (v = "x") => new Blob([v]).stream();
function state() {
  const map = new Map<string, unknown>();
  return {
    async get<T>(k: string) {
      return map.get(k) as T | undefined;
    },
    async put(k: string, v: unknown) {
      map.set(k, structuredClone(v));
    },
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
  };
}
afterEach(() => vi.unstubAllGlobals());
it("registers and verifies a scoped digest against the real provider wire format and rejects foreign resource names", async () => {
  const env = {
    JOB_STAGE: "development" as const,
    CLOUDFLARE_ACCOUNT_ID: acc,
    CLOUDFLARE_JOB_PUBLISH_TOKEN: "test",
  };
  const name = jobWorkflowName(env, id);
  let prepared = false;
  let registered = false,
    app = false,
    workflow = false,
    privateRoute = false;
  const settings = {
    bindings: [
      { name: "JOB_SCOPE", json: { ...c.scope, versionId: id, region: "eu", imageDigest: digest } },
      { name: "JOB_ATTEMPTS", namespace_id: "a".repeat(32) },
      { name: "JOB_AUTHORITY", service: "ohmyho-control-store-poc-private-fullstack" },
      { name: "JOB_FILES", service: "ohmyho-job-publisher-poc-private-fullstack" },
    ],
  };
  let foreign = false;
  const ok = (result: unknown) => Response.json({ success: true, result });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init: RequestInit = {}) => {
      const u = new URL(input);
      const path = u.pathname;
      if (path.endsWith("/image-preparations")) {
        const state = prepared ? "ready" : "pending";
        prepared = true;
        return ok({ image: JSON.parse(String(init.body)).image, status: state });
      }
      if (u.hostname === "registry.cloudflare.com")
        return new Response(null, { headers: { "docker-content-digest": digest } });
      if (path.endsWith("credentials"))
        return ok({
          username: "one",
          password: "temp",
          account_id: acc,
          registry_host: "registry.cloudflare.com",
        });
      if (path.endsWith("/settings"))
        return registered
          ? ok(foreign ? { bindings: [] } : settings)
          : new Response(null, { status: 404 });
      if (
        path.endsWith("/" + name) &&
        path.includes("/workers/scripts/") &&
        init.method === "PUT"
      ) {
        const form = init.body as FormData;
        const meta = JSON.parse(String(form.get("metadata")));
        expect(meta.containers[0].images.job).toBe(
          "registry.cloudflare.com/" + acc + "/" + name + "@" + digest,
        );
        registered = true;
        return ok({});
      }
      if (path.endsWith("/applications")) {
        if (init.method === "POST") app = true;
        return ok(
          app
            ? [
                {
                  name,
                  scheduling_policy: "durable_object",
                  durable_objects: { namespace_id: "a".repeat(32) },
                },
              ]
            : [],
        );
      }
      if (path.endsWith("/workflows/" + name)) {
        if (init.method === "PUT") workflow = true;
        return workflow
          ? ok({ script_name: name, class_name: "JobInvocation" })
          : new Response(null, { status: 404 });
      }
      if (path.endsWith("/subdomain")) {
        if (init.method === "POST") privateRoute = true;
        return ok({ enabled: !privateRoute, previews_enabled: !privateRoute });
      }
      if (path.endsWith("/deployments"))
        return ok({
          deployments: [{ versions: [{ percentage: 100, version_id: "a".repeat(36) }] }],
        });
      return ok({
        resources: {
          script_runtime: {
            containers: [
              {
                name,
                class_name: "JobAttempt",
                images: { job: "registry.cloudflare.com/" + acc + "/" + name + "@" + digest },
              },
            ],
          },
        },
      });
    }),
  );
  expect(await registerVersion(env, c, digest)).toContain(name);
  expect(await registerVersion(env, c, digest)).toContain(name);
  expect(await registryCredentials(env)).toEqual({ username: "one", password: "temp" });
  expect(await publishedDigest(env, id)).toBe(digest);
  foreign = true;
  await expect(registerVersion(env, c, digest)).rejects.toThrow("identity_mismatch");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ errors: [{ code: 10021 }] }, { status: 400 })),
  );
  await expect(registration.cloud(env, "/workers/test")).rejects.toThrow("400_10021");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("bad gateway", { status: 502 })),
  );
  await expect(registration.cloud(env, "/workers/test")).rejects.toThrow("502");
});
it("keeps builder credentials out of customer processes and reuses a published digest across dispatch retries", async () => {
  const name = jobWorkflowName({ JOB_STAGE: "development" }, id);
  const receipt = {
    outcome: "succeeded",
    imageName: name,
    imageDigest: digest,
    elapsedMs: 22,
  } as const;
  const builder = {
    dependencyFailure: vi.fn(async () => {}),
    build: vi.fn(async () => receipt),
    fence: vi.fn(async () => {}),
  };
  const env: BuildEnv = {
    JOB_STAGE: "development",
    CLOUDFLARE_ACCOUNT_ID: acc,
    CLOUDFLARE_JOB_PUBLISH_TOKEN: "private",
    JOB_BUILDS: { jurisdiction: () => ({ getByName: () => builder }) },
    JOB_IMAGE_PUBLISHERS: {
      jurisdiction: () => ({
        getByName: () => ({ publish: vi.fn(), observed: vi.fn(), fence: vi.fn(async () => null) }),
      }),
    },
  };
  expect(await buildAndRegisterVersion(env, c, stream())).toEqual(receipt);
  const storage = state();
  const commands: string[][] = [];
  const g = {
    running: false,
    images: { builder: "builder", publisher: "publisher" },
    start() {
      this.running = true;
    },
    async destroy() {
      this.running = false;
    },
    async inspect() {
      return this.running ? {} : null;
    },
    interceptOutboundHttp: vi.fn(async () => {}),
    interceptOutboundHttps: vi.fn(async () => {}),
    async exec(a: string[], o: { stdin?: ReadableStream<Uint8Array>; stdout: string }) {
      commands.push(a);
      if (o.stdin) await new Response(o.stdin).arrayBuffer();
      return {
        exitCode: Promise.resolve(a[0] === "sh" && a[1] === "-c" ? 2 : 0),
        stdout: o.stdout === "pipe" ? stream("{}") : null,
      };
    },
  };
  const ctx = {
    container: g,
    id: { jurisdiction: "eu" },
    storage,
    exports: { BuildDependencyEgress: () => ({}) },
  };
  const controller = new JobBuild(ctx, env);
  const failure = await controller.build(c, stream());
  expect(failure.outcome).toBe("failed");
  expect(g.running).toBe(false);
  expect(JSON.stringify(commands)).not.toContain("private");
  expect(await controller.build(c, stream())).toEqual(failure);
  await controller.alarm();
  await controller.dependencyFailure();
  expect(await storage.get("dependencyFailure")).toBe(true);
  const ps = state();
  await ps.put("push", { c, digest });
  const publisher = new JobImagePublisher({ ...ctx, storage: ps }, env);
  expect(await publisher.observed(c)).toBe(digest);
  expect(await publisher.publish(c, 1, stream())).toBe(digest);
  await publisher.alarm();
  expect((await fenceBuild(env, c)).imageDigest).toBeNull();
  await controller.fence(c);
  await expect(controller.build(c, stream())).rejects.toThrow("retired");
  expect(await publisher.fence(c)).toBe(digest);
  await expect(publisher.publish(c, 1, stream())).rejects.toThrow("retired");
  const read = vi.spyOn(registration, "publishedDigest").mockResolvedValue(null);
  vi.spyOn(registration, "registryCredentials").mockResolvedValue({
    username: "temporary",
    password: "registry-only",
  });
  vi.spyOn(registration, "registerVersion").mockResolvedValue(name);
  vi.spyOn(upload, "uploadImage").mockImplementation(
    async (_env, _version, _manifest, pin, read, before) => {
      await before?.();
      await new Response(await read({ digest: pin, size: 1 })).arrayBuffer();
      return pin;
    },
  );
  const pushState = state();
  const healthyGuest = {
    ...g,
    async exec(cmd: string[], opts: { stdin?: ReadableStream<Uint8Array> }) {
      if (opts.stdin) await new Response(opts.stdin).arrayBuffer();
      const output =
        cmd[0] === "cat"
          ? "tar"
          : cmd[0] === "sh" && cmd[1] === "-c"
            ? '{"size":3}'
            : JSON.stringify({ imageDigest: digest });
      return { exitCode: Promise.resolve(0), stdout: stream(output) };
    },
  };
  const trusted = new JobImagePublisher(
    { ...ctx, container: { ...healthyGuest }, storage: pushState },
    env,
  );
  const healthyEnv = {
    ...env,
    JOB_IMAGE_PUBLISHERS: { jurisdiction: () => ({ getByName: () => trusted }) },
  };
  const complete = new JobBuild(
    { ...ctx, container: { ...healthyGuest }, storage: state() },
    healthyEnv,
  );
  const ready = await complete.build(c, stream());
  expect(ready).toEqual(expect.objectContaining({ outcome: "succeeded", imageDigest: digest }));
  expect(await trusted.observed(c)).toBe(digest);
  await pushState.put("push", { c, expected: digest });
  expect(await trusted.observed(c)).toBeNull();
  expect(await trusted.fence(c)).toBeNull();
  expect(await pushState.get("push")).toEqual({ c, confirmedAbsent: true });
  await expect(trusted.publish(c, 1, stream())).rejects.toThrow("retired");
  const orphanState = state();
  await orphanState.put("v", { c, phase: "publishing", elapsedMs: 22 });
  const orphan = new JobBuild(
    { ...ctx, container: { ...healthyGuest }, storage: orphanState },
    healthyEnv,
  );
  expect(await orphan.build(c, stream())).toEqual({
    outcome: "infrastructure_failed",
    elapsedMs: null,
  });
  await pushState.put("push", { c, expected: digest });
  read.mockResolvedValue("sha256:" + "b".repeat(64));
  await expect(trusted.observed(c)).rejects.toThrow("registry_identity_conflict");
  read.mockResolvedValue(digest);
  expect(await trusted.observed(c)).toBe(digest);

  vi.useFakeTimers();
  try {
    for (const providerFault of [false, true]) {
      const journal = state();
      const started = Promise.withResolvers<true>(),
        exit = Promise.withResolvers<number>();
      const write = journal.put;
      journal.put = async (k, v) => {
        await write(k, v);
        if (k === "v" && (v as { execution?: unknown }).execution) started.resolve(true);
      };
      const guest = {
        ...healthyGuest,
        async exec(args: string[], opts: { stdin?: ReadableStream<Uint8Array> }) {
          if (args[0] === "python3" && args[1] === "-c")
            return { pid: 9, exitCode: Promise.resolve(0), stdout: null };
          if (args[1] === "-c") return { pid: 123, exitCode: exit.promise, stdout: stream("{}") };
          return healthyGuest.exec(args, opts);
        },
        async destroy() {
          this.running = false;
          exit.resolve(137);
        },
      };
      const timed = new JobBuild({ ...ctx, storage: journal, container: guest }, healthyEnv);
      const result = timed.build(c, stream());
      await started.promise;
      const { execution } = (await journal.get("v")) as {
        execution: { startedAt: number; deadline: number };
      };
      expect(execution.deadline - execution.startedAt).toBe(480000);
      if (providerFault) await timed.dependencyFailure();
      vi.setSystemTime(execution.deadline + 10);
      await timed.alarm();
      expect(guest.running).toBe(false);
      expect(await result).toEqual(
        providerFault
          ? { outcome: "infrastructure_failed", elapsedMs: null }
          : { outcome: "failed", elapsedMs: 480000 },
      );
    }
  } finally {
    vi.useRealTimers();
  }
  vi.restoreAllMocks();
});
it("blocks arbitrary package egress and strips credentials from public fetches", async () => {
  const dependencyFailure = vi.fn(async () => {});
  const e = new BuildDependencyEgress({ props: { region: "eu", versionId: id } }, {
    JOB_STAGE: "development",
    JOB_BUILDS: { jurisdiction: () => ({ getByName: () => ({ dependencyFailure }) }) },
  } as unknown as BuildEnv);
  const upstream = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", upstream);
  expect((await e.fetch(new Request("https://example.test/"))).status).toBe(403);
  expect(
    (
      await e.fetch(
        new Request("https://registry.npmjs.org/a", {
          headers: { authorization: "private", cookie: "secret" },
        }),
      )
    ).status,
  ).toBe(200);
  const call = upstream.mock.calls[0] as unknown as [URL, RequestInit];
  expect(new Headers(call[1].headers).has("authorization")).toBe(false);
  expect(new Headers(call[1].headers).has("cookie")).toBe(false);
  upstream.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect((await e.fetch(new Request("https://registry.npmjs.org/a"))).status).toBe(429);
  expect(dependencyFailure).toHaveBeenCalledOnce();
});

it("streams each blob through the exact-length distribution upload and checks the committed digest", async () => {
  const env = {
    JOB_STAGE: "development" as const,
    CLOUDFLARE_ACCOUNT_ID: acc,
    CLOUDFLARE_JOB_PUBLISH_TOKEN: "test",
  };
  const bytes = new Uint8Array(8 * 1024 * 1024 + 2),
    conf = new Uint8Array([1]);
  const md = async (b: Uint8Array<ArrayBuffer>) =>
    "sha256:" + Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");
  const cfgDigest = await md(conf),
    blobDigest = await md(bytes);
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: { size: 1, digest: cfgDigest },
      layers: [{ size: bytes.length, digest: blobDigest }],
    }),
  );
  const pin = await md(manifest),
    name = jobWorkflowName(env, id),
    base = "/v2/" + acc + "/" + name;
  let foreign = false,
    rejectWithNonJson = false,
    rejectCommit = false,
    received = 0;
  vi.stubGlobal(
    "FixedLengthStream",
    class<T> extends TransformStream<T, T> {
      constructor(size: number) {
        super();
        expect(size).toBe(bytes.length);
      }
    },
  );
  vi.spyOn(registration, "registryCredentials").mockResolvedValue({
    username: "temporary",
    password: "registry",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL | string, opts: RequestInit) => {
      const u = new URL(url);
      expect(u.hostname).toBe("registry.cloudflare.com");
      if (opts.method === "HEAD" && u.pathname.endsWith(cfgDigest))
        return new Response(null, { status: 200, headers: { "docker-content-digest": cfgDigest } });
      if (opts.method === "HEAD" && u.pathname.includes("/blobs/"))
        return new Response(null, { status: 404 });
      if (opts.method === "POST")
        return new Response(null, {
          status: 202,
          headers: {
            location: foreign
              ? "https://example.invalid/upload"
              : base + "/blobs/uploads/abc?opaque=~",
          },
        });
      if (opts.method === "PUT" && u.pathname.includes("/blobs/")) {
        expect(u.href).toContain("opaque=~&digest=");
        expect(u.searchParams.get("digest")).toBe(blobDigest);
        const observed = new Uint8Array(await new Response(opts.body).arrayBuffer());
        received = observed.length;
        expect(await md(observed)).toBe(blobDigest);
        if (rejectWithNonJson) return new Response("upstream unavailable", { status: 502 });
        if (rejectCommit)
          return Response.json({ errors: [{ code: "DIGEST_INVALID" }] }, { status: 400 });
      }
      return new Response(null, {
        status: opts.method === "HEAD" ? 200 : 201,
        headers: { "docker-content-digest": pin },
      });
    }),
  );
  const read = async () => new Blob([bytes]).stream();
  expect(await upload.uploadImage(env, id, manifest, pin, read)).toBe(pin);
  expect(received).toBe(bytes.length);
  rejectCommit = true;
  await expect(upload.uploadImage(env, id, manifest, pin, read)).rejects.toThrow("DIGEST_INVALID");
  rejectWithNonJson = true;
  await expect(upload.uploadImage(env, id, manifest, pin, read)).rejects.toThrow("502_unspecified");
  foreign = true;
  await expect(upload.uploadImage(env, id, manifest, pin, read)).rejects.toThrow(
    "location_invalid",
  );
  vi.restoreAllMocks();
});
