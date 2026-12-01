import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { DevLocalError, readMergedLocalEnv } from "./dev-edge.js";

export type DevWebhookKind = "database" | "mail";

export interface DevWebhookReplayResult {
  readonly webhook_id: string;
  readonly kind: DevWebhookKind;
  readonly event_type: string;
  readonly url: string;
  readonly status: number;
  readonly ok: boolean;
  readonly duration_ms: number;
}

/**
 * Signs a webhook body using the exact Standard Webhooks HMAC-SHA256 format verified by
 * `@amerged/ohmyhost-runtime`'s `verifyMailWebhook` and database watch webhooks:
 * `v1,<base64(HMAC-SHA256(key, "${id}.${timestamp}.${body}"))>`.
 */
export function signStandardWebhook(input: {
  readonly id: string;
  readonly timestamp: string;
  readonly body: string;
  readonly secret: string;
}): string {
  const key = /^whsec_[A-Za-z0-9+/]{43}=$/u.test(input.secret)
    ? Buffer.from(input.secret.slice(6), "base64")
    : Buffer.from(input.secret, "utf8");
  const digest = createHmac("sha256", key)
    .update(`${input.id}.${input.timestamp}.${input.body}`)
    .digest("base64");
  return `v1,${digest}`;
}

/** Builds a realistic default payload for database watch or inbound mail webhook replay. */
export function buildDefaultWebhookPayload(input: {
  readonly kind: DevWebhookKind;
  readonly eventType: string;
  readonly webhookId: string;
  readonly now: Date;
}): string {
  const iso = input.now.toISOString();
  if (input.kind === "mail") {
    return JSON.stringify({
      type: input.eventType,
      id: input.webhookId,
      received_at: iso,
      from: "sender@example.test",
      to: ["inbox@mail.example.test"],
      subject: "Local webhook replay test",
    });
  }
  return JSON.stringify({
    id: input.webhookId,
    type: input.eventType,
    occurred_at: iso,
    data: {
      schema: "public",
      table: input.eventType.startsWith("data.") ? input.eventType.slice(5) : "items",
      operation: "insert",
      row: { id: "local_replay_1" },
    },
  });
}

/**
 * Sends a signed database-watch or inbound-mail webhook payload to a local loopback URL,
 * reading the signing secret only from env or stdin and never echoing it.
 */
export async function runDevWebhookReplay(options: {
  readonly directory: string;
  readonly kind: DevWebhookKind;
  readonly url: string;
  readonly eventType?: string;
  readonly secretEnv?: string;
  readonly secretValue?: string;
  readonly payloadFile?: string;
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
}): Promise<DevWebhookReplayResult> {
  let target: URL;
  try {
    target = new URL(options.url);
  } catch {
    throw new DevLocalError("webhook_target_invalid", "Webhook replay --url must be a valid URL.");
  }
  if (
    target.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname.toLowerCase())
  ) {
    throw new DevLocalError(
      "webhook_target_invalid",
      "Webhook replay --url must point to a local loopback host (http://127.0.0.1:<port> or http://localhost:<port>).",
    );
  }

  let secret = options.secretValue;
  if (secret === undefined) {
    const envName =
      options.secretEnv ??
      (options.kind === "mail"
        ? "OHMYHOST_MAIL_WEBHOOK_SECRET"
        : "OHMYHOST_DATABASE_WEBHOOK_SECRET");
    const env = await readMergedLocalEnv(options.directory, options.processEnv);
    secret = env[envName]?.trim();
    if (!secret) {
      throw new DevLocalError(
        "webhook_secret_missing",
        `Webhook signing secret is not set. Set ${envName} in .env.local, pass --secret-env <VAR>, or pipe it via --stdin.`,
      );
    }
  }

  const now = (options.now ?? (() => new Date()))();
  const webhookId = `msg_${randomBytes(12).toString("hex")}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const eventType =
    options.eventType ?? (options.kind === "mail" ? "email.received" : "data.example");

  let body: string;
  if (options.payloadFile !== undefined) {
    try {
      const raw = await readFile(resolve(options.directory, options.payloadFile), "utf8");
      JSON.parse(raw);
      body = raw;
    } catch {
      throw new DevLocalError(
        "webhook_payload_invalid",
        `Payload file ${options.payloadFile} could not be read as valid JSON.`,
      );
    }
  } else {
    body = buildDefaultWebhookPayload({ kind: options.kind, eventType, webhookId, now });
  }

  const signature = signStandardWebhook({ id: webhookId, timestamp, body, secret });
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const started = Date.now();
  const response = await fetcher(
    new Request(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": timestamp,
        "webhook-signature": signature,
      },
      body,
    }),
  );
  try {
    await response.body?.cancel();
  } catch {
    // Ignore body cancellation failure.
  }
  return {
    webhook_id: webhookId,
    kind: options.kind,
    event_type: eventType,
    url: target.toString(),
    status: response.status,
    ok: response.ok,
    duration_ms: Date.now() - started,
  };
}
