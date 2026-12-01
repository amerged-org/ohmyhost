import { z } from "zod";
import { guard } from "../../guards.js";
import type { D1Database, D1PreparedStatement } from "../../d1-types.js";
import type { Command } from "../../run-command.js";
import {
  addMilliseconds,
  conflict,
  instant,
  publicTimestamp,
  ringDoorbell,
  ulid,
  type CatalogContext,
} from "../common.js";
import { acceptApiOperationInput, acceptStatements } from "../operations/accept-api-operation.js";
import {
  readIdempotencyRecordStatement,
  storedIdempotencyRecord,
} from "../operations/idempotency.js";
import { activeGrantSelect, isUserRevoked } from "../identity/mcp-sql.js";
import { paidDenial, readAccount } from "../credit/index.js";
import {
  assertOperationDelegationCurrent,
  operationAction,
  restrictionAllows,
} from "../identity/operation-delegations.js";
import { authorizeOrganizationAction } from "../projects/customer-projects-access.js";
import { COMPUTE_SCOPE_SQL } from "./product-compute.js";
import {
  DATA_CHANGE_PENDING,
  MIGRATION_UNFINISHED,
  ProductDatabaseError,
  productTransition,
} from "./product-common.js";
import { runOnOrganization } from "./run.js";
import {
  ACTIVE_DATABASES_SQL,
  DATABASE_LIMIT,
  ENVIRONMENT_HAS_DATABASE_SQL,
} from "../product-api/accept-product.js";
import { GUEST_POOL_ORGANIZATION_ID } from "@ohmyhost/contracts/previews";

/** The route and event of the job; one definition for the acceptance, its replay and its read. */
export const DATABASE_MIGRATION_ROUTE = "/v1/projects/{project_id}/database/migrations";
export const DATABASE_MIGRATION_EVENT = "ProjectDatabaseMigrationRequestedV1";
/**
 * The one attempt owns the job this long. An attempt that is lost past it ends the job as unavailable instead of
 * starting a second one, so no earlier attempt can ever share the job's claim identity with a later one.
 */
export const DATABASE_MIGRATION_LEASE_MS = 3 * 60_000;

