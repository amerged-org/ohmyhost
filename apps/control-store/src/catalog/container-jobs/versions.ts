import { buildCapacityGuard } from "./retirement.js";
import { z } from "zod";
import {
  CONTAINER_JOB_UNIT,
  CONTAINER_BUILD_MAX_MS,
  CONTAINER_BUILD_METER,
  containerJobCharge,
} from "@ohmyhost/platform/shared";
import { newUlid, publicTimestamp, ulid, type CatalogContext } from "../common.js";
import type { D1Database } from "../../d1-types.js";
import { guard, classifyFailure } from "../../guards.js";
import { releaseReservation, settleReservation } from "../credit/index.js";
import { actorSchema, authorizeJobActor } from "./authority.js";
import {
  activeRate,
  admission,
  amount,
  batch,
  creditCap,
  digest,
  epochGuard,
  fail,
  idem,
  maxRuntime,
  outbox,
  previous,
  rateGuard,
  receipt,
  resourceScope,
  scopeVars,
  scoped,
  session,
  userRequest,
  type Scope,
} from "./common.js";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const path = z
  .string()
  .min(1)
  .max(256)
  .refine((v) =>
    v.split("/").every((p) => p !== "." && p !== ".." && /^[a-zA-Z0-9._-]+$/u.test(p)),
  );
const publish = userRequest.extend({
  idempotencyKey: idem,
  name,
  sourceRevision: z.string().regex(/^(?!0{40})[a-f0-9]{40}$/u),
  contextPath: z.union([z.literal("."), path]),
  dockerfile: path,
  entrypoint: z
    .array(
      z
        .string()
        .min(1)
        .max(4096)
        .refine((v) => !v.includes("\0")),
    )
    .min(1)
    .max(32),
  maxRuntimeSeconds: maxRuntime,
  maxBuildCreditMicros: creditCap,
});
const versionRequest = resourceScope.extend({ versionId: ulid });
const sourceQuery = `SELECT grantrow.* FROM repository_grants grantrow JOIN projects p ON p.project_id=grantrow.project_id AND p.organization_id=grantrow.organization_id
 JOIN source_connections c ON c.source_connection_id=grantrow.source_connection_id AND c.organization_id=p.organization_id AND c.project_id=p.project_id
 JOIN environments env ON env.organization_id=p.organization_id AND env.project_id=p.project_id AND env.environment_id=?3
 WHERE grantrow.organization_id=?1 AND grantrow.project_id=?2 AND grantrow.billing_epoch_id=p.active_billing_epoch_id
 AND p.owner_state='active' AND p.lifecycle_state='active' AND grantrow.permission='contents:read'
 AND NOT EXISTS(SELECT 1 FROM repository_grant_revocations rev WHERE rev.grant_id=grantrow.grant_id)
 AND (EXISTS(SELECT 1 FROM project_source_bindings bind WHERE bind.organization_id=?1 AND bind.project_id=?2 AND bind.source_connection_id=grantrow.source_connection_id)
 OR (NOT EXISTS(SELECT 1 FROM project_source_bindings b WHERE b.organization_id=?1 AND b.project_id=?2)
 AND EXISTS(SELECT 1 FROM project_sources s WHERE s.organization_id=?1 AND s.project_id=?2 AND s.grant_id=grantrow.grant_id AND s.state='ready')))
 AND (EXISTS(SELECT 1 FROM managed_source_publications m WHERE m.organization_id=?1 AND m.project_id=?2 AND m.source_connection_id=grantrow.source_connection_id AND m.state='committed' AND m.commit_sha=?4)
 OR EXISTS(SELECT 1 FROM deployment_plans d WHERE d.organization_id=?1 AND d.project_id=?2 AND d.source_connection_id=grantrow.source_connection_id AND d.commit_sha=?4)
 OR EXISTS(SELECT 1 FROM project_source_bindings b WHERE b.organization_id=?1 AND b.project_id=?2 AND b.source_connection_id=grantrow.source_connection_id AND b.commit_sha=?4))`;
const sourceGuard = (db: D1Database, s: Scope, revision: string, connection: string) =>
  guard(
    db,
    "source_head_conflict",
    `NOT EXISTS(SELECT 1 FROM (${sourceQuery}) WHERE source_connection_id=?5)`,
    [...scopeVars(s), revision, connection],
  );
