import { expect, it, vi } from "vitest";
import { createUlidFactory, parseUlid, type Clock } from "@ohmyhost/platform";

import { createControlStore } from "../../control-store/src/store.js";
import { createTestControl } from "../../control-store/test/support/control-d1.js";
import { seedProductRuntimeFixture } from "../../control-store/test/support/product-runtime-fixture.js";
import { endPaid, makePaid } from "../../control-store/test/support/credit-fixtures.js";
import { IdempotencyKeyReusedError, ProductSurfaceConflictError } from "../src/contracts.js";
import { ProductSurfaceUnavailableError, operationResult } from "../src/product-surface.js";
import {
  createD1DatabaseMigrationPort,
  dispatchD1DatabaseMigrations,
} from "../src/database-migrations.js";
import { createD1ProductOperationReader } from "../src/d1-product-operation.js";

const commitSha = "a".repeat(40);
const file = "20261123093000_create_inquiries.sql";
const bundle = {
  databaseEnabled: true,
  auth: { provider: "none" },
  migrations: [
    { path: file, digest: `sha256:${"0".repeat(64)}`, size: 3, body: new Uint8Array(3) },
  ],
};

it("accepts a migration only for a readable saved version, runs it under the job and reports a refused file", async () => {
  const control = await createTestControl();
  try {
    const store = createControlStore(control.bindings),
      f = await seedProductRuntimeFixture(control);
    // The fixture's database registration operation is finished, and the workspace is Paid unless a step says otherwise.
    await control.core
      .prepare("UPDATE operations SET state='succeeded' WHERE organization_id=?1 AND project_id=?2")
      .bind(f.organizationId, f.projectId)
      .run();
    await makePaid(control.core, f.organizationId);
    // The fixture's database is registered; the job's provider steps are answered by the placement fake, whose
    // real PostgreSQL behavior is proven by the Database Management integration test.
    let time = Date.now();
    const clock: Clock = { now: () => new Date(time) };
    const ids = createUlidFactory({
      clock,
      entropy: { fill: (bytes) => void crypto.getRandomValues(bytes) },
    });
    const product = store.productDatabase;
    const runtime = {
      replayProductMigration: product.replayMigration,
      acceptProductMigration: product.acceptMigration,
      claimProductMigration: product.claimMigration,
      completeProductMigration: product.completeMigration,
      readDueProductMigrations: product.readDueMigrations,
    };
    const source = {
      environmentId: parseUlid(f.devEnvironmentId),
      billingEpochId: parseUlid(f.billingEpochId),
      sourceConnectionId: parseUlid(f.devEnvironmentId),
      grantId: parseUlid(f.devEnvironmentId),
      provider: "managed" as const,
      installationId: null,
      externalRepositoryId: "owner/repository",
      repositoryOwner: "owner",
      repositoryName: "repository",
      grantedAt: "2026-01-01T00:00:00.000Z",
      region: "eu" as const,
    };
    const readMigrationBundle = vi.fn<(input: unknown) => Promise<unknown>>(async () => bundle);
    const sourceReader = { readMigrationBundle };
    let sourceAvailable = true;
    const persistence = {
      readPlanningSource: async () => (sourceAvailable ? source : null),
      readProductProject: async (produce: () => unknown) => {
        produce();
        return { environments: [{ name: "prod" }] };
      },
    } as never;
    const placement = {
      placeProject: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ status: "ready" })),
      migrateProject: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({
        status: "ready",
        appliedPaths: [file],
        replayedPaths: [],
      })),
    };
    const readOperation = createD1ProductOperationReader({
      readApiProductOperation: store.productApi.readApiProductOperation,
    });
    const port = createD1DatabaseMigrationPort({
      runtime,
      persistence,
      sourceReader,
      readOperation,
      clock,
      ids,
    });
    const scope = {
      organizationId: parseUlid(f.organizationId),
      projectId: parseUlid(f.projectId),
      principalId: "user:fixture",
      requestId: "req_migrate",
    };
    const request = (key: string, environment: "dev" | "prod" = "dev") => ({
      ...scope,
      idempotencyKey: key,
      canonicalRequestDigest: new Uint8Array(32).fill(key.length),
      environment,
      commitSha,
    });
    // The pauses between provider calls are recorded, not waited.
    const sleeps: number[] = [];
    const sleep = async (milliseconds: number) => void sleeps.push(milliseconds);
    const dispatch = () =>
      dispatchD1DatabaseMigrations({
        runtime,
        placement,
        persistence,
        sourceReader,
        clock,
        ids,
        sleep,
      });
    const conflict = async (work: Promise<unknown>) => {
      const error = await work.catch((raised: unknown) => raised);
      return error instanceof ProductSurfaceConflictError ? error.reason : error;
    };

    // A project without a Dev site refuses Dev with the reason, and an unreadable source is unavailable.
    sourceAvailable = false;
    expect(await conflict(port.migrate(request("missing")))).toBe(
      "development_environment_missing",
    );
    await expect(port.migrate(request("missing", "prod"))).rejects.toBeInstanceOf(
      ProductSurfaceUnavailableError,
    );
    sourceAvailable = true;

    // A version that cannot be read, or that has nothing to apply, is refused with its reason and leaves nothing behind.
    for (const [raised, reason] of [
      [{ code: "source_migration_filename_noncanonical" }, "migration_filename_noncanonical"],
      [{ code: "source_migration_invalid" }, "database_migrate_files_invalid"],
      [{ code: "source_commit_not_found" }, "source_commit_not_found"],
    ] as const) {
      readMigrationBundle.mockRejectedValueOnce(raised);
      expect(await conflict(port.migrate(request("refused")))).toBe(reason);
    }
    readMigrationBundle.mockResolvedValueOnce({ ...bundle, databaseEnabled: false });
    expect(await conflict(port.migrate(request("refused")))).toBe("database_migrate_no_files");
    readMigrationBundle.mockResolvedValueOnce({ ...bundle, migrations: [] });
    expect(await conflict(port.migrate(request("refused")))).toBe("database_migrate_no_files");
    expect(await dispatch()).toEqual({ observed: 0, failed: 0 });

    // Dev is a Paid environment: a Free workspace migrates Prod only.
    await endPaid(control.core, f.organizationId);
    expect(await conflict(port.migrate(request("free")))).toBe("database_migrate_paid_required");
    await makePaid(control.core, f.organizationId);

    // The real write target decides who may publish: Prod, and a Dev that shares Prod's database, change live data.
    const at = "2026-10-28T10:00:00.000000Z",
      consentHash = "ab".repeat(32),
      readerGrant = crypto.randomUUID(),
      publisherGrant = crypto.randomUUID();
    const grant = (id: string, client: string, publish: number) =>
      control.core
        .prepare(
          "INSERT INTO mcp_client_grants(organization_id,grant_id,user_id,client_id,consent_hash,project_id,ownership_version,billing_epoch_id,allow_publish,revision,created_at) VALUES(?1,?2,'user_migrate',?3,?4,?5,1,?6,?7,1,?8)",
        )
        .bind(
          f.organizationId,
          id,
          client,
          consentHash,
          f.projectId,
          f.billingEpochId,
          publish,
          at,
        );
    await control.core.batch([
      control.core
        .prepare("UPDATE organizations SET beta_admitted_at=? WHERE organization_id=?")
        .bind(at, f.organizationId),
      control.core
        .prepare(
          "INSERT INTO organization_memberships(organization_id,workos_user_id,role,state,mapping_revision,snapshot_sha256,effective_at,trigger_event_id) VALUES(?1,'user_migrate','admin','active',1,?2,?3,'evt')",
        )
        .bind(f.organizationId, new Uint8Array(32), at),
      control.core
        .prepare(
          "INSERT INTO local_authorization_grants(organization_id,grant_id,project_id,environment_id,principal_kind,principal_id,role,created_at) VALUES(?1,?2,NULL,NULL,'user','user:user_migrate','owner',?3)",
        )
        .bind(f.organizationId, ids.next(), at),
      grant(readerGrant, "reader-client", 0),
      grant(publisherGrant, "publisher-client", 1),
    ]);
    const delegated = (key: string, environment: "dev" | "prod", publisher = false) => ({
      ...request(key, environment),
      principalId: "user:user_migrate",
      delegation: {
        grantId: publisher ? publisherGrant : readerGrant,
        clientId: publisher ? "publisher-client" : "reader-client",
        consentHash,
        action: "deployments:create" as const,
      },
    });
    expect(await conflict(port.migrate(delegated("reader-prod", "prod")))).toBe(
      "database_migrate_publication_required",
    );
    expect(await conflict(port.migrate(delegated("reader-shared-dev", "dev")))).toBe(
      "database_migrate_publication_required",
    );
    const published = await port.migrate(delegated("publisher-prod", "prod", true));
    expect(await dispatch()).toEqual({ observed: 1, failed: 0 });
    expect(
      await readOperation(scope.organizationId, parseUlid(String(published.body["id"]))),
    ).toMatchObject({ state: "succeeded" });
    // A Dev with its own database needs no publication permission; a connection revoked after the 202 ends the job
    // with the authorization failure before any provider step.
    const ownData = ids.next();
    const assign = (version: number, data: string, mode: "shared" | "isolated") => [
      control.core
        .prepare(
          "INSERT INTO environment_data_assignments(organization_id,project_id,environment_id,assignment_version,data_environment_id,assigned_at) VALUES(?1,?2,?3,?4,?5,?6)",
        )
        .bind(f.organizationId, f.projectId, f.devEnvironmentId, version, data, at),
      control.core
        .prepare("UPDATE projects SET data_mode=?3 WHERE organization_id=?1 AND project_id=?2")
        .bind(f.organizationId, f.projectId, mode),
    ];
    await control.core.batch([
      control.core
        .prepare(
          "INSERT INTO project_data_environments(organization_id,project_id,data_environment_id,created_at) VALUES(?1,?2,?3,?4)",
        )
        .bind(f.organizationId, f.projectId, ownData, at),
      ...assign(2, ownData, "isolated"),
    ]);
    const own = await port.migrate(delegated("reader-own-dev", "dev"));
    expect(own).toMatchObject({ status: 202 });
    await control.core
      .prepare(
        "INSERT INTO mcp_connection_revocations(user_id,client_id,consent_hash,revoked_at) VALUES('user_migrate','reader-client',?1,?2)",
      )
      .bind(consentHash, at)
      .run();
    const placed = placement.placeProject.mock.calls.length;
    expect(await dispatch()).toEqual({ observed: 1, failed: 0 });
    expect(placement.placeProject).toHaveBeenCalledTimes(placed);
    expect(
      operationResult(
        (await readOperation(
          scope.organizationId,
          parseUlid(String(own.body["id"])),
        )) as NonNullable<Awaited<ReturnType<typeof readOperation>>>,
      ),
    ).toMatchObject({ body: { state: "failed", error: { code: "authorization_changed" } } });
    await control.core.batch(assign(3, f.physical, "shared"));

    // Accepted once, replayed by key, and the project is held until the job ends.
    const accepted = await port.migrate(request("first"));
    expect(accepted).toMatchObject({ status: 202, body: { state: "queued" } });
    expect(await port.migrate(request("first"))).toEqual(accepted);
    expect(await conflict(port.migrate(request("second")))).toBe("project_operation_in_progress");

    // The dispatch gives the job one attempt; the same files answer the operation as succeeded.
    expect(await dispatch()).toEqual({ observed: 1, failed: 0 });
    expect(placement.migrateProject).toHaveBeenCalledWith(
      expect.objectContaining({ claimId: accepted.body["id"], migrations: bundle.migrations }),
    );
    expect(await port.migrate(request("first"))).toMatchObject({ body: { state: "succeeded" } });

    // A refused file ends the job with its closed diagnostic and the reviewed reason.
    placement.migrateProject.mockResolvedValueOnce({
      status: "failed",
      errorCode: "DATABASE_MIGRATION_FAILED",
      migration: { reason: "execution_failed", path: file, statementIndex: 2, sqlstate: "42P07" },
    });
    const refused = await port.migrate(request("third"));
    await dispatch();
    expect(await port.migrate(request("third"))).toMatchObject({
      body: {
        id: refused.body["id"],
        state: "failed",
        error: {
          code: "database_migrate_failed",
          migration: { reason: "execution_failed", file, statement_index: 2, sqlstate: "42P07" },
        },
      },
    });

    // A provider that says "not yet" (a role the node has not applied) is asked again after a pause within the same
    // attempt, and the job succeeds; one that never settles ends the job as unavailable with its phase, applying nothing.
    placement.placeProject.mockResolvedValueOnce({
      status: "reconciliation_required",
      reason: "provider_provisioning",
      phase: "role_not_applied",
    });
    const calls = placement.placeProject.mock.calls.length;
    const slowStart = await port.migrate(request("pending", "prod"));
    // This pass waits the real three seconds between the two calls.
    await dispatchD1DatabaseMigrations({
      runtime,
      placement,
      persistence,
      sourceReader,
      clock,
      ids,
    });
    expect(placement.placeProject).toHaveBeenCalledTimes(calls + 2);
    expect(
      await readOperation(scope.organizationId, parseUlid(String(slowStart.body["id"]))),
    ).toMatchObject({ state: "succeeded" });
    sleeps.length = 0;
    placement.placeProject.mockResolvedValue({
      status: "reconciliation_required",
      reason: "provider_provisioning",
      phase: "role_not_applied",
    });
    const slow = await port.migrate(request("fourth", "prod"));
    await dispatch();
    expect(sleeps).toHaveLength(29);
    expect(await port.migrate(request("fourth", "prod"))).toMatchObject({
      body: {
        id: slow.body["id"],
        state: "failed",
        error: { code: "database_migrate_unavailable" },
      },
    });
    expect(
      JSON.parse(
        (
          await control.core
            .prepare("SELECT failure FROM operations WHERE operation_id=?")
            .bind(String(slow.body["id"]))
            .first<{ failure: string }>()
        )?.failure ?? "{}",
      ),
    ).toMatchObject({
      code: "DATABASE_MIGRATE_UNAVAILABLE",
      diagnostic: { phase: "role_not_applied" },
    });
    expect(await dispatch()).toEqual({ observed: 0, failed: 0 });
    placement.placeProject.mockResolvedValue({ status: "ready" });

    // A lost attempt is never started a second time: its lease runs out and the job ends as unavailable, with no
    // provider step. A reused key answers 409, whether it names another commit or another request.
    const lost = await port.migrate(request("fifth", "prod"));
    const migrateCalls = placement.migrateProject.mock.calls.length;
    await runtime.claimProductMigration({
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      operationId: String(lost.body["id"]),
      occurredAt: clock.now().toISOString(),
      operationEventId: ids.next(),
      auditEventId: ids.next(),
    });
    time += 4 * 60_000;
    await dispatch();
    expect(placement.migrateProject).toHaveBeenCalledTimes(migrateCalls);
    expect(await port.migrate(request("fifth", "prod"))).toMatchObject({
      body: { state: "failed", error: { code: "database_migrate_unavailable" } },
    });
    await expect(
      port.migrate({
        ...request("fifth", "prod"),
        canonicalRequestDigest: new Uint8Array(32).fill(9),
      }),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  } finally {
    await control.dispose();
  }
}, 60_000);
