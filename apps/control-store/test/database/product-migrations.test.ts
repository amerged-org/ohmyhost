import { afterAll, beforeAll, expect, it } from "vitest";
import {
  acceptProductMigration,
  claimProductMigration,
  completeProductMigration,
} from "../../src/catalog/database/product-migrations.js";
import { readProductDiagnosticTarget } from "../../src/catalog/database/product-access.js";
import { createTestControl, type TestControl } from "../support/control-d1.js";
import { makePaid } from "../support/credit-fixtures.js";
import { openMigrationJob } from "../support/migration-job-fixture.js";
import { STORED_NOW, ulidOf } from "../support/platform-fixtures.js";
import { seedProductRuntimeFixture } from "../support/product-runtime-fixture.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
}, 120_000);
afterAll(async () => {
  await control?.dispose();
});

it("accepts a migration only while no other change of the project is open, and counts every database another job is about to create against the limit", async () => {
  const f = await seedProductRuntimeFixture(control);
  await makePaid(control.core, f.organizationId);
  const accept = (
    project: { projectId: string; devEnvironmentId: string; billingEpochId: string },
    label: string,
  ) => ({
    organizationId: f.organizationId,
    projectId: project.projectId,
    environmentId: project.devEnvironmentId,
    billingEpochId: project.billingEpochId,
    operationId: ulidOf(`op-${label}`, f.n),
    operationEventId: ulidOf(`event-${label}`, f.n),
    auditEventId: ulidOf(`audit-${label}`, f.n),
    outboxEventId: ulidOf(`outbox-${label}`, f.n),
    principalId: "user:fixture",
    requestId: label,
    idempotencyKey: label,
    canonicalRequestDigest: "cc".repeat(32),
    httpMethod: "POST" as const,
    routeTemplate: "/v1/projects/{project_id}/database/migrations" as const,
    occurredAt: STORED_NOW,
    eventType: "ProjectDatabaseMigrationRequestedV1" as const,
    commitSha: "a".repeat(40),
    filesSha256: "b".repeat(64),
  });
  // The fixture's database registration operation is still running: the project is not free for a migration job.
  await expect(acceptProductMigration(f.context, accept(f, "busy"))).rejects.toMatchObject({
    code: "project_operation_in_progress",
  });
  await control.core
    .prepare("UPDATE operations SET state='succeeded' WHERE organization_id=?1 AND project_id=?2")
    .bind(f.organizationId, f.projectId)
    .run();
  await expect(acceptProductMigration(f.context, accept(f, "first"))).resolves.toMatchObject({
    outcome: "created",
  });
  await expect(acceptProductMigration(f.context, accept(f, "second"))).rejects.toMatchObject({
    code: "project_operation_in_progress",
  });

  // Nine other projects of the organization hold an unfinished job that creates a database; a tenth job still fits,
  // an eleventh does not, although no database of them exists yet.
  const extra = async (k: number, assigned: boolean) => {
    const project = {
      projectId: ulidOf("extra-project", f.n * 100 + k),
      devEnvironmentId: ulidOf("extra-dev", f.n * 100 + k),
      billingEpochId: ulidOf("extra-epoch", f.n * 100 + k),
      data: ulidOf("extra-data", f.n * 100 + k),
    };
    await control.core.batch([
      control.core
        .prepare(
          "INSERT INTO projects(organization_id,project_id,created_organization_id,name,created_event_id,handle,handle_version,handle_attempt,lifecycle_state,lifecycle_version,owner_state,ownership_version,active_billing_epoch_id,data_mode,region,dev_access_mode,created_at,updated_at) SELECT organization_id,?3,created_organization_id,name,?4,?5,handle_version,handle_attempt,lifecycle_state,lifecycle_version,owner_state,ownership_version,?6,data_mode,region,dev_access_mode,created_at,updated_at FROM projects WHERE organization_id=?1 AND project_id=?2",
        )
        .bind(
          f.organizationId,
          f.projectId,
          project.projectId,
          ulidOf("extra-event", f.n * 100 + k),
          `extra-${f.n}-${k}`,
          project.billingEpochId,
        ),
      control.core
        .prepare(
          "INSERT INTO billing_epochs(organization_id,billing_epoch_id,project_id,started_at,created_by_principal_id) VALUES(?1,?2,?3,?4,'user:fixture')",
        )
        .bind(f.organizationId, project.billingEpochId, project.projectId, STORED_NOW),
      control.core
        .prepare(
          "INSERT INTO environments(organization_id,environment_id,project_id,name,desired_state,head_version,dev_access_epoch,created_at,updated_at) VALUES(?1,?2,?3,'dev','{}',0,1,?4,?4)",
        )
        .bind(f.organizationId, project.devEnvironmentId, project.projectId, STORED_NOW),
      control.core
        .prepare(
          "INSERT INTO project_data_environments(organization_id,project_id,data_environment_id,created_at) VALUES(?1,?2,?3,?4)",
        )
        .bind(f.organizationId, project.projectId, project.data, STORED_NOW),
      ...(assigned
        ? [
            control.core
              .prepare(
                "INSERT INTO environment_data_assignments(organization_id,project_id,environment_id,assignment_version,data_environment_id,assigned_at) VALUES(?1,?2,?3,1,?4,?5)",
              )
              .bind(
                f.organizationId,
                project.projectId,
                project.devEnvironmentId,
                project.data,
                STORED_NOW,
              ),
          ]
        : []),
    ]);
    return project;
  };
  for (let k = 1; k <= 8; k++) {
    const project = await extra(k, false);
    await openMigrationJob(control.core, { ...f, ...project }, project.data);
  }
  const ninth = await extra(9, true);
  await expect(acceptProductMigration(f.context, accept(ninth, "ninth"))).resolves.toMatchObject({
    outcome: "created",
  });
  // The fixture's database, the eight databases the first jobs create and the ninth's make ten; the tenth job is refused.
  const tenth = await extra(10, true);
  await expect(acceptProductMigration(f.context, accept(tenth, "tenth"))).rejects.toMatchObject({
    code: "database_limit_reached",
  });
});

