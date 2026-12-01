import { z } from "zod";
import { routeOrganization, ulid, publicTimestamp, type CatalogContext } from "../common.js";
import { readContextSnapshot } from "../provisioning/context-queries.js";
import { integer, text } from "../provisioning/context-values.js";
import { acceptedOperationOf } from "./accepted-operation.js";
import {
  API_PRODUCT_DEPLOYMENT_SQL,
  apiDeploymentOf,
  apiOperationReconciliationOf,
} from "./reads.js";
const input = z.strictObject({
  organizationId: ulid,
  operationId: ulid,
  includeObservationStep: z.literal(true).optional(),
});
const OP = "SELECT * FROM operations WHERE organization_id=?1 AND operation_id=?2";
const EVENTS = `SELECT event.* FROM operation_events event JOIN operations operation ON operation.organization_id=event.organization_id AND operation.operation_id=event.operation_id AND operation.project_id=event.project_id
 WHERE operation.organization_id=?1 AND operation.operation_id=?2 ORDER BY event.revision`;
const DEPLOYMENT_ID = `SELECT deployment.deployment_id FROM deployments deployment JOIN projects ownership ON ownership.organization_id=deployment.organization_id AND ownership.project_id=deployment.project_id AND ownership.owner_state='active'
 JOIN operations operation ON operation.organization_id=deployment.organization_id AND operation.project_id=deployment.project_id AND operation.operation_id=deployment.operation_id
 WHERE operation.organization_id=?1 AND operation.operation_id=?2`;
const BLOCKING = `SELECT claim.operation_id FROM operations waiting JOIN product_provider_mutation_claims claim ON claim.organization_id=waiting.organization_id AND claim.project_id=waiting.project_id
 JOIN operations holder ON holder.organization_id=claim.organization_id AND holder.operation_id=claim.operation_id
 WHERE waiting.organization_id=?1 AND waiting.operation_id=?2 AND waiting.state='queued' AND holder.state IN('queued','running') AND claim.operation_id<>waiting.operation_id`;
const KIND = `SELECT CASE WHEN e.event_type='ProjectProvisioningRequested' AND EXISTS(
 SELECT 1 FROM audit_events a WHERE a.organization_id=e.organization_id AND a.project_id=e.project_id
 AND a.operation_id=e.operation_id AND a.event_type='DevelopmentEnvironmentAdded'
 ) THEN 'DevelopmentEnvironmentAdded' ELSE e.event_type END event_type FROM outbox_events e
 JOIN operations o ON o.organization_id=e.organization_id AND o.project_id=e.project_id AND o.operation_id=e.operation_id
 WHERE o.organization_id=?1 AND o.operation_id=?2 ORDER BY e.created_at,e.event_id LIMIT 1`;
const RECONCILIATION = `SELECT run.state,COALESCE(run.active_reconciliation_attempt_id,run.active_replay_attempt_id) attempt_id,run.updated_at,
 run.reconciliation_code,
 CASE WHEN run.reconciliation_code='PROVIDER_OBSERVATION_UNCERTAIN' OR run.active_reconciliation_attempt_id IS NOT NULL
 THEN CASE json_extract(run.intermediate_evidence,'$.providerReconciliationHint.phase')
   WHEN 'source' THEN 'verifying_source' WHEN 'build' THEN 'verifying_build'
   WHEN 'database' THEN 'verifying_database' WHEN 'runtime-secrets' THEN 'verifying_runtime_secrets'
   WHEN 'storage' THEN 'verifying_storage' WHEN 'gateway' THEN 'verifying_gateway'
   WHEN 'wfp' THEN 'verifying_app_runtime' END END AS provider_step,
 (SELECT count(*) FROM product_provider_reconciliation_attempts a
 WHERE a.organization_id=run.organization_id AND a.logical_workflow_id=run.workflow_id) provider_attempts,
 (SELECT count(*) FROM product_workflow_replay_attempts a
 WHERE a.organization_id=run.organization_id AND a.logical_workflow_id=run.workflow_id) replay_attempts
 FROM product_workflow_runs run JOIN operations operation ON operation.organization_id=run.organization_id AND operation.project_id=run.project_id AND operation.operation_id=run.operation_id
 JOIN projects ownership ON ownership.organization_id=run.organization_id AND ownership.project_id=run.project_id AND ownership.owner_state<>'transferred'
 WHERE run.organization_id=?1 AND run.operation_id=?2 AND operation.state IN('queued','running')
 AND(run.state='reconciliation_required' OR(run.state='queued' AND COALESCE(run.active_reconciliation_attempt_id,run.active_replay_attempt_id) IS NOT NULL))`;
