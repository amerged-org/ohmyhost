import {
  migrationFilesSha256,
  type DatabaseMigrateRequest,
} from "@ohmyhost/contracts/database-migrations";
import { parseUlid, type Clock, type Ulid, type UlidFactory } from "@ohmyhost/platform";
import {
  IdempotencyKeyReusedError,
  ProductSurfaceConflictError,
  type OperationView,
  type ProductSurfaceMutationContext,
} from "./contracts.js";
import { productCoreCall } from "./d1-product-surface.js";
import type { ProductSurfaceDataPort } from "./product-surface-data-port.js";
import {
  ProductSurfaceUnavailableError,
  exactSourceRequest,
  operationResult,
  sourceReadRefusal,
} from "./product-surface.js";

/** The private Core capability of the migration jobs; every method is a named domain operation. */
export interface DatabaseMigrationRuntime {
  replayProductMigration(input: unknown): Promise<string | null>;
  acceptProductMigration(input: unknown): Promise<{ outcome: string; operationId: string }>;
  claimProductMigration(input: unknown): Promise<unknown>;
  completeProductMigration(input: unknown): Promise<unknown>;
  readDueProductMigrations(
    input: unknown,
  ): Promise<readonly { organizationId: string; projectId: string; operationId: string }[]>;
}

/** The Database Management entrypoint: the same place and migrate steps a deployment runs. */
export interface DatabaseMigrationPlacement {
  placeProject(input: unknown): Promise<unknown>;
  migrateProject(input: unknown): Promise<unknown>;
}

/** The SourceFetcher entrypoint that reads the migration files of one saved version. */
export interface DatabaseMigrationSource {
  readMigrationBundle(input: unknown): Promise<unknown>;
}

interface RunnerDependencies {
  readonly runtime: DatabaseMigrationRuntime;
  readonly persistence: Pick<ProductSurfaceDataPort, "readPlanningSource" | "readProductProject">;
  readonly sourceReader: DatabaseMigrationSource;
  readonly clock: Clock;
  readonly ids: UlidFactory;
  /** Pause between two placement calls; tests pass an instant one. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

interface Dependencies extends RunnerDependencies {
  readonly readOperation: (
    organizationId: Ulid,
    operationId: Ulid,
  ) => Promise<OperationView | null>;
}

interface MigrationBundle {
  readonly databaseEnabled: boolean;
  readonly auth: unknown;
  readonly migrations: readonly unknown[];
}

function parseBundle(value: unknown): MigrationBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Invalid migration bundle");
  const bundle = value as Record<string, unknown>;
  if (typeof bundle["databaseEnabled"] !== "boolean" || !Array.isArray(bundle["migrations"]))
    throw new TypeError("Invalid migration bundle");
  return {
    databaseEnabled: bundle["databaseEnabled"],
    auth: bundle["auth"],
    migrations: bundle["migrations"],
  };
}

/** One digest of the version's files, from the names and the content digests the source reader computed. */
function filesDigest(bundle: MigrationBundle): Promise<string> {
  return migrationFilesSha256(
    bundle.migrations.map((entry) => {
      const file = record(entry),
        digest = file["digest"];
      if (
        typeof file["path"] !== "string" ||
        typeof digest !== "string" ||
        !/^sha256:[0-9a-f]{64}$/u.test(digest)
      )
        throw new TypeError("Invalid migration bundle");
      return { path: file["path"], sha256: digest.slice(7) };
    }),
  );
}

/** A reused idempotency key is answered by its own refusal (409), not by the retryable persistence conflict. */
const core = <T>(work: () => Promise<T>) =>
  productCoreCall(async () => {
    try {
      return await work();
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        (Reflect.get(error, "code") === "idempotency_key_reused" ||
          Reflect.get(error, "message") === "idempotency_key_reused")
      )
        throw new IdempotencyKeyReusedError();
      throw error;
    }
  });

