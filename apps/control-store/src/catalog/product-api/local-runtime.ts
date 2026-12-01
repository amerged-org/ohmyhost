import { z } from "zod";
import { routeOrganization, ulid, type CatalogContext } from "../common.js";
import { currentDataEnvironment } from "../database/authority.js";
import { MailScopeError, readSender } from "../mail/auth.js";
import { blocked, dataAt } from "../storage-gateway/common.js";

const inputSchema = z.strictObject({
  organizationId: ulid,
  projectId: ulid,
  environment: z.enum(["dev", "prod"]).optional(),
});

export interface LocalRuntimeScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly environmentName: "dev" | "prod";
  readonly region: "us" | "eu";
  readonly activeDeploymentId: string | null;
  readonly database: {
    readonly physicalEnvironmentId: string;
    readonly registrationVersion: number;
    readonly region: "us" | "eu";
  } | null;
  readonly storage: {
    readonly bucketName: string;
    readonly jurisdiction: "eu" | "us";
    readonly quotaBytes: number;
    readonly dataEnvironmentId: string;
    readonly blocked: boolean;
  } | null;
  readonly mail: { readonly domain: string } | null;
  readonly browser: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly keySha256: string;
    readonly keyRevision: number;
    readonly deploymentId: string;
    readonly revisionId: string;
    readonly ownershipVersion: number;
    readonly billingEpochId: string;
  } | null;
  readonly lockedAiJurisdiction: "eu" | "any" | null;
}

/**
 * Resolves the concrete environment and capability targets for an Owner-authenticated local runtime
 * bridge call. An omitted environment selects `dev` when present, otherwise `prod`.
 */