const PROJECT_ID =
  "(SELECT project_id FROM operations WHERE organization_id=?1 AND operation_id=?2)";
const DEPLOYMENT = `${API_PRODUCT_DEPLOYMENT_SQL.replaceAll("?2", PROJECT_ID)} AND deployment.operation_id=?2
 AND EXISTS(SELECT 1 FROM operations open WHERE open.organization_id=?1 AND open.operation_id=?2 AND open.state IN('queued','running'))`;
/** Full original getOperation persistence: history, every-state deployment ID and open-state observations share ONE snapshot. */
export async function readApiProductOperation(context: CatalogContext, raw: unknown) {
  const i = input.parse(raw),
    { db } = await routeOrganization(context, i.organizationId),
    parameters = [i.organizationId, i.operationId];
  for (let attempt = 0; attempt < 8; attempt++) {
    const rows = await readContextSnapshot(
      db,
      [OP, EVENTS, DEPLOYMENT_ID, BLOCKING, RECONCILIATION, DEPLOYMENT, KIND].map((sql) => ({
        sql,
        parameters,
      })),
    );
    if (rows === null) continue;
    const row = rows[0]?.[0],
      events = rows[1] ?? [];
    if (row === undefined || events.length === 0) return null;
    if (
      (rows[0]?.length ?? 0) > 1 ||
      (rows[2]?.length ?? 0) > 1 ||
      (rows[3]?.length ?? 0) > 1 ||
      (rows[4]?.length ?? 0) > 1 ||
      (rows[5]?.length ?? 0) > 1
    )
      throw new TypeError("Operation persistence projection is ambiguous");
    const accepted = acceptedOperationOf(row, events),
      open = accepted.state === "queued" || accepted.state === "running",
      failure =
        row["failure"] === null
          ? null
          : (JSON.parse(text(row, "failure")) as Record<string, unknown>),
      deployment = open && rows[5]?.[0] !== undefined ? apiDeploymentOf(rows[5][0]) : null;
    const recovery = rows[4]?.[0];
    const reconciliation = open ? apiOperationReconciliationOf(recovery) : null;
    return {
      operation: {
        organizationId: i.organizationId,
        operationId: accepted.operationId,
        projectId: text(row, "project_id"),
        state: accepted.state,
        failure:
          failure === null
            ? null
            : { code: String(failure["code"]), message: String(failure["message"]) },
        createdAt: accepted.createdAt,
        updatedAt: accepted.updatedAt,
        events: events.map((e) => ({
          eventId: text(e, "event_id"),
          operationId: text(e, "operation_id"),
          projectId: text(e, "project_id"),
          revision: integer(e["revision"]),
          type: text(e, "event_type"),
          idempotencyKey: e["idempotency_key"] === null ? null : text(e, "idempotency_key"),
          payload: JSON.parse(text(e, "payload")) as Record<string, unknown>,
          occurredAt: publicTimestamp(text(e, "occurred_at")),
        })),
      },
      failureDiagnostic: accepted.failureDiagnostic,
      deploymentId: rows[2]?.[0] === undefined ? null : text(rows[2][0], "deployment_id"),
      blockingOperationId:
        open && rows[3]?.[0] !== undefined ? text(rows[3][0], "operation_id") : null,
      kind: rows[6]?.[0] === undefined ? null : text(rows[6][0], "event_type"),
      reconciliation,
      ...(i.includeObservationStep &&
      reconciliation !== null &&
      typeof recovery?.["provider_step"] === "string"
        ? { providerObservationStep: recovery["provider_step"] }
        : {}),
      recovery:
        reconciliation?.state === "required" && recovery !== undefined
          ? {
              code: text(recovery, "reconciliation_code"),
              canReconcile:
                integer(
                  recovery[
                    recovery["reconciliation_code"] === "PHYSICAL_WORKFLOW_TERMINAL"
                      ? "replay_attempts"
                      : "provider_attempts"
                  ],
                ) < 32,
            }
          : null,
      deploymentObservation:
        deployment === null
          ? null
          : {
              ...(deployment.buildCompletedAt === undefined
                ? {}
                : { buildCompletedAt: deployment.buildCompletedAt }),
              projectId: deployment.projectId,
              deploymentId: deployment.deploymentId,
              phase:
                accepted.state === "queued"
                  ? ("queued" as const)
                  : deployment.buildCompletedAt !== undefined || deployment.kind !== "deploy"
                    ? ("publishing" as const)
                    : ("building" as const),
              mailRequired: deployment.mailRequired === true,
            },
    };
  }
  throw new Error("Operation persistence snapshot changed repeatedly");
}
