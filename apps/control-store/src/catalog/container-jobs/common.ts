import { z } from "zod";
import {
  CONTAINER_RUN_METER,
  CONTAINER_BUILD_METER,
  containerJobCharge,
  type ContainerJobRate,
} from "@ohmyhost/platform/shared";
import type { D1Database, D1PreparedStatement } from "../../d1-types.js";
import { classifyFailure, guard } from "../../guards.js";
import { handoffAuthorityInput } from "../identity/handoff-effect.js";
import { reserve, stopBudgetGuard } from "../credit/index.js";
import { coreClock } from "../browser/common.js";
import { addMilliseconds, routeOrganization, ulid, type CatalogContext } from "../common.js";

export const scopeSchema = z.strictObject({
  organizationId: ulid,
  projectId: ulid,
  environmentId: ulid,
});
export type Scope = z.infer<typeof scopeSchema>;
export const resourceScope = z.strictObject({ scope: scopeSchema });
export const actorSchema = z.strictObject({
  principalId: z.string().min(1).max(255),
  appScope: z
    .strictObject({
      deploymentId: ulid,
      origin: z.enum(["https://jobs.ohmyho.st", "https://jobs.dev.ohmyho.st"]),
    })
    .optional(),
  delegation: handoffAuthorityInput.optional(),
});
export const userRequest = resourceScope.extend(actorSchema.shape);
export type UserRequest = z.infer<typeof userRequest>;
export const reference = ulid;
export const maxRuntime = z.number().int().min(1).max(60);
export const creditCap = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/u)
  .refine((v) => Number.isSafeInteger(Number(v)));
export const idem = z.string().min(1).max(255);
export const attemptRequest = resourceScope.extend({
  runId: ulid,
  generation: z.number().int().positive(),
});
export const scopeVars = (s: Scope) => [s.organizationId, s.projectId, s.environmentId];
export const scoped = "organization_id=?1 AND project_id=?2 AND environment_id=?3";
export const fail = (message: string): never => {
  throw new Error(message);
};
export const session = async (ctx: CatalogContext, scope: Scope) => {
  const { db } = await routeOrganization(ctx, scope.organizationId);
  return { db, now: await coreClock(db) };
};
export interface OwnerScope {
  region: "eu" | "us";
  billing_epoch_id: string;
}
export const liveScopeSql = `SELECT p.region,p.active_billing_epoch_id billing_epoch_id FROM projects p
 JOIN organizations o ON o.organization_id=p.organization_id AND o.state='active'
 JOIN billing_epochs b ON b.organization_id=p.organization_id AND b.project_id=p.project_id AND b.billing_epoch_id=p.active_billing_epoch_id AND b.ended_at IS NULL
 JOIN environments e ON e.organization_id=p.organization_id AND e.project_id=p.project_id AND e.environment_id=?3
 WHERE p.organization_id=?1 AND p.project_id=?2 AND p.owner_state='active' AND p.lifecycle_state='active'`;
