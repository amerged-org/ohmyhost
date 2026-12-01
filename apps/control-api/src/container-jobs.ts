import { z } from "zod";
import type { EnvironmentSecretContext } from "./contracts.js";

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const micros = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,15})$/)
  .refine((v) => Number.isSafeInteger(Number(v)));
const jobName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const sha = z.string().regex(/^(?!0{40})[0-9a-f]{40}$/);
const timestamp = z.iso.datetime({ offset: true });
const path = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      v === "." ||
      v.split("/").every((s) => /^[A-Za-z0-9_.-]+$/.test(s) && s !== "." && s !== ".."),
  );
const limit = z.number().int().min(1).max(60);
const region = z.enum(["us", "eu"]);
const state = z.enum([
  "queued",
  "starting",
  "running",
  "cancelling",
  "succeeded",
  "cancelled",
  "failed",
  "timed_out",
]);
const mime = z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/u);
const empty = z.strictObject({});
const commonPath = "/v1/projects/:project_id/environments/:environment_id";
const publishBody = z.strictObject({
  source_revision: sha,
  context_path: path,
  dockerfile: path.refine((v) => v !== "."),
  entrypoint: z
    .array(
      z
        .string()
        .min(1)
        .max(256)
        .refine((s) => !s.includes("\0")),
    )
    .min(1)
    .max(32),
  max_runtime_seconds: limit,
  max_build_credit_micros: micros,
});
const quoteBody = z.strictObject({
  version_id: id,
  input_refs: z.array(id).max(16),
  parameters_ref: id.nullish(),
  max_runtime_seconds: limit,
});
const startBody = z.strictObject({ quote_id: id, max_credit_micros: micros });
const uploadBody = z.strictObject({
  kind: z.enum(["input", "parameters"]),
  size_bytes: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024),
  media_type: mime,
});

export const jobRoutes = {
  publish: {
    path: commonPath + "/job-definitions/:name/versions",
    method: "post",
    permission: "deployments:create",
    body: publishBody,
    mutation: true,
  },
  version: {
    path: commonPath + "/job-definitions/:name/versions/:version_id",
    method: "get",
    permission: "projects:read",
  },
  quote: {
    path: commonPath + "/job-quotes",
    method: "post",
    permission: "projects:write",
    body: quoteBody,
  },
  start: {
    path: commonPath + "/job-runs",
    method: "post",
    permission: "projects:write",
    body: startBody,
    mutation: true,
  },
  status: { path: commonPath + "/job-runs/:run_id", method: "get", permission: "projects:read" },
  cancel: {
    path: commonPath + "/job-runs/:run_id/cancel",
    method: "post",
    permission: "projects:write",
  },
  upload: {
    path: commonPath + "/job-inputs",
    method: "post",
    permission: "projects:write",
    body: uploadBody,
  },
  download: {
    path: commonPath + "/job-runs/:run_id/outputs/:file_id/download",
    method: "post",
    permission: "projects:read",
  },
} as const;

export type JobOperation = keyof typeof jobRoutes;
export type JobScope = { organizationId: string; projectId: string; environmentId: string };
export type JobActor = {
  principalId: string;
  delegation?: EnvironmentSecretContext["delegation"];
  appScope?: { deploymentId: string; origin: string };
};
export interface ContainerJobServices {
  transferOrigin: string;
  core: {
    publishVersion(input: unknown): Promise<unknown>;
    getVersion(input: unknown): Promise<unknown>;
    quoteRun(input: unknown): Promise<unknown>;
    startRun(input: unknown): Promise<unknown>;
    getRun(input: unknown): Promise<unknown>;
    cancelRun(input: unknown): Promise<unknown>;
  };
  dispatch: {
    wakeBuild(input: unknown): Promise<unknown>;
    wakeRun(input: unknown): Promise<unknown>;
  };
  transfers: {
    requestUpload(input: unknown): Promise<unknown>;
    requestDownload(input: unknown): Promise<unknown>;
  };
}
const versionAccepted = z.strictObject({
  versionId: id,
  name: jobName,
  state: z.literal("queued"),
  maxBuildCreditMicros: micros,
});
const versionView = z.strictObject({
  versionId: id,
  name: jobName,
  sourceRevision: sha,
  maxRuntimeSeconds: limit,
  region,
  state: z.enum(["queued", "building", "ready", "failed"]),
  chargedMicros: micros.nullable(),
});
const quoteView = z.strictObject({
  quoteId: id,
  versionId: id,
  rateCardId: z.string().min(1).max(128),
  maxCreditMicros: micros,
  expiresAt: timestamp,
});
const startView = z.strictObject({
  runId: id,
  versionId: id,
  generation: z.number().int().positive(),
  state: z.literal("queued"),
  maxCreditMicros: micros,
});
const runView = z.strictObject({
  runId: id,
  versionId: id,
  generation: z.number().int().positive(),
  state,
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  cancelledAt: timestamp.nullable(),
  maxCreditMicros: micros,
  chargedMicros: micros.nullable(),
  outputRefs: z.array(id).max(16),
});
const transferUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
});
const uploadGrant = z.strictObject({
  fileId: id,
  url: transferUrl,
  method: z.literal("PUT"),
  expiresAt: timestamp,
});
const downloadGrant = z.strictObject({
  fileId: id,
  url: transferUrl,
  method: z.literal("GET"),
  expiresAt: timestamp,
});