const scope = { organizationId: ulid, projectId: ulid };
const identity = z.strictObject({
  ...scope,
  principalId: z.string().min(1),
  idempotencyKey: z.string().trim().min(1).max(255),
  canonicalRequestDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
const acceptInput = acceptApiOperationInput.safeExtend({
  eventType: z.literal(DATABASE_MIGRATION_EVENT),
  actorType: z.literal("principal").default("principal"),
  httpMethod: z.literal("POST"),
  routeTemplate: z.literal(DATABASE_MIGRATION_ROUTE),
  confirmation: z.never().optional(),
  commitSha: z.string().regex(/^(?!0{40}$)[0-9a-f]{40}$/u),
  /** `migrationFilesSha256` of the saved version's files; a preview compares it with its own to know the files were applied. */
  filesSha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
const mutation = {
  ...scope,
  operationId: ulid,
  occurredAt: instant,
  operationEventId: ulid,
  auditEventId: ulid,
};
const claimInput = z.strictObject(mutation);
/** Closed facts of a refused file, the shape of `MigrationFailureDiagnostic`; never SQL or a database message. */
const diagnostic = z.strictObject({
  reason: z.enum(["catalog_changed", "execution_failed", "ledger_conflict", "not_admitted"]),
  file: z.string().max(512).nullable(),
  statement_index: z.number().int().min(1).optional(),
  sqlstate: z
    .string()
    .regex(/^[0-9A-Z]{5}$/u)
    .optional(),
});
/** The phase an unavailable job stopped in, closed, so a diagnosis needs no logs; stored on the operation row only. */
const phase = z.strictObject({
  phase: z.enum([
    "source_unavailable",
    "no_files",
    "placement_pending",
    "role_not_applied",
    "provider_error",
    "migration_pending",
    "attempt_lost",
  ]),
});
const completeInput = z.strictObject({
  ...mutation,
  success: z.boolean(),
  failureCode: z
    .enum(["DATABASE_MIGRATE_FAILED", "DATABASE_MIGRATE_UNAVAILABLE", "AUTHORIZATION_CHANGED"])
    .optional(),
  diagnostic: z.union([diagnostic, phase]).optional(),
});

interface JobRow {
  operation_id: string;
  organization_id: string;
  project_id: string;
  environment_id: string;
  environment: "dev" | "prod";
  data_environment_id: string;
  billing_epoch_id: string;
  commit_sha: string;
  accepted_lifecycle_version: number;
  claim_expires_at: string | null;
  attempts: number;
  completed_at: string | null;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  event_count: number;
}
/** The job of an operation under the owner, epoch and lifecycle it was accepted under. Binds ?1 organization, ?2 project, ?3 operation. */
const JOB = `SELECT j.*,e.name environment,op.state,(SELECT count(*) FROM operation_events ev WHERE ev.organization_id=j.organization_id AND ev.operation_id=j.operation_id) event_count
 FROM pgcf_database_migrations j JOIN operations op ON op.organization_id=j.organization_id AND op.project_id=j.project_id AND op.operation_id=j.operation_id
 JOIN environments e ON e.organization_id=j.organization_id AND e.project_id=j.project_id AND e.environment_id=j.environment_id
 JOIN projects p ON p.organization_id=j.organization_id AND p.project_id=j.project_id
 WHERE j.organization_id=?1 AND j.project_id=?2 AND j.operation_id=?3 AND p.owner_state='active' AND p.active_billing_epoch_id=j.billing_epoch_id
 AND p.lifecycle_state='active' AND p.lifecycle_version=j.accepted_lifecycle_version`;
/**
 * Another change of the project is queued or running (a deployment that has no provider claim yet included), holds the
 * provider, or a migration job of it is unfinished. The claims of a deployment, a compute change and an entitlement
 * action refuse the other way round. Binds ?1 organization, ?2 project.
 */
const PENDING = `EXISTS(SELECT 1 FROM operations WHERE organization_id=?1 AND project_id=?2 AND state IN('queued','running'))
 OR ${MIGRATION_UNFINISHED("?2")}
 OR EXISTS(SELECT 1 FROM product_provider_mutation_claims WHERE project_id=?2)
 OR EXISTS(SELECT 1 FROM project_database_compute_changes WHERE project_id=?2 AND completed_at IS NULL)
 OR EXISTS(SELECT 1 FROM pgcf_database_compute_changes WHERE project_id=?2 AND completed_at IS NULL)
 OR EXISTS(SELECT 1 FROM pgcf_database_entitlement_actions WHERE project_id=?2 AND state IN('reserved','dispatched','pending'))`;
/**
 * The organization's databases once every unfinished first-creation job has made its own: the live ones plus the jobs
 * whose environment holds no active database yet. Binds ?1 organization.
 */
const LIMITED = `(${ACTIVE_DATABASES_SQL})+(SELECT count(*) FROM pgcf_database_migrations j WHERE j.organization_id=?1 AND j.completed_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM database_provider_target_heads h WHERE h.organization_id=j.organization_id AND h.project_id=j.project_id AND h.state='active' AND h.physical_environment_id=j.data_environment_id))`;
const RETRY = [
  "precondition_changed",
  "operation_conflict",
  "row_version_conflict",
  "scope_inactive",
  "owner_changed",
] as const;
const jobArgs = (input: { organizationId: string; projectId: string; operationId: string }) => [
  input.organizationId,
  input.projectId,
  input.operationId,
];

function job(row: JobRow) {
  return {
    operationId: row.operation_id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    environment: row.environment,
    physicalEnvironmentId: row.data_environment_id,
    billingEpochId: row.billing_epoch_id,
    commitSha: row.commit_sha,
    attempts: row.attempts,
    state: row.state,
    completedAt: row.completed_at === null ? null : publicTimestamp(row.completed_at),
  };
}

/** Replay before any provider access: the same key and request answer with the original operation. */
export async function replayProductMigration(
  context: CatalogContext,
  raw: unknown,
): Promise<string | null> {
  const input = identity.parse(raw),
    db = (await context.router.routeOrganization(input.organizationId)).db;
  const records = await readIdempotencyRecordStatement(db, {
    ...input,
    httpMethod: "POST",
    routeTemplate: DATABASE_MIGRATION_ROUTE,
  }).all();
  const record = storedIdempotencyRecord(records.results[0]);
  if (!record) return null;
  if (!record.operationId || record.digestHex !== input.canonicalRequestDigest)
    throw new ProductDatabaseError("idempotency_key_reused");
  const row = await db
    .prepare(JOB)
    .bind(input.organizationId, input.projectId, record.operationId)
    .first<JobRow>();
  if (!row) throw new ProductDatabaseError("database_migrate_scope_unavailable");
  await assertOperationDelegationCurrent(context, {
    organizationId: input.organizationId,
    operationId: row.operation_id,
  });
  return row.operation_id;
}

/** Accepts the job: the operation, its audit and outbox event, and the job row, in one batch. */
export async function acceptProductMigration(context: CatalogContext, raw: unknown) {
  const input = acceptInput.parse(raw);
  if (
    input.delegation !== undefined &&
    (operationAction(input.eventType) !== input.delegation.action ||
      !restrictionAllows(input.delegation.authorizationRestriction, {
        action: input.delegation.action,
        organizationId: input.organizationId,
        projectId: input.projectId,
      }) ||
      !input.principalId.startsWith("user:") ||
      (await isUserRevoked(context.directory, input.principalId.slice(5))) ||
      (await authorizeOrganizationAction(context, {
        organizationId: input.organizationId,
        projectId: input.projectId,
        principalId: input.principalId,
        action: input.delegation.action,
      })) !== "allow")
  )
    throw conflict("operation_authorization_changed", "Queued operation authorization changed");
  const result = await runOnOrganization(
    context,
    input.organizationId,
    (db) => {
      const command: Command<
        {
          record: ReturnType<typeof storedIdempotencyRecord>;
          current: Record<string, unknown> | undefined;
          pending: boolean;
          capacity: Record<string, unknown> | undefined;
          grant: Record<string, unknown> | undefined;
          paid: boolean;
        },
        { outcome: "created" | "replayed"; operationId: string }
      > = {
        name: "database.acceptProductMigration",
        input,
        retryOn: RETRY,
        naturalKeyTables: ["api_idempotency_records", "operations", "pgcf_database_migrations"],
        read: async (reader) => {
          const [record, current, pending, capacity, grant] = await reader.batch([
            readIdempotencyRecordStatement(reader, input),
            reader
              .prepare(
                `${COMPUTE_SCOPE_SQL.replace("e.name=?3", "e.environment_id=?3")} AND NOT ${DATA_CHANGE_PENDING}`,
              )
              .bind(input.organizationId, input.projectId, input.environmentId),
            reader.prepare(`SELECT ${PENDING} pending`).bind(input.organizationId, input.projectId),
            reader
              .prepare(`SELECT ${LIMITED} active,${ENVIRONMENT_HAS_DATABASE_SQL} has_database`)
              .bind(input.organizationId, input.projectId, input.environmentId),
            input.delegation === undefined
              ? reader.prepare("SELECT NULL AS grant_id, 0 AS allow_publish WHERE 0")
              : activeGrantSelect(
                  reader,
                  {
                    organizationId: input.organizationId,
                    userId: input.principalId.slice(5),
                    clientId: input.delegation.clientId,
                    consentHash: input.delegation.consentHash,
                  },
                  input.projectId,
                  false,
                ),
          ]);
          return {
            record: storedIdempotencyRecord(record?.results[0]),
            current: current?.results[0],
            pending: Number(pending?.results[0]?.["pending"]) === 1,
            capacity: capacity?.results[0],
            grant: grant?.results[0],
            paid:
              paidDenial(await readAccount(reader, input.organizationId, input.occurredAt)) ===
              null,
          };
        },
        decide: ({ record, current, pending, capacity, grant, paid }) => {
          if (record) {
            if (record.digestHex !== input.canonicalRequestDigest || !record.operationId)
              return { reject: new ProductDatabaseError("idempotency_key_reused") };
            return { replay: { outcome: "replayed", operationId: record.operationId } };
          }
          if (
            !current ||
            current["lifecycle_state"] !== "active" ||
            current["active_billing_epoch_id"] !== input.billingEpochId ||
            typeof current["physical_environment_id"] !== "string"
          )
            return { reject: new ProductDatabaseError("database_migrate_scope_unavailable") };
          if (pending) return { reject: new ProductDatabaseError("project_operation_in_progress") };
          // Dev is a Paid environment: a Free workspace migrates Prod only, whatever Dev record the project holds.
          if (current["environment"] === "dev" && !paid)
            return { reject: new ProductDatabaseError("database_migrate_paid_required") };
          // The real write target decides: Prod, and a Dev that shares Prod's database, change the live data.
          const requiresPublication =
            current["environment"] === "prod" || current["data_mode"] === "shared";
          const delegation = input.delegation;
          if (
            delegation !== undefined &&
            requiresPublication &&
            (grant?.["grant_id"] !== delegation.grantId || Number(grant?.["allow_publish"]) !== 1)
          )
            return { reject: new ProductDatabaseError("database_migrate_publication_required") };
          // The job creates the environment's database when it has none, so it counts against the same limit as a
          // deployment, together with the databases other unfinished jobs are about to create.
          // Unclaimed guest-pool databases expire after 24h (archived to R2) and are bounded per DB (5 tables / 5 MiB),
          // so the shared guest pool never imposes a global database-count cap that could block launches.
          const isGuestPool = input.organizationId === GUEST_POOL_ORGANIZATION_ID;
          if (
            !isGuestPool &&
            Number(capacity?.["has_database"]) !== 1 &&
            Number(capacity?.["active"]) >= DATABASE_LIMIT
          )
            return { reject: new ProductDatabaseError("database_limit_reached") };
          const params = [input.organizationId, input.projectId, input.environmentId];
          return {
            statements: [
              guard(
                db,
                "precondition_changed",
                `NOT EXISTS(SELECT 1 FROM(${COMPUTE_SCOPE_SQL.replace("e.name=?3", "e.environment_id=?3")} AND NOT ${DATA_CHANGE_PENDING}) current WHERE current.lifecycle_version=?4 AND current.active_billing_epoch_id=?5 AND current.physical_environment_id=?6)`,
                [
                  ...params,
                  current["lifecycle_version"],
                  input.billingEpochId,
                  current["physical_environment_id"],
                ],
              ),
              guard(db, "precondition_changed", PENDING, [input.organizationId, input.projectId]),
              ...(isGuestPool
                ? []
                : [
                    guard(
                      db,
                      "precondition_changed",
                      `(${LIMITED}) >= ?4 AND NOT ${ENVIRONMENT_HAS_DATABASE_SQL}`,
                      [input.organizationId, input.projectId, input.environmentId, DATABASE_LIMIT],
                    ),
                  ]),
              ...(delegation !== undefined && requiresPublication
                ? [
                    guard(
                      db,
                      "consent_changed",
                      "NOT EXISTS(SELECT 1 FROM mcp_client_grants WHERE organization_id=?1 AND grant_id=?2 AND allow_publish=1 AND revoked_at IS NULL)",
                      [input.organizationId, delegation.grantId],
                    ),
                  ]
                : []),
              ...acceptStatements(db, input, requiresPublication, delegation !== undefined),
              db
                .prepare(
                  `INSERT INTO pgcf_database_migrations(operation_id,organization_id,project_id,environment_id,data_environment_id,billing_epoch_id,commit_sha,files_sha256,accepted_lifecycle_version,requested_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
                )
                .bind(
                  input.operationId,
                  input.organizationId,
                  input.projectId,
                  input.environmentId,
                  current["physical_environment_id"],
                  input.billingEpochId,
                  input.commitSha,
                  input.filesSha256,
                  current["lifecycle_version"],
                  input.occurredAt,
                ),
            ],
            result: () => ({ outcome: "created", operationId: input.operationId }),
          };
        },
      };
      return command;
    },
    {},
  );
  if (result.outcome === "replayed")
    await assertOperationDelegationCurrent(context, {
      organizationId: input.organizationId,
      operationId: result.operationId,
    });
  const routed = await context.router.routeOrganization(input.organizationId);
  await ringDoorbell(context.directory, "outbox", routed.shardId, input.occurredAt);
  return result;
}

/** Whether the consent the job was accepted under still holds; a revoked connection or role is not an error here. */
async function consentCurrent(
  context: CatalogContext,
  scope: { organizationId: string; operationId: string },
): Promise<boolean> {
  try {
    await assertOperationDelegationCurrent(context, scope);
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "OperationAuthorizationConflictError")
      return false;
    throw error;
  }
}

/**
 * Takes the job for its one attempt of at most three minutes and starts its operation; the answer says whether the
 * consent it was accepted under still holds, so a revoked connection ends the job before any SQL. A job another
 * attempt holds, or one that is finished, is not claimed. A job whose attempt was lost (its lease ran out) is not
 * claimed again either: the caller ends it as unavailable, and a new request starts a new job with a new identity.
 */
export async function claimProductMigration(context: CatalogContext, raw: unknown) {
  const input = claimInput.parse(raw);
  const authorized = await consentCurrent(context, {
    organizationId: input.organizationId,
    operationId: input.operationId,
  });
  return runOnOrganization(
    context,
    input.organizationId,
    (db) => ({
      name: "database.claimProductMigration",
      input,
      retryOn: RETRY,
      naturalKeyTables: ["operation_events", "audit_events"],
      read: (reader) =>
        reader
          .prepare(JOB)
          .bind(...jobArgs(input))
          .first<JobRow>(),
      decide: (row) => {
        if (!row) return { replay: null };
        const result = { ...job(row), authorized: true, abandoned: false };
        if (row.completed_at !== null) return { replay: { ...result, claimed: false as boolean } };
        if (row.claim_expires_at !== null && row.claim_expires_at > input.occurredAt)
          return { replay: null };
        if (row.attempts > 0)
          return { replay: { ...result, claimed: false as boolean, abandoned: true } };
        const expiresAt = addMilliseconds(input.occurredAt, DATABASE_MIGRATION_LEASE_MS);
        return {
          statements: [
            guard(
              db,
              "precondition_changed",
              `NOT EXISTS(${JOB} AND j.claim_expires_at IS NULL AND j.attempts=0 AND j.completed_at IS NULL)`,
              jobArgs(input),
            ),
            ...productTransition(
              db,
              { ...input, billingEpochId: row.billing_epoch_id },
              {
                action: "start",
                kind: "migration",
                eventCount: row.event_count,
                operationEventId: input.operationEventId,
                auditEventId: input.auditEventId,
                now: input.occurredAt,
              },
            ),
            db
              .prepare(
                "UPDATE pgcf_database_migrations SET claim_expires_at=?4,last_attempted_at=?5,attempts=1 WHERE organization_id=?1 AND project_id=?2 AND operation_id=?3",
              )
              .bind(...jobArgs(input), expiresAt, input.occurredAt),
          ],
          result: () => ({
            ...result,
            attempts: 1,
            authorized,
            state: "running" as const,
            claimed: true as boolean,
          }),
        };
      },
    }),
    {},
  );
}

/**
 * Activates the head of the job's physical environment when no deployment did yet: the latest registration of the
 * environment must be the active PGCF one of this very target (guard, so a job never serves an unregistered database),
 * and a head with a live provider cutover is left to the cutover. Already activated: no row matches and nothing changes.
 */
function activation(db: D1Database, row: JobRow, now: string): D1PreparedStatement[] {
  const scope = [row.organization_id, row.project_id, row.data_environment_id];
  return [
    guard(
      db,
      "precondition_changed",
      `NOT EXISTS(SELECT 1 FROM database_provider_target_heads h
 JOIN database_provider_target_revisions t ON t.organization_id=h.organization_id AND t.project_id=h.project_id AND t.physical_environment_id=h.physical_environment_id AND t.target_version=h.target_version
 JOIN project_database_registration_receipts r ON r.organization_id=h.organization_id AND r.project_id=h.project_id AND r.physical_environment_id=h.physical_environment_id
 WHERE h.organization_id=?1 AND h.project_id=?2 AND h.physical_environment_id=?3 AND h.state='active' AND t.provider='pgcf'
 AND r.status='active' AND json_extract(r.metadata,'$.provider')='pgcf' AND json_extract(r.metadata,'$.databaseId')=t.database_id
 AND json_extract(r.metadata,'$.providerProjectId')=t.provider_project_id
 AND NOT EXISTS(SELECT 1 FROM project_database_registration_receipts newer WHERE newer.organization_id=r.organization_id AND newer.project_id=r.project_id AND newer.physical_environment_id=r.physical_environment_id AND newer.registration_version>r.registration_version)
 AND NOT EXISTS(SELECT 1 FROM project_database_registration_reservations pending WHERE pending.organization_id=r.organization_id AND pending.project_id=r.project_id AND pending.physical_environment_id=r.physical_environment_id AND pending.registration_version>r.registration_version))`,
      scope,
    ),
    db
      .prepare(
        `UPDATE database_provider_target_heads SET activated_at=?4,updated_at=?4 WHERE organization_id=?1 AND project_id=?2 AND physical_environment_id=?3 AND state='active' AND activated_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM database_provider_cutover_authorizations a WHERE a.organization_id=?1 AND a.project_id=?2 AND a.physical_environment_id=?3)`,
      )
      .bind(...scope, now),
  ];
}

/**
 * Ends the job and its operation; a failure carries the closed diagnostic on the operation row only. The job has one
 * attempt, so whichever of its attempt and the lost-attempt dispatch ends it first ends it; the other is a replay.
 */
export async function completeProductMigration(context: CatalogContext, raw: unknown) {
  const input = completeInput.parse(raw);
  if (!input.success && input.failureCode === undefined)
    throw new ProductDatabaseError("database_migrate_scope_unavailable");
  return runOnOrganization(
    context,
    input.organizationId,
    (db) => ({
      name: "database.completeProductMigration",
      input,
      commandId: `migration-complete:${input.operationId}`,
      fromLog: () => undefined,
      retryOn: RETRY,
      read: (reader) =>
        reader
          .prepare(JOB)
          .bind(...jobArgs(input))
          .first<JobRow>(),
      decide: (row) => {
        if (!row) return { reject: new ProductDatabaseError("database_migrate_scope_unavailable") };
        if (row.completed_at !== null) return { replay: undefined };
        const failureCode = input.failureCode ?? "DATABASE_MIGRATE_UNAVAILABLE";
        const statements: D1PreparedStatement[] = [
          guard(
            db,
            "precondition_changed",
            `NOT EXISTS(${JOB} AND j.completed_at IS NULL AND op.state='running')`,
            jobArgs(input),
          ),
          ...productTransition(
            db,
            { ...input, billingEpochId: row.billing_epoch_id },
            {
              action: input.success ? "succeed" : "fail",
              kind: "migration",
              eventCount: row.event_count,
              operationEventId: input.operationEventId,
              auditEventId: input.auditEventId,
              now: input.occurredAt,
              failureCode,
              ...(input.diagnostic === undefined ? {} : { diagnostic: input.diagnostic }),
            },
          ),
          db
            .prepare(
              "UPDATE pgcf_database_migrations SET completed_at=?4,failure_code=?5,claim_expires_at=NULL WHERE organization_id=?1 AND project_id=?2 AND operation_id=?3",
            )
            .bind(...jobArgs(input), input.occurredAt, input.success ? null : failureCode),
          // A database the job created starts serving with the job, as the first deployment's publication would start
          // it: its head is activated (the trigger opens the serving interval) so query, write and access find it.
          ...(input.success ? activation(db, row, input.occurredAt) : []),
        ];
        return { statements, result: () => undefined, logResult: null };
      },
    }),
    {},
  );
}

/** Jobs without a live attempt, oldest first; the minute dispatch claims an unclaimed one and ends a lost one. */
export async function readDueProductMigrations(context: CatalogContext, raw: unknown) {
  const input = z.strictObject({ now: instant }).parse(raw);
  const db = (await context.router.routeShard(0)).db;
  return (
    await db
      .prepare(
        "SELECT organization_id,project_id,operation_id FROM pgcf_database_migrations WHERE completed_at IS NULL AND(claim_expires_at IS NULL OR claim_expires_at<=?) ORDER BY COALESCE(last_attempted_at,requested_at),operation_id LIMIT 5",
      )
      .bind(input.now)
      .all<{ organization_id: string; project_id: string; operation_id: string }>()
  ).results.map((row) => ({
    organizationId: row.organization_id,
    projectId: row.project_id,
    operationId: row.operation_id,
  }));
}
