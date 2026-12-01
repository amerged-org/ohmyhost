import { z } from "zod";
import { isUserSecretName } from "@ohmyhost/contracts/secret-names";

import type { D1Database } from "../../d1-types.js";
import { classifyFailure, guard } from "../../guards.js";
import { routeOrganization, sha256Hex, ulid, type CatalogContext } from "../common.js";
import {
  originatingCredential,
  originatingCredentialGuards,
} from "../connections/origin-credential.js";
import {
  canonicalAuthorizationCondition,
  canonicalAuthorizationGuard,
} from "../projects/customer-projects-access.js";

/**
 * The protected secret form of a signed-in CLI or a user API token. The row is the request: it keeps the caller's own
 * credential as an immutable origin (never a token value), the exact target and names, and the per-name results.
 */
const principal = z.string().regex(/^user:user_[A-Za-z0-9_]{1,123}$/u);
const names = z
  .array(z.string().refine(isUserSecretName))
  .min(1)
  .max(10)
  .refine((list) => new Set(list).size === list.length);
const result = z.enum(["saved", "failed", "unconfirmed"]);
export type SecretInputResult = z.output<typeof result>;

const create = z.strictObject({
  requestHash: sha256Hex,
  organizationId: ulid,
  projectId: ulid,
  environmentId: ulid,
  principalId: principal,
  credentialId: z.string().min(1).max(2048),
  origin: originatingCredential,
  names,
});
const consume = z.strictObject({ requestHash: sha256Hex, submissionId: ulid });
const complete = z.strictObject({
  requestHash: sha256Hex,
  submissionId: ulid,
  results: z.array(result).min(1).max(10),
});
const lookup = z.strictObject({ requestHash: sha256Hex });
const status = z.strictObject({
  requestHash: sha256Hex,
  organizationId: ulid,
  projectId: ulid,
  environmentId: ulid,
  principalId: principal,
});

type Row = {
  request_hash: string;
  organization_id: string;
  project_id: string;
  environment_id: string;
  environment_name: string;
  principal_id: string;
  credential_id: string;
  origin: string;
  names: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  submission_id: string | null;
  results: string | null;
  is_expired: number;
};

const now = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
/** The 24-hour life of the plain secret link. */
const expiry = "(strftime('%Y-%m-%dT%H:%M:%f','now','+24 hours')||'000Z')";
const userCurrent =
  "NOT EXISTS(SELECT 1 FROM revocations WHERE kind='user' AND resource_id=substr(?2,6))";
const currentProject = `EXISTS(SELECT 1 FROM projects p JOIN environments e ON e.organization_id=p.organization_id AND e.project_id=p.project_id AND e.environment_id=?4 JOIN billing_epochs b ON b.organization_id=p.organization_id AND b.project_id=p.project_id AND b.billing_epoch_id=p.active_billing_epoch_id AND b.ended_at IS NULL WHERE p.organization_id=?1 AND p.project_id=?3 AND p.owner_state='active' AND p.lifecycle_state='active'`;

function authorization(i: {
  organizationId: string;
  principalId: string;
  projectId: string;
  environmentId: string;
}) {
  const a = canonicalAuthorizationCondition({ ...i, action: "secrets:write" });
  return { sql: a.sql, params: a.params };
}

function view(row: Row) {
  return {
    requestHash: row.request_hash,
    organizationId: row.organization_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    principalId: row.principal_id,
    credentialId: row.credential_id,
    origin: originatingCredential.parse(JSON.parse(row.origin)),
    names: names.parse(JSON.parse(row.names)),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    submissionId: row.submission_id,
    results: row.results === null ? null : z.array(result).parse(JSON.parse(row.results)),
    expired: row.is_expired === 1,
  };
}
export type SecretInputRequest = ReturnType<typeof view>;

const SELECT = `SELECT *, (expires_at<=${now}) AS is_expired FROM secret_input_requests`;

/** A guard that fails the batch is a refusal of the caller's authority, not a store failure. */
function refusal(error: unknown): null {
  if (classifyFailure(error).kind === "guard") return null;
  throw error;
}

/**
 * Creates the request for one project, environment and one to ten names, only while the caller's origin and the user
 * still hold `secrets:write` on exactly that target. Answers the stored expiry, or null when the authority is gone.
 */
