import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseOhmyhostConfigYaml, type OhmyhostConfig } from "@ohmyhost/contracts";
import { classifyPlatformGatewayHostname } from "@ohmyhost/contracts/platform-origins";

const egressFetchContext = new AsyncLocalStorage<typeof globalThis.fetch>();
let activeGuardedServers = 0;
let originalGlobalFetch: typeof globalThis.fetch | null = null;

function installGlobalEgressDispatcher(): () => void {
  if (activeGuardedServers === 0) {
    originalGlobalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const scoped = egressFetchContext.getStore();
      if (scoped !== undefined) return scoped(input, init);
      return (originalGlobalFetch as typeof globalThis.fetch)(input, init);
    }) as typeof globalThis.fetch;
  }
  activeGuardedServers += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGuardedServers -= 1;
    if (activeGuardedServers === 0 && originalGlobalFetch !== null) {
      globalThis.fetch = originalGlobalFetch;
      originalGlobalFetch = null;
    }
  };
}

/** Runs `fn` (including any `waitUntil` continuations started inside it) under a scoped egress fetch guard. */
export function runWithScopedEgressFetch<T>(
  guardedFetch: typeof globalThis.fetch,
  fn: () => Promise<T> | T,
): Promise<T> {
  const release = installGlobalEgressDispatcher();
  return Promise.resolve()
    .then(() => egressFetchContext.run(guardedFetch, fn))
    .finally(release);
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const API_TOKEN = /^[A-Za-z0-9._-]{16,256}$/u;
const DEFAULT_API_ORIGIN = "https://app.ohmyho.st";
const DEV_API_ORIGIN = "https://dev.app.ohmyho.st";
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

export class DevLocalError extends Error {
  public constructor(
    public readonly code:
      | "dev_config_invalid"
      | "dev_entry_not_found"
      | "dev_env_invalid"
      | "cron_not_declared"
      | "webhook_target_invalid"
      | "webhook_secret_missing"
      | "webhook_payload_invalid",
    message: string,
  ) {
    super(message);
  }
}

export interface LocalWorkerModule {
  readonly fetch?: (
    request: Request,
    env: Record<string, unknown>,
    ctx: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void },
  ) => Promise<Response> | Response;
  readonly scheduled?: (
    controller: { readonly cron: string; readonly scheduledTime: number; noRetry(): void },
    env: Record<string, unknown>,
    ctx: { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void },
  ) => Promise<void> | void;
}

/** Reads and validates the repository's canonical `ohmyhost.yaml`. */
export async function readLocalOhmyhostConfig(directory: string): Promise<OhmyhostConfig> {
  const configPath = resolve(directory, "ohmyhost.yaml");
  let info;
  try {
    info = await stat(configPath);
  } catch {
    throw new DevLocalError(
      "dev_config_invalid",
      `ohmyhost.yaml was not found in ${directory}. Run from your project root or pass --directory.`,
    );
  }
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) {
    throw new DevLocalError(
      "dev_config_invalid",
      "ohmyhost.yaml must be a regular file <= 64 KiB.",
    );
  }
  const source = await readFile(configPath, "utf8");
  try {
    return parseOhmyhostConfigYaml(source);
  } catch (error) {
    throw new DevLocalError(
      "dev_config_invalid",
      error instanceof Error ? error.message : "ohmyhost.yaml is invalid.",
    );
  }
}

/** Non-destructively reads `.env.local` (if present) and overlays `processEnv` on top. */
export async function readMergedLocalEnv(
  directory: string,
  processEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Readonly<Record<string, string | undefined>>> {
  const merged: Record<string, string | undefined> = {};
  const envLocalPath = resolve(directory, ".env.local");
  try {
    const content = await readFile(envLocalPath, "utf8");
    for (const rawLine of content.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      merged[key] = value;
    }
  } catch {
    // `.env.local` is optional when variables are already exported in the shell.
  }
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) merged[key] = value;
  }
  return Object.freeze(merged);
}

/**
 * Local parity mirror of `apps/wfp-dispatch/src/outbound.ts`:
 * allows the W57 Cloud Runtime Bridge origin and declared `runtime.egress.allow` origins,
 * refuses Neon hosts, unlisted origins, and redirects with the exact hosted error text.
 */
