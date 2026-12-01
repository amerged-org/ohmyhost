import { z } from "zod";
import {
  CONTAINER_JOB_UNIT,
  CONTAINER_RUN_METER,
  containerJobCharge,
} from "@ohmyhost/platform/shared";
import type { D1Database } from "../../d1-types.js";
import type { CatalogContext } from "../common.js";
import { coreClock } from "../browser/common.js";
import { addMilliseconds, publicTimestamp, routeOrganization } from "../common.js";
import { classifyFailure, guard } from "../../guards.js";
import { releaseReservation, settleReservation } from "../credit/index.js";
import { authorizeJobActor, actorSchema } from "./authority.js";
import {
  attemptRequest,
  scopeVars,
  JOB_QUEUE_MAX_MS,
  batch,
  epochGuard,
  fail,
  reference,
  session,
  terminal,
  type Scope,
} from "./common.js";
import { pinGuards, outputGuards, type FilePin } from "./files.js";
import { publicRun, runRow, type RunRow } from "./runs.js";
const date = (value: string, ms: number) => publicTimestamp(addMilliseconds(value, ms));
const stale = (e: unknown) => {
  const f = classifyFailure(e);
  return f.kind === "guard" && f.code === "claim_lost";
};
function view(s: Scope, r: RunRow) {
  const inputs = JSON.parse(r.input_refs) as string[],
    pins = JSON.parse(r.file_pins) as FilePin[];
  const exposePins = r.state === "starting" || r.state === "running";
  return {
    ...publicRun(r),
    scope: s,
    region: r.region,
    imageDigest: r.image_digest,
    imageName: r.image_name,
    entrypoint: JSON.parse(r.entrypoint) as string[],
    inputRefs: exposePins ? inputs : [],
    inputPins: exposePins ? pins.slice(0, inputs.length) : [],
    parametersRef: exposePins ? r.parameters_ref : null,
    parametersPin: exposePins ? (pins[inputs.length] ?? null) : null,
    maxRuntimeSeconds: r.max_runtime_seconds,
    launchDeadline: date(r.claim_at ?? r.created_at, 60_000),
    runDeadline: r.started_at === null ? null : date(r.started_at, r.max_runtime_seconds * 1000),
  };
}
async function current(ctx: CatalogContext, raw: unknown) {
  const i = attemptRequest.parse(raw),
    { db, now } = await session(ctx, i.scope),
    r = await runRow(db, i.scope, i.runId);
  if (r.generation !== i.generation) return fail("job_stale_attempt");
  return { i, db, now, r };
}
function refusedReason(error: unknown): RunRow["refusal_reason"] {
  if (!(error instanceof Error)) return null;
  return error.message === "job_scope_denied" || error.message === "job_invalid_inputs"
    ? error.message
    : null;
}
/** A denied publication has no customer charge. A started attempt keeps its hold until the controller confirms that it stopped. */
async function withdraw(
  db: D1Database,
  scope: Scope,
  original: RunRow,
  now: string,
  reason: NonNullable<RunRow["refusal_reason"]>,
  stopObserved: boolean,
) {
  let r = original;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (r.generation !== original.generation) return fail("job_stale_attempt");
    if (terminal(r.state) || (!stopObserved && r.refusal_reason && r.state === "cancelling"))
      return r;
    const end = stopObserved || r.state === "queued";
    const state = end
      ? r.state === "cancelling" || (r.state === "queued" && reason === "job_scope_denied")
        ? "cancelled"
        : "failed"
      : "cancelling";
    try {
      await batch(db, [
        guard(
          db,
          "claim_lost",
          "NOT EXISTS(SELECT 1 FROM container_job_runs WHERE run_id=? AND generation=? AND state=? AND refusal_reason IS ?)",
          [r.run_id, r.generation, r.state, r.refusal_reason],
        ),
        ...(end
          ? releaseReservation(db, {
              organizationId: scope.organizationId,
              reservationId: r.run_id,
              now,
              detail: {
                reason: r.refusal_reason ?? reason,
                environmentId: scope.environmentId,
                runId: r.run_id,
              },
            }).statements
          : []),
        db
          .prepare(
            "UPDATE container_job_runs SET state=?1,refusal_reason=COALESCE(refusal_reason,?2),cancel_at=COALESCE(cancel_at,?3),finished_at=?4,charged_micros=?5,elapsed_ms=NULL,output_refs='[]' WHERE run_id=?6",
          )
          .bind(state, reason, now, end ? now : null, end ? 0 : null, r.run_id),
        end
          ? db.prepare("DELETE FROM container_job_outbox WHERE resource_id=?").bind(r.run_id)
          : db
              .prepare(
                "UPDATE container_job_outbox SET kind='stop',next_observation_at=?,queue_deadline=NULL WHERE resource_id=?",
              )
              .bind(now, r.run_id),
      ]);
      return runRow(db, scope, r.run_id);
    } catch (e) {
      if (!stale(e)) throw e;
    }
    r = await runRow(db, scope, r.run_id);
  }
  return fail("job_concurrent_transition");
}
async function liveAuthority(db: D1Database, scope: Scope, r: RunRow, now: string) {
  try {
    const auth = await authorizeJobActor(db, scope, actorSchema.parse(JSON.parse(r.actor)), "run");
    if (auth.billingEpochId !== r.billing_epoch_id) fail("job_scope_denied");
    return auth;
  } catch (e) {
    const reason = refusedReason(e);
    if (reason === null) throw e;
    await withdraw(db, scope, r, now, reason, false);
    return null;
  }
}
export async function getAttempt(ctx: CatalogContext, raw: unknown) {
  const { i, r, db, now } = await current(ctx, raw);
  if (!terminal(r.state) && r.state !== "cancelling" && !(await liveAuthority(db, i.scope, r, now)))
    return view(i.scope, await runRow(db, i.scope, i.runId));
  return view(i.scope, r);
}
export async function claimAttempt(ctx: CatalogContext, raw: unknown) {
  const { i, db, now, r } = await current(ctx, raw);
  if (r.state !== "queued") return getAttempt(ctx, raw);
  const expired = Date.parse(now) >= Date.parse(r.created_at) + JOB_QUEUE_MAX_MS;
  if (expired) {
    await expireQueued(db, i.scope, i.runId, i.generation, now);
  } else {
    const authority = await liveAuthority(db, i.scope, r, now);
    if (!authority) return view(i.scope, await runRow(db, i.scope, i.runId));
    try {
      await batch(db, [
        guard(
          db,
          "claim_lost",
          `NOT EXISTS(SELECT 1 FROM container_job_runs WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3 AND run_id=?4 AND generation=?5 AND state='queued' AND created_at>${queueCutoff})`,
          [...scopeVars(i.scope), i.runId, i.generation],
        ),
        ...authority.guards,
        epochGuard(db, i.scope, r.billing_epoch_id),
        ...pinGuards(
          db,
          i.scope,
          JSON.parse(r.file_pins) as FilePin[],
          (JSON.parse(r.input_refs) as string[]).length,
        ),
        db
          .prepare(
            "UPDATE container_job_runs SET state='starting',claim_at=? WHERE run_id=? AND state='queued' AND generation=?",
          )
          .bind(now, i.runId, i.generation),
        db
          .prepare(
            "UPDATE container_job_outbox SET queue_deadline=NULL WHERE resource_id=? AND generation=?",
          )
          .bind(i.runId, i.generation),
      ]);
    } catch (e) {
      const reason = refusedReason(e);
      if (reason !== null) return view(i.scope, await withdraw(db, i.scope, r, now, reason, false));
      if (!stale(e)) throw e;
      // A queue deadline may have passed after the first read but before the claim CAS.
      await expireQueued(db, i.scope, i.runId, i.generation, await coreClock(db));
    }
  }
  return view(i.scope, await runRow(db, i.scope, i.runId));
}
export async function markRunning(ctx: CatalogContext, raw: unknown) {
  const { i, db, now, r } = await current(ctx, raw);
  if (r.state === "starting") {
    const authority = await liveAuthority(db, i.scope, r, now);
    if (!authority) return view(i.scope, await runRow(db, i.scope, i.runId));
    if (r.claim_at === null || Date.parse(now) > Date.parse(r.claim_at) + 60_000)
      return fail("job_launch_timeout");
    try {
      await batch(db, [
        ...authority.guards,
        epochGuard(db, i.scope, r.billing_epoch_id),
        db
          .prepare(
            "UPDATE container_job_runs SET state='running',started_at=? WHERE run_id=? AND state='starting' AND generation=?",
          )
          .bind(now, i.runId, i.generation),
      ]);
    } catch (e) {
      const reason = refusedReason(e);
      if (reason === null) throw e;
      return view(i.scope, await withdraw(db, i.scope, r, now, reason, false));
    }
  }
  return view(i.scope, await runRow(db, i.scope, i.runId));
}
const finish = attemptRequest.extend({
  outcome: z.enum(["succeeded", "cancelled", "timed_out", "failed", "infrastructure_failed"]),
  elapsedMs: z.number().int().safe().nonnegative().nullable(),
  stopObserved: z.boolean(),
  outputRefs: z.array(reference).max(16),
});
export async function finishAttempt(ctx: CatalogContext, raw: unknown) {
  const { outcome, elapsedMs, stopObserved, outputRefs, ...i } = finish.parse(raw),
    { db, now } = await session(ctx, i.scope);
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await runRow(db, i.scope, i.runId);
    if (r.generation !== i.generation) return fail("job_stale_attempt");
    if (terminal(r.state) || !stopObserved) return view(i.scope, r);
    if (r.refusal_reason !== null)
      return view(i.scope, await withdraw(db, i.scope, r, now, r.refusal_reason, true));
    if (r.state === "queued" && outcome !== "infrastructure_failed" && outcome !== "timed_out")
      return fail("job_invalid_finish");
    const state =
      r.state === "cancelling"
        ? "cancelled"
        : outcome === "infrastructure_failed"
          ? "failed"
          : outcome;
    if (state === "cancelled" && r.state !== "cancelling") return fail("job_invalid_finish");
    if (
      state === "succeeded" &&
      (r.state !== "running" ||
        outputRefs.length === 0 ||
        new Set(outputRefs).size !== outputRefs.length)
    )
      return fail("job_invalid_finish");
    const refs = state === "succeeded" ? outputRefs : [];
    const cutoff = Math.max(0, Date.parse(r.cancel_at ?? now) - Date.parse(r.started_at ?? now));
    const ms =
      r.started_at === null || outcome === "infrastructure_failed" || elapsedMs === null
        ? null
        : Math.min(elapsedMs, cutoff, r.max_runtime_seconds * 1000);
    const charged =
      ms === null
        ? 0
        : Math.min(
            r.max_credit_micros,
            containerJobCharge(ms, {
              unitsPerCharge: r.units_per_charge,
              creditMicros: r.credit_micros,
            }),
          );
    const billing = {
      organizationId: i.scope.organizationId,
      reservationId: i.runId,
      now,
      detail: {
        environmentId: i.scope.environmentId,
        meter: CONTAINER_RUN_METER,
        unit: CONTAINER_JOB_UNIT,
        quantity: ms === null ? null : String(ms),
        rateCardId: r.rate_card_id,
        outcome,
        runId: i.runId,
      },
    };
    try {
      const authority =
        state === "succeeded" || ms !== null
          ? await authorizeJobActor(db, i.scope, actorSchema.parse(JSON.parse(r.actor)), "run")
          : null;
      await batch(db, [
        guard(
          db,
          "claim_lost",
          "NOT EXISTS(SELECT 1 FROM container_job_runs WHERE run_id=? AND generation=? AND state=? AND refusal_reason IS NULL)",
          [i.runId, i.generation, r.state],
        ),
        ...(authority
          ? [
              ...authority.guards,
              epochGuard(db, i.scope, r.billing_epoch_id),
              ...pinGuards(
                db,
                i.scope,
                JSON.parse(r.file_pins) as FilePin[],
                (JSON.parse(r.input_refs) as string[]).length,
              ),
              ...outputGuards(db, i.scope, i.runId, i.generation, refs),
            ]
          : []),
        ...(ms === null
          ? releaseReservation(db, billing)
          : settleReservation(db, { ...billing, chargedMicros: charged })
        ).statements,
        db
          .prepare(
            "UPDATE container_job_runs SET state=?,elapsed_ms=?,charged_micros=?,finished_at=?,output_refs=? WHERE run_id=?",
          )
          .bind(state, ms, charged, now, JSON.stringify(refs), i.runId),
        db.prepare("DELETE FROM container_job_outbox WHERE resource_id=?").bind(i.runId),
      ]);
      return view(i.scope, await runRow(db, i.scope, i.runId));
    } catch (e) {
      const reason = refusedReason(e);
      if (reason !== null) return view(i.scope, await withdraw(db, i.scope, r, now, reason, true));
      if (!stale(e)) throw e;
    }
  }
  return fail("job_concurrent_transition");
}
const queueCutoff = `(strftime('%Y-%m-%dT%H:%M:%f','now','-${JOB_QUEUE_MAX_MS / 1000} seconds')||'000Z')`;

