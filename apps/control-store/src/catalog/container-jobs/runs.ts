import { quoteCapacityGuard, quoteVersionGuard, startVersionGuard } from "./retirement.js";
import { z } from "zod";
import { CONTAINER_RUN_METER } from "@ohmyhost/platform/shared";
import { addMilliseconds, newUlid, publicTimestamp, ulid, type CatalogContext } from "../common.js";
import { guard } from "../../guards.js";
import { releaseReservation } from "../credit/index.js";
import { authorizeJobActor } from "./authority.js";
import {
  activeRate,
  admission,
  amount,
  batch,
  creditCap,
  digest,
  fail,
  idem,
  maxRuntime,
  outbox,
  previous,
  rateGuard,
  receipt,
  reference,
  scopeVars,
  scoped,
  session,
  terminal,
  userRequest,
  type RunState,
  type Scope,
} from "./common.js";
import { pinFiles, pinGuards, type FilePin } from "./files.js";
import { versionRow } from "./versions.js";
import type { D1Database } from "../../d1-types.js";
const quoteSchema = userRequest.extend({
  versionId: ulid,
  inputRefs: z.array(reference).max(16),
  parametersRef: reference.nullable().optional(),
  maxRuntimeSeconds: maxRuntime,
});
export async function quoteRun(ctx: CatalogContext, raw: unknown) {
  const {
    scope,
    versionId,
    inputRefs,
    parametersRef = null,
    maxRuntimeSeconds,
    ...actor
  } = quoteSchema.parse(raw);
  const { db, now } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, actor, "run"),
    v = await versionRow(db, scope, versionId);
  if (v.billing_epoch_id !== auth.billingEpochId || v.state !== "ready" || v.region !== auth.region)
    return fail("job_version_unavailable");
  if (maxRuntimeSeconds > v.max_runtime_seconds) return fail("job_invalid_limits");
  const quoteId = newUlid(),
    rate = await activeRate(db, CONTAINER_RUN_METER, now),
    reserveMicros = amount(maxRuntimeSeconds * 1000, rate),
    expiresAt = addMilliseconds(now, 5 * 60_000);
  const pins = await pinFiles(db, scope, inputRefs, parametersRef);
  await batch(db, [
    ...auth.guards,
    quoteCapacityGuard(db, scope),
    quoteVersionGuard(db, scope, versionId),
    ...pinGuards(db, scope, pins, inputRefs.length),
    rateGuard(db, CONTAINER_RUN_METER, rate),
    db
      .prepare(
        "INSERT INTO container_job_quotes(quote_id,organization_id,project_id,environment_id,version_id,principal_id,input_refs,parameters_ref,file_pins,max_runtime_seconds,rate_card_id,activation_start,units_per_charge,credit_micros,max_credit_micros,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        quoteId,
        ...scopeVars(scope),
        versionId,
        actor.principalId,
        JSON.stringify(inputRefs),
        parametersRef,
        JSON.stringify(pins),
        maxRuntimeSeconds,
        rate.card,
        rate.activation,
        rate.unitsPerCharge,
        rate.creditMicros,
        reserveMicros,
        expiresAt,
      ),
  ]);
  return {
    quoteId,
    versionId,
    rateCardId: rate.card,
    maxCreditMicros: String(reserveMicros),
    expiresAt: publicTimestamp(expiresAt),
  };
}
interface QuoteRow {
  version_id: string;
  principal_id: string;
  max_credit_micros: number;
  rate_card_id: string;
  activation_start: string;
  units_per_charge: string;
  credit_micros: string;
  expires_at: string;
  input_refs: string;
  file_pins: string;
}
export async function startRun(ctx: CatalogContext, raw: unknown) {
  const { scope, quoteId, idempotencyKey, maxCreditMicros, ...actor } = userRequest
    .extend({ quoteId: ulid, idempotencyKey: idem, maxCreditMicros: creditCap })
    .parse(raw);
  const { db, now } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, actor, "run"),
    hash = await digest({ quoteId, maxCreditMicros });
  const request = { ...actor, scope, idempotencyKey };
  const prior = () =>
    previous<{
      runId: string;
      versionId: string;
      generation: number;
      state: "queued";
      maxCreditMicros: string;
    }>(db, request, "run", hash);
  const replay = await prior();
  if (replay) return replay;
  const q = await db
    .prepare(`SELECT * FROM container_job_quotes WHERE ${scoped} AND quote_id=?4`)
    .bind(...scopeVars(scope), quoteId)
    .first<QuoteRow>();
  if (!q || q.principal_id !== actor.principalId) return fail("job_not_found");
  if (q.max_credit_micros > Number(maxCreditMicros)) return fail("job_credit_cap_exceeded");
  if (q.expires_at <= now) return fail("job_quote_expired");
  const v = await versionRow(db, scope, q.version_id);
  if (v.billing_epoch_id !== auth.billingEpochId || v.state !== "ready" || v.region !== auth.region)
    return fail("job_version_unavailable");
  const runId = newUlid(),
    body = {
      runId,
      versionId: q.version_id,
      generation: 1,
      state: "queued" as const,
      maxCreditMicros: String(q.max_credit_micros),
    };
  const price = {
    card: q.rate_card_id,
    activation: q.activation_start,
    unitsPerCharge: q.units_per_charge,
    creditMicros: q.credit_micros,
  };
  try {
    await batch(db, [
      ...auth.guards,
      startVersionGuard(db, scope, q.version_id),
      receipt(db, request, "run", hash, runId, body),
      guard(db, "operation_conflict", "?1<=(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')", [
        q.expires_at,
      ]),
      rateGuard(db, CONTAINER_RUN_METER, price),
      ...pinGuards(
        db,
        scope,
        JSON.parse(q.file_pins) as FilePin[],
        (JSON.parse(q.input_refs) as string[]).length,
      ),
      guard(
        db,
        "ai_open_calls_exceeded",
        `(SELECT COUNT(*) FROM container_job_runs WHERE organization_id=?1 AND state IN('queued','starting','running','cancelling'))>=4
    OR (SELECT COUNT(*) FROM container_job_runs WHERE organization_id=?1 AND project_id=?2 AND state IN('queued','starting','running','cancelling'))>=2`,
        [scope.organizationId, scope.projectId],
      ),
      ...admission(db, scope, runId, "run", now, q.max_credit_micros),
      db
        .prepare(
          "INSERT INTO container_job_runs(run_id,organization_id,project_id,environment_id,quote_id,generation,state,created_at,actor) VALUES(?,?,?,?,?,1,'queued',?,?)",
        )
        .bind(runId, ...scopeVars(scope), quoteId, now, JSON.stringify(actor)),
      outbox(db, scope, runId, "run", auth.region, now),
    ]);
  } catch (e) {
    const stored = await prior();
    if (stored) return stored;
    const used = await db
      .prepare("SELECT 1 FROM container_job_runs WHERE quote_id=?")
      .bind(quoteId)
      .first();
    if (used) return fail("job_quote_consumed");
    throw e;
  }
  return body;
}
export interface RunRow {
  refusal_reason: "job_scope_denied" | "job_invalid_inputs" | null;
  actor: string;
  run_id: string;
  version_id: string;
  generation: number;
  state: RunState;
  created_at: string;
  claim_at: string | null;
  started_at: string | null;
  cancel_at: string | null;
  finished_at: string | null;
  max_credit_micros: number;
  charged_micros: number | null;
  output_refs: string;
  input_refs: string;
  parameters_ref: string | null;
  file_pins: string;
  max_runtime_seconds: number;
  rate_card_id: string;
  units_per_charge: string;
  credit_micros: string;
  billing_epoch_id: string;
  image_digest: string;
  image_name: string;
  region: "eu" | "us";
  entrypoint: string;
}
export async function runRow(db: D1Database, s: Scope, id: string): Promise<RunRow> {
  return (
    (await db
      .prepare(
        `SELECT r.*,q.version_id,q.input_refs,q.parameters_ref,q.file_pins,q.max_runtime_seconds,q.rate_card_id,q.units_per_charge,q.credit_micros,q.max_credit_micros,v.billing_epoch_id,v.region,v.image_digest,v.image_name,v.entrypoint
 FROM container_job_runs r JOIN container_job_quotes q ON q.quote_id=r.quote_id JOIN container_job_versions v ON v.version_id=q.version_id
 WHERE r.organization_id=?1 AND r.project_id=?2 AND r.environment_id=?3 AND r.run_id=?4`,
      )
      .bind(...scopeVars(s), id)
      .first<RunRow>()) ?? fail("job_not_found")
  );
}
const at = (s: string | null) => (s === null ? null : publicTimestamp(s));
export function publicRun(r: RunRow) {
  return {
    runId: r.run_id,
    versionId: r.version_id,
    generation: r.generation,
    state: r.state,
    createdAt: publicTimestamp(r.created_at),
    startedAt: at(r.started_at),
    finishedAt: at(r.finished_at),
    cancelledAt: at(r.cancel_at),
    maxCreditMicros: String(r.max_credit_micros),
    chargedMicros: r.charged_micros === null ? null : String(r.charged_micros),
    outputRefs: r.state === "succeeded" ? (JSON.parse(r.output_refs) as string[]) : [],
  };
}
const readRequest = userRequest.extend({ runId: ulid });
export async function getRun(ctx: CatalogContext, raw: unknown) {
  const { scope, runId, ...actor } = readRequest.parse(raw),
    { db } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, actor, "read"),
    r = await runRow(db, scope, runId);
  if (r.billing_epoch_id !== auth.billingEpochId) return fail("job_not_found");
  return publicRun(r);
}
export async function cancelRun(ctx: CatalogContext, raw: unknown) {
  const { scope, runId, ...actor } = readRequest.parse(raw),
    { db, now } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, actor, "run");
  for (let tries = 0; tries < 4; tries++) {
    const r = await runRow(db, scope, runId);
    if (r.billing_epoch_id !== auth.billingEpochId) return fail("job_not_found");
    if (terminal(r.state) || r.state === "cancelling") return publicRun(r);
    const queued = r.state === "queued";
    const billing = {
      organizationId: scope.organizationId,
      reservationId: runId,
      now,
      detail: {
        environmentId: scope.environmentId,
        meter: CONTAINER_RUN_METER,
        reason: "cancelled_before_start",
      },
    };
    try {
      await batch(db, [
        ...auth.guards,
        guard(
          db,
          "claim_lost",
          "NOT EXISTS(SELECT 1 FROM container_job_runs WHERE run_id=? AND generation=? AND state=?)",
          [runId, r.generation, r.state],
        ),
        ...(queued ? releaseReservation(db, billing).statements : []),
        db
          .prepare(
            "UPDATE container_job_runs SET state=?1,cancel_at=?2,finished_at=CASE WHEN ?1='cancelled' THEN ?2 END,charged_micros=CASE WHEN ?1='cancelled' THEN 0 END WHERE run_id=?3",
          )
          .bind(queued ? "cancelled" : "cancelling", now, runId),
        queued
          ? db.prepare("DELETE FROM container_job_outbox WHERE resource_id=?").bind(runId)
          : db
              .prepare(
                "UPDATE container_job_outbox SET kind='stop',next_observation_at=?,queue_deadline=NULL WHERE resource_id=?",
              )
              .bind(now, runId),
      ]);
      return publicRun(await runRow(db, scope, runId));
    } catch (e) {
      if (!String(e).includes("guard_claim_lost")) throw e;
    }
  }
  return fail("job_concurrent_transition");
}
