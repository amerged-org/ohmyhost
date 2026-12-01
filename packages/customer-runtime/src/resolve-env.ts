import type { NativeAuthBinding } from "./auth-server.js";
import type {
  CustomerDatabaseBinding,
  CustomerDatabaseConnectionStub,
  CustomerDatabaseRlsConnectionStub,
  CustomerDatabaseRlsIdentity,
} from "./database.js";
import { CustomerRuntimeError } from "./errors.js";
import {
  createPreviewNativeAuthBinding,
  decodePreviewValue,
  encodePreviewValue,
} from "./preview-transport.js";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const API_TOKEN = /^[A-Za-z0-9._-]{16,256}$/u;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_API_ORIGIN = "https://app.ohmyho.st";
const DEV_API_ORIGIN = "https://dev.app.ohmyho.st";

export type OhMyHostEnvironmentSelector = "default" | "dev" | "prod";
export type OhMyHostAiJurisdiction = "any" | "eu";

export interface OhMyHostRuntimeEnv {
  readonly OHMYHOST_PROJECT_ID: string;
  readonly OHMYHOST_ENVIRONMENT_ID: string;
  readonly OHMYHOST_DATABASE: CustomerDatabaseBinding;
  readonly OHMYHOST_STORAGE_GATEWAY_URL: string;
  readonly OHMYHOST_STORAGE_KEY: string;
  readonly OHMYHOST_MAIL_GATEWAY_URL: string;
  readonly OHMYHOST_MAIL_KEY: string;
  readonly OHMYHOST_AI_BASE_URL: string;
  readonly OHMYHOST_AI_KEY: string;
  readonly OHMYHOST_BROWSER_BASE_URL: string;
  readonly OHMYHOST_BROWSER_GATEWAY_URL: string;
  readonly OHMYHOST_BROWSER_KEY: string;
  readonly OHMYHOST_JOBS_BASE_URL: string;
  readonly OHMYHOST_JOBS_TOKEN: string;
  readonly OHMYHOST_AUTH: NativeAuthBinding;
  readonly [key: string]: unknown;
}

export interface ResolveOhMyHostEnvOptions {
  /** Override process.env lookup (primarily for tests and non-Node runtimes). */
  readonly processEnv?: Readonly<Record<string, string | undefined>>;
  /** Override fetch transport for tests. */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Override WebSocket constructor for held DB connections (`withConnection`/`withRls`). */
  readonly webSocket?: new (url: string, protocols?: string | string[]) => WebSocketLike;
  /** Disable module-level environment ID caching (primarily for tests). */
  readonly bypassCache?: boolean;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "close" | "error",
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
    options?: { once?: boolean },
  ): void;
}

const resolvedEnvironmentCache = new Map<string, string>();

/**
 * Resolves the ohmyho.st runtime environment seamlessly in both Cloudflare Workers and local dev.
 *
 * - Hosted (Cloudflare Workers / WFP): returns `workerEnv` untouched with zero network calls.
 * - Local (`pnpm dev`, Vitest, Node scripts): reads `OHMYHOST_API_TOKEN` and `OHMYHOST_PROJECT_ID`
 *   (plus optional `OHMYHOST_ENVIRONMENT=dev|prod` and `OHMYHOST_AI_JURISDICTION=any|eu`, default `any`)
 *   and returns an identical `env` object backed by the authenticated ohmyho.st Cloud Runtime Bridge.
 */
