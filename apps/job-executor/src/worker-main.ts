import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { JobController } from "./controller.js";
import { ContainerGuest } from "./guest.js";
import type {
  Attempt,
  Container,
  CorePort,
  DurableStorage,
  FilePort,
  VersionScope,
} from "./wire.js";

interface Context {
  readonly id: { readonly jurisdiction: string | undefined };
  readonly storage: DurableStorage;
  readonly container: Container;
  waitUntil(task: Promise<unknown>): void;
}
interface Stub {
  start(attempt: Attempt): Promise<void>;
  cancel(attempt: Attempt): Promise<void>;
  observe(attempt: Attempt): Promise<{ phase: string }>;
}
interface Namespace {
  jurisdiction(region: "eu" | "us"): { idFromName(name: string): unknown; get(id: unknown): Stub };
}
interface Environment {
  readonly JOB_SCOPE: VersionScope;
  readonly JOB_ATTEMPTS: Namespace;
  readonly JOB_AUTHORITY: CorePort;
  readonly JOB_FILES: FilePort;
}
function pin(env: Environment): VersionScope {
  const s = env.JOB_SCOPE;
  if (
    !s ||
    ![s.projectId, s.environmentId, s.organizationId, s.versionId].every(
      (x) => typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(x),
    ) ||
    !/^sha256:[0-9a-f]{64}$/u.test(s.imageDigest) ||
    !["us", "eu"].includes(s.region)
  )
    throw new Error("unconfigured_job_version");
  return s;
}

/** The publisher deploys these platform-owned bytes privately, pinning precisely one customer's version. */
function attemptStub(env: Environment, a: Attempt): Stub {
  const s = pin(env);
  if (
    !a ||
    a.scope?.organizationId !== s.organizationId ||
    a.scope.projectId !== s.projectId ||
    a.scope.environmentId !== s.environmentId ||
    typeof a.runId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(a.runId) ||
    !Number.isSafeInteger(a.generation) ||
    a.generation < 1
  )
    throw new Error("invalid_job_attempt");
  const ns = env.JOB_ATTEMPTS.jurisdiction(s.region);
  return ns.get(ns.idFromName(a.runId + "/" + a.generation));
}
export class JobExecutor extends WorkerEntrypoint<Environment> {
  start(a: Attempt) {
    return attemptStub(this.env, a).start(a);
  }
  cancel(a: Attempt) {
    return attemptStub(this.env, a).cancel(a);
  }
  observe(a: Attempt) {
    return attemptStub(this.env, a).observe(a);
  }
}

interface Step {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}
/** Authenticated provider invocation of the version's private DO. Workflow redelivery uses the same durable attempt. */
export class JobInvocation extends WorkflowEntrypoint<Environment> {
  async run(event: { payload: Attempt & { action: "start" | "cancel" | "observe" } }, step: Step) {
    const { action, scope, runId, generation } = event.payload;
    const attempt = { scope, runId, generation };
    const stub = attemptStub(this.env, attempt);
    if (action === "observe") return step.do("observe", () => stub.observe(attempt));
    if (action !== "start" && action !== "cancel") throw new Error("invalid_job_action");
    return step.do(action, async () => {
      if (action === "start") await stub.start(attempt);
      else await stub.cancel(attempt);
      return { accepted: true };
    });
  }
}
export class JobAttempt extends DurableObject<Environment> {
  private readonly controller: JobController;
  constructor(ctx: Context, env: Environment) {
    super(ctx, env);
    const s = pin(env);
    if (s.region !== ctx.id.jurisdiction) throw new Error("wrong_job_jurisdiction");
    this.controller = new JobController(
      s,
      ctx.storage,
      env.JOB_AUTHORITY,
      new ContainerGuest(ctx.container, env.JOB_FILES),
      (p) => ctx.waitUntil(p),
    );
  }
  start(a: Attempt) {
    return this.controller.start(a);
  }
  cancel(a: Attempt) {
    return this.controller.cancel(a);
  }
  observe(a: Attempt) {
    return this.controller.observe(a);
  }
  alarm() {
    return this.controller.alarm();
  }
}
export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
};
