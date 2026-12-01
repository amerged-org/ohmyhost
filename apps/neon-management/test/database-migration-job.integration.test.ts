import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTestControl } from "../../control-store/test/support/control-d1.js";
import { makePaid } from "../../control-store/test/support/credit-fixtures.js";
import {
  CORE_DATABASE_ID,
  MANAGEMENT_SCOPE,
  seedManagementScope,
} from "./support/d1-pgcf-scope.js";
import { databaseId, id, pgcfFixture } from "./pgcf-runtime-fixture.js";

const host = vi.hoisted(() => ({ env: undefined as unknown }));
/** Only the `cloudflare:workers` base class is replaced; the entrypoints, Core commands, D1 and PostgreSQL are the production code. */
vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    readonly env = host.env;
  },
}));

const at = () => new Date().toISOString().slice(0, 23) + "000Z";
const migration = (path: string, sql: string) => {
  const body = new TextEncoder().encode(sql);
  return {
    path,
    body,
    size: body.byteLength,
    digest: `sha256:${createHash("sha256").update(sql).digest("hex")}`,
  };
};

it("applies the saved migration files under the job's own authority: creates the missing database, replays the second job, and gives the job no other provider power", async () => {
  const control = await createTestControl(),
    provider = await pgcfFixture(false);
  const entry = await import("../../control-store/src/worker-main.js"),
    worker = await import("../src/worker-main.js");
  vi.spyOn(globalThis, "fetch").mockImplementation(provider.providerFetch);
  const core = {
    CONTROL_CORE: control.core,
    CONTROL_CORE_DATABASE_ID: CORE_DATABASE_ID,
    CONTROL_PLATFORM_ENVIRONMENT: "development" as const,
  };
  host.env = core;
  const bindings = {
    RUNTIME_CONFIGURATION_STATE: "configured" as const,
    DATABASE_MANAGEMENT_RUNTIME: new entry.DatabaseManagementRuntime({}, core),
    DATABASE_PRODUCT_RUNTIME: new entry.DatabaseProductRuntime({}, core),
    PROJECT_DATABASE_ADMIN_US: provider.admin("us"),
    PROJECT_DATABASE_ADMIN_EU: provider.admin("eu"),
    PGCF_API_URL: "https://pgcf-api.installation.example.test",
    PGCF_APPS_PROJECT_ID: provider.provider.projectId,
    PGCF_APPS_API_KEY: "test-only-integrator-key",
  };
  host.env = bindings;
  const service = new worker.NeonManagementService(
      {},
      bindings,
      provider.connect,
      undefined,
      provider.sleep,
    ),
    product = bindings.DATABASE_PRODUCT_RUNTIME;
  try {
    await seedManagementScope(control.core);
    await makePaid(control.core, id(1));
    // The fixture's deployment claim ends: only the migration job holds the project from here on.
    await control.core.batch([
      control.core
        .prepare(
          "UPDATE operations SET state='succeeded' WHERE organization_id=?1 AND project_id=?2 AND state IN('queued','running')",
        )
        .bind(id(1), id(2)),
      control.core
        .prepare(
          "DELETE FROM product_provider_mutation_claims WHERE organization_id=?1 AND project_id=?2",
        )
        .bind(id(1), id(2)),
    ]);
    const scope = { ...MANAGEMENT_SCOPE };
    const accept = (n: number, key: string) =>
      product.acceptProductMigration({
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        billingEpochId: id(3),
        operationId: id(n),
        operationEventId: id(n + 1),
        auditEventId: id(n + 2),
        outboxEventId: id(n + 3),
        principalId: "user:fixture",
        requestId: `request-${key}`,
        idempotencyKey: key,
        canonicalRequestDigest: "ab".repeat(32),
        httpMethod: "POST",
        routeTemplate: "/v1/projects/{project_id}/database/migrations",
        occurredAt: at(),
        eventType: "ProjectDatabaseMigrationRequestedV1",
        commitSha: "1".repeat(40),
        filesSha256: "2".repeat(64),
      });
    const claim = (n: number) =>
      product.claimProductMigration({
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        operationId: id(n),
        occurredAt: at(),
        operationEventId: id(n + 4),
        auditEventId: id(n + 5),
      });
    const placement = (n: number, claimId = id(n)) => ({ ...scope, operationId: id(n), claimId });
    const files = [
      migration(
        "20261123093000_create_inquiries.sql",
        "CREATE TABLE public.inquiries(id integer PRIMARY KEY, name text NOT NULL);",
      ),
    ];

    // Accepted once, replayed by key, and the project is held while the job is unfinished.
    expect(await accept(100, "first")).toMatchObject({ outcome: "created", operationId: id(100) });
    expect(await accept(100, "first")).toMatchObject({ outcome: "replayed", operationId: id(100) });
    await expect(accept(110, "second")).rejects.toMatchObject({
      code: "project_operation_in_progress",
    });

    // A queued job has no authority; the claim starts it and only then do the provider steps run.
    await expect(service.placeProject(placement(100))).rejects.toThrow();
    expect(await claim(100)).toMatchObject({
      claimed: true,
      authorized: true,
      attempts: 1,
      state: "running",
      environment: "dev",
    });
    expect(await claim(100)).toBeNull();
    await expect(service.placeProject(placement(100, id(99)))).rejects.toThrow();
    // The environment has no database yet; the job creates it exactly as the first deployment would.
    expect(await service.placeProject(placement(100))).toMatchObject({
      status: "ready",
      provider: "pgcf",
    });
    expect(
      await service.migrateProject({
        ...placement(100),
        migrations: files,
        auth: { provider: "none" },
      }),
    ).toMatchObject({
      status: "ready",
      appliedPaths: [files[0]?.path],
      replayedPaths: [],
    });
    // The job places and registers a database; it cannot delete one.
    await expect(
      service.deleteProject({
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        operationId: id(100),
        physicalEnvironmentId: id(4),
        providerProjectId: provider.provider.projectId,
        databaseId,
        registrationVersion: null,
      }),
    ).rejects.toThrow();
    expect(provider.stats.deletes).toBe(0);
    const finished = {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      operationId: id(100),
      occurredAt: at(),
      operationEventId: id(106),
      auditEventId: id(107),
      success: true,
    };
    await product.completeProductMigration(finished);
    // A repeated completion answers from the command log and changes nothing.
    await product.completeProductMigration(finished);
    expect(
      (
        await control.core
          .prepare("SELECT state FROM operations WHERE operation_id=?")
          .bind(id(100))
          .first<{ state: string }>()
      )?.state,
    ).toBe("succeeded");
    // The authority ended with the job.
    await expect(
      service.migrateProject({ ...placement(100), migrations: files, auth: { provider: "none" } }),
    ).rejects.toThrow();

    // A second job for the same files finds the database and the applied file.
    expect(await accept(120, "third")).toMatchObject({ outcome: "created" });
    await claim(120);
    expect(await service.placeProject(placement(120))).toMatchObject({ status: "ready" });
    expect(
      await service.migrateProject({
        ...placement(120),
        migrations: files,
        auth: { provider: "none" },
      }),
    ).toMatchObject({
      status: "ready",
      appliedPaths: [],
      replayedPaths: [files[0]?.path],
    });
    await product.completeProductMigration({
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      operationId: id(120),
      occurredAt: at(),
      operationEventId: id(126),
      auditEventId: id(127),
      success: false,
      failureCode: "DATABASE_MIGRATE_FAILED",
      diagnostic: {
        reason: "execution_failed",
        file: files[0]?.path ?? null,
        statement_index: 1,
        sqlstate: "42P07",
      },
    });
    expect(
      JSON.parse(
        (
          await control.core
            .prepare("SELECT failure FROM operations WHERE operation_id=?")
            .bind(id(120))
            .first<{ failure: string }>()
        )?.failure ?? "{}",
      ),
    ).toMatchObject({
      code: "DATABASE_MIGRATE_FAILED",
      diagnostic: { reason: "execution_failed", sqlstate: "42P07" },
    });

    // The job has one attempt: once its lease has run out the provider steps are refused, the job is never claimed a
    // second time, and ending it leaves the project free for a new job with a new identity.
    expect(await accept(130, "fourth")).toMatchObject({ outcome: "created" });
    expect(await claim(130)).toMatchObject({ claimed: true, attempts: 1 });
    await control.core
      .prepare(
        "UPDATE pgcf_database_migrations SET claim_expires_at='2000-01-01T00:00:00.000000Z' WHERE operation_id=?",
      )
      .bind(id(130))
      .run();
    await expect(service.placeProject(placement(130))).rejects.toThrow();
    expect(await claim(130)).toMatchObject({ claimed: false, abandoned: true });
    await product.completeProductMigration({
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      operationId: id(130),
      occurredAt: at(),
      operationEventId: id(136),
      auditEventId: id(137),
      success: false,
      failureCode: "DATABASE_MIGRATE_UNAVAILABLE",
    });
    expect(await accept(140, "fifth")).toMatchObject({ outcome: "created" });
  } finally {
    vi.restoreAllMocks();
    await control.dispose();
    await provider.control.stop();
  }
}, 120_000);