/** Expiry competes with cancellation and claim in exactly one funded tenant transaction. */
async function expireQueued(
  db: D1Database,
  scope: Scope,
  runId: string,
  generation: number,
  now: string,
) {
  const values = [...scopeVars(scope), runId, generation];
  try {
    await batch(db, [
      guard(
        db,
        "claim_lost",
        `NOT EXISTS(SELECT 1 FROM container_job_runs WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3 AND run_id=?4 AND generation=?5 AND state='queued' AND created_at<=${queueCutoff})`,
        values,
      ),
      ...releaseReservation(db, {
        organizationId: scope.organizationId,
        reservationId: runId,
        now,
        detail: { reason: "queue_expired", environmentId: scope.environmentId, runId },
      }).statements,
      db
        .prepare(
          "UPDATE container_job_runs SET state='timed_out',finished_at=?,charged_micros=0,output_refs='[]' WHERE run_id=? AND generation=? AND state='queued'",
        )
        .bind(now, runId, generation),
      db
        .prepare("DELETE FROM container_job_outbox WHERE resource_id=? AND generation=?")
        .bind(runId, generation),
    ]);
  } catch (error) {
    if (!stale(error)) throw error;
  }
}
interface DispatchRow {
  organization_id: string;
  project_id: string;
  environment_id: string;
  kind: "run" | "stop" | "build";
  resource_id: string;
  generation: number;
}
const scopeOf = (r: DispatchRow) => ({
  organizationId: r.organization_id,
  projectId: r.project_id,
  environmentId: r.environment_id,
});
const dispatchFields = "organization_id,project_id,environment_id,kind,resource_id,generation";
/** Bound each indexed scan to one page. Stops get a quarter of the page, ordinary work gets the rest,
 * and spare capacity goes to the oldest remaining items. Single-item requests use oldest-due order. */
