import { verifyJobAppToken } from "@ohmyhost/platform";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const MICROS = /^(?:0|[1-9][0-9]{0,15})$/u;
const MIME = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/u;
const IDEMPOTENCY_KEY = /^[!-~][ -~]{0,127}$/u;
const RUN_STATES = new Set([
  "queued",
  "starting",
  "running",
  "cancelling",
  "succeeded",
  "cancelled",
  "failed",
  "timed_out",
]);
const ACTIVE_STATES = new Set(["queued", "starting", "running", "cancelling"]);
const MAX_JSON_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const FORWARDED_BODY_DEADLINE_MS = 5_000;
const GRANT_MAX_TTL_WITH_SKEW_MS = 330_000;
const ORIGIN_PAIRS: Readonly<Record<string, string>> = Object.freeze({
  "https://jobs.dev.ohmyho.st": "https://job-files.dev.ohmyho.st",
  "https://jobs.ohmyho.st": "https://job-files.ohmyho.st",
});

type ProblemCode =
  | "unauthorized"
  | "invalid_request"
  | "resource_not_found"
  | "idempotency_key_reused"
  | "payload_too_large"
  | "job_request_conflict"
  | "rate_limited"
  | "insufficient_organization_credits"
  | "project_budget_exceeded"
  | "paid_plan_required"
  | "service_unavailable";

const PROBLEMS: Readonly<
  Record<
    ProblemCode,
    { readonly status: number; readonly title: string; readonly retryable: boolean }
  >
> = Object.freeze({
  unauthorized: { status: 401, title: "Unauthorized", retryable: false },
  invalid_request: { status: 400, title: "Invalid request", retryable: false },
  resource_not_found: { status: 404, title: "Resource not found", retryable: false },
  idempotency_key_reused: { status: 409, title: "Idempotency key reused", retryable: false },
  payload_too_large: { status: 413, title: "Payload too large", retryable: false },
  job_request_conflict: {
    status: 409,
    title: "Job request conflicts with current state",
    retryable: false,
  },
  rate_limited: { status: 429, title: "Rate limited", retryable: true },
  insufficient_organization_credits: {
    status: 402,
    title: "Insufficient organization credits",
    retryable: false,
  },
  project_budget_exceeded: {
    status: 402,
    title: "Project monthly budget exceeded",
    retryable: false,
  },
  paid_plan_required: { status: 402, title: "Paid workspace required", retryable: false },
  service_unavailable: { status: 503, title: "Service unavailable", retryable: true },
});

