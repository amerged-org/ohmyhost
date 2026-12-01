/**
 * What every dynamic-dispatch call that runs customer code carries. The public gateway, the
 * functions scheduler and the deploy health probe all read this module, so no path runs customer
 * code under looser limits than the live request path, and the egress context has one shape for
 * the one outbound policy Worker that parses it.
 */
export const WFP_DISPATCH_LIMITS = Object.freeze({
  cpuMs: 50,
  subRequests: 10,
});
export const WFP_EGRESS_CONTEXT_VERSION = 1 as const;

/** The trusted `EGRESS_CONTEXT` parameter the dispatcher hands the outbound policy Worker. */
export type WfpEgressContext = Readonly<{
  version: typeof WFP_EGRESS_CONTEXT_VERSION;
  projectId: string;
  allowedOrigins: readonly string[];
}>;

/**
 * The context of one project: its ULID and the sorted allowed HTTPS origins, nothing else. The
 * outbound Worker fails closed on anything it cannot parse, so every dispatcher builds it here.
 */
export function buildEgressContext(
  projectId: string,
  allowedOrigins: readonly string[],
): WfpEgressContext {
  return Object.freeze({
    version: WFP_EGRESS_CONTEXT_VERSION,
    projectId,
    allowedOrigins: Object.freeze([...allowedOrigins]),
  });
}

export const RUNTIME_LIMIT_DIAGNOSTIC_CODES = [
  "CPU_LIMIT_EXCEEDED",
  "RUNTIME_RESOURCE_LIMIT_EXCEEDED",
] as const;
// Application paths can contain tokens or PII. Retain only known literal routes.
export const RUNTIME_LIMIT_DIAGNOSTIC_ROUTES = [
  "/",
  "/api/auth/change-password",
  "/api/auth/reset-password",
  "/api/auth/sign-in/email",
  "/api/auth/sign-up/email",
] as const;

export function isRuntimeLimitDiagnosticRoute(
  route: unknown,
): route is (typeof RUNTIME_LIMIT_DIAGNOSTIC_ROUTES)[number] {
  return RUNTIME_LIMIT_DIAGNOSTIC_ROUTES.some((literal) => literal === route);
}

const DIAGNOSTIC_ROUTE_MAX_SEGMENTS = 16;
const DIAGNOSTIC_ROUTE_MAX_LENGTH = 256;
const SAFE_STATIC_ROUTE_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ULID_SEGMENT = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const PREFIXED_ID_SEGMENT = /^[a-z]{1,8}_[A-Za-z0-9]{8,}$/u;
const LONG_HEX_OR_DIGITS = /^(?:\d+|[0-9a-f]{16,})$/iu;
const NORMALIZED_RUNTIME_ROUTE =
  /^\/(?:(?:[A-Za-z][A-Za-z0-9_-]{0,31}|:id)(?:\/(?:[A-Za-z][A-Za-z0-9_-]{0,31}|:id)){0,15})?$/u;
const DIAGNOSTIC_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const DIAGNOSTIC_EXCEPTION_CLASS = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/u;

/**
 * Redacts dynamic IDs, emails, tokens and query strings from a request path while retaining static
 * route structure (e.g. `/api/uploads/reservations/:id/complete`). Never returns query strings or PII.
 */
export function normalizeRuntimeDiagnosticRoute(pathname: string): string {
  const withoutQuery = pathname.split(/[?#]/u, 1)[0] ?? "";
  if (withoutQuery.length === 0 || withoutQuery === "/") return "/";
  const rawSegments = withoutQuery.split("/").filter((segment) => segment.length > 0);
  if (rawSegments.length === 0) return "/";
  const normalized: string[] = [];
  for (const segment of rawSegments.slice(0, DIAGNOSTIC_ROUTE_MAX_SEGMENTS)) {
    const isDynamic =
      UUID_SEGMENT.test(segment) ||
      ULID_SEGMENT.test(segment) ||
      PREFIXED_ID_SEGMENT.test(segment) ||
      LONG_HEX_OR_DIGITS.test(segment) ||
      !SAFE_STATIC_ROUTE_SEGMENT.test(segment) ||
      (segment.length > 16 && /\d/u.test(segment) && /[A-Za-z]/u.test(segment));
    const safe = isDynamic ? ":id" : segment;
    const candidate = `/${[...normalized, safe].join("/")}`;
    if (candidate.length > DIAGNOSTIC_ROUTE_MAX_LENGTH) break;
    normalized.push(safe);
  }
  return normalized.length === 0 ? "/" : `/${normalized.join("/")}`;
}

export function isNormalizedRuntimeDiagnosticRoute(route: unknown): route is string {
  return (
    typeof route === "string" &&
    route.length >= 1 &&
    route.length <= DIAGNOSTIC_ROUTE_MAX_LENGTH &&
    NORMALIZED_RUNTIME_ROUTE.test(route)
  );
}

export function normalizeDiagnosticRequestId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return DIAGNOSTIC_REQUEST_ID.test(trimmed) ? trimmed : undefined;
}

export function normalizeDiagnosticExceptionClass(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return DIAGNOSTIC_EXCEPTION_CLASS.test(trimmed) ? trimmed : undefined;
}

export function normalizeDiagnosticDurationMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (!Number.isSafeInteger(rounded) || rounded < 0) return undefined;
  return Math.min(900_000, rounded);
}

export function isRuntimeDiagnosticStatusCode(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 500 && value <= 599;
}

export const RUNTIME_LOG_EXCERPT_MAX_LINES = 3;
export const RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH = 500;
export const RUNTIME_LOG_EXCERPT_FORBIDDEN_LINE_CHARACTERS = /(?!\t)\p{Cc}|\p{Cs}|[\u2028\u2029]/u;

export function isRuntimeLogExcerpt(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > RUNTIME_LOG_EXCERPT_MAX_LINES * (RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH + 1) - 1
  )
    return false;
  const lines = value.split("\n");
  return (
    lines.length <= RUNTIME_LOG_EXCERPT_MAX_LINES &&
    lines.every(
      (line) =>
        line.length > 0 &&
        line.length <= RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH &&
        line === line.trimEnd() &&
        !RUNTIME_LOG_EXCERPT_FORBIDDEN_LINE_CHARACTERS.test(line),
    )
  );
}

export function dispatchRuntimeLimit(error: unknown) {
  // Dynamic dispatch can relay application exceptions. These messages only support the
  // generic fallback. CPU attribution requires a provider outcome such as exceededCpu.
  if (
    !(error instanceof Error) ||
    !/^(?:Worker exceeded resource limits|Worker exceeded (?:the )?CPU time limit|CPU time limit exceeded)\.?$/u.test(
      error.message,
    )
  )
    return null;
  return {
    code: "RUNTIME_RESOURCE_LIMIT_EXCEEDED",
    status: 503,
    message: "Runtime resource limit exceeded: the Worker may have run out of CPU time or memory.",
  } as const;
}
