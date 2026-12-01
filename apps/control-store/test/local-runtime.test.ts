import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createControlStore } from "../src/store.js";
import { newUlid } from "../src/catalog/common.js";
import { createTestControl, type TestControl } from "./support/control-d1.js";
import { seedProject } from "./support/platform-fixtures.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
});
afterAll(async () => control.dispose());

describe("resolveLocalRuntimeScope", () => {
  it("defaults to dev when present, honors explicit prod, falls back to prod on Prod-only projects, and reads DB/storage/AI lock", async () => {
    const store = createControlStore(control.bindings);
    const project = await seedProject(control);
    const db = control.core;

    const defaultScope = await store.productApi.resolveLocalRuntimeScope({
      organizationId: project.organizationId,
      projectId: project.projectId,
    });
    expect(defaultScope).toMatchObject({
      organizationId: project.organizationId,
      projectId: project.projectId,
      environmentId: project.devEnvironmentId,
      environmentName: "dev",
      database: null,
      storage: null,
      mail: null,
      lockedAiJurisdiction: null,
    });

    const explicitProd = await store.productApi.resolveLocalRuntimeScope({
      organizationId: project.organizationId,
      projectId: project.projectId,
      environment: "prod",
    });
    expect(explicitProd).toMatchObject({
      environmentId: project.prodEnvironmentId,
      environmentName: "prod",
    });

    // Seed active PGCF receipt and R2 bucket receipt on dev environment.
    const now = "2026-11-27T12:00:00.000000Z";
    const operationId = newUlid();
    const claimId = newUlid();
    await db.batch([
      db
        .prepare(
          "INSERT INTO operations(organization_id,project_id,operation_id,billing_epoch_id,state,created_at,updated_at) VALUES(?1,?2,?3,?4,'succeeded',?5,?5)",
        )
        .bind(project.organizationId, project.projectId, operationId, project.billingEpochId, now),
      db
        .prepare(
          "INSERT INTO project_data_environments(organization_id,project_id,data_environment_id,created_at) VALUES(?1,?2,?3,?4)",
        )
        .bind(project.organizationId, project.projectId, project.devEnvironmentId, now),
      db
        .prepare(
          "INSERT INTO environment_data_assignments(organization_id,project_id,environment_id,assignment_version,data_environment_id,assigned_at) VALUES(?1,?2,?3,1,?4,?5)",
        )
        .bind(
          project.organizationId,
          project.projectId,
          project.devEnvironmentId,
          project.devEnvironmentId,
          now,
        ),
    ]);
    await db
      .prepare(
        `INSERT INTO project_database_registration_receipts(
           organization_id, project_id, physical_environment_id, operation_id, claim_id,
           registration_version, status, metadata, observed_at
         ) VALUES(?1, ?2, ?3, ?4, ?5, 1, 'active', ?6, ?7)`,
      )
      .bind(
        project.organizationId,
        project.projectId,
        project.devEnvironmentId,
        operationId,
        claimId,
        JSON.stringify({
          organizationId: project.organizationId,
          projectId: project.projectId,
          physicalEnvironmentId: project.devEnvironmentId,
          operationId,
          registrationVersion: 1,
          status: "active",
          provider: "pgcf",
          region: "eu",
          originUser: `ohmyho_rw_${project.devEnvironmentId.toLowerCase()}`,
          authorizedEnvironmentIds: [project.devEnvironmentId],
          providerProjectId: "prj_12345678901234567890",
          databaseId: "d1234567890123456789",
          originDatabase: "d1234567890123456789",
          originHost: "pgcf.example.test",
        }),
        now,
      )
      .run();
    const expectedBucket = `ohmyho-${project.projectId.toLowerCase()}-${project.devEnvironmentId.toLowerCase()}`;
    await db
      .prepare(
        `INSERT INTO project_r2_bucket_receipts(
           organization_id, project_id, environment_id, operation_id, claim_id,
           bucket_name, provider_bucket_id, jurisdiction, storage_class, public_access,
           observed_at, created_at
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 'eu', 'Standard', 0, ?8, ?8)`,
      )
      .bind(
        project.organizationId,
        project.projectId,
        project.devEnvironmentId,
        operationId,
        newUlid(),
        expectedBucket,
        "a".repeat(32),
        now,
      )
      .run();

    const populated = await store.productApi.resolveLocalRuntimeScope({
      organizationId: project.organizationId,
      projectId: project.projectId,
    });
    expect(populated).toMatchObject({
      environmentId: project.devEnvironmentId,
      database: {
        physicalEnvironmentId: project.devEnvironmentId,
        registrationVersion: 1,
        region: "eu",
      },
      storage: {
        bucketName: expectedBucket,
        jurisdiction: "eu",
        dataEnvironmentId: project.devEnvironmentId,
        blocked: false,
      },
    });

    // Prod-only project (no dev row) defaults to prod.
    const prodOnlyProject = await seedProject(control, { prodOnly: true });
    const prodOnly = await store.productApi.resolveLocalRuntimeScope({
      organizationId: prodOnlyProject.organizationId,
      projectId: prodOnlyProject.projectId,
    });
    expect(prodOnly).toMatchObject({
      environmentId: prodOnlyProject.prodEnvironmentId,
      environmentName: "prod",
    });

    // Missing project returns null.
    expect(
      await store.productApi.resolveLocalRuntimeScope({
        organizationId: project.organizationId,
        projectId: newUlid(),
      }),
    ).toBeNull();
  });
});
