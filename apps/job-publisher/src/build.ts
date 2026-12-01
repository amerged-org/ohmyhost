import { uploadImage } from "./build-upload.js";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  jobWorkflowName,
  publishedDigest,
  registerVersion,
  type BuildReceipt,
  type RegistryEnv,
  type VersionBuild,
} from "./build-registration.js";
export { jobWorkflowName, type BuildReceipt, type VersionBuild } from "./build-registration.js";
type Proc = { pid?: number; exitCode: Promise<number>; stdout: ReadableStream<Uint8Array> | null };
type BuildContainer = {
  running: boolean;
  images: Record<string, string>;
  start(opts: { image: string; instance: "basic" | "standard-3"; enableInternet: boolean }): void;
  destroy(): Promise<void>;
  inspect(): Promise<unknown>;
  exec(
    a: string[],
    o: {
      stdin?: ReadableStream<Uint8Array>;
      stdout: "ignore" | "pipe";
      stderr: "ignore";
      signal: AbortSignal;
    },
  ): Promise<Proc>;
  interceptOutboundHttp(host: string, handler: unknown): Promise<void>;
  interceptOutboundHttps(host: string, handler: unknown): Promise<void>;
};
type BuildCtx = {
  container: BuildContainer;
  id: { jurisdiction: string };
  exports: {
    BuildDependencyEgress(input: { props: { versionId: string; region: "eu" | "us" } }): unknown;
  };
  storage: {
    get<T>(k: string): Promise<T | undefined>;
    put(k: string, v: unknown): Promise<void>;
    setAlarm(t: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
};
export type BuildFence = Pick<VersionBuild, "scope" | "versionId" | "region">;
type BuildStub = {
  dependencyFailure(): Promise<void>;
  fence(c: BuildFence): Promise<void>;
  build(c: VersionBuild, src: ReadableStream<Uint8Array>): Promise<BuildReceipt>;
};
type PushStub = {
  fence(c: BuildFence): Promise<string | null>;
  publish(c: VersionBuild, bytes: number, archive: ReadableStream<Uint8Array>): Promise<string>;
  observed(c: VersionBuild): Promise<string | null>;
};
type Namespace<T> = { jurisdiction(r: "eu" | "us"): { getByName(name: string): T } };
export type BuildEnv = RegistryEnv & {
  JOB_BUILDS: Namespace<BuildStub>;
  JOB_IMAGE_PUBLISHERS: Namespace<PushStub>;
};
const sourceCap = 64 * 1024 * 1024,
  artifactCap = 1024 * 1024 * 1024,
  maxBuildMs = 480_000;
const dependencyHosts = new Set([
  "auth.docker.io",
  "mirror.gcr.io",
  "storage.googleapis.com",
  "registry-1.docker.io",
  "production.cloudflare.docker.com",
  "production.cloudfront.docker.com",
  "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "deb.debian.org",
  "security.debian.org",
  "dl-cdn.alpinelinux.org",
]);

/** Public dependency fetches only. Even a forged Host header cannot turn the intercept into general egress. */
export class BuildDependencyEgress extends WorkerEntrypoint<BuildEnv> {
  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    if (
      !["GET", "HEAD"].includes(request.method) ||
      !["http:", "https:"].includes(u.protocol) ||
      u.port ||
      u.username ||
      u.password ||
      !dependencyHosts.has(u.hostname)
    )
      return new Response(null, { status: 403 });
    const h = new Headers();
    for (const n of ["accept", "range", "if-none-match", "if-modified-since", "user-agent"]) {
      const v = request.headers.get(n);
      if (v) h.set(n, v);
    }
    if (
      (u.hostname === "registry-1.docker.io" || u.hostname === "mirror.gcr.io") &&
      u.protocol === "https:"
    ) {
      const a = request.headers.get("authorization");
      if (a?.startsWith("Bearer ")) h.set("authorization", a);
    }
    const response = await fetch(u, { method: request.method, headers: h, redirect: "manual" });
    // A provider rate limit or outage can fail a valid build. This evidence comes
    // from the trusted upstream response, never from customer-controlled stderr.
    if (response.status === 429 || response.status >= 500) {
      const { props } = this.ctx as unknown as {
        props: { versionId: string; region: "eu" | "us" };
      };
      await this.env.JOB_BUILDS.jurisdiction(props.region)
        .getByName(jobWorkflowName(this.env, props.versionId))
        .dependencyFailure();
    }
    return response;
  }
}
function bound(stream: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let n = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(v, ctl) {
        n += v.length;
        if (n > max) throw Error("job_build_limit");
        ctl.enqueue(v);
      },
    }),
  );
}
function validate(c: VersionBuild): void {
  const path = (s: string) =>
    typeof s === "string" &&
    s.length <= 256 &&
    s.split("/").every((p) => p !== "." && p !== ".." && /^[A-Za-z0-9._-]+$/u.test(p));
  if (
    !c ||
    !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(c.versionId) ||
    ![c.scope?.organizationId, c.scope?.projectId, c.scope?.environmentId].every((s) =>
      /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(s),
    ) ||
    !/^[a-f0-9]{40}$/u.test(c.sourceRevision) ||
    !["eu", "us"].includes(c.region) ||
    (c.contextPath !== "." && !path(c.contextPath)) ||
    !path(c.dockerfilePath ?? c.dockerfile ?? "") ||
    (c.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(c.sourceSha256)) ||
    (c.maxBuildSeconds !== undefined &&
      (!Number.isInteger(c.maxBuildSeconds) || c.maxBuildSeconds < 1 || c.maxBuildSeconds > 480))
  )
    throw Error("invalid_job_build");
}
async function proc(
  c: BuildContainer,
  cmd: string[],
  signal: AbortSignal,
  stdin?: ReadableStream<Uint8Array>,
  capture = false,
  onStart?: (process: Proc) => Promise<void>,
): Promise<{ code: number; value: string }> {
  const p = await c.exec(cmd, {
    signal,
    stdout: capture ? "pipe" : "ignore",
    stderr: "ignore",
    ...(stdin ? { stdin } : {}),
  });
  await onStart?.(p);
  const [value, code] = await Promise.all([
    capture && p.stdout ? new Response(bound(p.stdout, 4096)).text() : Promise.resolve(""),
    p.exitCode,
  ]);
  return { value, code };
}
async function stop(c: BuildContainer): Promise<void> {
  if (c.running || (await c.inspect())) await c.destroy();
  if (c.running || (await c.inspect())) throw Error("job_build_stop_unconfirmed");
}