export async function resolveLocalRuntimeScope(
  context: CatalogContext,
  raw: unknown,
): Promise<LocalRuntimeScope | null> {
  const input = inputSchema.parse(raw);
  const { db } = await routeOrganization(context, input.organizationId);
  const envRows = (
    await db
      .prepare(
        `SELECT e.environment_id, e.name, p.region, e.active_deployment_id, e.active_revision_id
           FROM environments e
           JOIN projects p
             ON p.organization_id = e.organization_id
            AND p.project_id = e.project_id
          WHERE e.organization_id = ?1
            AND e.project_id = ?2
            AND p.owner_state = 'active'
            AND p.lifecycle_state = 'active'
          ORDER BY CASE e.name WHEN 'dev' THEN 0 ELSE 1 END`,
      )
      .bind(input.organizationId, input.projectId)
      .all<{
        environment_id: string;
        name: "dev" | "prod";
        region: "us" | "eu";
        active_deployment_id: string | null;
        active_revision_id: string | null;
      }>()
  ).results;

  const selected =
    input.environment === undefined
      ? envRows[0]
      : envRows.find((row) => row.name === input.environment);
  if (selected === undefined) return null;

  const environmentId = selected.environment_id;
  const [dbResult, storageResult, aiResult, browserResult, clockResult] = await db.batch([
    db
      .prepare(
        `SELECT r.physical_environment_id, r.registration_version,
                COALESCE(json_extract(r.metadata, '$.region'), p.region) AS region
           FROM project_database_registration_receipts r
           JOIN projects p
             ON p.organization_id = r.organization_id
            AND p.project_id = r.project_id
          WHERE r.organization_id = ?1
            AND r.project_id = ?2
            AND r.physical_environment_id = ${currentDataEnvironment("r.organization_id", "r.project_id", "?3")}
            AND r.status = 'active'
            AND json_extract(r.metadata, '$.provider') = 'pgcf'
            AND EXISTS (
              SELECT 1 FROM json_each(r.metadata, '$.authorizedEnvironmentIds') a
               WHERE a.value = ?3
            )
          ORDER BY r.registration_version DESC
          LIMIT 1`,
      )
      .bind(input.organizationId, input.projectId, environmentId),
    db
      .prepare(
        `SELECT bucket.bucket_name, bucket.jurisdiction,
                ${dataAt("bucket.organization_id", "bucket.project_id", "bucket.environment_id")} AS data_environment_id,
                ${blocked("bucket.organization_id", "bucket.project_id", "bucket.environment_id")} AS data_change_blocked
           FROM project_r2_bucket_receipts bucket
          WHERE bucket.organization_id = ?1
            AND bucket.project_id = ?2
            AND bucket.environment_id = ?3
          LIMIT 1`,
      )
      .bind(input.organizationId, input.projectId, environmentId),
    db
      .prepare(
        `SELECT json_extract(plan.framework_plan, '$.ai.jurisdiction') AS jurisdiction
           FROM deployment_revisions rev
           JOIN deployment_plans plan
             ON plan.organization_id = rev.organization_id
            AND plan.project_id = rev.project_id
            AND plan.plan_id = rev.plan_id
          WHERE rev.organization_id = ?1
            AND rev.project_id = ?2
            AND rev.revision_id = ?3
          LIMIT 1`,
      )
      .bind(input.organizationId, input.projectId, selected.active_revision_id ?? ""),
    db
      .prepare(
        `SELECT lower(hex(s.value_sha256)) AS key_sha256,
                CAST(s.revision AS INTEGER) AS key_revision,
                e.active_deployment_id, e.active_revision_id,
                CAST(p.ownership_version AS INTEGER) AS ownership_version,
                p.active_billing_epoch_id
           FROM environment_secrets s
           JOIN projects p
             ON p.organization_id = s.organization_id
            AND p.project_id = s.project_id
            AND p.owner_state = 'active'
            AND p.lifecycle_state = 'active'
           JOIN environments e
             ON e.organization_id = s.organization_id
            AND e.project_id = s.project_id
            AND e.environment_id = s.environment_id
           JOIN deployment_revisions r
             ON r.organization_id = e.organization_id
            AND r.project_id = e.project_id
            AND r.deployment_id = e.active_deployment_id
            AND r.revision_id = e.active_revision_id
           JOIN deployment_plans plan
             ON plan.organization_id = r.organization_id
            AND plan.project_id = r.project_id
            AND plan.plan_id = r.plan_id
          WHERE s.organization_id = ?1
            AND s.project_id = ?2
            AND s.environment_id = ?3
            AND s.name = 'OHMYHOST_BROWSER_KEY'
            AND json_extract(plan.framework_plan, '$.browser.enabled') = 1
          LIMIT 1`,
      )
      .bind(input.organizationId, input.projectId, environmentId),
    db.prepare("SELECT (strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z') AS now"),
  ]);

  const dbRow = dbResult?.results[0] as
    | {
        physical_environment_id: string;
        registration_version: number;
        region: "us" | "eu";
      }
    | undefined;
  const storageRow = storageResult?.results[0] as
    | {
        bucket_name: string;
        jurisdiction: "eu" | "us";
        data_environment_id: string | null;
        data_change_blocked: number;
      }
    | undefined;
  const aiRow = aiResult?.results[0] as { jurisdiction: unknown } | undefined;
  const browserRow = browserResult?.results[0] as
    | {
        key_sha256: string;
        key_revision: number;
        active_deployment_id: string;
        active_revision_id: string;
        ownership_version: number;
        active_billing_epoch_id: string;
      }
    | undefined;
  const nowRow = clockResult?.results[0] as { now: string } | undefined;

  let mail: { readonly domain: string } | null = null;
  if (nowRow?.now) {
    try {
      const sender = await readSender(db, {
        organizationId: input.organizationId,
        projectId: input.projectId,
        environmentId,
        now: nowRow.now,
      });
      mail = { domain: sender.domain };
    } catch (error) {
      if (!(error instanceof MailScopeError)) throw error;
    }
  }

  const rawAiJurisdiction = aiRow?.jurisdiction;
  const lockedAiJurisdiction =
    rawAiJurisdiction === "eu" || rawAiJurisdiction === "any" ? rawAiJurisdiction : null;

  return {
    organizationId: input.organizationId,
    projectId: input.projectId,
    environmentId,
    environmentName: selected.name,
    region: selected.region,
    activeDeploymentId: selected.active_deployment_id,
    database:
      dbRow === undefined
        ? null
        : {
            physicalEnvironmentId: dbRow.physical_environment_id,
            registrationVersion: Number(dbRow.registration_version),
            region: dbRow.region,
          },
    storage:
      storageRow === undefined || !storageRow.data_environment_id
        ? null
        : {
            bucketName: storageRow.bucket_name,
            jurisdiction: storageRow.jurisdiction,
            quotaBytes: 1_073_741_824,
            dataEnvironmentId: storageRow.data_environment_id,
            blocked: Boolean(storageRow.data_change_blocked),
          },
    mail,
    browser:
      browserRow === undefined
        ? null
        : {
            organizationId: input.organizationId,
            projectId: input.projectId,
            environmentId,
            keySha256: browserRow.key_sha256,
            keyRevision: Number(browserRow.key_revision),
            deploymentId: browserRow.active_deployment_id,
            revisionId: browserRow.active_revision_id,
            ownershipVersion: Number(browserRow.ownership_version),
            billingEpochId: browserRow.active_billing_epoch_id,
          },
    lockedAiJurisdiction,
  };
}