export interface JobAppLimiter {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export interface JobAppCoreRuntime {
  quoteRun(input: unknown): Promise<unknown>;
  startRun(input: unknown): Promise<unknown>;
  getRun(input: unknown): Promise<unknown>;
  cancelRun(input: unknown): Promise<unknown>;
  requestUpload(input: unknown): Promise<unknown>;
  requestDownload(input: unknown): Promise<unknown>;
}

export interface JobAppGatewayEnv {
  readonly JOB_GATEWAY_ORIGIN?: string;
  readonly JOB_TRANSFER_ORIGIN?: string;
  readonly JOB_APP_TOKEN_SECRET?: string;
  readonly JOB_APP_RUNTIME?: JobAppCoreRuntime;
  readonly JOB_AUTH_LIMITER?: JobAppLimiter;
  readonly JOB_PROJECT_LIMITER?: JobAppLimiter;
}

interface AppIdentity {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly deploymentId: string;
}

interface RunView {
  readonly runId: string;
  readonly versionId: string;
  readonly generation: number;
  readonly state: string;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly cancelledAt: string | null;
  readonly maxCreditMicros: string;
  readonly chargedMicros: string | null;
  readonly outputRefs: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUlid = (value: unknown): value is string => typeof value === "string" && ULID.test(value);

const isMicros = (value: unknown): value is string =>
  typeof value === "string" && MICROS.test(value) && Number.isSafeInteger(Number(value));

const isIsoTimestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
  Number.isFinite(Date.parse(value));

const hasOnlyKeys = (record: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(record).every((key) => allowed.includes(key));

function problem(requestId: string, code: ProblemCode, detail: string): Response {
  const entry = PROBLEMS[code];
  return new Response(
    JSON.stringify({
      type: `https://docs.ohmyho.st/errors/${code.replaceAll("_", "-")}`,
      title: entry.title,
      status: entry.status,
      code,
      detail,
      request_id: requestId,
      retryable: entry.retryable,
    }),
    {
      status: entry.status,
      headers: {
        "content-type": "application/problem+json",
        "cache-control": "no-store",
      },
    },
  );
}

function jobRefusal(error: unknown): ProblemCode {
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

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly outcome: "ok"; readonly bytes: Uint8Array }
  | { readonly outcome: "too_large" | "invalid" }
> {
  if (request.body === null) return { outcome: "ok", bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<"expired">((resolve) => {
    timer = setTimeout(resolve, FORWARDED_BODY_DEADLINE_MS, "expired");
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expiry]);
      if (next === "expired") return { outcome: "invalid" };
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) return { outcome: "too_large" };
      chunks.push(next.value);
    }
  } catch {
    return { outcome: "invalid" };
  } finally {
    clearTimeout(timer);
    try {
      await reader.cancel();
    } catch {
      // Ignore already-closed reader.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { outcome: "ok", bytes };
}

async function readJsonObject(request: Request): Promise<
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: "invalid_request" | "payload_too_large";
      readonly detail: string;
    }
> {
  const encoding = request.headers.get("content-encoding");
  if (encoding !== null && encoding.toLowerCase() !== "identity")
    return {
      ok: false,
      code: "invalid_request",
      detail: "Encoded request bodies are not accepted.",
    };
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  )
    return { ok: false, code: "invalid_request", detail: "Content-Type must be application/json." };
  const read = await readBoundedBytes(request, MAX_JSON_BYTES);
  if (read.outcome !== "ok")
    return read.outcome === "too_large"
      ? { ok: false, code: "payload_too_large", detail: "Request body is too large." }
      : { ok: false, code: "invalid_request", detail: "Invalid JSON body." };
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
    );
    if (!isRecord(parsed))
      return { ok: false, code: "invalid_request", detail: "Request body must be a JSON object." };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, code: "invalid_request", detail: "Invalid JSON body." };
  }
}

function asHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function mintTransferToken(): Promise<{
  readonly token: string;
  readonly tokenHash: string;
}> {
  const token = asHex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  return { token, tokenHash: asHex(digest) };
}

function parseGrant(raw: unknown): { readonly fileId: string; readonly expiresAt: string } {
  if (!isRecord(raw) || !isUlid(raw["fileId"]) || !isIsoTimestamp(raw["expiresAt"]))
    throw new Error("job_transfer_invalid");
  const expires = Date.parse(raw["expiresAt"]);
  const now = Date.now();
  if (expires <= now || expires > now + GRANT_MAX_TTL_WITH_SKEW_MS)
    throw new Error("job_transfer_invalid");
  return { fileId: raw["fileId"], expiresAt: raw["expiresAt"] };
}

function parseRunView(raw: unknown): RunView {
  if (
    !isRecord(raw) ||
    !isUlid(raw["runId"]) ||
    !isUlid(raw["versionId"]) ||
    typeof raw["generation"] !== "number" ||
    !Number.isInteger(raw["generation"]) ||
    raw["generation"] <= 0 ||
    typeof raw["state"] !== "string" ||
    !RUN_STATES.has(raw["state"]) ||
    !isIsoTimestamp(raw["createdAt"]) ||
    (raw["startedAt"] !== null && !isIsoTimestamp(raw["startedAt"])) ||
    (raw["finishedAt"] !== null && !isIsoTimestamp(raw["finishedAt"])) ||
    (raw["cancelledAt"] !== null && !isIsoTimestamp(raw["cancelledAt"])) ||
    !isMicros(raw["maxCreditMicros"]) ||
    (raw["chargedMicros"] !== null && !isMicros(raw["chargedMicros"])) ||
    !Array.isArray(raw["outputRefs"]) ||
    !raw["outputRefs"].every(isUlid)
  )
    throw new Error("job_response_invalid");
  return {
    runId: raw["runId"],
    versionId: raw["versionId"],
    generation: raw["generation"],
    state: raw["state"],
    createdAt: raw["createdAt"],
    startedAt: raw["startedAt"],
    finishedAt: raw["finishedAt"],
    cancelledAt: raw["cancelledAt"],
    maxCreditMicros: raw["maxCreditMicros"],
    chargedMicros: raw["chargedMicros"],
    outputRefs: raw["outputRefs"] as readonly string[],
  };
}