const dispatchLeaseSql = `WITH stop_page AS MATERIALIZED (
 SELECT resource_id,kind,next_observation_at FROM container_job_outbox WHERE region=?1 AND kind='stop' AND next_observation_at<=?2 ORDER BY next_observation_at,resource_id LIMIT ?3),
 work_page AS MATERIALIZED (
 SELECT resource_id,kind,next_observation_at FROM container_job_outbox WHERE region=?1 AND kind<>'stop' AND next_observation_at<=?2 AND (queue_deadline IS NULL OR queue_deadline>?2) ORDER BY next_observation_at,resource_id LIMIT ?3),
 ranked AS MATERIALIZED (
 SELECT *,row_number() OVER(PARTITION BY kind='stop' ORDER BY next_observation_at,resource_id) ordinal FROM (SELECT * FROM stop_page UNION ALL SELECT * FROM work_page)),
 selected AS MATERIALIZED (
 SELECT resource_id FROM ranked ORDER BY CASE WHEN ?3=1 THEN 0 WHEN kind='stop' AND ordinal<=?4 THEN 0 WHEN kind<>'stop' AND ordinal<=?3-?4 THEN 1 ELSE 2 END,
 next_observation_at,resource_id LIMIT ?3)
 UPDATE container_job_outbox SET next_observation_at=CASE WHEN kind='stop' THEN ?5 WHEN queue_deadline IS NULL THEN ?6 ELSE min(queue_deadline,?6) END
 WHERE resource_id IN (SELECT resource_id FROM selected) RETURNING ${dispatchFields}`;
