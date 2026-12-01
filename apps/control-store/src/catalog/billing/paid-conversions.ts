import { z } from "zod";
import { type CatalogContext, routeOrganization, ulid } from "../common.js";
import { exactInstant, workosUserId } from "../identity/shared.js";
import { ACTIVE_WORKSPACE_OWNER } from "../identity/workspace-owner-sql.js";
import { shiftStored } from "../../timestamps.js";

const scope = z.strictObject({ organizationId: ulid, userId: workosUserId, now: exactInstant });
const checkoutActor = scope.extend({ checkoutId: ulid });
const claim = scope.extend({
  provider: z.enum(["ga4", "openai_ads"]),
  eligibleSince: exactInstant,
});
const CLAIM_WINDOW_MS = 7 * 86_400_000;

/** Records the actual purchaser only for a newly requested live human checkout, before contacting Stripe. */
export async function recordPaidCheckoutActor(context: CatalogContext, raw: unknown) {
  const { organizationId, checkoutId, userId, now } = checkoutActor.parse(raw);
  const { db } = await routeOrganization(context, organizationId);
  await db
    .prepare(
      `INSERT INTO paid_checkout_conversions (organization_id,workos_user_id,checkout_id,started_at)
      SELECT ?1,?2,?3,?4 WHERE ${ACTIVE_WORKSPACE_OWNER}
      AND EXISTS (SELECT 1 FROM stripe_billing_customers WHERE organization_id=?1 AND mode='live' AND provider_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM credit_grant WHERE organization_id=?1 AND key LIKE 'invoice:%')
      ON CONFLICT(checkout_id) DO NOTHING`,
    )
    .bind(organizationId, userId, checkoutId, now)
    .run();
  return { recorded: true as const };
}

/** Consumes one provider's claim only with the payer's current owner authority and pre-payment consent. */
export async function claimFirstPaidConversion(context: CatalogContext, raw: unknown) {
  const { organizationId, userId, provider, now, eligibleSince } = claim.parse(raw);
  const { db } = await routeOrganization(context, organizationId);
  const column = provider === "ga4" ? "ga4_claimed_at" : "ads_claimed_at";
  const row = await db
    .prepare(
      `WITH acquisition AS (
        SELECT claimed_at,acquisition_creative,acquisition_context FROM signup_conversion_claims
        WHERE workos_user_id=?2 AND provider='ga4' AND ?6='ga4' AND claimed_at>=?4 AND claimed_at>=?7)
      UPDATE paid_checkout_conversions SET ${column}=?3
    WHERE organization_id=?1 AND workos_user_id=?2 AND ${column} IS NULL AND ${ACTIVE_WORKSPACE_OWNER}
    AND paid_at>=?4 AND paid_at>=?5 AND paid_at<=?3
    AND EXISTS (SELECT 1 FROM credit_grant g WHERE g.key=paid_checkout_conversions.grant_key
      AND g.organization_id=?1 AND g.paid_minor>0 AND g.reversed_micros=0)
    RETURNING receipt_id AS receiptId,value_minor AS valueMinor,
      (SELECT acquisition_creative FROM acquisition WHERE claimed_at<=paid_checkout_conversions.paid_at) AS creative,
      (SELECT acquisition_context FROM acquisition WHERE claimed_at<=paid_checkout_conversions.paid_at) AS context`,
    )
    .bind(
      organizationId,
      userId,
      now,
      eligibleSince,
      shiftStored(now, -CLAIM_WINDOW_MS),
      provider,
      shiftStored(now, -30 * 86_400_000),
    )
    .first<{
      receiptId: string;
      valueMinor: number;
      creative: string | null;
      context: string | null;
    }>();
  if (row === null) return null;
  return {
    receiptId: row.receiptId,
    valueMinor: row.valueMinor,
    currency: "USD" as const,
    ...(row.creative !== null && row.context !== null
      ? { acquisition_creative: row.creative, acquisition_context: row.context }
      : {}),
  };
}
