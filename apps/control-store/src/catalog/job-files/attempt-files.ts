import { z } from "zod";
import {
  addMilliseconds,
  newUlid,
  routeOrganization,
  ulid,
  type CatalogContext,
} from "../common.js";
import {
  attemptRequest,
  epochGuard,
  ownerScope,
  scopeVars,
  session,
} from "../container-jobs/common.js";
import { actorSchema, authorizeJobActor } from "../container-jobs/authority.js";
import { scopeGuard } from "../storage-gateway/common.js";
import { guard } from "../../guards.js";
import { clockSql, currentData, etag, mediaType, sizeBytes } from "./transfers.js";

const output = attemptRequest.extend({
  ordinal: z.number().int().min(0).max(15),
  mediaType,
  sizeBytes,
});
const liveRun = `SELECT 1 FROM container_job_runs r JOIN container_job_quotes q USING(organization_id,project_id,environment_id,quote_id)
 JOIN container_job_versions v USING(organization_id,project_id,environment_id,version_id)
 JOIN projects p ON p.organization_id=v.organization_id AND p.project_id=v.project_id AND p.active_billing_epoch_id=v.billing_epoch_id
 WHERE r.organization_id=?1 AND r.project_id=?2 AND r.environment_id=?3 AND r.run_id=?4 AND r.generation=?5
 AND r.state IN('starting','running') AND p.lifecycle_state='active' AND p.owner_state='active'`;