/** Route and app gateway callers carry scope as separately authenticated data. */
export async function executeJob(
  services: ContainerJobServices,
  operation: JobOperation,
  scope: JobScope,
  actor: JobActor,
  params: Record<string, string>,
  raw: unknown,
  key: string,
) {
  const common = { scope, ...actor };
  if (operation === "publish") {
    if (actor.appScope) throw new Error("job_scope_denied");
    const v = publishBody.parse(raw),
      name = jobName.parse(params["name"]);
    const r = versionAccepted.parse(
      await services.core.publishVersion({
        ...common,
        name,
        idempotencyKey: key,
        sourceRevision: v.source_revision,
        contextPath: v.context_path,
        dockerfile: v.dockerfile,
        entrypoint: v.entrypoint,
        maxRuntimeSeconds: v.max_runtime_seconds,
        maxBuildCreditMicros: v.max_build_credit_micros,
      }),
    );
    if (r.name !== name) throw new Error("job_scope_denied");
    await notifyDispatch(services.dispatch.wakeBuild({ scope, versionId: r.versionId }));
    return {
      status: 202,
      body: {
        version_id: r.versionId,
        name: r.name,
        state: r.state,
        max_build_credit_micros: r.maxBuildCreditMicros,
      },
    };
  }
  if (operation === "version") {
    const name = jobName.parse(params["name"]),
      versionId = id.parse(params["version_id"]);
    const v = versionView.parse(await services.core.getVersion({ ...common, name, versionId }));
    if (v.name !== name || v.versionId !== versionId) throw new Error("job_scope_denied");
    return {
      status: 200,
      body: {
        version_id: v.versionId,
        name: v.name,
        source_revision: v.sourceRevision,
        max_runtime_seconds: v.maxRuntimeSeconds,
        region: v.region,
        state: v.state,
        charged_micros: v.chargedMicros,
      },
    };
  }
  if (operation === "quote") {
    const v = quoteBody.parse(raw),
      q = quoteView.parse(
        await services.core.quoteRun({
          ...common,
          versionId: v.version_id,
          inputRefs: v.input_refs,
          ...(v.parameters_ref ? { parametersRef: v.parameters_ref } : {}),
          maxRuntimeSeconds: v.max_runtime_seconds,
        }),
      );
    if (q.versionId !== v.version_id) throw new Error("job_scope_denied");
    return {
      status: 200,
      body: {
        quote_id: q.quoteId,
        version_id: q.versionId,
        rate_card_id: q.rateCardId,
        max_credit_micros: q.maxCreditMicros,
        expires_at: q.expiresAt,
      },
    };
  }
  if (operation === "start") {
    const v = startBody.parse(raw);
    const run = startView.parse(
      await services.core.startRun({
        ...common,
        quoteId: v.quote_id,
        maxCreditMicros: v.max_credit_micros,
        idempotencyKey: key,
      }),
    );
    await notifyDispatch(
      services.dispatch.wakeRun({
        scope,
        versionId: run.versionId,
        runId: run.runId,
        generation: run.generation,
        action: "start",
      }),
    );
    return {
      status: 202,
      body: {
        run_id: run.runId,
        state: run.state,
        max_credit_micros: run.maxCreditMicros,
        status_url: actor.appScope
          ? `/v1/job-runs/${run.runId}`
          : `/v1/projects/${scope.projectId}/environments/${scope.environmentId}/job-runs/${run.runId}`,
        next_poll_after_seconds: 2,
      },
    };
  }
  if (operation === "upload") {
    const v = uploadBody.parse(raw);
    const g = uploadGrant.parse(
      await services.transfers.requestUpload({
        scope,
        actor,
        kind: v.kind,
        sizeBytes: v.size_bytes,
        mediaType: v.media_type,
      }),
    );
    verifyGrant(g, scope, services);
    return {
      status: 201,
      body: { file_id: g.fileId, url: g.url, method: g.method, expires_at: g.expiresAt },
    };
  }
  const runId = id.parse(params["run_id"]);
  if (operation === "download") {
    const fileId = id.parse(params["file_id"]);
    const current = runView.parse(await services.core.getRun({ ...common, runId }));
    if (
      current.runId !== runId ||
      current.state !== "succeeded" ||
      !current.outputRefs.includes(fileId)
    )
      throw new Error("job_scope_denied");
    const g = downloadGrant.parse(
      await services.transfers.requestDownload({ scope, actor, runId, fileId }),
    );
    verifyGrant(g, scope, services);
    if (g.fileId !== fileId) throw new Error("job_transfer_invalid");
    return { status: 200, body: { url: g.url, method: g.method, expires_at: g.expiresAt } };
  }
  const r = runView.parse(
    operation === "cancel"
      ? await services.core.cancelRun({ ...common, runId })
      : await services.core.getRun({ ...common, runId }),
  );
  if (r.runId !== runId) throw new Error("job_scope_denied");
  if (operation === "cancel" && r.state === "cancelling")
    await notifyDispatch(
      services.dispatch.wakeRun({
        scope,
        versionId: r.versionId,
        runId,
        generation: r.generation,
        action: "cancel",
      }),
    );
  return {
    status: 200,
    body: {
      run_id: r.runId,
      version_id: r.versionId,
      state: r.state,
      created_at: r.createdAt,
      started_at: r.startedAt,
      finished_at: r.finishedAt,
      cancelled_at: r.cancelledAt,
      max_credit_micros: r.maxCreditMicros,
      charged_micros: r.chargedMicros,
      outputs: r.state === "succeeded" ? r.outputRefs : [],
      next_poll_after_seconds: ["queued", "starting", "running", "cancelling"].includes(r.state)
        ? 2
        : null,
    },
  };
}
export function validJobRequest(
  operation: JobOperation,
  params: Record<string, string>,
  value: unknown,
) {
  const route = jobRoutes[operation],
    body = "body" in route ? route.body : empty;
  return (
    body.safeParse(value).success &&
    ["name", "file_id", "run_id", "version_id"].every(
      (key) =>
        params[key] === undefined || (key === "name" ? jobName : id).safeParse(params[key]).success,
    )
  );
}

