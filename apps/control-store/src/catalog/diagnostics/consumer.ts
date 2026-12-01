import {
  isNormalizedRuntimeDiagnosticRoute,
  isRuntimeDiagnosticStatusCode,
  isRuntimeLimitDiagnosticRoute,
  normalizeDiagnosticDurationMs,
  normalizeDiagnosticExceptionClass,
  normalizeDiagnosticRequestId,
  RUNTIME_LIMIT_DIAGNOSTIC_CODES,
} from "@ohmyhost/contracts/wfp-dispatch";
import { z } from "zod";
import { classifyFailure, guard } from "../../guards.js";
import { StoreOutcomeUnknownError } from "../../run-command.js";
import { instant, ulid, type CatalogContext } from "../common.js";
import {
  DIAGNOSTIC_ENVIRONMENT_CAP,
  recordWorkflowDiagnostic,
} from "../provisioning/diagnostics.js";

const RUNTIME_DETAIL_CODES = new Set<string>(["RUNTIME_FAILED", "RUNTIME_EXCEPTION"]);
const signedDiagnostic = z
  .strictObject({
    id: ulid,
    organizationId: ulid,
    projectId: ulid,
    environmentId: ulid,
    deploymentId: ulid,
    source: z.enum(["build", "control", "runtime", "function"]),
    code: z.enum([
      "BUILD_NOT_STARTED",
      "BUILD_FAILED",
      "CONTROL_FAILED",
      "WFP_CANDIDATE_OUTDATED",
      "DEPLOYMENT_FAILED",
      "FUNCTION_FAILED",
      "HEALTH_CHECK_FAILED",
      "RUNTIME_EXCEPTION",
      "RUNTIME_FAILED",
      ...RUNTIME_LIMIT_DIAGNOSTIC_CODES,
    ]),
    catalogMessage: z.string(),
    route: z.string().optional(),
    statusCode: z.number().int().optional(),
    requestId: z.string().optional(),
    durationMs: z.number().int().optional(),
    exceptionClass: z.string().optional(),
    excerpt: z.string().optional(),
    excerptTruncated: z.boolean().optional(),
    occurredAt: instant,
    recordedAt: instant,
  })
  .refine((input) => {
    const isLimit = RUNTIME_LIMIT_DIAGNOSTIC_CODES.some((code) => code === input.code);
    const isRuntimeDetail = input.source === "runtime" && RUNTIME_DETAIL_CODES.has(input.code);
    if ((input.excerpt !== undefined || input.excerptTruncated !== undefined) && !isRuntimeDetail)
      return false;
    if (input.route !== undefined) {
      if (isLimit && input.source === "runtime") {
        if (!isRuntimeLimitDiagnosticRoute(input.route)) return false;
      } else if (isRuntimeDetail) {
        if (!isNormalizedRuntimeDiagnosticRoute(input.route)) return false;
      } else {
        return false;
      }
    }
    if (
      input.statusCode !== undefined &&
      (!isRuntimeDetail || !isRuntimeDiagnosticStatusCode(input.statusCode))
    )
      return false;
    if (
      input.requestId !== undefined &&
      (!isRuntimeDetail || normalizeDiagnosticRequestId(input.requestId) !== input.requestId)
    )
      return false;
    if (
      input.durationMs !== undefined &&
      (!isRuntimeDetail || normalizeDiagnosticDurationMs(input.durationMs) !== input.durationMs)
    )
      return false;
    if (
      input.exceptionClass !== undefined &&
      (!isRuntimeDetail ||
        normalizeDiagnosticExceptionClass(input.exceptionClass) !== input.exceptionClass)
    )
      return false;
    return true;
  });
/** The verified marker projection accepts normalized runtime details and bounded console excerpts. */
export async function recordConsumerDiagnostic(context: CatalogContext, raw: unknown) {
  const {
    route,
    statusCode,
    requestId,
    durationMs,
    exceptionClass,
    excerpt,
    excerptTruncated,
    ...input
  } = signedDiagnostic.parse(raw);
  return recordWorkflowDiagnostic(context, {
    ...input,
    exceptionClass: exceptionClass ?? null,
    sourceFile: null,
    sourceLine: null,
    sourceColumn: null,
    routeTemplate: route ?? null,
    requestId: requestId ?? null,
    traceId: null,
    durationMs: durationMs ?? null,
    excerpt: excerpt ?? null,
    excerptTruncated: excerptTruncated ?? null,
    statusCode: statusCode ?? null,
  });
}

const purgeInput = z.strictObject({ cutoff: instant, limit: z.number().int().min(1).max(1000) });
/**
 * One bounded global purge: rows past the seven-day cutoff, and each environment's rows beyond its newest cap, oldest
 * first, never more than the page limit in total. A lost response stays unknown; it never silently deletes a second page.
 */
export async function purgeConsumerDiagnostics(
  context: CatalogContext,
  raw: unknown,
): Promise<number> {
  const input = purgeInput.parse(raw),
    { db } = await context.router.routeShard(0);
  try {
    const [result] = await db
      .batch([
        // Retention must not mutate an operator-quarantined bucket while its source is being inspected.
        guard(db, "bucket_fenced", "EXISTS(SELECT 1 FROM bucket_fences)"),
        db
          .prepare(
            `DELETE FROM deployment_diagnostics WHERE diagnostic_event_id IN
        (SELECT diagnostic_event_id FROM (SELECT diagnostic_event_id,occurred_at,recorded_at,ROW_NUMBER() OVER (PARTITION BY organization_id,project_id,environment_id ORDER BY occurred_at DESC,diagnostic_event_id DESC) AS newest FROM deployment_diagnostics)
        WHERE (occurred_at<?1 AND recorded_at<?1) OR newest>?3 ORDER BY occurred_at,diagnostic_event_id LIMIT ?2) RETURNING 1`,
          )
          .bind(input.cutoff, input.limit, DIAGNOSTIC_ENVIRONMENT_CAP),
      ])
      .then((results) => results.slice(1));
    if (result === undefined)
      throw new StoreOutcomeUnknownError("diagnostics.purge: missing batch result");
    return result.meta.changes;
  } catch (error) {
    if (classifyFailure(error).kind === "transient")
      throw new StoreOutcomeUnknownError("diagnostics.purge: outcome unknown");
    throw error;
  }
}
