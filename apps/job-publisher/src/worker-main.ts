import { WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import {
  issueTransfer,
  transferRequest,
  attemptInput,
  stageOutput,
  type GrantRequest,
  type Scope,
} from "./file-transfers.js";
import { buildRequest, wakeRun, wakeBuild, dispatchPending, type DispatchEnv } from "./dispatch.js";
import { maintainRetiredJobs } from "./retirement.js";
import { buildAndRegisterVersion } from "./build.js";
import {
  handleAuthenticatedJobAppRequest,
  handleTrustedJobAppRequest,
  type JobAppGatewayEnv,
} from "./job-app.js";
export { JobBuild, JobImagePublisher, BuildDependencyEgress } from "./build.js";
type BuildCmd = { scope: Scope; versionId: string };
interface BuildState extends BuildCmd {
  state: string;
  sourceRevision: string;
  contextPath: string;
  dockerfile: string;
  region: "us" | "eu";
  entrypoint: string[];
  maxBuildSeconds: number;
}
type Env = Parameters<typeof maintainRetiredJobs>[0] &
  DispatchEnv &
  Parameters<typeof buildAndRegisterVersion>[0] &
  JobAppGatewayEnv & {
    OMH_DATABASE_CUTOVER_MAINTENANCE?: string;
    JOB_SOURCE: { readArchive(cmd: BuildCmd): Promise<Response> };
    JOB_AUTHORITY: DispatchEnv["JOB_AUTHORITY"] & {
      claimBuild(cmd: BuildCmd): Promise<BuildState>;
      finishBuild(
        cmd: BuildCmd & {
          outcome: string;
          elapsedMs: number | null;
          imageName?: string;
          imageDigest?: string;
        },
      ): Promise<unknown>;
    };
  };
type Step = {
  do<T>(
    name: string,
    options: { retries: { limit: number; delay: string; backoff: "exponential" }; timeout: string },
    callback: () => Promise<T>,
  ): Promise<T>;
};
export class JobPublication extends WorkflowEntrypoint<Env> {
  async run(event: { payload: BuildCmd }, step: Step) {
    const command = buildRequest.parse(event.payload);
    // An observation failure can be transient. A retry uses the original build identity.
    return step.do(
      "build and publish immutable version",
      { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "30 minutes" },
      async () => {
        const claim = await this.env.JOB_AUTHORITY.claimBuild(command);
        if (claim.state === "ready" || claim.state === "failed") return { state: claim.state };
        const source = await this.env.JOB_SOURCE.readArchive(command);
        if (!source.ok || !source.body) throw new Error("job_source_unavailable");
        const receipt = await buildAndRegisterVersion(
          this.env,
          { ...claim, dockerfilePath: claim.dockerfile },
          source.body,
        );
        await this.env.JOB_AUTHORITY.finishBuild({ ...command, ...receipt });
        return { state: receipt.outcome };
      },
    );
  }
}
export class JobDispatchRuntime extends WorkerEntrypoint<Env> {
  wakeRun(cmd: unknown) {
    return wakeRun(this.env, cmd);
  }
  wakeBuild(cmd: unknown) {
    return wakeBuild(this.env, cmd);
  }
}
export class JobTransferRuntime extends WorkerEntrypoint<Env> {
  requestUpload(
    cmd: GrantRequest & { kind: "input" | "parameters"; sizeBytes: number; mediaType: string },
  ) {
    return issueTransfer(this.env, cmd, "PUT");
  }
  requestDownload(cmd: GrantRequest & { runId: string; fileId: string }) {
    return issueTransfer(this.env, cmd, "GET");
  }
}
type Attempt = { scope: Scope; runId: string; generation: number };
export class JobFilesRuntime extends WorkerEntrypoint<Env> {
  readInput(cmd: Attempt & { fileRef: string }) {
    return attemptInput(this.env, cmd, "input");
  }
  readParameters({ parametersRef, ...cmd }: Attempt & { parametersRef: string }) {
    return attemptInput(this.env, { ...cmd, fileRef: parametersRef }, "parameters");
  }
  stageOutput(
    cmd: Attempt & { ordinal: number; mediaType: string; sizeBytes: number },
    body: ReadableStream<Uint8Array>,
  ) {
    return stageOutput(this.env, cmd, body);
  }
}
export class JobsLocalBridgeEntrypoint extends WorkerEntrypoint<Env> {
  fetchTrusted(
    request: Request,
    identity: {
      readonly organizationId: string;
      readonly projectId: string;
      readonly environmentId: string;
      readonly deploymentId: string;
    },
  ) {
    if (this.env.OMH_DATABASE_CUTOVER_MAINTENANCE === "on")
      return Promise.resolve(
        new Response(null, {
          status: 503,
          headers: { "retry-after": "60", "cache-control": "no-store" },
        }),
      );
    return handleTrustedJobAppRequest(request, this.env, identity);
  }
}
export default {
  fetch(request: Request, env: Env) {
    if (env.OMH_DATABASE_CUTOVER_MAINTENANCE === "on")
      return new Response(null, {
        status: 503,
        headers: { "retry-after": "60", "cache-control": "no-store" },
      });
    let origin: string;
    try {
      origin = new URL(request.url).origin;
    } catch {
      return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (typeof env.JOB_GATEWAY_ORIGIN === "string" && origin === env.JOB_GATEWAY_ORIGIN) {
      return handleAuthenticatedJobAppRequest(request, env);
    }
    return transferRequest(env, request);
  },
  scheduled(_event: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    ctx.waitUntil(Promise.all([dispatchPending(env), maintainRetiredJobs(env)]));
  },
};