function runJson(run: RunView): Response {
  return Response.json(
    {
      run_id: run.runId,
      version_id: run.versionId,
      state: run.state,
      created_at: run.createdAt,
      started_at: run.startedAt,
      finished_at: run.finishedAt,
      cancelled_at: run.cancelledAt,
      max_credit_micros: run.maxCreditMicros,
      charged_micros: run.chargedMicros,
      outputs: run.state === "succeeded" ? run.outputRefs : [],
      next_poll_after_seconds: ACTIVE_STATES.has(run.state) ? 2 : null,
    },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+([^\s]+)$/u.exec(header.trim());
  return match?.[1] ?? null;
}

async function admitRateLimit(
  limiter: JobAppLimiter | undefined,
  key: string,
): Promise<"ok" | "limited" | "unavailable"> {
  if (typeof limiter?.limit !== "function") return "unavailable";
  try {
    const result = await limiter.limit({ key });
    if (typeof result?.success !== "boolean") return "unavailable";
    return result.success ? "ok" : "limited";
  } catch {
    return "unavailable";
  }
}

/**
 * Authenticates a deployment-scoped bearer token minted by WFP Management, enforces
 * auth and per-project rate limits, and forwards the scoped request to Core's JobAppRuntime.
 */
export async function handleAuthenticatedJobAppRequest(
  request: Request,
  env: JobAppGatewayEnv,
): Promise<Response> {
  const requestId = `req_${crypto.randomUUID()}`;
  const origin = env.JOB_GATEWAY_ORIGIN;
  const transferOrigin = env.JOB_TRANSFER_ORIGIN;
  const secret = env.JOB_APP_TOKEN_SECRET;
  const core = env.JOB_APP_RUNTIME;
  if (
    typeof origin !== "string" ||
    typeof transferOrigin !== "string" ||
    ORIGIN_PAIRS[origin] !== transferOrigin ||
    typeof secret !== "string" ||
    secret.length < 32 ||
    typeof core?.quoteRun !== "function" ||
    typeof core?.startRun !== "function" ||
    typeof core?.getRun !== "function" ||
    typeof core?.cancelRun !== "function" ||
    typeof core?.requestUpload !== "function" ||
    typeof core?.requestDownload !== "function"
  )
    return problem(requestId, "service_unavailable", "Jobs gateway is unavailable.");

  const clientKey = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  const authLimit = await admitRateLimit(env.JOB_AUTH_LIMITER, `auth:${clientKey}`);
  if (authLimit === "limited")
    return problem(requestId, "rate_limited", "Too many authentication attempts.");
  if (authLimit === "unavailable")
    return problem(requestId, "service_unavailable", "Jobs gateway is unavailable.");

  const token = bearerToken(request);
  const identity = token === null ? null : await verifyJobAppToken(token, origin, secret);
  if (identity === null) {
    return problem(requestId, "unauthorized", "Missing or invalid jobs bearer token.");
  }

  const projectLimit = await admitRateLimit(env.JOB_PROJECT_LIMITER, identity.projectId);
  if (projectLimit === "limited")
    return problem(requestId, "rate_limited", "Project rate limit exceeded.");
  if (projectLimit === "unavailable")
    return problem(requestId, "service_unavailable", "Jobs gateway is unavailable.");

  return handleJobAppRequest(request, identity, core, origin, transferOrigin, requestId);
}

/** Trusted local runtime bridge: Control API already verified Owner authority for this environment. */
export async function handleTrustedJobAppRequest(
  request: Request,
  env: JobAppGatewayEnv,
  identity: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly deploymentId: string;
  },
): Promise<Response> {
  const requestId = `req_${crypto.randomUUID()}`;
  const origin = env.JOB_GATEWAY_ORIGIN;
  const transferOrigin = env.JOB_TRANSFER_ORIGIN;
  const core = env.JOB_APP_RUNTIME;
  if (
    typeof origin !== "string" ||
    typeof transferOrigin !== "string" ||
    ORIGIN_PAIRS[origin] !== transferOrigin ||
    typeof core?.quoteRun !== "function" ||
    typeof core?.startRun !== "function" ||
    typeof core?.getRun !== "function" ||
    typeof core?.cancelRun !== "function" ||
    typeof core?.requestUpload !== "function" ||
    typeof core?.requestDownload !== "function"
  )
    return problem(requestId, "service_unavailable", "Jobs gateway is unavailable.");

  if (
    !isUlid(identity.organizationId) ||
    !isUlid(identity.projectId) ||
    !isUlid(identity.environmentId) ||
    !isUlid(identity.deploymentId)
  )
    return problem(requestId, "unauthorized", "Invalid job identity.");

  const projectLimit = await admitRateLimit(env.JOB_PROJECT_LIMITER, identity.projectId);
  if (projectLimit === "limited")
    return problem(requestId, "rate_limited", "Project rate limit exceeded.");
  if (projectLimit === "unavailable")
    return problem(requestId, "service_unavailable", "Jobs gateway is unavailable.");

  const incoming = new URL(request.url);
  const rewritten = new Request(`${origin}${incoming.pathname}`, request);
  return handleJobAppRequest(rewritten, identity, core, origin, transferOrigin, requestId);
}