export async function resolveOhMyHostEnv<T extends Record<string, unknown> = OhMyHostRuntimeEnv>(
  workerEnv?: T | null,
  options: ResolveOhMyHostEnvOptions = {},
): Promise<T & OhMyHostRuntimeEnv> {
  if (typeof window !== "undefined") {
    throw new CustomerRuntimeError(
      "runtime_env_invalid",
      false,
      "resolveOhMyHostEnv runs only in server code, never in a browser",
    );
  }
  if (hasHostedBindings(workerEnv)) {
    return workerEnv as T & OhMyHostRuntimeEnv;
  }
  const source = options.processEnv ?? readProcessEnv();
  const token = source["OHMYHOST_API_TOKEN"]?.trim() ?? "";
  if (!API_TOKEN.test(token)) {
    throw new CustomerRuntimeError(
      "runtime_env_invalid",
      false,
      "OHMYHOST_API_TOKEN is missing or malformed; set OHMYHOST_API_TOKEN and OHMYHOST_PROJECT_ID in .env.local for local cloud development",
    );
  }
  const projectId = source["OHMYHOST_PROJECT_ID"]?.trim() ?? "";
  if (!ULID.test(projectId)) {
    throw new CustomerRuntimeError(
      "runtime_env_invalid",
      false,
      "OHMYHOST_PROJECT_ID is missing or not a ULID; set OHMYHOST_PROJECT_ID in .env.local",
    );
  }
  const rawEnvironment = source["OHMYHOST_ENVIRONMENT"]?.trim();
  const environmentSelector: OhMyHostEnvironmentSelector =
    rawEnvironment === undefined || rawEnvironment === ""
      ? "default"
      : rawEnvironment === "dev" || rawEnvironment === "prod"
        ? rawEnvironment
        : invalidConfig("OHMYHOST_ENVIRONMENT must be 'dev' or 'prod' when set");

  const rawJurisdiction = source["OHMYHOST_AI_JURISDICTION"]?.trim();
  const aiJurisdiction: OhMyHostAiJurisdiction =
    rawJurisdiction === undefined || rawJurisdiction === ""
      ? "any"
      : rawJurisdiction === "any" || rawJurisdiction === "eu"
        ? rawJurisdiction
        : invalidConfig("OHMYHOST_AI_JURISDICTION must be 'any' or 'eu' when set");

  const origin = parseApiOrigin(
    source["OHMYHOST_API_ORIGIN"]?.trim() ||
      (source["OHMYHOST_PLATFORM_ENVIRONMENT"] === "development"
        ? DEV_API_ORIGIN
        : DEFAULT_API_ORIGIN),
  );
  const fetcher = options.fetch ?? ((request: Request) => globalThis.fetch(request));
  const explicitEnvironmentId = source["OHMYHOST_ENVIRONMENT_ID"]?.trim();
  const environmentId =
    explicitEnvironmentId !== undefined && explicitEnvironmentId !== ""
      ? ULID.test(explicitEnvironmentId)
        ? explicitEnvironmentId
        : invalidConfig("OHMYHOST_ENVIRONMENT_ID must be a valid ULID when set")
      : await resolveEnvironmentId({
          origin,
          projectId,
          environmentSelector,
          token,
          fetch: fetcher,
          bypassCache: options.bypassCache === true,
        });

  const base = `${origin}/v1/projects/${projectId}/environments/${environmentSelector}/runtime`;
  const database = createBridgeDatabaseBinding({
    baseUrl: `${base}/database`,
    token,
    fetch: fetcher,
    ...(options.webSocket === undefined ? {} : { webSocket: options.webSocket }),
  });

  const auth = createPreviewNativeAuthBinding({
    endpoint: base,
    fetch: (request) => {
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${token}`);
      return fetcher(new Request(request, { headers }));
    },
  });

  const merged: Record<string, unknown> = {
    ...(workerEnv ?? {}),
    OHMYHOST_PROJECT_ID: projectId,
    OHMYHOST_ENVIRONMENT_ID: environmentId,
    OHMYHOST_DATABASE: database,
    OHMYHOST_STORAGE_GATEWAY_URL: `${base}/storage`,
    OHMYHOST_STORAGE_KEY: token,
    OHMYHOST_MAIL_GATEWAY_URL: `${base}/mail`,
    OHMYHOST_MAIL_KEY: token,
    OHMYHOST_AI_BASE_URL: `${base}/ai/${aiJurisdiction}/v1`,
    OHMYHOST_AI_KEY: token,
    OHMYHOST_BROWSER_BASE_URL: `${base}/browser/v1`,
    OHMYHOST_BROWSER_GATEWAY_URL: `${base}/browser`,
    OHMYHOST_BROWSER_KEY: token,
    OHMYHOST_JOBS_BASE_URL: `${base}/jobs`,
    OHMYHOST_JOBS_TOKEN: token,
    OHMYHOST_AUTH: auth,
  };
  return Object.freeze(merged) as T & OhMyHostRuntimeEnv;
}

/** Clears the in-process environment ID cache (intended for tests). */
export function clearResolvedOhMyHostEnvCache(): void {
  resolvedEnvironmentCache.clear();
}

function hasHostedBindings(workerEnv: Record<string, unknown> | null | undefined): boolean {
  if (typeof workerEnv !== "object" || workerEnv === null) return false;
  const db = workerEnv["OHMYHOST_DATABASE"];
  if (
    typeof db === "object" &&
    db !== null &&
    typeof Reflect.get(db, "query") === "function" &&
    typeof Reflect.get(db, "transaction") === "function"
  )
    return true;
  return [
    "OHMYHOST_STORAGE_KEY",
    "OHMYHOST_MAIL_KEY",
    "OHMYHOST_AI_KEY",
    "OHMYHOST_BROWSER_KEY",
    "OHMYHOST_JOBS_TOKEN",
  ].some((name) => typeof workerEnv[name] === "string" && String(workerEnv[name]).length > 0);
}

function readProcessEnv(): Readonly<Record<string, string | undefined>> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env ?? {};
}

function parseApiOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalidConfig("OHMYHOST_API_ORIGIN must be a valid https origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    invalidConfig("OHMYHOST_API_ORIGIN must be a clean https origin without path or query");
  }
  return url.origin;
}

function invalidConfig(detail: string): never {
  throw new CustomerRuntimeError("runtime_env_invalid", false, detail);
}

async function resolveEnvironmentId(input: {
  readonly origin: string;
  readonly projectId: string;
  readonly environmentSelector: OhMyHostEnvironmentSelector;
  readonly token: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly bypassCache: boolean;
}): Promise<string> {
  const cacheKey = `${input.origin}|${input.projectId}|${input.environmentSelector}`;
  if (!input.bypassCache) {
    const cached = resolvedEnvironmentCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const response = await input.fetch(
    new Request(
      `${input.origin}/v1/projects/${input.projectId}/environments/${input.environmentSelector}/runtime/resolve`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${input.token}` },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      },
    ),
  );
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body cancellation errors.
    }
    throw new CustomerRuntimeError(
      "runtime_env_unavailable",
      response.status >= 500 || response.status === 429,
      `failed to resolve project environment (${response.status}); check OHMYHOST_API_TOKEN, OHMYHOST_PROJECT_ID and OHMYHOST_ENVIRONMENT`,
    );
  }
  const payload = (await response.json()) as Record<string, unknown>;
  const environmentId = payload["environment_id"];
  if (typeof environmentId !== "string" || !ULID.test(environmentId)) {
    throw new CustomerRuntimeError("runtime_env_unavailable", false, "invalid resolve response");
  }
  resolvedEnvironmentCache.set(cacheKey, environmentId);
  return environmentId;
}

