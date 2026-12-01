import { DurableObject } from "cloudflare:workers";
import {
  normalizeBrowserDuration,
  type BrowserBillingScope,
  type BrowserGatewayRuntime,
} from "@ohmyhost/platform";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 64;
interface RetryState {
  readonly recordedAt: number;
  readonly attempts: number;
}
const SETTLE_TIMEOUT_MS = 10_000;
export interface BrowserMeasurement {
  readonly scope: BrowserBillingScope;
  readonly reservationId: string;
  readonly browserMs: string | null;
}
interface JournalEnvironment {
  readonly BROWSER_RUNTIME: BrowserGatewayRuntime;
}
function measurement(raw: unknown): BrowserMeasurement {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).sort().join(",") !== "browserMs,reservationId,scope"
  )
    throw new TypeError("invalid browser measurement");
  const value = raw as Record<string, unknown>,
    scope = value["scope"];
  if (
    typeof scope !== "object" ||
    scope === null ||
    Array.isArray(scope) ||
    Object.keys(scope).sort().join(",") !== "environmentId,organizationId,projectId"
  )
    throw new TypeError("invalid browser measurement");
  const ids = scope as Record<string, unknown>;
  if (
    [ids["organizationId"], ids["projectId"], ids["environmentId"], value["reservationId"]].some(
      (id) => typeof id !== "string" || !ULID.test(id),
    )
  )
    throw new TypeError("invalid browser measurement");
  const ms = value["browserMs"];
  if (ms !== null && (typeof ms !== "string" || normalizeBrowserDuration(ms) !== ms))
    throw new TypeError("invalid browser measurement");
  return {
    scope: {
      organizationId: ids["organizationId"] as string,
      projectId: ids["projectId"] as string,
      environmentId: ids["environmentId"] as string,
    },
    reservationId: value["reservationId"] as string,
    browserMs: ms as string | null,
  };
}
/** A content-free receipt and its alarm are one durable transaction; no HTML, PDF or key is stored. */
export class BrowserSettlementJournal extends DurableObject<JournalEnvironment> {
  async record(raw: unknown): Promise<void> {
    const job = measurement(raw);
    if (this.ctx.id.name !== job.reservationId)
      throw new TypeError("invalid browser journal identity");
    await this.ctx.storage.transaction(async (tx) => {
      const existing = await tx.get<BrowserMeasurement>("measurement");
      const now = Date.now();
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(job))
          throw new Error("browser measurement conflict");
      } else {
        await tx.put("measurement", job);
        await tx.put("retry", { recordedAt: now, attempts: 0 });
      }
      await tx.setAlarm(now + 1_000);
    });
  }
  async clear(): Promise<void> {
    await Promise.all([this.ctx.storage.deleteAll(), this.ctx.storage.deleteAlarm()]);
  }
  async alarm(): Promise<void> {
    const raw = await this.ctx.storage.transaction(async (tx) => {
      const job = await tx.get<BrowserMeasurement>("measurement");
      if (job === undefined) return;
      const now = Date.now();
      const { recordedAt, attempts } = (await tx.get<RetryState>("retry")) ?? {
        recordedAt: now,
        attempts: 0,
      };
      const expiresAt = recordedAt + MAX_AGE_MS;
      if (now >= expiresAt || attempts >= MAX_ATTEMPTS) return null;
      // Persist the next attempt before touching Core, so a hung RPC cannot consume the only alarm.
      const delay = Math.min(RETRY_MS * 2 ** attempts, MAX_RETRY_MS);
      await tx.put("retry", { recordedAt, attempts: attempts + 1 });
      await tx.setAlarm(Math.min(now + delay, expiresAt));
      return job;
    });
    if (raw === undefined) return;
    if (raw === null) {
      console.warn(
        JSON.stringify({
          event: "browser_journal_abandoned",
          reason: "retry_limit",
          reservationId: this.ctx.id.name,
        }),
      );
      await this.clear();
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.env.BROWSER_RUNTIME.settle(measurement(raw)),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            // Resetting the object cancels its pending RPC; the separately persisted next alarm survives.
            this.ctx.abort("browser settlement timeout", { retryAlarm: false });
            reject(new Error("browser settlement timeout"));
          }, SETTLE_TIMEOUT_MS);
        }),
      ]);
      if (!result.settled && result.reason === "unknown_reservation") {
        console.warn(
          JSON.stringify({
            event: "browser_journal_abandoned",
            reason: result.reason,
            reservationId: raw.reservationId,
          }),
        );
        await this.clear();
      } else if (result.settled || result.reason === "already_resolved") {
        await this.clear();
      }
    } catch {
      /* The next alarm was already persisted; no customer data is logged. */
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}