export function createLocalEdgeEgressFetch(options: {
  readonly allowedOrigins: readonly string[];
  readonly bridgeOrigin: string;
  readonly upstreamFetch?: typeof globalThis.fetch;
}): typeof globalThis.fetch {
  const upstream = options.upstreamFetch ?? globalThis.fetch.bind(globalThis);
  const allowed = new Set<string>([...options.allowedOrigins, options.bridgeOrigin]);
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    let target: URL;
    try {
      target = new URL(request.url);
    } catch {
      return new Response("Outbound request blocked: the request URL is invalid.", {
        status: 403,
        headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
      });
    }
    const host = target.hostname.toLowerCase().replace(/\.+$/u, "");
    if (["neon.tech", "neon.com"].some((d) => host === d || host.endsWith(`.${d}`))) {
      return new Response("Outbound request blocked: this database provider is unavailable.", {
        status: 403,
        headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (
      target.origin !== options.bridgeOrigin &&
      classifyPlatformGatewayHostname(target.hostname) !== null
    ) {
      return new Response(
        `Outbound request blocked: ${target.origin} is a platform gateway host; use the local Cloud Runtime Bridge bindings from resolveOhMyHostEnv.`,
        {
          status: 403,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        },
      );
    }
    if (!allowed.has(target.origin)) {
      return new Response(
        `Outbound request blocked: ${target.origin} is not listed in runtime.egress.allow in ohmyhost.yaml. Add that exact HTTPS origin, commit and deploy; a retry fails again.`,
        {
          status: 403,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        },
      );
    }
    const response = await upstream(new Request(request, { redirect: "manual" }));
    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation failure.
      }
      const locationHeader = response.headers.get("location");
      let locationOrigin: string | null = null;
      if (locationHeader !== null) {
        try {
          locationOrigin = new URL(locationHeader, target).origin;
        } catch {
          locationOrigin = null;
        }
      }
      return new Response(
        `${target.origin} answered ${response.status}${locationOrigin === null ? "" : ` redirecting to ${locationOrigin}`}; ohmyho.st follows no redirect. Call the final URL directly and list its origin in runtime.egress.allow.`,
        {
          status: 502,
          headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
        },
      );
    }
    return response;
  }) as typeof globalThis.fetch;
}