function createBridgeDatabaseBinding(input: {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly webSocket?: new (url: string, protocols?: string | string[]) => WebSocketLike;
}): CustomerDatabaseBinding {
  async function callStateless(
    operation: "query" | "transaction",
    payload: unknown,
  ): Promise<unknown> {
    const response = await input.fetch(
      new Request(`${input.baseUrl}/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.token}`,
          "content-type": "application/json",
        },
        body: encodePreviewValue(payload),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      }),
    );
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation errors.
      }
      if (response.status === 409) return { type: "ohmyhost.database-error/v1", sqlstate: "08007" };
      if (response.status === 400 || response.status === 413) {
        return {
          type: "ohmyhost.database-query-error/v1",
          reason: response.status === 413 ? "payload_too_large" : "query_invalid",
        };
      }
      throw new Error("project_database_unavailable");
    }
    const text = await readBoundedText(response);
    return decodePreviewValue(text);
  }

  async function openSession(
    mode: "open" | "openRls",
    identity: CustomerDatabaseRlsIdentity | null,
  ): Promise<CustomerDatabaseRlsConnectionStub> {
    const wsCtor =
      input.webSocket ??
      ((
        globalThis as {
          WebSocket?: new (url: string, protocols?: string | string[]) => WebSocketLike;
        }
      ).WebSocket as
        | (new (url: string, protocols?: string | string[]) => WebSocketLike)
        | undefined);
    if (wsCtor === undefined) {
      throw new Error("project_database_unavailable");
    }
    // Exchange the API token for a short-lived single-use WS ticket over HTTPS so the API token
    // never appears in a WebSocket URL query string.
    const ticketResponse = await input.fetch(
      new Request(`${input.baseUrl}/session`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.token}`,
          "content-type": "application/json",
        },
        body: encodePreviewValue({ mode, identity }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      }),
    );
    if (!ticketResponse.ok) {
      try {
        await ticketResponse.body?.cancel();
      } catch {
        // Ignore body cancellation errors.
      }
      throw new Error("project_database_unavailable");
    }
    const session = (await ticketResponse.json()) as { readonly ws_url?: unknown };
    if (typeof session.ws_url !== "string" || !session.ws_url.startsWith("wss://")) {
      throw new Error("project_database_unavailable");
    }
    const ws = new wsCtor(session.ws_url);
    await waitForSocketOpen(ws);

    let nextId = 1;
    let closed = false;
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: unknown) => void }
    >();

    const failAll = () => {
      closed = true;
      for (const entry of pending.values()) entry.reject(new Error("project_database_unavailable"));
      pending.clear();
    };
    ws.addEventListener("close", failAll, { once: true });
    ws.addEventListener("error", failAll, { once: true });
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let frame: unknown;
      try {
        frame = decodePreviewValue(event.data);
      } catch {
        failAll();
        return;
      }
      if (typeof frame !== "object" || frame === null) return;
      const id = Reflect.get(frame, "id");
      if (typeof id !== "number") return;
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      if (Reflect.get(frame, "ok") === true) entry.resolve(Reflect.get(frame, "result"));
      else entry.reject(new Error("project_database_unavailable"));
    });

    function sendRpc(op: "query" | "commit" | "close", payload?: unknown): Promise<unknown> {
      if (closed) return Promise.reject(new Error("project_database_unavailable"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("project_database_unavailable"));
        }, DEFAULT_TIMEOUT_MS);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        try {
          ws.send(encodePreviewValue({ id, op, ...(payload === undefined ? {} : { payload }) }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    }

    const stub: CustomerDatabaseRlsConnectionStub & CustomerDatabaseConnectionStub = Object.freeze({
      query: (queryInput: unknown) => sendRpc("query", queryInput),
      commit: () => sendRpc("commit"),
      async close() {
        if (closed) return;
        try {
          await sendRpc("close");
        } catch {
          // Ignore close RPC failures during teardown.
        } finally {
          closed = true;
          try {
            ws.close(1000, "done");
          } catch {
            // Ignore close errors after server disconnect.
          }
        }
      },
    });
    return stub;
  }

  return Object.freeze({
    query: (payload: unknown) => callStateless("query", payload),
    transaction: (payload: unknown) => callStateless("transaction", payload),
    open: () => openSession("open", null),
    openRls: (identity: CustomerDatabaseRlsIdentity | null) => openSession("openRls", identity),
  });
}

function waitForSocketOpen(ws: WebSocketLike): Promise<void> {
  if (ws.readyState === 1) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("project_database_unavailable")),
      DEFAULT_TIMEOUT_MS,
    );
    const cleanup = () => clearTimeout(timer);
    ws.addEventListener(
      "open",
      () => {
        cleanup();
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        cleanup();
        reject(new Error("project_database_unavailable"));
      },
      { once: true },
    );
    ws.addEventListener(
      "close",
      () => {
        cleanup();
        reject(new Error("project_database_unavailable"));
      },
      { once: true },
    );
  });
}

async function readBoundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("project_database_unavailable");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("project_database_unavailable");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
