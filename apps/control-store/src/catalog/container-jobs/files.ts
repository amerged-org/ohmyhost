import type { D1Database, D1PreparedStatement } from "../../d1-types.js";
import { guard } from "../../guards.js";
import { currentDataEnvironment } from "../database/authority.js";
import { fail, scopeVars, type Scope } from "./common.js";

export interface FilePin {
  ref: string;
  kind: "project" | "temporary";
  etag: string;
  bytes: number;
  dataEnvironmentId: string;
}
const PIN = `SELECT o.transfer_id ref,'project' kind,o.etag,o.size bytes,o.data_environment_id dataEnvironmentId FROM project_r2_objects o
 WHERE o.organization_id=?1 AND o.project_id=?2 AND o.data_environment_id=${currentDataEnvironment("?1", "?2", "?3")}
 AND o.transfer_id=?4 AND ?5='input'
 AND NOT EXISTS(SELECT 1 FROM project_r2_erasure_barriers b WHERE b.transfer_id=o.transfer_id)
 AND NOT EXISTS(SELECT 1 FROM project_r2_delete_requests d WHERE d.organization_id=o.organization_id AND d.project_id=o.project_id
 AND d.environment_id=o.environment_id AND d.data_environment_id=o.data_environment_id AND d.physical_object_key=o.physical_object_key)
 UNION ALL SELECT f.file_id ref,'temporary' kind,f.etag,f.size_bytes bytes,f.data_environment_id dataEnvironmentId FROM container_job_files f
 WHERE f.organization_id=?1 AND f.project_id=?2 AND f.environment_id=?3 AND f.file_id=?4
 AND f.data_environment_id=${currentDataEnvironment("?1", "?2", "?3")} AND f.state='ready' AND f.expires_at>(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')
 AND (f.kind=?5 OR (?5='input' AND f.kind='output' AND EXISTS(
 SELECT 1 FROM container_job_runs r,json_each(r.output_refs) output
 WHERE r.run_id=f.run_id AND r.generation=f.generation AND r.organization_id=f.organization_id AND r.project_id=f.project_id AND r.environment_id=f.environment_id
 AND r.state='succeeded' AND output.value=f.file_id)))`;
export async function pinFiles(
  db: D1Database,
  scope: Scope,
  inputRefs: string[],
  parametersRef: string | null,
) {
  const refs = [
    ...inputRefs.map((ref) => ({ ref, role: "input" })),
    ...(parametersRef ? [{ ref: parametersRef, role: "parameters" }] : []),
  ];
  if (!refs.length) return [];
  const results = await db.batch(
    refs.map(({ ref, role }) => db.prepare(PIN).bind(...scopeVars(scope), ref, role)),
  );
  const pins = results.map((result) => {
    if (result.results.length !== 1) return fail("job_invalid_inputs");
    return result.results[0] as unknown as FilePin;
  });
  if (pins.reduce((sum, row) => sum + row.bytes, 0) > 64 * 1024 * 1024) fail("job_input_too_large");
  return pins;
}
export function pinGuards(
  db: D1Database,
  s: Scope,
  pins: FilePin[],
  inputCount: number,
): D1PreparedStatement[] {
  return pins.map((p, index) =>
    guard(
      db,
      "attribution_conflict",
      `NOT EXISTS(SELECT 1 FROM (${PIN}) WHERE kind=?6 AND etag=?7 AND bytes=?8 AND dataEnvironmentId=?9)`,
      [
        ...scopeVars(s),
        p.ref,
        index < inputCount ? "input" : "parameters",
        p.kind,
        p.etag,
        p.bytes,
        p.dataEnvironmentId,
      ],
    ),
  );
}
export function outputGuards(
  db: D1Database,
  s: Scope,
  runId: string,
  generation: number,
  refs: readonly string[],
) {
  return refs.map((ref, ordinal) =>
    guard(
      db,
      "attribution_conflict",
      `NOT EXISTS(SELECT 1 FROM container_job_files WHERE organization_id=?1 AND project_id=?2 AND environment_id=?3
  AND data_environment_id=${currentDataEnvironment("?1", "?2", "?3")} AND run_id=?4 AND generation=?5 AND ordinal=?6 AND file_id=?7
  AND kind='output' AND state='ready' AND etag IS NOT NULL AND size_bytes>=0 AND expires_at>(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z'))`,
      [...scopeVars(s), runId, generation, ordinal, ref],
    ),
  );
}