/** Synthesizes the W57 Cloud Runtime Bridge worker `env` bindings from local env vars. */
export async function buildLocalEdgeWorkerEnv(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly environment?: "dev" | "prod";
  readonly aiJurisdiction?: "any" | "eu";
  readonly fetch?: typeof globalThis.fetch;
}): Promise<{ readonly workerEnv: Record<string, unknown>; readonly bridgeOrigin: string }> {
  const token = options.env["OHMYHOST_API_TOKEN"]?.trim() ?? "";
  const projectId = options.env["OHMYHOST_PROJECT_ID"]?.trim() ?? "";
  if (!API_TOKEN.test(token)) {
    throw new DevLocalError(
      "dev_env_invalid",
      "OHMYHOST_API_TOKEN is missing or malformed; set OHMYHOST_API_TOKEN and OHMYHOST_PROJECT_ID in .env.local.",
    );
  }
  if (!ULID.test(projectId)) {
    throw new DevLocalError(
      "dev_env_invalid",
      "OHMYHOST_PROJECT_ID is missing or not a valid ULID; set OHMYHOST_PROJECT_ID in .env.local.",
    );
  }
  const rawOrigin =
    options.env["OHMYHOST_API_ORIGIN"]?.trim() ||
    (options.env["OHMYHOST_PLATFORM_ENVIRONMENT"] === "development"
      ? DEV_API_ORIGIN
      : DEFAULT_API_ORIGIN);
  let bridgeOrigin: string;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "https:") throw new Error();
    bridgeOrigin = parsed.origin;
  } catch {
    throw new DevLocalError("dev_env_invalid", "OHMYHOST_API_ORIGIN must be a valid https origin.");
  }
  const envSelector =
    options.environment ??
    (options.env["OHMYHOST_ENVIRONMENT"] === "dev" || options.env["OHMYHOST_ENVIRONMENT"] === "prod"
      ? options.env["OHMYHOST_ENVIRONMENT"]
      : "default");
  const jurisdiction =
    options.aiJurisdiction ?? (options.env["OHMYHOST_AI_JURISDICTION"] === "eu" ? "eu" : "any");
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);

  let environmentId = options.env["OHMYHOST_ENVIRONMENT_ID"]?.trim() ?? "";
  if (environmentId === "") {
    const resolveUrl = `${bridgeOrigin}/v1/projects/${projectId}/environments/${envSelector}/runtime/resolve`;
    const res = await fetcher(
      new Request(resolveUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      }),
    );
    if (!res.ok) {
      throw new DevLocalError(
        "dev_env_invalid",
        `Failed to resolve cloud runtime environment (HTTP ${res.status}). Check OHMYHOST_API_TOKEN and OHMYHOST_PROJECT_ID.`,
      );
    }
    const body = (await res.json()) as { environment_id?: unknown };
    if (typeof body.environment_id !== "string" || !ULID.test(body.environment_id)) {
      throw new DevLocalError(
        "dev_env_invalid",
        "Cloud runtime bridge returned an invalid environment_id.",
      );
    }
    environmentId = body.environment_id;
  }

  const base = `${bridgeOrigin}/v1/projects/${projectId}/environments/${envSelector}/runtime`;
  const authHeaders = (extra?: Record<string, string>) => ({
    authorization: `Bearer ${token}`,
    ...(extra ?? {}),
  });
  const databaseBinding = Object.freeze({
    async query(input: unknown) {
      const res = await fetcher(
        new Request(`${base}/database/query`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(["object", Object.entries(input as Record<string, unknown>)]),
        }),
      );
      if (!res.ok) throw new Error(`database_bridge_http_${res.status}`);
      return res.json();
    },
    async transaction(statements: unknown) {
      const res = await fetcher(
        new Request(`${base}/database/transaction`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify(statements),
        }),
      );
      if (!res.ok) throw new Error(`database_bridge_http_${res.status}`);
      return res.json();
    },
  });
  const authBinding = Object.freeze({
    async validateSession({ cookie }: { readonly cookie: string }) {
      const res = await fetcher(
        new Request(`${base}/native-auth/session`, {
          method: "POST",
          headers: authHeaders({ cookie }),
        }),
      );
      if (!res.ok) throw new Error("auth_unavailable");
      return res.json();
    },
  });
  const customerEnv: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (value !== undefined && !key.startsWith("OHMYHOST_")) {
      customerEnv[key] = value;
    }
  }
  const workerEnv: Record<string, unknown> = {
    ...customerEnv,
    OHMYHOST_PROJECT_ID: projectId,
    OHMYHOST_ENVIRONMENT_ID: environmentId,
    OHMYHOST_DATABASE: databaseBinding,
    OHMYHOST_AUTH: authBinding,
    OHMYHOST_STORAGE_GATEWAY_URL: `${base}/storage`,
    OHMYHOST_STORAGE_KEY: token,
    OHMYHOST_MAIL_GATEWAY_URL: `${base}/mail`,
    OHMYHOST_MAIL_KEY: token,
    OHMYHOST_AI_BASE_URL: `${base}/ai/${jurisdiction}/v1`,
    OHMYHOST_AI_KEY: token,
    OHMYHOST_BROWSER_BASE_URL: `${base}/browser/v1`,
    OHMYHOST_BROWSER_GATEWAY_URL: `${base}/browser`,
    OHMYHOST_BROWSER_KEY: token,
    OHMYHOST_JOBS_BASE_URL: `${base}/jobs`,
    OHMYHOST_JOBS_TOKEN: token,
  };
  return { workerEnv, bridgeOrigin };
}

/** Resolves a local Worker entry module path (explicit `--entry` or common build output paths). */
export async function resolveLocalWorkerEntry(
  directory: string,
  explicitEntry?: string,
): Promise<string> {
  const candidates = explicitEntry
    ? [explicitEntry]
    : [
        ".open-next/worker.js",
        "dist/worker.js",
        "dist/server/index.js",
        "worker.js",
        "src/worker.js",
      ];
  for (const candidate of candidates) {
    const full = resolve(directory, candidate);
    try {
      const info = await stat(full);
      if (info.isFile()) return full;
    } catch {
      continue;
    }
  }
  throw new DevLocalError(
    "dev_entry_not_found",
    explicitEntry
      ? `Worker entry not found at ${explicitEntry}.`
      : "No built Worker entry found (.open-next/worker.js, dist/worker.js, worker.js). Build first or pass --entry <path>.",
  );
}

