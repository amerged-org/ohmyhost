import { z } from "zod";
import type { D1Database, D1PreparedStatement } from "../../d1-types.js";
import { guard } from "../../guards.js";
import { canonicalAuthorizationGuard } from "../projects/customer-projects-access.js";
import { blocked } from "../storage-gateway/common.js";
import { currentDataEnvironment } from "../database/authority.js";
import { ROUTE_FROM } from "../gateway/facts.js";
import { activeGrantGuard } from "../identity/mcp-sql.js";
import { restrictionAllows } from "../identity/operation-delegations.js";
import {
  actorSchema,
  batch,
  epochGuard,
  fail,
  ownerScope,
  scopeVars,
  type Scope,
} from "./common.js";
export { actorSchema };
export async function authorizeJobActor(
  db: D1Database,
  scope: Scope,
  rawActor: z.input<typeof actorSchema>,
  access: "run" | "read" | "publish",
) {
  const actor = actorSchema.parse(rawActor),
    owner = await ownerScope(db, scope),
    guards: D1PreparedStatement[] = [epochGuard(db, scope, owner.billing_epoch_id)];
  const area = await db
    .prepare(`SELECT ${currentDataEnvironment("?1", "?2", "?3")} AS id`)
    .bind(...scopeVars(scope))
    .first<{ id: string | null }>();
  if (!area?.id) return fail("job_scope_denied");
  guards.push(
    guard(
      db,
      "owner_changed",
      `${currentDataEnvironment("?1", "?2", "?3")} IS NOT ?4 OR ${blocked("?1", "?2", "?3")}`,
      [...scopeVars(scope), area.id],
    ),
  );
  if (actor.appScope) {
    if (
      access === "publish" ||
      actor.delegation ||
      actor.principalId !== "deployment:" + actor.appScope.deploymentId
    )
      return fail("job_scope_denied");
    guards.push(
      guard(
        db,
        "consent_changed",
        `NOT EXISTS(SELECT 1 ${ROUTE_FROM} WHERE route.organization_id=?1 AND route.project_id=?2 AND route.environment_id=?3
      AND route.revision=(SELECT MAX(latest.revision) FROM shared_gateway_route_revisions latest WHERE latest.organization_id=?1 AND latest.project_id=?2 AND latest.environment_id=?3)
      AND route.active=1 AND candidate.product_deployment_id=?4 AND environment.active_deployment_id=?4
      AND EXISTS(SELECT 1 FROM json_each(route.egress_allowed_origins) WHERE value=?5))`,
        [...scopeVars(scope), actor.appScope.deploymentId, actor.appScope.origin],
      ),
    );
  } else {
    const action =
      access === "publish"
        ? "deployments:create"
        : access === "run"
          ? "projects:write"
          : "projects:read";
    const userId = actor.principalId.slice(5);
    if (!actor.principalId.startsWith("user:")) return fail("job_scope_denied");
    guards.push(
      canonicalAuthorizationGuard(db, { ...scope, principalId: actor.principalId, action }),
      guard(
        db,
        "consent_changed",
        `EXISTS(SELECT 1 FROM revocations r JOIN organizations o ON o.organization_id=?1
       WHERE r.kind='user' AND r.resource_id=?2 AND (r.workos_organization_id IS NULL OR r.workos_organization_id=o.workos_organization_id))`,
        [scope.organizationId, userId],
      ),
    );
    const d = actor.delegation;
    if (d) {
      if (
        d.secretSubmission ||
        d.action !== action ||
        !restrictionAllows(d.authorizationRestriction, { ...scope, action })
      )
        return fail("job_scope_denied");
      const identity = {
        organizationId: scope.organizationId,
        userId,
        clientId: d.clientId,
        consentHash: d.consentHash,
      };
      guards.push(activeGrantGuard(db, identity, scope.projectId, access === "publish", d.grantId));
    }
  }
  await batch(db, guards);
  return {
    region: owner.region,
    dataEnvironmentId: area.id,
    billingEpochId: owner.billing_epoch_id,
    guards,
  };
}
