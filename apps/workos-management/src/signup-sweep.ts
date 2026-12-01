import { requireControlRuntimeBinding } from "./d1-identity-port.js";
import { createD1OnboardingPersistence } from "./d1-onboarding-port.js";
import { SUCCESSFUL_AUTHENTICATION_EVENTS } from "./growth-identity.js";
import { OrganizationOnboardingError } from "./onboarding-error.js";
import { createWorkosOrganizationOnboarding } from "./organization-onboarding.js";
import { readJson } from "./workos-readonly-transport.js";

const SIGNUP_SWEEP_PAGE_SIZE = 20;
const SIGNUP_SWEEP_MAX_PAGES = 10;
const SIGNUP_SWEEP_REFERRAL_GRACE_MS = 3 * 60_000;
const SIGNUP_SWEEP_MAX_RETRIES = 5;
const SIGNUP_SWEEP_BUDGET_MS = 20_000;
const SIGNUP_SWEEP_RETRY_BUDGET_MS = 5_000;
const EVENT_CURSOR = /^[A-Za-z0-9_-]{1,200}$/u;
const EVENT_TYPES = [
  ...SUCCESSFUL_AUTHENTICATION_EVENTS,
  "authentication.email_verification_succeeded",
];

interface SignupSweepBinding {
  readWorkosSignupSweep(input: { limit: number }): Promise<{
    cursor: string | null;
    retries: { userId: string; lastAttemptAt: string }[];
  }>;
  advanceWorkosSignupSweep(input: {
    after: string | null;
    eventId: string;
    retryUserId: string | null;
    attemptedAt: string;
  }): Promise<boolean>;
  recordWorkosSignupRetry(input: {
    userId: string;
    lastAttemptAt: string;
    attemptedAt: string;
    succeeded: boolean;
  }): Promise<void>;
}

type SweepInput = Pick<
  Parameters<typeof createWorkosOrganizationOnboarding>[0],
  "credential" | "clock" | "ids" | "fetcher"
> & { runtime: unknown };

interface SignupEvent {
  id?: unknown;
  created_at?: unknown;
  event?: unknown;
  data?: { user_id?: unknown };
}

async function readEvents(input: SweepInput, after: string | null, deadline: AbortSignal) {
  const url = new URL("https://api.workos.com/events");
  url.searchParams.set("events", EVENT_TYPES.join(","));
  url.searchParams.set("limit", String(SIGNUP_SWEEP_PAGE_SIZE));
  if (after !== null) url.searchParams.set("after", after);
  const response = await input.fetcher(
    new Request(url, {
      headers: { authorization: `Bearer ${input.credential}` },
      redirect: "manual",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
    }),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("workos_signup_events_unavailable");
  }
  const body = (await readJson(response, 2_000_000)) as {
    data?: unknown;
    list_metadata?: { after?: unknown };
  } | null;
  if (!Array.isArray(body?.data)) throw new Error("workos_signup_events_invalid");
  const next = body.list_metadata?.after;
  return {
    events: body.data as (SignupEvent | null)[],
    nextCursor: typeof next === "string" && EVENT_CURSOR.test(next) ? next : null,
  };
}

/** Checkpoint the event position and any transient failure after observing the current WorkOS account. */
export async function sweepWorkosSignups(input: SweepInput): Promise<void> {
  const binding = requireControlRuntimeBinding(input.runtime) as unknown as SignupSweepBinding;
  const persistence = createD1OnboardingPersistence(input.runtime);
  const deadline = AbortSignal.timeout(SIGNUP_SWEEP_BUDGET_MS);
  const referralCutoff = input.clock.now().getTime() - SIGNUP_SWEEP_REFERRAL_GRACE_MS;
  const state = await binding.readWorkosSignupSweep({ limit: SIGNUP_SWEEP_MAX_RETRIES });
  const retriesNeeded = new Map<string, boolean>();
  const needsRetry = async (userId: string, sweepDeadline: AbortSignal) => {
    const earlier = retriesNeeded.get(userId);
    if (earlier !== undefined) return earlier;
    let retry = false;
    try {
      await createWorkosOrganizationOnboarding({
        ...input,
        persistence,
        sweepDeadline,
      }).ensureConnectInitialWorkspace({ userId });
    } catch (error) {
      // Only final onboarding refusals leave the retry list; anything unexpected is retried
      // later so one user's failure never holds the cursor for everyone else.
      retry =
        !(error instanceof OrganizationOnboardingError) || error.code === "service_unavailable";
    }
    retriesNeeded.set(userId, retry);
    return retry;
  };

  // Read retries before events so newly queued failures wait until the next tick.
  const retryDeadline = AbortSignal.any([
    deadline,
    AbortSignal.timeout(SIGNUP_SWEEP_RETRY_BUDGET_MS),
  ]);
  for (const retry of state.retries) {
    if (retryDeadline.aborted) break;
    await binding.recordWorkosSignupRetry({
      ...retry,
      succeeded: !(await needsRetry(retry.userId, retryDeadline)),
      attemptedAt: input.clock.now().toISOString(),
    });
  }

  let after = state.cursor;
  const checkpoint = async (eventId: string, retryUserId: string | null) => {
    const advanced = await binding.advanceWorkosSignupSweep({
      after,
      eventId,
      retryUserId,
      attemptedAt: input.clock.now().toISOString(),
    });
    if (advanced) after = eventId;
    return advanced;
  };
  for (let page = 0; page < SIGNUP_SWEEP_MAX_PAGES && !deadline.aborted; page++) {
    const pageStart = after;
    const { events, nextCursor } = await readEvents(input, after, deadline);
    if (events.length === 0) return;
    let checkpointed = 0;
    for (const event of events) {
      if (deadline.aborted) return;
      const createdAt = typeof event?.created_at === "string" ? Date.parse(event.created_at) : NaN;
      // WorkOS returns oldest first. Keep recent events behind the cursor for portal attribution.
      if (createdAt >= referralCutoff) return;
      const eventId = event?.id;
      if (typeof eventId !== "string" || !EVENT_CURSOR.test(eventId) || eventId === after) continue;
      const userId = event?.data?.user_id;
      const retryUserId =
        Number.isFinite(createdAt) &&
        typeof event?.event === "string" &&
        EVENT_TYPES.includes(event.event) &&
        typeof userId === "string" &&
        /^user_[A-Za-z0-9_]{1,123}$/u.test(userId) &&
        (await needsRetry(userId, deadline))
          ? userId
          : null;
      if (!(await checkpoint(eventId, retryUserId))) return;
      if (++checkpointed === SIGNUP_SWEEP_PAGE_SIZE) break;
    }
    if (after === pageStart) {
      // A page of malformed events can still carry a usable provider continuation.
      if (nextCursor === null || nextCursor === after || !(await checkpoint(nextCursor, null)))
        return;
    }
    if (nextCursor === null && events.length < SIGNUP_SWEEP_PAGE_SIZE) return;
  }
}