export function buildAndRegisterVersion(
  env: BuildEnv,
  c: VersionBuild,
  src: ReadableStream<Uint8Array>,
): Promise<BuildReceipt> {
  validate(c);
  return env.JOB_BUILDS.jurisdiction(c.region)
    .getByName(jobWorkflowName(env, c.versionId))
    .build(c, src);
}
/** Retirement uses exactly the producer namespaces and waits for in-flight provider writes to settle. */
export async function fenceBuild(
  env: BuildEnv,
  c: BuildFence,
): Promise<{ imageDigest: string | null }> {
  const name = jobWorkflowName(env, c.versionId);
  if (
    !["eu", "us"].includes(c.region) ||
    ![c.scope.organizationId, c.scope.projectId, c.scope.environmentId].every((id) =>
      /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(id),
    )
  )
    throw Error("invalid_job_fence");
  const b = env.JOB_BUILDS.jurisdiction(c.region).getByName(name);
  const p = env.JOB_IMAGE_PUBLISHERS.jurisdiction(c.region).getByName(name);
  const [, imageDigest] = await Promise.all([b.fence(c), p.fence(c)]);
  return { imageDigest };
}
function sameFence(a: BuildFence, b: BuildFence): boolean {
  return (
    a.versionId === b.versionId &&
    a.region === b.region &&
    a.scope.organizationId === b.scope.organizationId &&
    a.scope.projectId === b.scope.projectId &&
    a.scope.environmentId === b.scope.environmentId
  );
}
async function assertLive(ctx: BuildCtx): Promise<void> {
  if (await ctx.storage.get("retired")) throw Error("job_version_retired");
}
type PushState = { c: VersionBuild; expected?: string; digest?: string };
type BuildState = {
  c: VersionBuild;
  phase: "building" | "publishing" | "registering" | "done";
  elapsedMs: number | null;
  execution?: { startedAt: number; deadline: number; pid: number | null };
  digest?: string;
  result?: BuildReceipt;
};
function same(a: VersionBuild, b: VersionBuild): boolean {
  return (
    a.versionId === b.versionId &&
    a.sourceRevision === b.sourceRevision &&
    a.scope.organizationId === b.scope.organizationId &&
    a.scope.projectId === b.scope.projectId &&
    a.scope.environmentId === b.scope.environmentId &&
    a.region === b.region &&
    a.contextPath === b.contextPath &&
    (a.dockerfile ?? a.dockerfilePath) === (b.dockerfile ?? b.dockerfilePath)
  );
}
export class JobBuild extends DurableObject<BuildEnv> {
  private active: Promise<BuildReceipt> | null = null;
  async build(c: VersionBuild, src: ReadableStream<Uint8Array>): Promise<BuildReceipt> {
    validate(c);
    const ctx = this.ctx as unknown as BuildCtx;
    if (ctx.id.jurisdiction !== c.region) throw Error("wrong_build_jurisdiction");
    if (this.active) {
      await src.cancel();
      return this.active;
    }
    this.active = this.execute(ctx, c, src).finally(() => {
      this.active = null;
    });
    return this.active;
  }
  private async execute(
    ctx: BuildCtx,
    c: VersionBuild,
    src: ReadableStream<Uint8Array>,
  ): Promise<BuildReceipt> {
    const store = ctx.storage,
      guest = ctx.container,
      pub = this.env.JOB_IMAGE_PUBLISHERS.jurisdiction(c.region).getByName(
        jobWorkflowName(this.env, c.versionId),
      );
    await assertLive(ctx);
    let r = await store.get<BuildState>("v");
    if (r && !same(r.c, c)) throw Error("job_build_conflict");
    if (r) {
      await src.cancel();
      if (r.result) return r.result;
      if (r.phase === "building") {
        await this.observeDeadline(ctx, r);
        return this.interrupted(ctx, r);
      }
      const digest = r.digest ?? (await pub.observed(c));
      if (!digest) {
        await stop(guest);
        return this.complete(ctx, r, { outcome: "infrastructure_failed", elapsedMs: null });
      }
      await stop(guest);
      return this.register(ctx, r, digest);
    }
    r = { c, phase: "building", elapsedMs: null };
    await store.setAlarm(Date.now() + 60000);
    await store.put("v", r);

    try {
      const egress = ctx.exports.BuildDependencyEgress({
        props: { versionId: c.versionId, region: c.region },
      });
      await guest.interceptOutboundHttp("*", egress);
      await guest.interceptOutboundHttps("*", egress);
      await assertLive(ctx);
      const builderImage = guest.images["builder"];
      if (!builderImage) throw Error("job_builder_unavailable");
      guest.start({
        image: builderImage,
        instance: "standard-3",
        enableInternet: false,
      });
      const boot = AbortSignal.timeout(60000);
      const ready = await proc(
        guest,
        [
          "sh",
          "-ec",
          "until docker info >/dev/null 2>&1; do sleep 1; done; mkdir -p /work; cat > /work/input.tgz",
        ],
        boot,
        bound(src, sourceCap),
      );
      if (ready.code !== 0) throw Error("job_builder_unavailable");
      const max = Math.min(maxBuildMs, (c.maxBuildSeconds ?? 480) * 1000);
      const running = r;
      const launchAndExecution = AbortSignal.timeout(max + 60000);
      const build = await proc(
        guest,
        [
          "sh",
          "-c",
          'exec python3 /opt/omh/build.py "$@" < /work/input.tgz',
          "omh",
          c.contextPath,
          c.dockerfilePath ?? c.dockerfile ?? "",
          c.sourceSha256 ?? "",
        ],
        launchAndExecution,
        undefined,
        true,
        async (process) => {
          // Cloudflare has acknowledged the actual build process. Its PID is in
          // the trusted outer builder VM, outside the customer's nested build.
          const startedAt = Date.now();
          running.execution = {
            startedAt,
            deadline: startedAt + max,
            pid:
              typeof process.pid === "number" &&
              Number.isSafeInteger(process.pid) &&
              process.pid > 0
                ? process.pid
                : null,
          };
          await store.put("v", running);
          await store.setAlarm(running.execution.deadline);
        },
      );
      if (!r.execution) throw Error("job_build_start_unconfirmed");
      if (Date.now() >= r.execution.deadline) {
        await store.put("executionTimedOut", true);
        return this.interrupted(ctx, r);
      }
      r.elapsedMs = Math.max(0, Math.min(max, Date.now() - r.execution.startedAt));
      if (build.code !== 0) {
        await stop(guest);
        const providerFailure = await store.get<boolean>("dependencyFailure");
        const retired = await store.get("retired");
        return this.complete(
          ctx,
          r,
          providerFailure || retired
            ? { outcome: "infrastructure_failed", elapsedMs: null }
            : { outcome: "failed", elapsedMs: r.elapsedMs },
        );
      }
      const bytes = JSON.parse(build.value).size;
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > artifactCap)
        throw Error("job_image_limit");
      r.phase = "publishing";
      await store.put("v", r);
      await store.setAlarm(Date.now() + 300000);
      const image = await guest.exec(["cat", "/work/w56/image.tar"], {
        stdout: "pipe",
        stderr: "ignore",
        signal: AbortSignal.timeout(300000),
      });
      if (!image.stdout) throw Error("job_archive_unavailable");
      const drained = Promise.withResolvers<true>();
      let transferred = 0;
      const outgoing = image.stdout.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctl) {
            transferred += chunk.byteLength;
            if (transferred > bytes) throw Error("job_archive_too_large");
            ctl.enqueue(chunk);
          },
          flush() {
            if (transferred !== bytes) throw Error("job_archive_incomplete");
            drained.resolve(true);
          },
        }),
      );
      // Once the entire archive has left the guest, retire the expensive build
      // instance while the small trusted publisher compresses or pushes layers.
      const [digest] = await Promise.all([
        pub.publish(c, bytes, outgoing),
        (async () => {
          await drained.promise;
          if ((await image.exitCode) !== 0) throw Error("job_archive_incomplete");
          await stop(guest);
        })(),
      ]);
      r.digest = digest;
      r.phase = "registering";
      await store.put("v", r);
      await stop(guest);
      return await this.register(ctx, r, digest);
    } catch (error) {
      if (r.phase === "building") return this.interrupted(ctx, r);
      await stop(guest);
      throw error;
    }
  }
  private async observeDeadline(ctx: BuildCtx, r: BuildState): Promise<void> {
    const execution = r.execution;
    if (
      r.phase !== "building" ||
      !execution?.pid ||
      Date.now() < execution.deadline ||
      !ctx.container.running
    )
      return;
    try {
      const alive = await proc(
        ctx.container,
        [
          "python3",
          "-c",
          "import pathlib,sys; args=pathlib.Path('/proc/'+sys.argv[1]+'/cmdline').read_bytes().split(bytes(1)); sys.exit(0 if len(args)>1 and args[1]==b'/opt/omh/build.py' else 1)",
          String(execution.pid),
        ],
        AbortSignal.timeout(1500),
      );
      if (alive.code === 0) await ctx.storage.put("executionTimedOut", true);
    } catch {
      /* An unobservable process is not proof of billable timeout. */
    }
  }
  private async interrupted(ctx: BuildCtx, r: BuildState): Promise<BuildReceipt> {
    await stop(ctx.container);
    const timed = await ctx.storage.get<boolean>("executionTimedOut");
    const denied = await ctx.storage.get("retired");
    const provider = await ctx.storage.get("dependencyFailure");
    return this.complete(
      ctx,
      r,
      timed && r.execution && !denied && !provider
        ? { outcome: "failed", elapsedMs: r.execution.deadline - r.execution.startedAt }
        : { outcome: "infrastructure_failed", elapsedMs: null },
    );
  }
  private async register(ctx: BuildCtx, r: BuildState, digest: string): Promise<BuildReceipt> {
    if (r.elapsedMs === null) throw Error("job_build_usage_unavailable");
    await assertLive(ctx);
    const imageName = await registerVersion(this.env, r.c, digest);
    return this.complete(ctx, r, {
      outcome: "succeeded",
      imageDigest: digest,
      imageName,
      elapsedMs: r.elapsedMs,
    });
  }
  private async complete(
    ctx: BuildCtx,
    r: BuildState,
    result: BuildReceipt,
  ): Promise<BuildReceipt> {
    await ctx.storage.put("v", { ...r, phase: "done", result });
    await ctx.storage.deleteAlarm();
    return result;
  }
  async dependencyFailure(): Promise<void> {
    const ctx = this.ctx as unknown as BuildCtx;
    await ctx.storage.put("dependencyFailure", true);
  }
  async fence(c: BuildFence): Promise<void> {
    const ctx = this.ctx as unknown as BuildCtx,
      stored = await ctx.storage.get<BuildState>("v");
    if (ctx.id.jurisdiction !== c.region || (stored && !sameFence(stored.c, c)))
      throw Error("job_fence_conflict");
    await ctx.storage.put("retired", c);
    await stop(ctx.container);
    if (this.active) await Promise.allSettled([this.active]);
    await stop(ctx.container);
  }
  async alarm() {
    const ctx = this.ctx as unknown as BuildCtx,
      r = await ctx.storage.get<BuildState>("v");
    if (r?.phase === "building" && r.execution && Date.now() < r.execution.deadline) {
      await ctx.storage.setAlarm(r.execution.deadline);
      return;
    }
    await ctx.storage.setAlarm(Date.now() + 10000);
    if (r) await this.observeDeadline(ctx, r);
    await stop(ctx.container);
    await ctx.storage.deleteAlarm();
  }
}
export class JobImagePublisher extends DurableObject<BuildEnv> {
  private active: Promise<string> | null = null;
  async observed(c: VersionBuild): Promise<string | null> {
    validate(c);
    const ctx = this.ctx as unknown as BuildCtx;
    const staged = await ctx.storage.get<PushState>("push");
    if (ctx.id.jurisdiction !== c.region || (staged && !sameFence(staged.c, c)))
      throw Error("job_push_conflict");
    // Recovery must drain an existing publication, and permanently close an
    // absent attempt against any late delivery before it can release the hold.
    await ctx.storage.put("recoveryClosed", true);
    if (this.active) await Promise.allSettled([this.active]);
    await stop(ctx.container);
    return this.readReceipt(ctx, c);
  }
  private async readReceipt(ctx: BuildCtx, c: BuildFence): Promise<string | null> {
    const rec = await ctx.storage.get<PushState>("push");
    if (!rec) return null;
    if (!sameFence(rec.c, c)) throw Error("job_push_conflict");
    if (rec.digest || !rec.expected) return rec.digest ?? null;
    const actual = await publishedDigest(this.env, c.versionId);
    if (actual === null) {
      await ctx.storage.put("push", { c: rec.c, confirmedAbsent: true });
      return null;
    }
    if (actual !== rec.expected) throw Error("job_registry_identity_conflict");
    await ctx.storage.put("push", { ...rec, digest: actual });
    return actual;
  }
  async fence(c: BuildFence): Promise<string | null> {
    const ctx = this.ctx as unknown as BuildCtx,
      stored = await ctx.storage.get<PushState>("push");
    if (ctx.id.jurisdiction !== c.region || (stored && !sameFence(stored.c, c)))
      throw Error("job_fence_conflict");
    await ctx.storage.put("retired", c);
    await stop(ctx.container);
    if (this.active) await Promise.allSettled([this.active]);
    await stop(ctx.container);
    return this.readReceipt(ctx, c);
  }
  async publish(
    c: VersionBuild,
    bytes: number,
    archive: ReadableStream<Uint8Array>,
  ): Promise<string> {
    validate(c);
    const ctx = this.ctx as unknown as BuildCtx;
    if (
      ctx.id.jurisdiction !== c.region ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > artifactCap
    )
      throw Error("invalid_job_image");
    if (this.active) {
      await archive.cancel();
      return this.active;
    }
    this.active = this.push(ctx, c, bytes, archive).finally(() => {
      this.active = null;
    });
    return this.active;
  }
  private async push(
    ctx: BuildCtx,
    c: VersionBuild,
    bytes: number,
    archive: ReadableStream<Uint8Array>,
  ): Promise<string> {
    await assertLive(ctx);
    const rec = await ctx.storage.get<PushState>("push");
    if (rec) {
      await archive.cancel();
      if (!same(rec.c, c) || !rec.digest) throw Error("job_push_unconfirmed");
      return rec.digest;
    }
    if (await ctx.storage.get("recoveryClosed")) throw Error("job_publication_closed");
    await ctx.storage.setAlarm(Date.now() + 300000);
    await ctx.storage.put("push", { c });
    const g = ctx.container;
    try {
      // This separate VM runs only platform code. It treats the saved OCI image as bytes.
      await assertLive(ctx);
      const publisherImage = g.images["publisher"];
      if (!publisherImage) throw Error("job_publisher_unavailable");
      g.start({ image: publisherImage, instance: "basic", enableInternet: false });
      const signal = AbortSignal.timeout(280000);
      if (
        (
          await proc(
            g,
            ["python3", "/opt/omh/publish.py", "save", String(bytes)],
            signal,
            bound(archive, bytes),
          )
        ).code !== 0
      )
        throw Error("job_image_transfer_failed");
      const prepared = await proc(
        g,
        ["python3", "/opt/omh/publish.py", "prepare", "version"],
        signal,
        undefined,
        true,
      );
      const expected = prepared.code === 0 ? JSON.parse(prepared.value).imageDigest : null;
      if (typeof expected !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(expected))
        throw Error("job_image_prepare_failed");
      await assertLive(ctx);
      if ((await publishedDigest(this.env, c.versionId)) !== null)
        throw Error("job_registry_name_conflict");
      await assertLive(ctx);
      const read = async (key: string) => {
        const p = await g.exec(["python3", "/opt/omh/publish.py", "read", key], {
          signal,
          stdout: "pipe",
          stderr: "ignore",
        });
        if (!p.stdout) throw Error("job_image_archive_unavailable");
        const exit = p.exitCode;
        return p.stdout.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              controller.enqueue(chunk);
            },
            async flush() {
              if ((await exit) !== 0) throw Error("job_image_archive_incomplete");
            },
          }),
        );
      };
      const manifest = new Uint8Array(
        await new Response(bound(await read("manifest"), 128 * 1024)).arrayBuffer(),
      );
      const imageDigest = await uploadImage(
        this.env,
        c.versionId,
        manifest,
        expected,
        (layer) => read(layer.digest),
        async () => {
          // Individual blob transfers cannot publish a version. Fence the precise
          // externally visible manifest PUT before making it, so failures earlier
          // in the transfer can release a build reservation.
          await assertLive(ctx);
          await ctx.storage.put("push", { c, expected });
        },
      );
      await ctx.storage.put("push", { c, digest: imageDigest });
      return imageDigest;
    } finally {
      await stop(g);
      await ctx.storage.deleteAlarm();
    }
  }
  async alarm() {
    const ctx = this.ctx as unknown as BuildCtx;
    await ctx.storage.setAlarm(Date.now() + 10000);
    await stop(ctx.container);
    await ctx.storage.deleteAlarm();
  }
}
