import { z } from "zod";
import { cleanExpired, type TransferEnv, type Scope } from "./file-transfers.js";

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
const scopeSchema = z.strictObject({ organizationId: ulid, projectId: ulid, environmentId: ulid });
export const buildRequest = z.strictObject({ scope: scopeSchema, versionId: ulid });
export const runRequest = z.strictObject({
  scope: scopeSchema,
  runId: ulid,
  versionId: ulid.optional(),
  generation: z.number().int().positive(),
  action: z.enum(["start", "cancel"]),
});
type VersionCommand = z.output<typeof runRequest> & { versionId: string };
export interface ProviderConfig {
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_JOB_PUBLISH_TOKEN: string;
  JOB_STAGE: "development" | "production";
}
interface WorkflowInstance {
  status(): Promise<{ status: string }>;
  restart(): Promise<void>;
}
export interface DispatchEnv extends ProviderConfig, TransferEnv {
  JOB_PUBLICATIONS: {
    create(input: { id: string; params: z.output<typeof buildRequest> }): Promise<WorkflowInstance>;
    get(id: string): Promise<WorkflowInstance>;
  };
  JOB_AUTHORITY: {
    getAttempt(cmd: {
      scope: Scope;
      runId: string;
      generation: number;
    }): Promise<{ state: string; versionId: string; generation: number }>;
    listDispatches(cmd: { region: string; limit: number }): Promise<
      Array<{
        scope: Scope;
        region: string;
        kind: "run" | "stop" | "build";
        resourceId: string;
        generation: number;
      }>
    >;
  };
}
const closed = new Set(["failed", "succeeded", "cancelled", "timed_out"]);
/** All path components are platform-validated identifiers. The customer cannot choose a provider URL or supply headers. */
export async function invokeVersionWorkflow(
  env: ProviderConfig,
  cmd: VersionCommand,
  fetcher: typeof fetch = fetch,
) {
  if (
    !/^[a-f0-9]{32}$/u.test(env.CLOUDFLARE_ACCOUNT_ID) ||
    !["development", "production"].includes(env.JOB_STAGE) ||
    !env.CLOUDFLARE_JOB_PUBLISH_TOKEN
  )
    throw new Error("job_dispatch_configuration_invalid");
  const name =
    "omh-job-" +
    (env.JOB_STAGE === "production" ? "p" : "d") +
    "-" +
    ulid.parse(cmd.versionId).toLowerCase();
  const endpoint =
    "https://api.cloudflare.com/client/v4/accounts/" +
    env.CLOUDFLARE_ACCOUNT_ID +
    "/workflows/" +
    name +
    "/instances";
  const id = cmd.runId + "-" + cmd.generation + "-" + cmd.action;
  const headers = {
    authorization: "Bearer " + env.CLOUDFLARE_JOB_PUBLISH_TOKEN,
    "content-type": "application/json",
  };
  const options = { headers, redirect: "manual" as const };
  const params = {
    scope: cmd.scope,
    runId: cmd.runId,
    generation: cmd.generation,
    action: cmd.action,
  };
  const created = await fetcher(endpoint, {
    ...options,
    method: "POST",
    body: JSON.stringify({ instance_id: id, params }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (created?.ok) {
    const body = (await created.json()) as { success: boolean; result?: { id?: string } };
    if (body.success && body.result?.id === id) return;
  } else await created?.body?.cancel();
  // A create response can disappear after acceptance. Observe the exact instance before redispatch.
  const observed = await fetcher(endpoint + "/" + id, {
    ...options,
    signal: AbortSignal.timeout(10000),
  });
  if (!observed.ok) {
    await observed.body?.cancel();
    throw new Error("job_dispatch_unavailable");
  }
  const envelope = (await observed.json()) as { success: boolean; result?: { status?: string } };
  const status = envelope.result?.status;
  if (!envelope.success || !status) throw new Error("job_dispatch_unavailable");
  if (status === "errored" || status === "terminated") {
    const resumed = await fetcher(endpoint + "/" + id + "/status", {
      ...options,
      method: "PATCH",
      body: JSON.stringify({ status: "restart" }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resumed.ok) {
      await resumed.body?.cancel();
      throw new Error("job_dispatch_unavailable");
    }
    await resumed.body?.cancel();
  }
}
export async function wakeRun(env: DispatchEnv, raw: unknown) {
  const cmd = runRequest.parse(raw);
  const { state, versionId, generation } = await env.JOB_AUTHORITY.getAttempt({
    scope: cmd.scope,
    runId: cmd.runId,
    generation: cmd.generation,
  });
  if (generation !== cmd.generation || (cmd.versionId && cmd.versionId !== versionId))
    throw new Error("job_not_found");
  if (closed.has(state)) return;
  const action = state === "cancelling" ? "cancel" : "start";
  if (cmd.action !== action) return;
  await invokeVersionWorkflow(env, { ...cmd, versionId });
}
export async function wakeBuild(env: DispatchEnv, raw: unknown) {
  const cmd = buildRequest.parse(raw);
  try {
    await env.JOB_PUBLICATIONS.create({ id: cmd.versionId, params: cmd });
  } catch {
    const workflow = await env.JOB_PUBLICATIONS.get(cmd.versionId);
    const { status } = await workflow.status();
    if (status === "unknown") throw new Error("job_publication_unavailable");
    if (status === "errored" || status === "terminated") await workflow.restart();
  }
}
export async function dispatchPending(env: DispatchEnv) {
  // One failed admission cannot strand other projects' dispatches or temporary objects.
  const tasks = [cleanExpired(env)];
  for (const region of ["eu", "us"])
    tasks.push(
      (async () => {
        const page = await env.JOB_AUTHORITY.listDispatches({ region, limit: 16 });
        const pending = page.map((row) =>
          row.kind === "build"
            ? wakeBuild(env, { scope: row.scope, versionId: row.resourceId })
            : wakeRun(env, {
                scope: row.scope,
                runId: row.resourceId,
                generation: row.generation,
                action: row.kind === "stop" ? "cancel" : "start",
              }),
        );
        const result = await Promise.allSettled(pending);
        if (result.some((r) => r.status === "rejected")) throw new Error("job_dispatch_pending");
      })(),
    );
  if ((await Promise.allSettled(tasks)).some((r) => r.status === "rejected"))
    throw new Error("job_maintenance_pending");
}
