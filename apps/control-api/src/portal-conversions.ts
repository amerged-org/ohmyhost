import { sealData, unsealData } from "iron-session";
import { z } from "zod";

const signupCookie = "__Host-omh-signup-receipt";
const signupLifetime = 300;
export const clearSignupReceipt =
  signupCookie + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
const week = 7 * 24 * 60 * 60 * 1000;
const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const campaignSchema = z.strictObject({
  utm_source: z.literal("chatgpt"),
  utm_medium: z.literal("paid"),
  utm_campaign: z.literal("ohmyho_kampagne"),
  utm_source_platform: z.literal("chatgpt_ads"),
  utm_content: z.enum([
    "publish_with_ohmyhost",
    "supabase_just_for_postgres",
    "keep_nextjs_leave_vercel",
    "one_tiny_app_three_bills",
    "vercel_supabase_alternative",
  ]),
  utm_id: z.string().regex(/^cmpn_[a-f0-9]{32}$/u),
  utm_term: z
    .enum(["stack_switchers", "business_apps", "indie_builders", "broad_control"])
    .optional(),
});
const signupProof = z.strictObject({
  purpose: z.literal("initial_workspace_signup_v1"),
  receiptId: uuid,
  userId: z.string(),
  organizationId: z.string(),
  issuedAt: z.number().int(),
  consentSince: z.number().int().nullable(),
  campaign: campaignSchema.optional(),
});
const paidProof = z.strictObject({
  receiptId: uuid,
  currency: z.literal("USD"),
  valueMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  acquisition_creative: campaignSchema.shape.utm_content.optional(),
  acquisition_context: campaignSchema.shape.utm_term,
});
export interface PaidClaimInput {
  userId: string;
  organizationId: string;
  provider: "ga4" | "openai_ads";
  now: string;
  eligibleSince: string;
}
export type ClaimSignup = (input: Omit<PaidClaimInput, "eligibleSince">) => Promise<unknown>;
export type ClaimFirstPaid = (input: PaidClaimInput) => Promise<unknown>;
type GaReceipt =
  | { event: "sign_up"; receipt_id: string; campaign?: z.infer<typeof campaignSchema> }
  | {
      event: "purchase";
      receipt_id: string;
      currency: "USD";
      value: number;
      acquisition_creative?: string;
      acquisition_context?: string;
    };

function cookieValue(cookies: string | null, name: string) {
  const matches = (cookies ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(name + "="));
  return matches.length === 1 ? matches[0]?.slice(name.length + 1) : undefined;
}
function conversionConsent(cookies: string | null, now: number) {
  if (cookieValue(cookies, "omh_ga_conversions") !== "v1.granted") return null;
  const value = cookieValue(cookies, "omh_ga_conversions_since") ?? "";
  if (!/^[1-9]\d{12}$/u.test(value)) return null;
  const since = Number(value);
  return since <= now ? since : null;
}
export function hasSignupReceipt(cookies: string | null) {
  return cookieValue(cookies, signupCookie) !== undefined;
}
export async function issueSignupReceipt(
  password: string,
  userId: string,
  organizationId: string,
  now: number,
  cookies: string | null,
  utm?: Record<string, string>,
) {
  const consentSince = conversionConsent(cookies, now);
  // Signup attribution may contain arbitrary customer text. Only the fixed public ad vocabulary may leave the portal.
  const campaign = consentSince === null ? undefined : campaignSchema.safeParse(utm).data;
  const payload = {
    purpose: "initial_workspace_signup_v1",
    receiptId: crypto.randomUUID(),
    userId,
    organizationId,
    issuedAt: now,
    consentSince,
    ...(campaign === undefined ? {} : { campaign }),
  };
  const sealed = await sealData(payload, { password, ttl: signupLifetime });
  return (
    signupCookie +
    "=" +
    sealed +
    "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" +
    signupLifetime
  );
}
export function conversionPorts(binding: unknown): {
  claimFirstPaidConversion?: ClaimFirstPaid;
  claimInitialSignupConversion?: ClaimSignup;
} {
  if (!binding || typeof binding !== "object") return {};
  const ports = binding as {
    claimFirstPaidConversion?: ClaimFirstPaid;
    claimInitialSignupConversion?: ClaimSignup;
  };
  return {
    ...(typeof ports.claimFirstPaidConversion === "function"
      ? {
          claimFirstPaidConversion: ports.claimFirstPaidConversion.bind(ports),
        }
      : {}),
    ...(typeof ports.claimInitialSignupConversion === "function"
      ? {
          claimInitialSignupConversion: ports.claimInitialSignupConversion.bind(ports),
        }
      : {}),
  };
}

export async function collectPortalConversions(input: {
  cookies: string | null;
  password: string;
  userId: string;
  organizationId: string | null;
  now: number;
  claimPaid?: ClaimFirstPaid;
  claimSignup?: ClaimSignup;
}) {
  const { cookies, password, userId, organizationId, now, claimPaid, claimSignup } = input;
  const since = conversionConsent(cookies, now);
  const ga: GaReceipt[] = [];
  const openai: ("registration_completed" | "subscription_created")[] = [];
  const raw = cookieValue(cookies, signupCookie);
  let retrySignup = false;
  let retryPaid = false;
  if (raw) {
    let proof: z.infer<typeof signupProof> | undefined;
    try {
      proof = signupProof.safeParse(await unsealData(raw, { password, ttl: signupLifetime })).data;
    } catch {
      /* Expired or unrecognized receipts carry no verified signup. */
    }
    if (
      proof &&
      proof.userId === userId &&
      proof.issuedAt <= now &&
      now - proof.issuedAt < signupLifetime * 1000
    ) {
      const claim = async (provider: PaidClaimInput["provider"]) => {
        const claimed = await claimSignup?.({
          organizationId: proof.organizationId,
          userId,
          provider,
          now: new Date(now).toISOString(),
        }).catch(() => undefined);
        if (typeof claimed !== "boolean") retrySignup = true;
        return claimed === true;
      };
      if (await claim("openai_ads")) openai.push("registration_completed");
      if (
        since !== null &&
        since === proof.consentSince &&
        since <= proof.issuedAt &&
        (await claim("ga4"))
      )
        ga.push({
          event: "sign_up",
          receipt_id: proof.receiptId,
          ...(proof.campaign ? { campaign: proof.campaign } : {}),
        });
    }
  }
  if (claimPaid && organizationId) {
    // Both channels have independent atomic claims. An unavailable source cannot affect the user's account operation.
    const claim = async (provider: PaidClaimInput["provider"], eligibleSince: number) => {
      const result = await claimPaid({
        provider,
        userId,
        organizationId,
        now: new Date(now).toISOString(),
        eligibleSince: new Date(eligibleSince).toISOString(),
      }).catch(() => undefined);
      if (result === null) return undefined;
      const parsed = paidProof.safeParse(result);
      if (!parsed.success) retryPaid = true;
      return parsed.data;
    };
    const [openaiPaid, gaPaid] = await Promise.all([
      claim("openai_ads", now - week),
      since === null ? undefined : claim("ga4", since),
    ]);
    if (openaiPaid) openai.push("subscription_created");
    if (gaPaid)
      ga.push({
        event: "purchase",
        receipt_id: gaPaid.receiptId,
        currency: gaPaid.currency,
        value: gaPaid.valueMinor / 100,
        ...(gaPaid.acquisition_creative && gaPaid.acquisition_context
          ? {
              acquisition_creative: gaPaid.acquisition_creative,
              acquisition_context: gaPaid.acquisition_context,
            }
          : {}),
      });
  }
  return { openai, ga, retrySignup, retryPaid };
}