export async function createSecretInputRequest(
  context: CatalogContext,
  raw: unknown,
): Promise<{ readonly expiresAt: string; readonly environmentName: string } | null> {
  const i = create.parse(raw),
    { db } = await routeOrganization(context, i.organizationId),
    a = authorization(i);
  try {
    const results = await db.batch([
      ...originatingCredentialGuards(
        db,
        {
          organizationId: i.organizationId,
          principalId: i.principalId,
          credentialId: i.credentialId,
          action: "secrets:write",
          boundProjectId: i.projectId,
        },
        i.origin,
      ),
      db
        .prepare(
          `INSERT INTO secret_input_requests(request_hash,organization_id,project_id,environment_id,environment_name,principal_id,credential_id,origin,names,ownership_version,billing_epoch_id,created_at,expires_at) SELECT ?7,?1,?3,?4,e.name,?2,?8,?9,?10,p.ownership_version,p.active_billing_epoch_id,${now},${expiry} FROM projects p JOIN environments e ON e.organization_id=p.organization_id AND e.project_id=p.project_id AND e.environment_id=?4 JOIN billing_epochs b ON b.organization_id=p.organization_id AND b.project_id=p.project_id AND b.billing_epoch_id=p.active_billing_epoch_id AND b.ended_at IS NULL WHERE p.organization_id=?1 AND p.project_id=?3 AND p.owner_state='active' AND p.lifecycle_state='active' AND ${a.sql} AND ${userCurrent} RETURNING environment_name,expires_at`,
        )
        .bind(
          ...a.params,
          i.requestHash,
          i.credentialId,
          JSON.stringify(i.origin),
          JSON.stringify(i.names),
        ),
    ]);
    const row = results.at(-1)?.results[0] as
      | { environment_name: string; expires_at: string }
      | undefined;
    return row === undefined
      ? null
      : { expiresAt: row.expires_at, environmentName: row.environment_name };
  } catch (error) {
    return refusal(error);
  }
}

/** The request behind a link in any state; the form and its stale page read it without a sign-in. */
export async function readSecretInputRequest(
  context: CatalogContext,
  raw: unknown,
): Promise<SecretInputRequest | null> {
  const input = lookup.parse(raw),
    db = (await context.router.routeShard(0)).db,
    row = await db.prepare(`${SELECT} WHERE request_hash=?1`).bind(input.requestHash).first<Row>();
  return row ? view(row) : null;
}

/**
 * Spends the link once: only while it is unused and unexpired, its project and ownership epoch are unchanged, the user
 * is not revoked, still holds `secrets:write` on the exact target and the origin's local revocations do not apply.
 * The provider observation of the origin happens before this call.
 */
export async function consumeSecretInputRequest(
  context: CatalogContext,
  raw: unknown,
): Promise<SecretInputRequest | null> {
  const input = consume.parse(raw),
    row = await (await context.router.routeShard(0)).db
      .prepare(`${SELECT} WHERE request_hash=?1`)
      .bind(input.requestHash)
      .first<Row>();
  if (!row) return null;
  const current = view(row),
    { db } = await routeOrganization(context, current.organizationId),
    a = authorization({ ...current });
  try {
    const results = await db.batch([
      ...originatingCredentialGuards(
        db,
        {
          organizationId: current.organizationId,
          principalId: current.principalId,
          credentialId: current.credentialId,
          action: "secrets:write",
          boundProjectId: current.projectId,
        },
        current.origin,
      ),
      db
        .prepare(
          `UPDATE secret_input_requests SET consumed_at=${now}, submission_id=?8 WHERE request_hash=?7 AND principal_id=?2 AND consumed_at IS NULL AND expires_at>${now} AND ownership_version=(SELECT p.ownership_version FROM projects p WHERE p.organization_id=?1 AND p.project_id=?3) AND billing_epoch_id=(SELECT p.active_billing_epoch_id FROM projects p WHERE p.organization_id=?1 AND p.project_id=?3) AND ${currentProject}) AND ${a.sql} AND ${userCurrent} RETURNING request_hash`,
        )
        .bind(...a.params, input.requestHash, input.submissionId),
    ]);
    if (results.at(-1)?.results[0] === undefined) return null;
  } catch (error) {
    return refusal(error);
  }
  const consumed = await readSecretInputRequest(context, { requestHash: input.requestHash });
  return consumed?.submissionId === input.submissionId ? consumed : null;
}