function verifyGrant(
  g: { url: string; expiresAt: string },
  scope: JobScope,
  services: ContainerJobServices,
) {
  const url = new URL(g.url);
  if (
    url.origin !== services.transferOrigin ||
    url.search ||
    !new RegExp("^/v1/transfers/" + scope.organizationId + "/[a-f0-9]{64}$", "u").test(
      url.pathname,
    ) ||
    Date.parse(g.expiresAt) <= Date.now() ||
    Date.parse(g.expiresAt) > Date.now() + 330_000
  )
    throw new Error("job_transfer_invalid");
}
export function jobRefusal(error: unknown) {
  switch (error instanceof Error ? error.message : "") {
    case "job_scope_denied":
    case "job_not_found":
    case "job_source_unavailable":
      return "resource_not_found";
    case "job_idempotency_conflict":
      return "idempotency_key_reused";
    case "job_input_too_large":
      return "payload_too_large";
    case "job_invalid_inputs":
    case "job_invalid_limits":
      return "invalid_request";
    case "job_quote_expired":
    case "job_quote_consumed":
    case "job_credit_cap_exceeded":
    case "job_concurrent_transition":
    case "job_version_unavailable":
    case "job_not_ready":
      return "job_request_conflict";
    case "job_rate_limited":
      return "rate_limited";
    case "insufficient_organization_credits":
      return "insufficient_organization_credits";
    case "project_budget_exceeded":
      return "project_budget_exceeded";
    case "job_paid_required":
    case "paid_plan_required":
      return "paid_plan_required";
    default:
      return "service_unavailable";
  }
}

/** A durable outbox owns delivery. Limit how long an accepted API request waits for its first wake. */
async function notifyDispatch(wake: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      wake,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000);
      }),
    ]);
  } catch {
    /* Scheduled dispatch resumes from the committed outbox. */
  } finally {
    clearTimeout(timer);
  }
}