async function attemptAuthority(
  db: Awaited<ReturnType<typeof session>>["db"],
  q: z.infer<typeof attemptRequest>,
) {
  const actor = await db
    .prepare(
      "SELECT actor FROM container_job_runs WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3 AND run_id=?4 AND generation=?5 AND state IN ('starting','running')",
    )
    .bind(...scopeVars(q.scope), q.runId, q.generation)
    .first<{ actor: string }>();
  if (!actor) throw new Error("job_not_found");
  return authorizeJobActor(db, q.scope, actorSchema.parse(JSON.parse(actor.actor)), "run");
}
export async function reserveOutput(ctx: CatalogContext, raw: unknown) {
  const q = output.parse(raw);
  const { db, now } = await session(ctx, q.scope);
  const owner = await ownerScope(db, q.scope);
  const authority = await attemptAuthority(db, q);
  const ids = [...scopeVars(q.scope), q.runId, q.generation];
  const query = db
    .prepare(
      `SELECT file_id fileId,size_bytes sizeBytes,media_type mediaType,region,etag,state,data_environment_id dataEnvironmentId FROM container_job_files
    WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3 AND run_id=?4 AND generation=?5 AND ordinal=?6 AND data_environment_id=${currentData}`,
    )
    .bind(...ids, q.ordinal);
  const result = await db.batch([
    ...authority.guards,
    epochGuard(db, q.scope, owner.billing_epoch_id),
    guard(db, "scope_inactive", `NOT EXISTS(${liveRun})`, ids),
    db
      .prepare(
        `INSERT INTO container_job_files(organization_id,project_id,environment_id,run_id,generation,ordinal,file_id,data_environment_id,region,kind,state,media_type,size_bytes,expires_at)
      VALUES(?1,?2,?3,?4,?5,?6,?7,${currentData},?8,'output','reserved',?9,?10,?11)
      ON CONFLICT(run_id,generation,ordinal) DO NOTHING`,
      )
      .bind(
        ...ids,
        q.ordinal,
        newUlid(),
        owner.region,
        q.mediaType,
        q.sizeBytes,
        addMilliseconds(now, 86400000),
      ),
    guard(
      db,
      "precondition_changed",
      "(SELECT sum(size_bytes) FROM container_job_files WHERE run_id=?1 AND generation=?2)>67108864",
      [q.runId, q.generation],
    ),
    query,
  ]);
  const file = result.at(-1)?.results[0];
  if (!file || file["mediaType"] !== q.mediaType || file["sizeBytes"] !== q.sizeBytes)
    throw new Error("job_file_changed");
  return { ...file, scope: q.scope };
}
export async function completeOutput(ctx: CatalogContext, raw: unknown) {
  const q = output.extend({ fileId: ulid, etag }).parse(raw);
  const { db } = await routeOrganization(ctx, q.scope.organizationId);
  const ids = [...scopeVars(q.scope), q.runId, q.generation];
  const authority = await attemptAuthority(db, q);
  const results = await db.batch([
    ...authority.guards,
    guard(db, "scope_inactive", `NOT EXISTS(${liveRun})`, ids),
    db
      .prepare(
        `UPDATE container_job_files SET state='ready',etag=?7 WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3
     AND run_id=?4 AND generation=?5 AND ordinal=?6 AND file_id=?8 AND media_type=?9 AND size_bytes=?10
     AND data_environment_id=${currentData} AND (etag IS NULL OR etag=?7) AND expires_at>${clockSql}`,
      )
      .bind(...ids, q.ordinal, q.etag, q.fileId, q.mediaType, q.sizeBytes),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw new Error("job_file_changed");
  return { fileRef: q.fileId };
}
/** Resolve only a ref frozen in this live attempt's original quote. */
export async function resolveAttemptFile(ctx: CatalogContext, raw: unknown) {
  const q = attemptRequest
    .extend({ fileRef: ulid, kind: z.enum(["input", "parameters"]) })
    .parse(raw);
  const { db } = await routeOrganization(ctx, q.scope.organizationId);
  const ids = [...scopeVars(q.scope), q.runId, q.generation];
  const pin = await db
    .prepare(
      `SELECT j.value pin FROM container_job_runs r JOIN container_job_quotes q USING(organization_id,project_id,environment_id,quote_id),
    json_each(q.file_pins) j WHERE r.organization_id=?1 AND r.project_id=?2 AND r.environment_id=?3 AND r.run_id=?4 AND r.generation=?5
    AND r.state IN('starting','running') AND json_extract(j.value,'$.ref')=?6 AND
    ((?7='parameters' AND q.parameters_ref=?6) OR (?7='input' AND EXISTS(SELECT 1 FROM json_each(q.input_refs) WHERE value=?6))) LIMIT 1`,
    )
    .bind(...ids, q.fileRef, q.kind)
    .first<{ pin: string }>();
  if (!pin) throw new Error("job_not_found");
  const data = z
    .object({
      kind: z.enum(["project", "temporary"]),
      etag,
      bytes: sizeBytes,
      dataEnvironmentId: ulid,
    })
    .parse(JSON.parse(pin.pin));
  const selector =
    data.kind === "project"
      ? db
          .prepare(
            `SELECT 'project' kind,o.environment_id bucketEnvironmentId,o.physical_object_key physicalKey,b.jurisdiction region,o.content_type mediaType,o.etag,o.size sizeBytes
       FROM project_r2_objects o JOIN project_r2_bucket_receipts b USING(organization_id,project_id,environment_id) WHERE o.organization_id=?1 AND o.project_id=?2 AND o.data_environment_id=?3 AND o.transfer_id=?4
       AND NOT EXISTS(SELECT 1 FROM project_r2_delete_receipts d WHERE d.organization_id=o.organization_id AND d.project_id=o.project_id AND d.environment_id=o.environment_id AND d.physical_object_key=o.physical_object_key)
       AND NOT EXISTS(SELECT 1 FROM project_r2_erasure_barriers b WHERE b.transfer_id=o.transfer_id)
       AND NOT EXISTS(SELECT 1 FROM project_r2_delete_requests d WHERE d.organization_id=o.organization_id AND d.project_id=o.project_id AND d.data_environment_id=o.data_environment_id AND d.object_key=o.object_key)`,
          )
          .bind(q.scope.organizationId, q.scope.projectId, data.dataEnvironmentId, q.fileRef)
      : db
          .prepare(
            `SELECT 'temporary' kind,file_id fileId,region,media_type mediaType,etag,size_bytes sizeBytes FROM container_job_files
       WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3 AND data_environment_id=?4 AND file_id=?5 AND state='ready' AND expires_at>${clockSql}`,
          )
          .bind(...scopeVars(q.scope), data.dataEnvironmentId, q.fileRef);
  const authority = await attemptAuthority(db, q);
  const rows = await db.batch([
    ...authority.guards,
    scopeGuard(db, { ...q.scope, dataEnvironmentId: data.dataEnvironmentId }),
    guard(db, "scope_inactive", `NOT EXISTS(${liveRun})`, ids),
    selector,
  ]);
  const file = rows.at(-1)?.results[0];
  if (!file || file["etag"] !== data.etag || file["sizeBytes"] !== data.bytes)
    throw new Error("job_file_changed");
  return { ...file, scope: q.scope };
}
const expired = `(f.expires_at<=${clockSql} OR EXISTS(SELECT 1 FROM container_job_runs r WHERE r.run_id=f.run_id AND r.generation=f.generation
 AND r.state IN ('cancelled','failed','timed_out') AND r.finished_at<=strftime('%Y-%m-%dT%H:%M:%f','now','-1 hour')||'000Z')
 OR NOT EXISTS(SELECT 1 FROM projects p WHERE p.organization_id=f.organization_id AND p.project_id=f.project_id AND p.lifecycle_state='active' AND p.owner_state='active'))`;
export async function expiredFiles(ctx: CatalogContext, raw: unknown) {
  z.strictObject({}).parse(raw);
  const results = await ctx.directory
    .prepare(
      `SELECT f.organization_id organizationId,f.project_id projectId,f.environment_id environmentId,f.file_id fileId,f.region FROM container_job_files f WHERE ${expired} ORDER BY f.expires_at LIMIT 64`,
    )
    .all();
  return results.results;
}
export async function retireFile(ctx: CatalogContext, raw: unknown) {
  const q = z.strictObject({ organizationId: ulid, fileId: ulid }).parse(raw);
  const { db } = await routeOrganization(ctx, q.organizationId);
  await db.batch([
    db
      .prepare(
        `DELETE FROM container_job_files AS f WHERE f.organization_id=?1 AND f.file_id=?2 AND ${expired}`,
      )
      .bind(q.organizationId, q.fileId),
    db.prepare(
      `DELETE FROM container_job_transfer_grants WHERE token_hash IN (SELECT token_hash FROM container_job_transfer_grants WHERE expires_at<=${clockSql} LIMIT 256)`,
    ),
  ]);
}