export async function loadLocalWorkerModule(entryPath: string): Promise<LocalWorkerModule> {
  const url = `${pathToFileURL(entryPath).href}?t=${Date.now()}`;
  const mod = (await import(url)) as { default?: LocalWorkerModule } & LocalWorkerModule;
  const candidate = mod.default ?? mod;
  if (typeof candidate.fetch !== "function" && typeof candidate.scheduled !== "function") {
    throw new DevLocalError(
      "dev_entry_not_found",
      `Module ${entryPath} does not export a Worker default { fetch, scheduled } handler.`,
    );
  }
  return candidate;
}

export interface RunningLocalEdgeServer {
  readonly url: string;
  readonly port: number;
  readonly allowedOrigins: readonly string[];
  readonly close: () => Promise<void>;
}

/**
 * Starts the local edge server on `127.0.0.1:<port>`, enforcing `runtime.egress.allow`
 * via `createLocalEdgeEgressFetch` and exposing `POST /__scheduled?cron=...` for local cron triggers.
 */
export async function startLocalEdgeServer(options: {
  readonly directory: string;
  readonly entry?: string;
  readonly workerModule?: LocalWorkerModule;
  readonly port: number;
  readonly environment?: "dev" | "prod";
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
}): Promise<RunningLocalEdgeServer> {
  const config = await readLocalOhmyhostConfig(options.directory);
  const allowedOrigins = config.runtime.egress.allow;
  const mergedEnv = await readMergedLocalEnv(options.directory, options.processEnv);
  const { workerEnv, bridgeOrigin } = await buildLocalEdgeWorkerEnv({
    env: mergedEnv,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const worker =
    options.workerModule ??
    (await loadLocalWorkerModule(await resolveLocalWorkerEntry(options.directory, options.entry)));

  const guardedFetch = createLocalEdgeEgressFetch({
    allowedOrigins,
    bridgeOrigin,
    ...(options.fetch === undefined ? {} : { upstreamFetch: options.fetch }),
  });

  const releaseGlobalEgress = installGlobalEgressDispatcher();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void egressFetchContext.run(guardedFetch, async () => {
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          pending.push(
            (async () => {
              try {
                await promise;
              } catch {
                // Swallow rejected background waitUntil tasks like Cloudflare Workers.
              }
            })(),
          );
        },
        passThroughOnException() {
          /* parity no-op */
        },
      };
      try {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : options.port;
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (url.pathname === "/__scheduled" && req.method === "POST") {
          const scheduledHandler = worker.scheduled;
          if (typeof scheduledHandler !== "function") {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "scheduled_handler_missing" }));
            return;
          }
          const cron = url.searchParams.get("cron") ?? "";
          const started = Date.now();
          await scheduledHandler({ cron, scheduledTime: started, noRetry() {} }, workerEnv, ctx);
          await Promise.all(pending);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "succeeded",
              cron,
              scheduled_at: new Date(started).toISOString(),
              duration_ms: Date.now() - started,
            }),
          );
          return;
        }
        const fetchHandler = worker.fetch;
        if (typeof fetchHandler !== "function") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "fetch_handler_missing" }));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          total += buf.byteLength;
          if (total > MAX_BODY_BYTES) {
            res.writeHead(413, { "content-type": "text/plain" });
            res.end("Payload too large");
            return;
          }
          chunks.push(buf);
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) {
            for (const entry of value) headers.append(key, entry);
          } else if (value !== undefined) {
            headers.set(key, value);
          }
        }
        const method = req.method ?? "GET";
        const body =
          method === "GET" || method === "HEAD" || chunks.length === 0
            ? undefined
            : Buffer.concat(chunks);
        const webReq = new Request(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        });
        const response = await fetchHandler(webReq, workerEnv, ctx);
        await Promise.all(pending);
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        res.writeHead(response.status, responseHeaders);
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        const name = error instanceof Error ? error.name : "Error";
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "local_edge_exception", exception_class: name }));
      }
    });
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(options.port, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    releaseGlobalEgress();
    throw error;
  }

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : options.port;
  const close = () =>
    new Promise<void>((resolveClose) => {
      releaseGlobalEgress();
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
  options.signal?.addEventListener(
    "abort",
    () => {
      void close();
    },
    { once: true },
  );

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    allowedOrigins,
    close,
  };
}