/** The job's operation is the one thing a caller can observe: its state and, on failure, the reviewed reason. */
export function createD1DatabaseMigrationPort(dependencies: Dependencies) {
  const { runtime, persistence, clock, ids } = dependencies;
  const read = async (organizationId: Ulid, operationId: string) => {
    const operation = await dependencies.readOperation(organizationId, parseUlid(operationId));
    if (operation === null) throw new TypeError("Migration operation scope mismatch");
    return operationResult(operation);
  };
  return {
    async migrate(input: ProductSurfaceMutationContext & DatabaseMigrateRequest) {
      const identity = {
        organizationId: input.organizationId,
        projectId: input.projectId,
        principalId: input.principalId,
        idempotencyKey: input.idempotencyKey,
        canonicalRequestDigest: Buffer.from(input.canonicalRequestDigest).toString("hex"),
      };
      const replay = await core(() => runtime.replayProductMigration(identity));
      if (replay !== null) return read(input.organizationId, replay);
      const source = await persistence.readPlanningSource({
        organizationId: input.organizationId,
        projectId: input.projectId,
        environmentName: input.environment,
      });
      if (source === null) {
        if (input.environment === "dev") {
          const project = await persistence.readProductProject(() => ({
            organizationId: input.organizationId,
            projectId: input.projectId,
          }));
          const environments = project?.["environments"];
          if (
            Array.isArray(environments) &&
            environments.length === 1 &&
            (environments[0] as Record<string, unknown> | undefined)?.["name"] === "prod"
          )
            throw new ProductSurfaceConflictError("development_environment_missing");
        }
        throw new ProductSurfaceUnavailableError();
      }
      // The saved version is read before anything is accepted, so a bad file name, a missing commit or a version that
      // declares no database is refused here with the exact reason and leaves no operation behind.
      let bundle: MigrationBundle;
      try {
        bundle = parseBundle(
          await dependencies.sourceReader.readMigrationBundle(
            exactSourceRequest(source, {
              organizationId: input.organizationId,
              projectId: input.projectId,
              operationId: ids.next(),
              idempotencyKey: input.requestId,
              commitSha: input.commitSha,
            }),
          ),
        );
      } catch (error) {
        throw sourceReadRefusal(error);
      }
      if (!bundle.databaseEnabled || bundle.migrations.length === 0)
        throw new ProductSurfaceConflictError("database_migrate_no_files");
      const accepted = await core(async () =>
        runtime.acceptProductMigration({
          organizationId: input.organizationId,
          projectId: input.projectId,
          environmentId: source.environmentId,
          billingEpochId: source.billingEpochId,
          operationId: ids.next(),
          operationEventId: ids.next(),
          auditEventId: ids.next(),
          outboxEventId: ids.next(),
          principalId: input.principalId,
          ...(input.delegation === undefined ? {} : { delegation: input.delegation }),
          requestId: input.requestId,
          idempotencyKey: input.idempotencyKey,
          canonicalRequestDigest: identity.canonicalRequestDigest,
          httpMethod: "POST",
          routeTemplate: "/v1/projects/{project_id}/database/migrations",
          occurredAt: clock.now().toISOString(),
          eventType: "ProjectDatabaseMigrationRequestedV1",
          commitSha: input.commitSha,
          filesSha256: await filesDigest(bundle),
        }),
      );
      return read(input.organizationId, accepted.operationId);
    },
  };
}

/** What a claim answers: the job's scope and saved version, whether this caller holds it, and whether its consent holds. */
interface ClaimedJob {
  readonly claimed: boolean;
  readonly abandoned: boolean;
  readonly authorized: boolean;
  readonly operationId: string;
  readonly environmentId: string;
  readonly environment: "dev" | "prod";
  readonly commitSha: string;
}

function parseClaimed(value: unknown): ClaimedJob | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Invalid migration job");
  const job = value as Record<string, unknown>;
  if (
    typeof job["claimed"] !== "boolean" ||
    typeof job["abandoned"] !== "boolean" ||
    typeof job["authorized"] !== "boolean" ||
    typeof job["operationId"] !== "string" ||
    typeof job["environmentId"] !== "string" ||
    (job["environment"] !== "dev" && job["environment"] !== "prod") ||
    typeof job["commitSha"] !== "string"
  )
    throw new TypeError("Invalid migration job");
  return job as unknown as ClaimedJob;
}

type JobResult = "busy" | "done" | "succeeded" | "failed";

/**
 * A provider answer that says "not yet" (a role the node has not applied, a lock that is held) is asked again after a
 * pause for at most this long, as a deployment's Workflow would: the one attempt holds its lease for three minutes.
 */
const RETRY_PAUSE_MS = 3_000;
const RETRY_BUDGET_MS = 90_000;
const RETRY_CALLS = 30;

/**
 * The one attempt of one job: the same place and migrate steps a deployment runs, under the job's own authority. A
 * refused file ends the job with its closed diagnostic, a consent that no longer holds ends it before any SQL, and
 * anything still uncertain after the retry budget ends it as unavailable with the phase it stopped in: the caller
 * repeats the request, which starts a new job and skips the files already applied. A job whose attempt was lost (its
 * lease ran out) is ended the same way when the dispatch finds it. Nothing here builds, deploys or publishes.
 */