export async function listDispatches(ctx: CatalogContext, raw: unknown) {
  const { region, limit } = z
    .strictObject({
      region: z.enum(["eu", "us"]),
      limit: z.number().int().min(1).max(100).default(30),
    })
    .parse(raw);
  const now = await coreClock(ctx.directory),
    retry = addMilliseconds(now, 60_000);
  const [expired, page] = await ctx.directory.batch([
    // A saturated provider never postpones discovery of an expired queue item.
    ctx.directory
      .prepare(
        `UPDATE container_job_outbox SET next_observation_at=?4 WHERE resource_id IN (
     SELECT resource_id FROM container_job_outbox WHERE region=?1 AND queue_deadline IS NOT NULL AND max(queue_deadline,next_observation_at)<=?2
     ORDER BY max(queue_deadline,next_observation_at),resource_id LIMIT ?3) RETURNING ${dispatchFields}`,
      )
      .bind(region, now, limit, retry),
    ctx.directory
      .prepare(dispatchLeaseSql)
      .bind(region, now, limit, Math.ceil(limit / 4), addMilliseconds(now, 10_000), retry),
  ]);
  const leased = (expired?.results ?? []) as unknown as DispatchRow[];
  const outcomes = await Promise.allSettled(
    leased.map(async (row) => {
      const scope = scopeOf(row),
        { db } = await routeOrganization(ctx, scope.organizationId);
      await expireQueued(db, scope, row.resource_id, row.generation, now);
    }),
  );
  // Uncertain writes keep their due rows for another attempt. One fenced tenant cannot delay other dispatches.
  const failures = outcomes.filter((r) => r.status === "rejected").length;
  if (failures)
    console.warn(
      JSON.stringify({ event: "container_job_expiry_pending", region, count: failures }),
    );
  return ((page?.results ?? []) as unknown as DispatchRow[]).map((r) => ({
    scope: scopeOf(r),
    region,
    kind: r.kind,
    resourceId: r.resource_id,
    generation: r.generation,
  }));
}
