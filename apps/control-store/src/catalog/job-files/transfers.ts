import { z } from "zod";
import {
  addMilliseconds,
  newUlid,
  routeOrganization,
  sha256Hex,
  ulid,
  type CatalogContext,
} from "../common.js";
import type { D1Database, D1PreparedStatement } from "../../d1-types.js";
import { classifyFailure, guard } from "../../guards.js";
import { actorSchema, authorizeJobActor } from "../container-jobs/authority.js";
import { scopeSchema, scoped, scopeVars, session, type Scope } from "../container-jobs/common.js";
import { scopeGuard } from "../storage-gateway/common.js";
import { currentDataEnvironment } from "../database/authority.js";

const maxFileBytes = 64 * 1024 * 1024;
export const mediaType = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/u);
export const sizeBytes = z.number().int().min(0).max(maxFileBytes);
export const etag = z.string().regex(/^[\da-f]{32}(?:-[1-9]\d{0,6})?$/iu);
const recipient = z.strictObject({ scope: scopeSchema, actor: actorSchema, tokenHash: sha256Hex });
const upload = recipient.extend({ kind: z.enum(["input", "parameters"]), sizeBytes, mediaType });
const download = recipient.extend({ runId: ulid, fileId: ulid });
const bearer = z.strictObject({
  organizationId: ulid,
  tokenHash: sha256Hex,
  method: z.enum(["PUT", "GET"]),
});
const confirmedUpload = bearer.extend({ method: z.literal("PUT"), fileId: ulid, sizeBytes, etag });
export const clockSql = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
export const currentData = currentDataEnvironment("?1", "?2", "?3");
const downloadable = `SELECT 1 FROM container_job_runs r,json_each(r.output_refs) ref
 WHERE r.organization_id=f.organization_id AND r.project_id=f.project_id AND r.environment_id=f.environment_id
 AND r.run_id=f.run_id AND r.generation=f.generation AND r.state='succeeded' AND ref.value=f.file_id`;
export interface JobFileRecord {
  fileId: string;
  sizeBytes: number;
  mediaType: string;
  region: "us" | "eu";
  etag: string | null;
  state: "reserved" | "ready";
  dataEnvironmentId: string;
  scope: Scope;
}
async function transferBatch(db: D1Database, statements: D1PreparedStatement[]) {
  try {
    return await db.batch(statements);
  } catch (error) {
    const caught = classifyFailure(error);
    if (caught.kind === "guard") {
      if (caught.code === "scope_inactive") throw new Error("paid_plan_required");
      if (caught.code === "precondition_changed") throw new Error("job_rate_limited");
      if (caught.code === "consent_changed" || caught.code === "owner_changed")
        throw new Error("job_scope_denied");
    }
    throw error;
  }
}

