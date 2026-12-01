import { z } from "zod";
import type { D1Database } from "../../d1-types.js";
import { classifyFailure, guard } from "../../guards.js";
import { routeOrganization, sha256Hex, ulid, type CatalogContext } from "../common.js";
import { canonicalAuthorizationGuard } from "../projects/customer-projects-access.js";
import { integrationMutationGuards, mutationAuthority } from "./mutation-authority.js";

const scope = z.strictObject({
  organizationId: ulid,
  principalId: z.string().regex(/^user:user_[A-Za-z0-9_]{1,123}$/u),
  grantId: ulid,
  requestId: sha256Hex,
});
const lookup = scope.extend({ mutationAuthority: mutationAuthority.optional() });
const zone = z.enum(["eu1", "eu2", "we", "us1", "us2", "eu1-celonis", "us1-celonis"]);
const providerId = z.number().int().positive().safe();
const admission = scope.extend({
  inputDigest: sha256Hex,
  providerOrganizationId: providerId,
  teamId: providerId,
  zone,
  grantGeneration: z.number().int().positive().max(2147483647),
  mutationAuthority,
});
const completion = z.union([
  scope.extend({
    state: z.literal("created"),
    providerRequestId: z.uuid(),
    encryptedLink: z.strictObject({
      nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/u),
      ciphertext: z.string().regex(/^[A-Za-z0-9_-]{22,8192}$/u),
    }),
  }),
  scope.extend({ state: z.enum(["denied", "uncertain"]) }),
]);

const activeWorkspaceGrant = `FROM workspace_connection_grants g
  JOIN workspace_connection_attempts a USING(attempt_id)
  JOIN workspace_connection_handoffs h USING(handoff_hash)
  WHERE h.organization_id=?1 AND h.principal_id=?2 AND g.grant_id=?3 AND g.state='active'`;
const requestScope = "organization_id=?1 AND principal_id=?2 AND grant_id=?3 AND request_id=?4";

type RequestScope = z.output<typeof scope>;
type Row = {
  state: "running" | "created" | "denied" | "uncertain";
  inputDigest: string;
  providerOrganizationId: number;
  teamId: number;
  zone: z.output<typeof zone>;
  providerRequestId: string | null;
  nonce: string | null;
  ciphertext: string | null;
  createdAt: string;
};

function ownerGuards(db: D1Database, i: RequestScope) {
  return [
    canonicalAuthorizationGuard(db, {
      organizationId: i.organizationId,
      principalId: i.principalId,
      action: "integrations:manage",
    }),
    guard(
      db,
      "consent_changed",
      "EXISTS(SELECT 1 FROM revocations WHERE kind='user' AND resource_id=substr(?1,6))",
      [i.principalId],
    ),
  ];
}

/** Read status as the current workspace owner. Link custody also requires current caller authority. */
export async function readMakeCredentialRequest(context: CatalogContext, raw: unknown) {
  const i = lookup.parse(raw);
  const { db } = await routeOrganization(context, i.organizationId);
  try {
    const results = await db.batch([
      ...ownerGuards(db, i),
      ...(i.mutationAuthority === undefined
        ? []
        : integrationMutationGuards(db, { ...i, mutationAuthority: i.mutationAuthority })),
      db
        .prepare(
          `SELECT state,input_digest AS inputDigest,provider_organization_id AS providerOrganizationId,
            team_id AS teamId,zone,provider_request_id AS providerRequestId,
            CASE WHEN ?5=1 THEN link_nonce END AS nonce,
            CASE WHEN ?5=1 THEN link_ciphertext END AS ciphertext,created_at AS createdAt
          FROM make_credential_requests WHERE ${requestScope} AND EXISTS(SELECT 1 ${activeWorkspaceGrant})`,
        )
        .bind(
          i.organizationId,
          i.principalId,
          i.grantId,
          i.requestId,
          i.mutationAuthority === undefined ? 0 : 1,
        ),
    ]);
    const row = results.at(-1)?.results[0] as Row | undefined;
    if (!row) return null;
    const { providerRequestId, nonce, ciphertext, ...request } = row;
    return {
      ...request,
      ...(providerRequestId === null ? {} : { providerRequestId }),
      ...(nonce === null || ciphertext === null ? {} : { encryptedLink: { nonce, ciphertext } }),
    };
  } catch (error) {
    if (classifyFailure(error).kind === "guard") return null;
    throw error;
  }
}

/** Claims at most one external creation under the checked owner, delegation and grant generation. */
export async function admitMakeCredentialRequest(
  context: CatalogContext,
  raw: unknown,
): Promise<"admitted" | "existing" | "denied"> {
  const i = admission.parse(raw);
  const { db } = await routeOrganization(context, i.organizationId);
  try {
    const results = await db.batch([
      ...ownerGuards(db, i),
      ...integrationMutationGuards(db, i),
      guard(
        db,
        "consent_changed",
        `NOT EXISTS(SELECT 1 ${activeWorkspaceGrant} AND g.generation=?4)`,
        [i.organizationId, i.principalId, i.grantId, i.grantGeneration],
      ),
      db
        .prepare(
          `INSERT INTO make_credential_requests(organization_id,principal_id,grant_id,request_id,
            input_digest,provider_organization_id,team_id,zone,grant_generation,state,created_at)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'running',(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z'))
          ON CONFLICT(organization_id,principal_id,grant_id,request_id) DO NOTHING`,
        )
        .bind(
          i.organizationId,
          i.principalId,
          i.grantId,
          i.requestId,
          i.inputDigest,
          i.providerOrganizationId,
          i.teamId,
          i.zone,
          i.grantGeneration,
        ),
    ]);
    return results.at(-1)?.meta.changes === 1 ? "admitted" : "existing";
  } catch (error) {
    if (classifyFailure(error).kind === "guard") return "denied";
    throw error;
  }
}

/** Retains a dispatched outcome even if consent changed while Make processed the request. */
export async function finishMakeCredentialRequest(context: CatalogContext, raw: unknown) {
  const i = completion.parse(raw);
  const { db } = await routeOrganization(context, i.organizationId);
  const receipt = i.state === "created" ? i : undefined;
  const result = await db
    .prepare(
      `UPDATE make_credential_requests SET state=?5,provider_request_id=?6,link_nonce=?7,
        link_ciphertext=?8 WHERE ${requestScope} AND state='running'`,
    )
    .bind(
      i.organizationId,
      i.principalId,
      i.grantId,
      i.requestId,
      i.state,
      receipt?.providerRequestId ?? null,
      receipt?.encryptedLink.nonce ?? null,
      receipt?.encryptedLink.ciphertext ?? null,
    )
    .run();
  return result.meta.changes === 1;
}
