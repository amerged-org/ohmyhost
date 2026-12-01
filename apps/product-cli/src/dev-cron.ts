import { normalizeCron } from "@ohmyhost/contracts/functions";
import {
  buildLocalEdgeWorkerEnv,
  createLocalEdgeEgressFetch,
  DevLocalError,
  loadLocalWorkerModule,
  readLocalOhmyhostConfig,
  readMergedLocalEnv,
  resolveLocalWorkerEntry,
  runWithScopedEgressFetch,
  type LocalWorkerModule,
} from "./dev-edge.js";

export interface DevCronTriggerResult {
  readonly cron: string;
  readonly scheduled_at: string;
  readonly status: "succeeded" | "failed";
  readonly duration_ms: number;
  readonly error_name?: string;
}

/**
 * Validates requested cron schedule(s) against `functions.crons` in `ohmyhost.yaml`
 * and triggers them either against a running `--edge` server (`--url`) or directly
 * against the local Worker module (`--entry`).
 */
export async function runDevCronTrigger(options: {
  readonly directory: string;
  readonly cron?: string;
  readonly all?: boolean;
  readonly url?: string;
  readonly entry?: string;
  readonly workerModule?: LocalWorkerModule;
  readonly environment?: "dev" | "prod";
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<readonly DevCronTriggerResult[]> {
  const config = await readLocalOhmyhostConfig(options.directory);
  const declared = config.functions?.crons ?? [];
  if (declared.length === 0) {
    throw new DevLocalError(
      "cron_not_declared",
      "ohmyhost.yaml does not declare any schedules under functions.crons.",
    );
  }

  let targets: readonly string[];
  if (options.all) {
    targets = declared;
  } else if (options.cron !== undefined) {
    let normalized: string;
    try {
      normalized = normalizeCron(options.cron);
    } catch {
      throw new DevLocalError(
        "cron_not_declared",
        `Invalid five-field cron expression '${options.cron}'.`,
      );
    }
    if (!declared.includes(normalized)) {
      throw new DevLocalError(
        "cron_not_declared",
        `Cron '${normalized}' is not declared in ohmyhost.yaml functions.crons (${declared.join(", ")}).`,
      );
    }
    targets = [normalized];
  } else {
    throw new DevLocalError("cron_not_declared", "Pass --cron '<expr>' or --all.");
  }

  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  if (options.url !== undefined) {
    let base: URL;
    try {
      base = new URL(options.url);
    } catch {
      throw new DevLocalError("dev_env_invalid", "Target --url must be a valid loopback URL.");
    }
    if (
      base.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname.toLowerCase())
    ) {
      throw new DevLocalError(
        "dev_env_invalid",
        "Target --url for local cron trigger must point to localhost / 127.0.0.1.",
      );
    }
    const results: DevCronTriggerResult[] = [];
    for (const cron of targets) {
      const started = Date.now();
      const targetUrl = new URL("/__scheduled", base.origin);
      targetUrl.searchParams.set("cron", cron);
      const response = await fetcher(new Request(targetUrl, { method: "POST" }));
      const durationMs = Date.now() - started;
      results.push({
        cron,
        scheduled_at: new Date(started).toISOString(),
        status: response.ok ? "succeeded" : "failed",
        duration_ms: durationMs,
        ...(response.ok ? {} : { error_name: `HTTP_${response.status}` }),
      });
    }
    return results;
  }

  const mergedEnv = await readMergedLocalEnv(options.directory, options.processEnv);
  const { workerEnv, bridgeOrigin } = await buildLocalEdgeWorkerEnv({
    env: mergedEnv,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const worker =
    options.workerModule ??
    (await loadLocalWorkerModule(await resolveLocalWorkerEntry(options.directory, options.entry)));
  const scheduledHandler = worker.scheduled;
  if (typeof scheduledHandler !== "function") {
    throw new DevLocalError(
      "dev_entry_not_found",
      "The Worker module does not export a scheduled(controller, env, ctx) handler.",
    );
  }
  const guardedFetch = createLocalEdgeEgressFetch({
    allowedOrigins: config.runtime.egress.allow,
    bridgeOrigin,
    ...(options.fetch === undefined ? {} : { upstreamFetch: options.fetch }),
  });

  const results: DevCronTriggerResult[] = [];
  for (const cron of targets) {
    const started = Date.now();
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(Promise.resolve(promise));
      },
      passThroughOnException() {},
    };
    try {
      await runWithScopedEgressFetch(guardedFetch, async () => {
        await scheduledHandler({ cron, scheduledTime: started, noRetry() {} }, workerEnv, ctx);
        await Promise.all(pending);
      });
      results.push({
        cron,
        scheduled_at: new Date(started).toISOString(),
        status: "succeeded",
        duration_ms: Date.now() - started,
      });
    } catch (error) {
      results.push({
        cron,
        scheduled_at: new Date(started).toISOString(),
        status: "failed",
        duration_ms: Date.now() - started,
        error_name: error instanceof Error ? error.name : "Error",
      });
    }
  }
  return results;
}