export async function requestUpload(ctx: CatalogContext, raw: unknown) {
  const q = upload.parse(raw);
  if (q.kind === "parameters" && (q.sizeBytes > 65536 || q.mediaType !== "application/json"))
    throw new Error("job_invalid_inputs");
  const { db, now } = await session(ctx, q.scope);
  const authority = await authorizeJobActor(db, q.scope, q.actor, "run");
  const fileId = newUlid();
  const expiresAt = addMilliseconds(now, 300000);
  const values = scopeVars(q.scope);
  await transferBatch(db, [
    ...authority.guards,
    scopeGuard(db, { ...q.scope, dataEnvironmentId: authority.dataEnvironmentId }),
    guard(
      db,
      "scope_inactive",
      `NOT EXISTS(SELECT 1 FROM credit_account WHERE organization_id=?1 AND paid_until>${clockSql})`,
      [q.scope.organizationId],
    ),
    guard(
      db,
      "precondition_changed",
      `(SELECT count(*)>=256 OR coalesce(sum(size_bytes),0)+?4>268435456
      FROM container_job_files WHERE ${scoped} AND kind IN ('input','parameters') AND expires_at>${clockSql})`,
      [...values, q.sizeBytes],
    ),
    db
      .prepare(
        "INSERT INTO container_job_files(organization_id,project_id,environment_id,file_id,data_environment_id,kind,state,size_bytes,media_type,region,expires_at) VALUES(?,?,?,?,?,?,'reserved',?,?,?,?)",
      )
      .bind(
        ...values,
        fileId,
        authority.dataEnvironmentId,
        q.kind,
        q.sizeBytes,
        q.mediaType,
        authority.region,
        addMilliseconds(now, 86400000),
      ),
    db
      .prepare(
        "INSERT INTO container_job_transfer_grants(token_hash,file_id,method,actor,expires_at) VALUES(?,?,'PUT',?,?)",
      )
      .bind(q.tokenHash, fileId, JSON.stringify(q.actor), expiresAt),
  ]);
  return { fileId, expiresAt };
}
export async function requestDownload(ctx: CatalogContext, raw: unknown) {
  const q = download.parse(raw);
  const { db, now } = await session(ctx, q.scope);
  const authority = await authorizeJobActor(db, q.scope, q.actor, "read");
  const expiresAt = addMilliseconds(now, 300000);
  const result = await transferBatch(db, [
    ...authority.guards,
    db
      .prepare(
        `INSERT INTO container_job_transfer_grants(token_hash,file_id,method,actor,expires_at)
      SELECT ?6,f.file_id,'GET',?7,?8 FROM container_job_files f
      WHERE f.organization_id=?1 AND f.project_id=?2 AND f.environment_id=?3 AND f.data_environment_id=${currentData}
      AND f.file_id=?4 AND f.run_id=?5 AND f.expires_at>${clockSql} AND f.state='ready' AND EXISTS(${downloadable})`,
      )
      .bind(
        ...scopeVars(q.scope),
        q.fileId,
        q.runId,
        q.tokenHash,
        JSON.stringify(q.actor),
        expiresAt,
      ),
  ]);
  if (result.at(-1)?.meta.changes !== 1) throw new Error("job_not_found");
  return { fileId: q.fileId, expiresAt };
}
async function grant(ctx: CatalogContext, q: z.infer<typeof bearer>) {
  const { db } = await routeOrganization(ctx, q.organizationId);
  const row = await db
    .prepare(
      `SELECT f.file_id fileId,f.project_id projectId,f.environment_id environmentId,
    f.data_environment_id dataEnvironmentId,f.size_bytes sizeBytes,f.state,f.region,f.media_type mediaType,f.etag,g.actor
    FROM container_job_files f JOIN container_job_transfer_grants g USING(file_id)
    WHERE f.organization_id=?1 AND g.token_hash=?2 AND g.method=?3 AND g.expires_at>${clockSql}
    AND f.expires_at>${clockSql} AND (g.method='PUT' OR (f.state='ready' AND EXISTS(${downloadable})))`,
    )
    .bind(q.organizationId, q.tokenHash, q.method)
    .first<
      Omit<JobFileRecord, "scope"> & { projectId: string; environmentId: string; actor: string }
    >();
  if (!row) throw new Error("job_not_found");
  const { actor, projectId, environmentId, ...file } = row;
  const scope = { organizationId: q.organizationId, projectId, environmentId };
  const authority = await authorizeJobActor(
    db,
    scope,
    actorSchema.parse(JSON.parse(actor)),
    q.method === "GET" ? "read" : "run",
  );
  if (authority.dataEnvironmentId !== file.dataEnvironmentId) throw new Error("job_not_found");
  return { db, file: { ...file, scope }, guards: authority.guards };
}
export async function redeemGrant(ctx: CatalogContext, raw: unknown) {
  return (await grant(ctx, bearer.parse(raw))).file;
}
export async function completeUpload(ctx: CatalogContext, raw: unknown) {
  const q = confirmedUpload.parse(raw);
  const { db, file, guards } = await grant(ctx, q);
  if (file.fileId !== q.fileId || file.sizeBytes !== q.sizeBytes)
    throw new Error("job_invalid_inputs");
  const results = await db.batch([
    ...guards,
    scopeGuard(db, { ...file.scope, dataEnvironmentId: file.dataEnvironmentId }),
    db
      .prepare(
        `UPDATE container_job_files SET state='ready',etag=?1 WHERE file_id=?2 AND size_bytes=?3 AND (etag IS NULL OR etag=?1)
    AND EXISTS(SELECT 1 FROM container_job_transfer_grants WHERE token_hash=?4 AND file_id=?2 AND method='PUT' AND expires_at>${clockSql})`,
      )
      .bind(q.etag, q.fileId, q.sizeBytes, q.tokenHash),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw new Error("job_file_changed");
  return { fileId: file.fileId };
}
