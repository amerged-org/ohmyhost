import { z } from "zod";
import type { CatalogContext } from "../common.js";
import { ulid } from "../common.js";
import { guard } from "../../guards.js";
import type { D1Database } from "../../d1-types.js";
import { scopeSchema, scopeVars, scoped, session, fail, type Scope } from "./common.js";
import { actorSchema, authorizeJobActor } from "./authority.js";
import { finishBuild, verifyBuildSource } from "./versions.js";

const command = z.strictObject({ scope: scopeSchema, versionId: ulid });
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
const staleOwner = `NOT EXISTS(SELECT 1 FROM projects p JOIN organizations org ON org.organization_id=p.organization_id
 WHERE p.project_id=v.project_id AND p.organization_id=v.organization_id AND p.lifecycle_state='active' AND p.owner_state='active'
 AND p.active_billing_epoch_id=v.billing_epoch_id AND org.state='active')`;
const superseded = `EXISTS(SELECT 1 FROM container_job_versions newer WHERE newer.organization_id=v.organization_id AND newer.project_id=v.project_id
 AND newer.environment_id=v.environment_id AND newer.name=v.name AND newer.billing_epoch_id=v.billing_epoch_id AND newer.state='ready'
 AND (newer.created_at,newer.version_id)>(v.created_at,v.version_id))`;
const noActiveRuns = `NOT EXISTS(SELECT 1 FROM container_job_quotes q JOIN container_job_runs r ON r.quote_id=q.quote_id
 WHERE q.version_id=v.version_id AND r.state IN ('queued','starting','running','cancelling'))`;
const noQuotes = `NOT EXISTS(SELECT 1 FROM container_job_quotes q WHERE q.version_id=v.version_id AND q.expires_at>${clock}
 AND NOT EXISTS(SELECT 1 FROM container_job_runs r WHERE r.quote_id=q.quote_id))`;
const eligible = `v.retirement_state<>'retired' AND ${noActiveRuns} AND
 (v.retirement_state='retiring' OR ${staleOwner} OR v.state='failed' OR (v.state='ready' AND ${superseded} AND ${noQuotes}))`;
const holdings =
  "v.organization_id=?1 AND v.project_id=?2 AND v.environment_id=?3 AND v.version_id=?4";
export function quoteVersionGuard(db: D1Database, s: Scope, versionId: string) {
  return guard(
    db,
    "row_version_conflict",
    `NOT EXISTS(SELECT 1 FROM container_job_versions v WHERE ${holdings}
 AND v.state='ready' AND v.retirement_state='live' AND NOT ${superseded})`,
    [...scopeVars(s), versionId],
  );
}
export function startVersionGuard(db: D1Database, s: Scope, versionId: string) {
  return guard(
    db,
    "row_version_conflict",
    `NOT EXISTS(SELECT 1 FROM container_job_versions v WHERE ${holdings} AND v.state='ready' AND v.retirement_state='live')`,
    [...scopeVars(s), versionId],
  );
}
export function buildCapacityGuard(db: D1Database, s: Scope, name: string) {
  return guard(
    db,
    "ai_open_calls_exceeded",
    `(SELECT COUNT(*) FROM container_job_versions WHERE organization_id=?1 AND project_id=?2 AND state IN ('queued','building'))>=1
 OR (SELECT COUNT(*) FROM container_job_versions WHERE ${scoped} AND retirement_state<>'retired')>=10
 OR ((SELECT COUNT(DISTINCT name) FROM container_job_versions WHERE ${scoped} AND retirement_state<>'retired' AND state<>'failed')>=9
 AND NOT EXISTS(SELECT 1 FROM container_job_versions WHERE ${scoped} AND name=?4 AND retirement_state<>'retired'))`,
    [...scopeVars(s), name],
  );
}
export function quoteCapacityGuard(db: D1Database, s: Scope) {
  return guard(
    db,
    "ai_open_calls_exceeded",
    `(SELECT COUNT(*) FROM container_job_quotes q WHERE ${scoped} AND q.expires_at>${clock}
 AND NOT EXISTS(SELECT 1 FROM container_job_runs r WHERE r.quote_id=q.quote_id))>=64`,
    scopeVars(s),
  );
}
type Target = { scope: Scope; versionId: string; region: "us" | "eu" };
type Row = {
  organizationId: string;
  projectId: string;
  environmentId: string;
  versionId: string;
  region: "us" | "eu";
};
const selectTarget =
  "v.organization_id organizationId,v.project_id projectId,v.environment_id environmentId,v.version_id versionId,v.region";