type SourceRow = {
  source_connection_id: string;
  github_installation_id: string | null;
  repository_owner: string;
  repository_name: string;
  external_repository_id: string;
  provider: "github" | "managed";
  grant_id: string;
  granted_at: string;
};
async function source(db: D1Database, scope: Scope, revision: string) {
  const rows = await db
    .prepare(sourceQuery)
    .bind(...scopeVars(scope), revision)
    .all<SourceRow>();
  return rows.results.length === 1 && rows.results[0]
    ? rows.results[0]
    : fail("job_source_unavailable");
}
type VersionRow = {
  retirement_state: "live" | "retiring" | "retired";
  publisher: string;
  version_id: string;
  name: string;
  source_revision: string;
  source_connection_id: string;
  context_path: string;
  dockerfile: string;
  entrypoint: string;
  region: "eu" | "us";
  max_runtime_seconds: number;
  state: "queued" | "building" | "ready" | "failed";
  billing_epoch_id: string;
  build_charge_micros: number | null;
};
export async function versionRow(db: D1Database, s: Scope, id: string): Promise<VersionRow> {
  return (
    (await db
      .prepare(`SELECT * FROM container_job_versions WHERE ${scoped} AND version_id=?4`)
      .bind(...scopeVars(s), id)
      .first<VersionRow>()) ?? fail("job_not_found")
  );
}
export async function publishVersion(ctx: CatalogContext, raw: unknown) {
  const { scope, ...rest } = publish.parse(raw),
    { principalId, appScope, delegation, idempotencyKey, ...spec } = rest,
    r = { scope, principalId, appScope, delegation, idempotencyKey };
  const { db, now } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, { principalId, appScope, delegation }, "publish");
  const hash = await digest(spec),
    prior = () =>
      previous<{ name: string; versionId: string; state: "queued"; maxBuildCreditMicros: string }>(
        db,
        r,
        "build",
        hash,
      );
  const replay = await prior();
  if (replay) return replay;
  const from = await source(db, scope, spec.sourceRevision),
    rate = await activeRate(db, CONTAINER_BUILD_METER, now),
    reserveMicros = amount(CONTAINER_BUILD_MAX_MS, rate);
  if (reserveMicros > Number(spec.maxBuildCreditMicros)) return fail("job_credit_cap_exceeded");
  const versionId = newUlid(),
    body = {
      name: spec.name,
      versionId,
      state: "queued" as const,
      maxBuildCreditMicros: String(reserveMicros),
    };
  try {
    await batch(db, [
      ...auth.guards,
      receipt(db, r, "build", hash, versionId, body),
      sourceGuard(db, scope, spec.sourceRevision, from.source_connection_id),
      rateGuard(db, CONTAINER_BUILD_METER, rate),
      guard(
        db,
        "ai_open_calls_exceeded",
        "(SELECT COUNT(*) FROM container_job_versions WHERE organization_id=?1 AND state IN('queued','building'))>=2",
        [scope.organizationId],
      ),
      buildCapacityGuard(db, scope, spec.name),
      ...admission(db, scope, versionId, "build", now, reserveMicros),
      db
        .prepare(
          "INSERT INTO container_job_versions(version_id,organization_id,project_id,environment_id,billing_epoch_id,name,source_revision,source_connection_id,context_path,dockerfile,entrypoint,region,max_runtime_seconds,state,created_at,publisher) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)",
        )
        .bind(
          versionId,
          ...scopeVars(scope),
          auth.billingEpochId,
          spec.name,
          spec.sourceRevision,
          from.source_connection_id,
          spec.contextPath,
          spec.dockerfile,
          JSON.stringify(spec.entrypoint),
          auth.region,
          spec.maxRuntimeSeconds,
          now,
          JSON.stringify({ principalId, appScope, delegation }),
        ),
      db
        .prepare(
          "INSERT INTO container_job_build_rates(version_id,rate_card_id,activation_start,units_per_charge,credit_micros,reserved_micros) VALUES(?,?,?,?,?,?)",
        )
        .bind(
          versionId,
          rate.card,
          rate.activation,
          rate.unitsPerCharge,
          rate.creditMicros,
          reserveMicros,
        ),
      outbox(db, scope, versionId, "build", auth.region, now),
    ]);
  } catch (e) {
    const stored = await prior();
    if (stored) return stored;
    throw e;
  }
  return body;
}
export async function getVersion(ctx: CatalogContext, raw: unknown) {
  const {
    scope,
    name: requested,
    versionId,
    ...actor
  } = userRequest.extend({ name, versionId: ulid }).parse(raw);
  const { db } = await session(ctx, scope),
    auth = await authorizeJobActor(db, scope, actor, "read"),
    v = await versionRow(db, scope, versionId);
  if (
    v.retirement_state !== "live" ||
    v.name !== requested ||
    v.billing_epoch_id !== auth.billingEpochId
  )
    return fail("job_not_found");
  return {
    name: v.name,
    versionId,
    sourceRevision: v.source_revision,
    maxRuntimeSeconds: v.max_runtime_seconds,
    region: v.region,
    state: v.state,
    chargedMicros: v.build_charge_micros === null ? null : String(v.build_charge_micros),
  };
}
export async function claimBuild(ctx: CatalogContext, raw: unknown) {
  const { scope, versionId } = versionRequest.parse(raw),
    { db, now } = await session(ctx, scope),
    v = await versionRow(db, scope, versionId);
  if (v.retirement_state !== "live") throw new Error("job_version_unavailable");
  if (v.state === "queued") {
    const publisher = await authorizeJobActor(
      db,
      scope,
      actorSchema.parse(JSON.parse(v.publisher)),
      "publish",
    );
    await batch(db, [
      ...publisher.guards,
      guard(
        db,
        "row_version_conflict",
        "NOT EXISTS(SELECT 1 FROM container_job_versions WHERE version_id=? AND retirement_state='live')",
        [versionId],
      ),
      epochGuard(db, scope, v.billing_epoch_id),
      sourceGuard(db, scope, v.source_revision, v.source_connection_id),
      db
        .prepare(
          "UPDATE container_job_versions SET state='building',started_at=?2 WHERE version_id=?1 AND state='queued'",
        )
        .bind(versionId, now),
    ]);
  }
  const current = await versionRow(db, scope, versionId);
  return {
    scope,
    versionId,
    state: current.state,
    region: v.region,
    name: v.name,
    sourceRevision: v.source_revision,
    contextPath: v.context_path,
    dockerfile: v.dockerfile,
    entrypoint: JSON.parse(v.entrypoint) as string[],
    maxRuntimeSeconds: v.max_runtime_seconds,
    maxBuildSeconds: CONTAINER_BUILD_MAX_MS / 1000,
  };
}
export async function verifyBuildSource(
  db: D1Database,
  scope: Scope,
  revision: string,
  connectionId: string,
) {
  const grant = await source(db, scope, revision);
  if (grant.source_connection_id !== connectionId) fail("job_source_unavailable");
}
export async function readBuildSource(ctx: CatalogContext, raw: unknown) {
  const { scope, versionId } = versionRequest.parse(raw),
    { db } = await session(ctx, scope),
    v = await versionRow(db, scope, versionId);
  if (v.state !== "building" || v.retirement_state !== "live")
    return fail("job_source_unavailable");
  await authorizeJobActor(db, scope, actorSchema.parse(JSON.parse(v.publisher)), "publish");
  const r = await source(db, scope, v.source_revision);
  const repo =
      r.provider === "managed" ? r.external_repository_id : Number(r.external_repository_id),
    installation = r.github_installation_id === null ? null : Number(r.github_installation_id);
  if (
    r.source_connection_id !== v.source_connection_id ||
    (typeof repo === "number" && !Number.isSafeInteger(repo)) ||
    (installation !== null && !Number.isSafeInteger(installation))
  )
    return fail("job_source_unavailable");
  return {
    ...scope,
    billingEpochId: v.billing_epoch_id,
    region: v.region,
    provider: r.provider,
    sourceConnectionId: r.source_connection_id,
    commitSha: v.source_revision,
    repository: {
      owner: r.repository_owner,
      name: r.repository_name,
      externalRepositoryId: r.external_repository_id,
    },
    grant: {
      status: "approved" as const,
      grantId: r.grant_id,
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      billingEpochId: v.billing_epoch_id,
      sourceConnectionId: r.source_connection_id,
      installationId: installation,
      repositoryId: repo,
      owner: r.repository_owner,
      repository: r.repository_name,
      permission: "contents:read" as const,
      grantedAt: publicTimestamp(r.granted_at),
      revokedAt: null,
    },
  };
}
export async function finishBuild(ctx: CatalogContext, raw: unknown) {
  const i = versionRequest
    .extend({
      outcome: z.enum(["succeeded", "failed", "infrastructure_failed"]),
      elapsedMs: z.number().int().nonnegative().safe().nullable(),
      imageDigest: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/u)
        .nullable()
        .optional(),
      imageName: z.string().min(1).max(255).nullable().optional(),
    })
    .parse(raw);
  const { db, now } = await session(ctx, i.scope),
    v = await versionRow(db, i.scope, i.versionId);
  if (v.state === "ready" || v.state === "failed")
    return {
      versionId: i.versionId,
      state: v.state,
      chargedMicros: String(v.build_charge_micros ?? 0),
    };
  if (
    i.outcome === "succeeded" &&
    (v.state !== "building" ||
      !i.imageDigest ||
      !i.imageName ||
      i.elapsedMs === null ||
      i.elapsedMs > CONTAINER_BUILD_MAX_MS)
  )
    return fail("job_invalid_build_receipt");
  const r = await db
    .prepare(
      "SELECT rate_card_id card,units_per_charge unitsPerCharge,credit_micros creditMicros,reserved_micros reserved FROM container_job_build_rates WHERE version_id=?",
    )
    .bind(i.versionId)
    .first<{ card: string; unitsPerCharge: string; creditMicros: string; reserved: number }>();
  if (!r) return fail("job_price_unavailable");
  const ms =
    i.outcome === "infrastructure_failed" || i.elapsedMs === null || v.state === "queued"
      ? null
      : Math.min(i.elapsedMs, CONTAINER_BUILD_MAX_MS);
  const charged = ms === null ? 0 : Math.min(r.reserved, containerJobCharge(ms, r));
  const billing = {
    organizationId: i.scope.organizationId,
    reservationId: i.versionId,
    now,
    detail: {
      environmentId: i.scope.environmentId,
      meter: CONTAINER_BUILD_METER,
      unit: CONTAINER_JOB_UNIT,
      quantity: ms === null ? null : String(ms),
      rateCardId: r.card,
      outcome: i.outcome,
    },
  };
  const state = i.outcome === "succeeded" ? "ready" : "failed";
  const publisher =
    state === "ready"
      ? await authorizeJobActor(db, i.scope, actorSchema.parse(JSON.parse(v.publisher)), "publish")
      : null;
  try {
    await batch(db, [
      guard(
        db,
        "claim_lost",
        "NOT EXISTS(SELECT 1 FROM container_job_versions WHERE version_id=? AND state=?)",
        [i.versionId, v.state],
      ),
      ...(publisher
        ? [
            ...publisher.guards,
            guard(
              db,
              "row_version_conflict",
              "NOT EXISTS(SELECT 1 FROM container_job_versions WHERE version_id=? AND retirement_state='live')",
              [i.versionId],
            ),
            epochGuard(db, i.scope, v.billing_epoch_id),
            sourceGuard(db, i.scope, v.source_revision, v.source_connection_id),
          ]
        : []),
      ...(ms === null
        ? releaseReservation(db, billing)
        : settleReservation(db, { ...billing, chargedMicros: charged })
      ).statements,
      db
        .prepare(
          "UPDATE container_job_versions SET state=?,image_digest=?,image_name=?,build_charge_micros=?,finished_at=? WHERE version_id=?",
        )
        .bind(
          state,
          state === "ready" ? i.imageDigest : null,
          state === "ready" ? i.imageName : null,
          charged,
          now,
          i.versionId,
        ),
      db.prepare("DELETE FROM container_job_outbox WHERE resource_id=?").bind(i.versionId),
    ]);
  } catch (e) {
    const caught = classifyFailure(e);
    if (caught.kind === "guard" && caught.code === "claim_lost") {
      const after = await versionRow(db, i.scope, i.versionId);
      if (after.state === "ready" || after.state === "failed")
        return {
          versionId: i.versionId,
          state: after.state,
          chargedMicros: String(after.build_charge_micros ?? 0),
        };
    }
    throw e;
  }
  return { versionId: i.versionId, state, chargedMicros: String(charged) };
}