/** Records the per-name results of the one submission that spent the link; a second record is refused. */
export async function completeSecretInputRequest(
  context: CatalogContext,
  raw: unknown,
): Promise<boolean> {
  const input = complete.parse(raw),
    db = (await context.router.routeShard(0)).db,
    row = await db
      .prepare("SELECT organization_id FROM secret_input_requests WHERE request_hash=?1")
      .bind(input.requestHash)
      .first<{ organization_id: string }>();
  if (!row) return false;
  const { db: organizationDb } = await routeOrganization(context, row.organization_id),
    updated = await organizationDb
      .prepare(
        `UPDATE secret_input_requests SET results=?3, completed_at=${now} WHERE request_hash=?1 AND submission_id=?2 AND consumed_at IS NOT NULL AND results IS NULL AND json_array_length(names)=json_array_length(?3) RETURNING request_hash`,
      )
      .bind(input.requestHash, input.submissionId, JSON.stringify(input.results))
      .first();
  return updated !== null;
}

/** The state read of the one user who created the request, for exactly the target the caller names. */
export async function readSecretInputRequestStatus(
  context: CatalogContext,
  raw: unknown,
): Promise<SecretInputRequest | null> {
  const input = status.parse(raw),
    { db } = await routeOrganization(context, input.organizationId),
    row = await db
      .prepare(
        `${SELECT} WHERE request_hash=?1 AND organization_id=?2 AND project_id=?3 AND environment_id=?4 AND principal_id=?5`,
      )
      .bind(
        input.requestHash,
        input.organizationId,
        input.projectId,
        input.environmentId,
        input.principalId,
      )
      .first<Row>();
  return row ? view(row) : null;
}

/**
 * Effect-time guards of one secret write made under a spent link: the user is not revoked and still holds
 * `secrets:write` on the exact target, the link was spent by this submission for this name and has no results yet,
 * and the session that created it has not been revoked locally.
 */
export function secretRequestEffectGuards(
  db: D1Database,
  input: {
    organizationId: string;
    principalId: string;
    projectId: string;
    environmentId: string;
    secretName: string;
    submission: { requestHash: string; id: string };
  },
) {
  const userId = input.principalId.startsWith("user:") ? input.principalId.slice(5) : "";
  if (!/^user_[A-Za-z0-9_]+$/u.test(userId)) return [guard(db, "consent_changed", "1")];
  return [
    guard(
      db,
      "consent_changed",
      "EXISTS (SELECT 1 FROM revocations WHERE kind='user' AND resource_id=?)",
      [userId],
    ),
    canonicalAuthorizationGuard(db, {
      organizationId: input.organizationId,
      principalId: input.principalId,
      projectId: input.projectId,
      environmentId: input.environmentId,
      action: "secrets:write",
    }),
    guard(
      db,
      "consent_changed",
      `NOT EXISTS(SELECT 1 FROM secret_input_requests h
         WHERE h.request_hash=?1 AND h.organization_id=?2 AND h.principal_id=?3
         AND h.project_id=?4 AND h.environment_id=?5
         AND h.consumed_at IS NOT NULL AND h.submission_id=?6 AND h.results IS NULL
         AND h.ownership_version=(SELECT p.ownership_version FROM projects p WHERE p.organization_id=?2 AND p.project_id=?4)
         AND h.billing_epoch_id=(SELECT p.active_billing_epoch_id FROM projects p WHERE p.organization_id=?2 AND p.project_id=?4)
         AND EXISTS(SELECT 1 FROM json_each(h.names) n WHERE n.value=?7)
         AND NOT EXISTS(SELECT 1 FROM revocations r WHERE r.kind='session'
           AND json_extract(h.origin,'$.kind')='session' AND r.resource_id=h.credential_id AND r.workos_user_id=?8))`,
      [
        input.submission.requestHash,
        input.organizationId,
        input.principalId,
        input.projectId,
        input.environmentId,
        input.submission.id,
        input.secretName,
        userId,
      ],
    ),
  ];
}