export async function runDatabaseMigrationJob(
  dependencies: RunnerDependencies & { readonly placement: DatabaseMigrationPlacement },
  scope: { organizationId: string; projectId: string; operationId: string },
): Promise<JobResult> {
  const { runtime, placement, clock, ids } = dependencies;
  const sleep =
    dependencies.sleep ??
    ((milliseconds: number) => new Promise((r) => setTimeout(r, milliseconds)));
  const claim = parseClaimed(
    await runtime.claimProductMigration({
      ...scope,
      occurredAt: clock.now().toISOString(),
      operationEventId: ids.next(),
      auditEventId: ids.next(),
    }),
  );
  if (claim === null) return "busy";
  if (!claim.claimed && !claim.abandoned) return "done";
  const finish = async (
    result:
      | { success: true }
      | {
          success: false;
          failureCode:
            | "DATABASE_MIGRATE_FAILED"
            | "DATABASE_MIGRATE_UNAVAILABLE"
            | "AUTHORIZATION_CHANGED";
          diagnostic?: Record<string, unknown>;
        },
  ) => {
    await runtime.completeProductMigration({
      ...scope,
      occurredAt: clock.now().toISOString(),
      operationEventId: ids.next(),
      auditEventId: ids.next(),
      ...result,
    });
    return result.success ? ("succeeded" as const) : ("failed" as const);
  };
  type Phase =
    | "source_unavailable"
    | "no_files"
    | "placement_pending"
    | "role_not_applied"
    | "provider_error"
    | "migration_pending"
    | "attempt_lost";
  const unavailable = (phase: Phase) =>
    finish({
      success: false,
      failureCode: "DATABASE_MIGRATE_UNAVAILABLE",
      diagnostic: { phase },
    });
  if (claim.abandoned) return unavailable("attempt_lost");
  if (!claim.authorized) return finish({ success: false, failureCode: "AUTHORIZATION_CHANGED" });
  const startedAt = clock.now().getTime();
  /** Calls a provider step until it answers with a verdict; null (with the phase) when the budget is spent. */
  const until = async (
    call: () => Promise<unknown>,
    verdict: (answer: Record<string, unknown>) => boolean,
    phaseOf: Phase | ((answer: Record<string, unknown> | null) => Phase),
  ): Promise<{ answer: Record<string, unknown> } | { phase: Phase }> => {
    for (let calls = 1; ; calls++) {
      let answer: Record<string, unknown> | null = null;
      try {
        answer = record(await call());
        if (verdict(answer)) return { answer };
      } catch {
        answer = null;
      }
      if (calls >= RETRY_CALLS || clock.now().getTime() - startedAt >= RETRY_BUDGET_MS)
        return { phase: typeof phaseOf === "string" ? phaseOf : phaseOf(answer) };
      await sleep(RETRY_PAUSE_MS);
    }
  };
  let phase: Phase = "source_unavailable";
  try {
    const source = await dependencies.persistence.readPlanningSource({
      organizationId: parseUlid(scope.organizationId),
      projectId: parseUlid(scope.projectId),
      environmentName: claim.environment,
    });
    if (source === null) return await unavailable(phase);
    const bundle = parseBundle(
      await dependencies.sourceReader.readMigrationBundle(
        exactSourceRequest(source, {
          organizationId: parseUlid(scope.organizationId),
          projectId: parseUlid(scope.projectId),
          operationId: parseUlid(scope.operationId),
          idempotencyKey: `database-migrate:${scope.operationId}`,
          commitSha: claim.commitSha,
        }),
      ),
    );
    if (!bundle.databaseEnabled || bundle.migrations.length === 0)
      return await unavailable("no_files");
    const provider = {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: claim.environmentId,
      operationId: scope.operationId,
      claimId: scope.operationId,
    };
    phase = "placement_pending";
    const placed = await until(
      () => placement.placeProject(provider),
      (answer) => answer["status"] === "ready",
      (answer): Phase =>
        answer === null
          ? "provider_error"
          : answer["phase"] === "role_not_applied"
            ? "role_not_applied"
            : "placement_pending",
    );
    if ("phase" in placed) return await unavailable(placed.phase);
    phase = "migration_pending";
    const migrated = await until(
      () =>
        placement.migrateProject({
          ...provider,
          migrations: bundle.migrations,
          auth: bundle.auth,
        }),
      (answer) =>
        answer["status"] === "ready" ||
        (answer["status"] === "failed" && answer["errorCode"] === "DATABASE_MIGRATION_FAILED"),
      "migration_pending",
    );
    if ("phase" in migrated) return await unavailable(migrated.phase);
    if (migrated.answer["status"] === "ready") return await finish({ success: true });
    const migration = record(migrated.answer["migration"]);
    return await finish({
      success: false,
      failureCode: "DATABASE_MIGRATE_FAILED",
      diagnostic: {
        reason: migration["reason"],
        file: typeof migration["path"] === "string" ? migration["path"] : null,
        ...(typeof migration["statementIndex"] === "number"
          ? { statement_index: migration["statementIndex"] }
          : {}),
        ...(typeof migration["sqlstate"] === "string" ? { sqlstate: migration["sqlstate"] } : {}),
      },
    });
  } catch {
    return await unavailable(phase);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Invalid provider answer");
  return value as Record<string, unknown>;
}

/** The minute dispatch: an unclaimed job gets its attempt, a job whose attempt was lost is ended; a throwing attempt counts as failed. */
export async function dispatchD1DatabaseMigrations(
  dependencies: RunnerDependencies & { readonly placement: DatabaseMigrationPlacement },
) {
  const jobs = await dependencies.runtime.readDueProductMigrations({
    now: dependencies.clock.now().toISOString(),
  });
  let failed = 0;
  for (const job of jobs) {
    try {
      await runDatabaseMigrationJob(dependencies, job);
    } catch {
      failed++;
    }
  }
  return { observed: jobs.length, failed };
}