it("starts serving the database a successful job created, so query and write find it, and leaves a failed job's head alone", async () => {
  const run = async (success: boolean) => {
    const f = await seedProductRuntimeFixture(control);
    await makePaid(control.core, f.organizationId);
    // The head a placement created and no deployment published yet.
    await control.core.batch([
      control.core
        .prepare(
          "UPDATE operations SET state='succeeded' WHERE organization_id=?1 AND project_id=?2",
        )
        .bind(f.organizationId, f.projectId),
      control.core
        .prepare(
          "UPDATE database_provider_target_heads SET activated_at=NULL,updated_at=?3 WHERE organization_id=?1 AND project_id=?2",
        )
        .bind(f.organizationId, f.projectId, STORED_NOW),
    ]);
    const scope = {
      organizationId: f.organizationId,
      projectId: f.projectId,
      environment: "dev" as const,
    };
    expect(await readProductDiagnosticTarget(f.context, scope)).toBeNull();
    const operationId = ulidOf("serving-op", f.n),
      at = "2026-10-28T10:05:00.000000Z";
    await acceptProductMigration(f.context, {
      organizationId: f.organizationId,
      projectId: f.projectId,
      environmentId: f.devEnvironmentId,
      billingEpochId: f.billingEpochId,
      operationId,
      operationEventId: ulidOf("serving-event", f.n),
      auditEventId: ulidOf("serving-audit", f.n),
      outboxEventId: ulidOf("serving-outbox", f.n),
      principalId: "user:fixture",
      requestId: "serving",
      idempotencyKey: "serving",
      canonicalRequestDigest: "dd".repeat(32),
      httpMethod: "POST",
      routeTemplate: "/v1/projects/{project_id}/database/migrations",
      occurredAt: at,
      eventType: "ProjectDatabaseMigrationRequestedV1",
      commitSha: "a".repeat(40),
      filesSha256: "b".repeat(64),
    });
    const step = (label: string) => ({
      organizationId: f.organizationId,
      projectId: f.projectId,
      operationId,
      occurredAt: at,
      operationEventId: ulidOf(`serving-${label}-event`, f.n),
      auditEventId: ulidOf(`serving-${label}-audit`, f.n),
    });
    await claimProductMigration(f.context, step("claim"));
    await completeProductMigration(
      f.context,
      success
        ? { ...step("done"), success }
        : { ...step("done"), success, failureCode: "DATABASE_MIGRATE_FAILED" },
    );
    const head = await control.core
      .prepare(
        "SELECT activated_at FROM database_provider_target_heads WHERE organization_id=?1 AND project_id=?2",
      )
      .bind(f.organizationId, f.projectId)
      .first<{ activated_at: string | null }>();
    const open = await control.core
      .prepare(
        "SELECT count(*) n FROM pgcf_database_serving_intervals WHERE organization_id=?1 AND project_id=?2 AND ended_at IS NULL",
      )
      .bind(f.organizationId, f.projectId)
      .first<{ n: number }>();
    return {
      head: head?.activated_at ?? null,
      open: open?.n,
      target: await readProductDiagnosticTarget(f.context, scope),
    };
  };
  // Success: the head serves from the completion, one interval is open, and the diagnostic target (query, access)
  // is found; the first deployment's publication then finds the head activated and starts nothing.
  expect(await run(true)).toMatchObject({
    head: "2026-10-28T10:05:00.000000Z",
    open: 1,
    target: { provider: "pgcf" },
  });
  // Failure: nothing was created for serving.
  expect(await run(false)).toEqual({ head: null, open: 0, target: null });
});