async function handleJobAppRequest(
  request: Request,
  actorIdentity: AppIdentity,
  core: JobAppCoreRuntime,
  origin: string,
  transferOrigin: string,
  requestId: string,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  if (url.origin !== origin || url.search || url.hash || url.username || url.password)
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });

  const { deploymentId, ...scope } = actorIdentity;
  const actor = {
    principalId: "deployment:" + deploymentId,
    appScope: { deploymentId, origin },
  };
  const common = { scope, ...actor };
  const path = url.pathname;
  const method = request.method;

  const isQuote = method === "POST" && path === "/v1/job-quotes";
  const isStart = method === "POST" && path === "/v1/job-runs";
  const isUpload = method === "POST" && path === "/v1/job-inputs";
  const statusMatch = method === "GET" ? /^\/v1\/job-runs\/([^/]+)$/u.exec(path) : null;
  const cancelMatch = method === "POST" ? /^\/v1\/job-runs\/([^/]+)\/cancel$/u.exec(path) : null;
  const downloadMatch =
    method === "POST" ? /^\/v1\/job-runs\/([^/]+)\/outputs\/([^/]+)\/download$/u.exec(path) : null;

  if (!isQuote && !isStart && !isUpload && !statusMatch && !cancelMatch && !downloadMatch)
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });

  try {
    if (isQuote) {
      const parsed = await readJsonObject(request);
      if (!parsed.ok) return problem(requestId, parsed.code, parsed.detail);
      const body = parsed.value;
      const runtime = body["max_runtime_seconds"];
      const refs = body["input_refs"];
      const paramsRef = body["parameters_ref"];
      if (
        !hasOnlyKeys(body, ["version_id", "input_refs", "parameters_ref", "max_runtime_seconds"]) ||
        !isUlid(body["version_id"]) ||
        !Array.isArray(refs) ||
        refs.length > 16 ||
        !refs.every(isUlid) ||
        (paramsRef !== undefined && paramsRef !== null && !isUlid(paramsRef)) ||
        typeof runtime !== "number" ||
        !Number.isInteger(runtime) ||
        runtime < 1 ||
        runtime > 60
      )
        return problem(requestId, "invalid_request", "Invalid job request.");
      const q = await core.quoteRun({
        ...common,
        versionId: body["version_id"],
        inputRefs: refs,
        ...(paramsRef ? { parametersRef: paramsRef } : {}),
        maxRuntimeSeconds: runtime,
      });
      if (
        !isRecord(q) ||
        !isUlid(q["quoteId"]) ||
        q["versionId"] !== body["version_id"] ||
        typeof q["rateCardId"] !== "string" ||
        q["rateCardId"].length < 1 ||
        q["rateCardId"].length > 128 ||
        !isMicros(q["maxCreditMicros"]) ||
        !isIsoTimestamp(q["expiresAt"])
      )
        throw new Error("job_response_invalid");
      return Response.json(
        {
          quote_id: q["quoteId"],
          version_id: q["versionId"],
          rate_card_id: q["rateCardId"],
          max_credit_micros: q["maxCreditMicros"],
          expires_at: q["expiresAt"],
        },
        { status: 200, headers: { "cache-control": "no-store" } },
      );
    }

    if (isStart) {
      const parsed = await readJsonObject(request);
      if (!parsed.ok) return problem(requestId, parsed.code, parsed.detail);
      const body = parsed.value;
      const key = request.headers.get("Idempotency-Key") ?? "";
      if (
        !hasOnlyKeys(body, ["quote_id", "max_credit_micros"]) ||
        !isUlid(body["quote_id"]) ||
        !isMicros(body["max_credit_micros"]) ||
        !IDEMPOTENCY_KEY.test(key)
      )
        return problem(requestId, "invalid_request", "Invalid job request.");
      const r = await core.startRun({
        ...common,
        quoteId: body["quote_id"],
        maxCreditMicros: body["max_credit_micros"],
        idempotencyKey: key,
      });
      if (
        !isRecord(r) ||
        !isUlid(r["runId"]) ||
        !isUlid(r["versionId"]) ||
        typeof r["generation"] !== "number" ||
        !Number.isInteger(r["generation"]) ||
        r["generation"] <= 0 ||
        typeof r["state"] !== "string" ||
        !RUN_STATES.has(r["state"]) ||
        !isMicros(r["maxCreditMicros"])
      )
        throw new Error("job_response_invalid");
      return Response.json(
        {
          run_id: r["runId"],
          state: r["state"],
          max_credit_micros: r["maxCreditMicros"],
          status_url: `/v1/job-runs/${r["runId"]}`,
          next_poll_after_seconds: ACTIVE_STATES.has(r["state"]) ? 2 : null,
        },
        { status: 202, headers: { "cache-control": "no-store" } },
      );
    }

    if (isUpload) {
      const parsed = await readJsonObject(request);
      if (!parsed.ok) return problem(requestId, parsed.code, parsed.detail);
      const body = parsed.value;
      const sizeBytes = body["size_bytes"];
      if (
        !hasOnlyKeys(body, ["kind", "size_bytes", "media_type"]) ||
        (body["kind"] !== "input" && body["kind"] !== "parameters") ||
        typeof sizeBytes !== "number" ||
        !Number.isInteger(sizeBytes) ||
        sizeBytes < 1 ||
        sizeBytes > MAX_UPLOAD_BYTES ||
        typeof body["media_type"] !== "string" ||
        !MIME.test(body["media_type"])
      )
        return problem(requestId, "invalid_request", "Invalid job request.");
      const { token, tokenHash } = await mintTransferToken();
      const grant = parseGrant(
        await core.requestUpload({
          scope,
          actor,
          kind: body["kind"],
          sizeBytes,
          mediaType: body["media_type"],
          tokenHash,
        }),
      );
      return Response.json(
        {
          file_id: grant.fileId,
          url: `${transferOrigin}/v1/transfers/${scope.organizationId}/${token}`,
          method: "PUT",
          expires_at: grant.expiresAt,
        },
        { status: 201, headers: { "cache-control": "no-store" } },
      );
    }

    const empty = await readBoundedBytes(request, 0);
    if (empty.outcome !== "ok")
      return problem(requestId, "invalid_request", "Unexpected request body.");

    if (downloadMatch) {
      const [, runId, fileId] = downloadMatch;
      if (!isUlid(runId) || !isUlid(fileId))
        return problem(requestId, "invalid_request", "Invalid job request.");
      const current = parseRunView(await core.getRun({ ...common, runId }));
      if (
        current.runId !== runId ||
        current.state !== "succeeded" ||
        !current.outputRefs.includes(fileId)
      )
        throw new Error("job_scope_denied");
      const { token, tokenHash } = await mintTransferToken();
      const grant = parseGrant(
        await core.requestDownload({ scope, actor, runId, fileId, tokenHash }),
      );
      if (grant.fileId !== fileId) throw new Error("job_transfer_invalid");
      return Response.json(
        {
          url: `${transferOrigin}/v1/transfers/${scope.organizationId}/${token}`,
          method: "GET",
          expires_at: grant.expiresAt,
        },
        { status: 200, headers: { "cache-control": "no-store" } },
      );
    }

    const runId = (cancelMatch ?? statusMatch)?.[1];
    if (!isUlid(runId)) return problem(requestId, "invalid_request", "Invalid job request.");
    const run = parseRunView(
      cancelMatch
        ? await core.cancelRun({ ...common, runId })
        : await core.getRun({ ...common, runId }),
    );
    if (run.runId !== runId) throw new Error("job_scope_denied");
    return runJson(run);
  } catch (error) {
    const code = jobRefusal(error);
    return problem(requestId, code, PROBLEMS[code].title);
  }
}
