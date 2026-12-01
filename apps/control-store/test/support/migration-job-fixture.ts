import type { D1Database } from "../../src/d1-types.js";
import { STORED_NOW, ulidOf } from "./platform-fixtures.js";
let sequence = 0;

/**
 * An unfinished database migration job of the project, as its acceptance leaves it, in the project's Dev environment on
 * its current data environment. The returned function ends the job.
 */
export async function openMigrationJob(
  db: D1Database,
  project: { organizationId: string; projectId: string; billingEpochId: string },
  dataEnvironmentId?: string,
): Promise<() => Promise<void>> {
  const operationId = ulidOf("migration-job", ++sequence);
  const scope = await db
      .prepare(
        `SELECT e.environment_id,(SELECT a.data_environment_id FROM environment_data_assignments a WHERE a.organization_id=e.organization_id
 AND a.project_id=e.project_id AND a.environment_id=e.environment_id ORDER BY a.assignment_version DESC LIMIT 1) data_environment_id
 FROM environments e WHERE e.organization_id=?1 AND e.project_id=?2 AND e.name='dev'`,
      )
      .bind(project.organizationId, project.projectId)
      .first<{ environment_id: string; data_environment_id: string | null }>(),
    dataEnvironment = dataEnvironmentId ?? scope?.data_environment_id;
  if (!scope || !dataEnvironment)
    throw new Error("Project has no Dev environment on a data environment");
  await db.batch([
    db
      .prepare(
        "INSERT INTO operations(organization_id,operation_id,project_id,state,billing_epoch_id,created_at,updated_at) VALUES(?1,?2,?3,'queued',?4,?5,?5)",
      )
      .bind(
        project.organizationId,
        operationId,
        project.projectId,
        project.billingEpochId,
        STORED_NOW,
      ),
    db
      .prepare(
        "INSERT INTO pgcf_database_migrations(operation_id,organization_id,project_id,environment_id,data_environment_id,billing_epoch_id,commit_sha,files_sha256,accepted_lifecycle_version,requested_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,1,?9)",
      )
      .bind(
        operationId,
        project.organizationId,
        project.projectId,
        scope.environment_id,
        dataEnvironment,
        project.billingEpochId,
        "a".repeat(40),
        "b".repeat(64),
        STORED_NOW,
      ),
  ]);
  return async () => {
    await db.batch([
      db
        .prepare(
          "UPDATE operations SET state='succeeded' WHERE organization_id=?1 AND operation_id=?2",
        )
        .bind(project.organizationId, operationId),
      db
        .prepare("UPDATE pgcf_database_migrations SET completed_at=?2 WHERE operation_id=?1")
        .bind(operationId, STORED_NOW),
    ]);
  };
}