function target(r: Row): Target {
  return {
    scope: {
      organizationId: r.organizationId,
      projectId: r.projectId,
      environmentId: r.environmentId,
    },
    versionId: r.versionId,
    region: r.region,
  };
}
export async function pendingVersions(ctx: CatalogContext, raw: unknown) {
  const { region } = z.strictObject({ region: z.enum(["eu", "us"]) }).parse(raw),
    db = ctx.directory;
  await db
    .prepare(
      `DELETE FROM container_job_quotes WHERE quote_id IN(SELECT q.quote_id FROM container_job_quotes q JOIN container_job_versions v ON v.version_id=q.version_id
 WHERE v.region=? AND q.expires_at<=${clock} AND NOT EXISTS(SELECT 1 FROM container_job_runs r WHERE r.quote_id=q.quote_id) ORDER BY q.expires_at LIMIT 128)`,
    )
    .bind(region)
    .run();
  // Revisit the publisher's permission during long builds, even when their workflow is already running.
  const builds = await db
    .prepare(
      `SELECT ${selectTarget},v.publisher,v.source_revision,v.source_connection_id FROM container_job_versions v WHERE v.region=? AND v.retirement_state='live'
 AND v.state IN('queued','building') ORDER BY v.retirement_checked_at,v.version_id LIMIT 8`,
    )
    .bind(region)
    .all<Row & { publisher: string; source_revision: string; source_connection_id: string }>();
  for (const row of builds.results) {
    const { scope, versionId } = target(row);
    try {
      await authorizeJobActor(db, scope, actorSchema.parse(JSON.parse(row.publisher)), "publish");
      await verifyBuildSource(db, scope, row.source_revision, row.source_connection_id);
      await db
        .prepare(
          `UPDATE container_job_versions SET retirement_checked_at=${clock} WHERE version_id=?`,
        )
        .bind(versionId)
        .run();
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["job_source_unavailable", "job_scope_denied"].includes(error.message)
      )
        throw error;
      await db
        .prepare(
          `UPDATE container_job_versions SET retirement_state='retiring',retirement_checked_at=${clock}
   WHERE version_id=? AND retirement_state='live' AND state IN('queued','building')`,
        )
        .bind(versionId)
        .run();
    }
  }
  const candidates = await db
    .prepare(
      `SELECT ${selectTarget} FROM container_job_versions v WHERE v.region=? AND ${eligible}
 ORDER BY v.retirement_checked_at,v.version_id LIMIT 8`,
    )
    .bind(region)
    .all<Row>();
  return candidates.results.map(target);
}
type Receipt = {
  state: "retiring";
  region: "eu" | "us";
  imageDigest: string | null;
  namespaceId: string | null;
  applicationId: string | null;
};
export async function claimVersion(ctx: CatalogContext, raw: unknown) {
  const { scope, versionId } = command.parse(raw),
    { db } = await session(ctx, scope);
  return db
    .prepare(
      `UPDATE container_job_versions AS v SET retirement_state='retiring',retirement_checked_at=${clock}
 WHERE ${holdings} AND ${eligible} RETURNING retirement_state state,region,coalesce(retirement_digest,image_digest) imageDigest,
 retirement_namespace_id namespaceId,retirement_application_id applicationId`,
    )
    .bind(...scopeVars(scope), versionId)
    .first<Receipt>();
}
export async function recordIdentity(ctx: CatalogContext, raw: unknown) {
  const q = command
    .extend({
      imageDigest: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/u)
        .nullable(),
      namespaceId: z
        .string()
        .regex(/^[a-f0-9]{32}$/u)
        .nullable(),
      applicationId: z.uuid().nullable(),
    })
    .parse(raw);
  const { db } = await session(ctx, q.scope);
  const result = await db
    .prepare(
      `UPDATE container_job_versions SET retirement_identified_at=coalesce(retirement_identified_at,${clock}),retirement_digest=coalesce(retirement_digest,?5),retirement_namespace_id=coalesce(retirement_namespace_id,?6),
 retirement_application_id=coalesce(retirement_application_id,?7) WHERE ${scoped} AND version_id=?4 AND retirement_state='retiring'
 AND (image_digest IS NULL OR image_digest=?5) AND (retirement_digest IS NULL OR retirement_digest IS ?5)
 AND (retirement_namespace_id IS NULL OR retirement_namespace_id IS ?6) AND (retirement_application_id IS NULL OR retirement_application_id IS ?7)`,
    )
    .bind(...scopeVars(q.scope), q.versionId, q.imageDigest, q.namespaceId, q.applicationId)
    .run();
  if (result.meta.changes !== 1) fail("job_retirement_mismatch");
}
export async function settleFencedBuild(ctx: CatalogContext, raw: unknown) {
  const q = command.parse(raw),
    { db } = await session(ctx, q.scope);
  const row = await db
    .prepare(
      `SELECT state,retirement_state FROM container_job_versions WHERE ${scoped} AND version_id=?4`,
    )
    .bind(...scopeVars(q.scope), q.versionId)
    .first<{ state: string; retirement_state: string }>();
  if (row?.retirement_state === "retired") return;
  if (row?.retirement_state !== "retiring") return fail("job_retirement_mismatch");
  if (row.state === "queued" || row.state === "building")
    await finishBuild(ctx, { ...q, outcome: "infrastructure_failed", elapsedMs: null });
}
export async function completeVersion(ctx: CatalogContext, raw: unknown) {
  const q = command.parse(raw),
    { db } = await session(ctx, q.scope);
  const done = await db
    .prepare(
      `UPDATE container_job_versions AS v SET retirement_state='retired',retirement_checked_at=${clock} WHERE ${holdings}
 AND retirement_state IN('retiring','retired') AND retirement_identified_at IS NOT NULL AND state IN('ready','failed') AND ${noActiveRuns}`,
    )
    .bind(...scopeVars(q.scope), q.versionId)
    .run();
  if (done.meta.changes !== 1) fail("job_retirement_mismatch");
}