export async function ownerScope(db: D1Database, scope: Scope) {
  return (
    (await db
      .prepare(liveScopeSql)
      .bind(...scopeVars(scope))
      .first<OwnerScope>()) ?? fail("job_scope_denied")
  );
}
export function epochGuard(db: D1Database, scope: Scope, epoch: string) {
  return guard(
    db,
    "owner_changed",
    `NOT EXISTS(SELECT 1 FROM (${liveScopeSql}) WHERE billing_epoch_id=?4)`,
    [...scopeVars(scope), epoch],
  );
}
export interface PinnedRate extends ContainerJobRate {
  card: string;
  activation: string;
}
export async function activeRate(
  db: D1Database,
  meter: typeof CONTAINER_RUN_METER | typeof CONTAINER_BUILD_METER,
  now: string,
): Promise<PinnedRate> {
  const r = await db
    .prepare(
      `SELECT a.rate_card_id card,a.starts_at activation, json_extract(j.value,'$.units_per_charge') unitsPerCharge,
    json_extract(j.value,'$.provider_cost_micros') cost,json_extract(j.value,'$.credit_micros') creditMicros
    FROM usage_meter_activations a JOIN published_credit_rate_cards c ON c.rate_card_id=a.rate_card_id,json_each(c.rates) j
    WHERE a.meter=?1 AND a.starts_at=(SELECT MAX(starts_at) FROM usage_meter_activations WHERE meter=?1 AND starts_at<=?2)
    AND c.published_at<=?2 AND json_extract(j.value,'$.meter')=?1 AND json_extract(j.value,'$.unit')='millisecond'`,
    )
    .bind(meter, now)
    .first<PinnedRate & { cost: string | null }>();
  if (
    !r ||
    !r.cost ||
    !/^\d+$/u.test(r.creditMicros) ||
    !/^\d+$/u.test(r.cost) ||
    !/^\d+$/u.test(r.unitsPerCharge) ||
    BigInt(r.cost) <= 0n ||
    BigInt(r.creditMicros) * 7n !== BigInt(r.cost) * 2300n ||
    BigInt(r.unitsPerCharge) <= 0n
  )
    return fail("job_price_unavailable");
  return r;
}
const clockSql = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
export function rateGuard(db: D1Database, meter: string, r: PinnedRate) {
  return guard(
    db,
    "operation_conflict",
    `NOT EXISTS(SELECT 1 FROM usage_meter_activations WHERE meter=?1 AND rate_card_id=?2 AND starts_at=?3
    AND starts_at=(SELECT MAX(starts_at) FROM usage_meter_activations WHERE meter=?1 AND starts_at<=${clockSql}))`,
    [meter, r.card, r.activation],
  );
}
export function admission(
  db: D1Database,
  s: Scope,
  id: string,
  kind: "build" | "run",
  now: string,
  amount: number,
): D1PreparedStatement[] {
  const amountDetail = { kind: "container-job-" + kind, environmentId: s.environmentId };
  return [
    guard(
      db,
      "scope_inactive",
      `NOT EXISTS(SELECT 1 FROM credit_account WHERE organization_id=?1 AND paid_until>${clockSql})`,
      [s.organizationId],
    ),
    stopBudgetGuard(db, s, now, amount),
    ...reserve(db, {
      organizationId: s.organizationId,
      projectId: s.projectId,
      reservationId: id,
      amountMicros: amount,
      now,
      detail: amountDetail,
    }).statements,
  ];
}
export async function batch(db: D1Database, stmts: D1PreparedStatement[]) {
  try {
    return await db.batch(stmts);
  } catch (e) {
    const caught = classifyFailure(e);
    if (caught.kind === "guard") {
      if (caught.code === "operation_conflict") fail("job_quote_expired");
      if (caught.code === "attribution_conflict") fail("job_invalid_inputs");
      if (caught.code === "source_head_conflict") fail("job_source_unavailable");
      if (caught.code === "precondition_changed") fail("project_budget_exceeded");
      if (caught.code === "insufficient_credits") fail("insufficient_organization_credits");
      if (caught.code === "row_version_conflict") fail("job_version_unavailable");
      if (caught.code === "scope_inactive") fail("paid_plan_required");
      if (caught.code === "ai_open_calls_exceeded") fail("job_rate_limited");
      if (caught.code === "consent_changed" || caught.code === "owner_changed")
        fail("job_scope_denied");
    }
    throw e;
  }
}
export function amount(ms: number, rate: PinnedRate) {
  return containerJobCharge(ms, rate);
}
export const JOB_QUEUE_MAX_MS = 300_000;
export function outbox(
  db: D1Database,
  s: Scope,
  id: string,
  kind: "build" | "run",
  region: string,
  now: string,
) {
  return db
    .prepare(
      "INSERT INTO container_job_outbox(resource_id,kind,organization_id,project_id,environment_id,region,generation,created_at,next_observation_at,queue_deadline) VALUES(?1,?2,?3,?4,?5,?6,1,?7,?7,?8)",
    )
    .bind(
      id,
      kind,
      ...scopeVars(s),
      region,
      now,
      kind === "run" ? addMilliseconds(now, JOB_QUEUE_MAX_MS) : null,
    );
}
export async function digest(body: unknown) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body))),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export interface AcceptKey extends UserRequest {
  idempotencyKey: string;
}
export async function previous<T>(
  db: D1Database,
  r: AcceptKey,
  kind: string,
  hash: string,
): Promise<T | null> {
  const row = await db
    .prepare(
      `SELECT request_hash,response FROM container_job_acceptances WHERE ${scoped} AND principal_id=?4 AND kind=?5 AND idem_key=?6`,
    )
    .bind(...scopeVars(r.scope), r.principalId, kind, r.idempotencyKey)
    .first<{ request_hash: string; response: string }>();
  if (!row) return null;
  if (row.request_hash !== hash) fail("job_idempotency_conflict");
  return JSON.parse(row.response) as T;
}
export function receipt(
  db: D1Database,
  r: AcceptKey,
  kind: string,
  hash: string,
  id: string,
  body: unknown,
) {
  return db
    .prepare(
      "INSERT INTO container_job_acceptances(organization_id,project_id,environment_id,principal_id,kind,idem_key,request_hash,resource_id,response) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      ...scopeVars(r.scope),
      r.principalId,
      kind,
      r.idempotencyKey,
      hash,
      id,
      JSON.stringify(body),
    );
}
export const validStates = [
  "queued",
  "starting",
  "running",
  "cancelling",
  "succeeded",
  "cancelled",
  "timed_out",
  "failed",
] as const;
export type RunState = (typeof validStates)[number];
export function terminal(state: RunState) {
  return ["succeeded", "cancelled", "timed_out", "failed"].includes(state);
}
