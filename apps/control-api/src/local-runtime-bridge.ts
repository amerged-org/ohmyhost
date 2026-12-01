import type { Context, Hono } from "hono";
import type { AiKeyScope, BrowserKeyScope } from "@ohmyhost/platform";
import type { ControlApiDependencies } from "./contracts.js";

const WIRE_MAX_BYTES = 2 * 1024 * 1024;
const WIRE_MAX_NODES = 20_000;
const WIRE_MAX_DEPTH = 16;

/** Tagged wire codec matching `@ohmyhost/customer-runtime/preview-transport` (preserves Date/Uint8Array). */
export function encodeBridgeValue(value: unknown): string {
  let nodes = 0;
  function encode(input: unknown, depth: number): readonly [string, unknown] {
    if (++nodes > WIRE_MAX_NODES || depth > WIRE_MAX_DEPTH) throw new Error("bridge_wire_invalid");
    if (input === null) return ["null", null];
    if (typeof input === "string" || typeof input === "boolean") return [typeof input, input];
    if (typeof input === "number" && Number.isFinite(input)) return ["number", input];
    if (input instanceof Date && Number.isFinite(input.getTime()))
      return ["date", input.toISOString()];
    if (input instanceof Uint8Array) {
      let binary = "";
      for (let offset = 0; offset < input.length; offset += 32_768)
        binary += String.fromCharCode(...input.subarray(offset, offset + 32_768));
      return ["bytes", btoa(binary)];
    }
    if (Array.isArray(input)) return ["array", input.map((child) => encode(child, depth + 1))];
    if (
      typeof input === "object" &&
      input !== null &&
      Object.getPrototypeOf(input) === Object.prototype
    )
      return [
        "object",
        Object.entries(input).map(([key, child]) => [key, encode(child, depth + 1)]),
      ];
    throw new Error("bridge_wire_invalid");
  }
  const text = JSON.stringify(encode(value, 0));
  if (new TextEncoder().encode(text).byteLength > WIRE_MAX_BYTES)
    throw new Error("bridge_wire_invalid");
  return text;
}

export function decodeBridgeValue(text: string): unknown {
  if (new TextEncoder().encode(text).byteLength > WIRE_MAX_BYTES)
    throw new Error("bridge_wire_invalid");
  let nodes = 0;
  function decode(input: unknown, depth: number): unknown {
    if (
      ++nodes > WIRE_MAX_NODES ||
      depth > WIRE_MAX_DEPTH ||
      !Array.isArray(input) ||
      input.length !== 2
    )
      throw new Error("bridge_wire_invalid");
    const [tag, value] = input;
    if (tag === "null" && value === null) return null;
    if (tag === "string" && typeof value === "string") return value;
    if (tag === "boolean" && typeof value === "boolean") return value;
    if (tag === "number" && typeof value === "number" && Number.isFinite(value)) return value;
    if (tag === "date" && typeof value === "string") {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== value)
        throw new Error("bridge_wire_invalid");
      return date;
    }
    if (tag === "bytes" && typeof value === "string") {
      const binary = atob(value);
      if (btoa(binary) !== value) throw new Error("bridge_wire_invalid");
      return Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    }
    if (tag === "array" && Array.isArray(value))
      return value.map((child) => decode(child, depth + 1));
    if (tag === "object" && Array.isArray(value)) {
      const result: Record<string, unknown> = {};
      for (const pair of value) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== "string" ||
          Object.hasOwn(result, pair[0])
        )
          throw new Error("bridge_wire_invalid");
        Object.defineProperty(result, pair[0], {
          enumerable: true,
          configurable: true,
          writable: true,
          value: decode(pair[1], depth + 1),
        });
      }
      return result;
    }
    throw new Error("bridge_wire_invalid");
  }
  return decode(JSON.parse(text) as unknown, 0);
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const WS_TICKET_TTL_MS = 30_000;
const MAX_DB_BODY_BYTES = 2 * 1024 * 1024;
const usedTicketNonces = new Map<string, number>();

export interface LocalRuntimeScopeRecord {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly environmentName: "dev" | "prod";
  readonly region: "us" | "eu";
  readonly activeDeploymentId: string | null;
  readonly database: {
    readonly physicalEnvironmentId: string;
    readonly registrationVersion: number;
    readonly region: "us" | "eu";
  } | null;
  readonly storage: {
    readonly bucketName: string;
    readonly jurisdiction: "eu" | "us";
    readonly quotaBytes: number;
    readonly dataEnvironmentId: string;
    readonly blocked: boolean;
  } | null;
  readonly mail: { readonly domain: string } | null;
  readonly browser: BrowserKeyScope | null;
  readonly lockedAiJurisdiction: "eu" | "any" | null;
}

export interface LocalDatabaseBridgeBinding {
  query(scope: unknown, input: unknown): Promise<unknown>;
  transaction(scope: unknown, input: unknown): Promise<unknown>;
  fetch(request: Request): Promise<Response>;
}

export interface LocalRuntimeBridgeServices {
  readonly publicOrigin: string;
  readonly ticketSigningKeyBase64: string;
  readonly resolveScope: (input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly environment?: "dev" | "prod";
  }) => Promise<LocalRuntimeScopeRecord | null>;
  readonly databaseUs?: LocalDatabaseBridgeBinding;
  readonly databaseEu?: LocalDatabaseBridgeBinding;
  readonly storage?: {
    fetchTrusted(
      request: Request,
      scope: {
        readonly organizationId: string;
        readonly projectId: string;
        readonly environmentId: string;
        readonly bucketName: string;
        readonly jurisdiction: "eu" | "us";
        readonly quotaBytes: number;
        readonly dataEnvironmentId: string;
      },
    ): Promise<Response>;
  };
  readonly mail?: {
    send(
      request: Request,
      scope: {
        readonly organizationId: string;
        readonly projectId: string;
        readonly environmentId: string;
        readonly domain: string;
      },
    ): Promise<Response>;
    downloadAttachment?(
      request: Request,
      scope: {
        readonly organizationId: string;
        readonly projectId: string;
        readonly environmentId: string;
        readonly domain: string;
      },
    ): Promise<Response>;
  };
  readonly ai?: {
    fetchTrusted(request: Request, scope: AiKeyScope): Promise<Response>;
  };
  readonly browser?: {
    fetchTrusted(request: Request, scope: BrowserKeyScope): Promise<Response>;
  };
  readonly jobs?: {
    fetchTrusted(
      request: Request,
      identity: {
        readonly organizationId: string;
        readonly projectId: string;
        readonly environmentId: string;
        readonly deploymentId: string;
      },
    ): Promise<Response>;
  };
  readonly nativeAuthUs?: {
    validateLocalSession(input: {
      readonly projectId: string;
      readonly environmentId: string;
      readonly deploymentId: string;
      readonly cookie: string;
    }): Promise<unknown>;
  };
  readonly nativeAuthEu?: {
    validateLocalSession(input: {
      readonly projectId: string;
      readonly environmentId: string;
      readonly deploymentId: string;
      readonly cookie: string;
    }): Promise<unknown>;
  };
}

export interface LocalRuntimeAuthHooks {
  readonly enforceWsBaseLimit?: (context: Context) => Promise<Response | null>;
  readonly authorizeRuntimeProject: (
    context: Context,
    projectId: string,
  ) => Promise<
    | { readonly ok: true; readonly organizationId: string; readonly projectId: string }
    | { readonly ok: false; readonly response: Response }
  >;
}

interface WsTicketPayload {
  readonly organizationId: string;
  readonly projectId: string;
  readonly envSelector: "default" | "dev" | "prod";
  readonly environmentId: string;
  readonly physicalEnvironmentId: string;
  readonly registrationVersion: number;
  readonly region: "us" | "eu";
  readonly mode: "open" | "openRls";
  readonly identity: unknown;
  readonly exp: number;
  readonly nonce: string;
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64UrlUtf8(encoded: string): string {
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Never forward Owner WorkOS API bearer tokens or cookies to downstream capability Workers. */
function sanitizeForwardedRequest(url: string, raw: Request): Request {
  const headers = new Headers(raw.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  const init: RequestInit & { duplex?: "half" } = {
    method: raw.method,
    headers,
    ...(raw.method === "GET" || raw.method === "HEAD" || raw.body === null
      ? {}
      : { body: raw.body, duplex: "half" }),
  };
  return new Request(url, init);
}

function noStoreJson(body: Record<string, unknown>, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function parseEnvSelector(raw: string): "default" | "dev" | "prod" | null {
  return raw === "default" || raw === "dev" || raw === "prod" ? raw : null;
}

async function importTicketKey(secretBase64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(secretBase64), (ch) => ch.charCodeAt(0));
  const derived = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array([...new TextEncoder().encode("ohmyhost-local-db-ws-ticket-v1:"), ...raw]),
  );
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function signWsTicket(payload: WsTicketPayload, secretBase64: string): Promise<string> {
  const encoded = encodeBase64UrlUtf8(encodeBridgeValue(payload));
  const key = await importTicketKey(secretBase64);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded)),
  );
  const sigText = btoa(String.fromCharCode(...sig))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  return `${encoded}.${sigText}`;
}

async function verifyWsTicket(
  token: string,
  secretBase64: string,
  expectedProjectId: string,
  expectedEnvSelector: "default" | "dev" | "prod",
): Promise<WsTicketPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sigText] = parts;
  if (!encoded || !sigText) return null;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    const bin = atob(sigText.replaceAll("-", "+").replaceAll("_", "/"));
    sigBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) sigBytes[i] = bin.charCodeAt(i);
  } catch {
    return null;
  }
  const key = await importTicketKey(secretBase64);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(encoded),
  );
  if (!valid) return null;
  let parsed: unknown;
  try {
    const jsonText = decodeBase64UrlUtf8(encoded);
    parsed = decodeBridgeValue(jsonText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const now = Date.now();
  for (const [nonce, exp] of usedTicketNonces) {
    if (exp <= now) usedTicketNonces.delete(nonce);
  }
  const exp = record["exp"];
  const nonce = record["nonce"];
  if (
    typeof exp !== "number" ||
    exp <= now ||
    typeof nonce !== "string" ||
    nonce.length < 16 ||
    usedTicketNonces.has(nonce) ||
    record["projectId"] !== expectedProjectId ||
    record["envSelector"] !== expectedEnvSelector ||
    (record["mode"] !== "open" && record["mode"] !== "openRls") ||
    (record["region"] !== "us" && record["region"] !== "eu") ||
    typeof record["organizationId"] !== "string" ||
    typeof record["environmentId"] !== "string" ||
    typeof record["physicalEnvironmentId"] !== "string" ||
    typeof record["registrationVersion"] !== "number"
  )
    return null;
  usedTicketNonces.set(nonce, exp);
  return record as unknown as WsTicketPayload;
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(next.value);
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

/**
 * Registers the Owner-authenticated Cloud Runtime Bridge routes under
 * `/v1/projects/:project_id/environments/:env_selector/runtime/...`.
 */
export function registerLocalRuntimeBridgeRoutes(
  app: Hono,
  dependencies: ControlApiDependencies,
  hooks: LocalRuntimeAuthHooks,
): void {
  const prefix = "/v1/projects/:project_id/environments/:env_selector/runtime";

  async function resolveAuthorized(context: Context): Promise<
    | {
        readonly ok: true;
        readonly bridge: LocalRuntimeBridgeServices;
        readonly scope: LocalRuntimeScopeRecord;
        readonly envSelector: "default" | "dev" | "prod";
      }
    | { readonly ok: false; readonly response: Response }
  > {
    const bridge = dependencies.localRuntimeBridge;
    if (bridge === undefined) {
      return {
        ok: false,
        response: noStoreJson({ code: "runtime_bridge_unavailable" }, 503),
      };
    }
    const projectId = context.req.param("project_id") ?? "";
    const envSelector = parseEnvSelector(context.req.param("env_selector") ?? "");
    if (!ULID.test(projectId) || envSelector === null) {
      return { ok: false, response: noStoreJson({ code: "resource_not_found" }, 404) };
    }
    const auth = await hooks.authorizeRuntimeProject(context, projectId);
    if (!auth.ok) return auth;
    const scope = await bridge.resolveScope({
      organizationId: auth.organizationId,
      projectId: auth.projectId,
      ...(envSelector === "default" ? {} : { environment: envSelector }),
    });
    if (scope === null) {
      return { ok: false, response: noStoreJson({ code: "resource_not_found" }, 404) };
    }
    return { ok: true, bridge, scope, envSelector };
  }

  app.get(`${prefix}/resolve`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    const hasNativeAuth =
      scope.activeDeploymentId !== null &&
      (scope.region === "eu"
        ? bridge.nativeAuthEu !== undefined
        : bridge.nativeAuthUs !== undefined);
    return noStoreJson(
      {
        project_id: scope.projectId,
        environment_id: scope.environmentId,
        environment_name: scope.environmentName,
        region: scope.region,
        capabilities: {
          database: scope.database !== null,
          storage: scope.storage !== null && !scope.storage.blocked,
          mail: scope.mail !== null,
          ai: true,
          browser: scope.browser !== null,
          jobs: bridge.jobs !== undefined && scope.activeDeploymentId !== null,
          auth: hasNativeAuth,
        },
      },
      200,
    );
  });

  app.post(`${prefix}/database/session`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope, envSelector } = resolved;
    if (scope.database === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const text = await readBoundedText(context.req.raw, 64 * 1024);
    if (text === null) return noStoreJson({ code: "invalid_request" }, 413);
    let body: unknown;
    try {
      body = decodeBridgeValue(text);
    } catch {
      return noStoreJson({ code: "invalid_request" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return noStoreJson({ code: "invalid_request" }, 400);
    }
    const mode = Reflect.get(body, "mode");
    if (mode !== "open" && mode !== "openRls") {
      return noStoreJson({ code: "invalid_request" }, 400);
    }
    const ticket = await signWsTicket(
      {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        envSelector,
        environmentId: scope.environmentId,
        physicalEnvironmentId: scope.database.physicalEnvironmentId,
        registrationVersion: scope.database.registrationVersion,
        region: scope.database.region,
        mode,
        identity: Reflect.get(body, "identity") ?? null,
        exp: Date.now() + WS_TICKET_TTL_MS,
        nonce: crypto.randomUUID().replaceAll("-", ""),
      },
      bridge.ticketSigningKeyBase64,
    );
    const wsOrigin = bridge.publicOrigin.replace(/^https:/u, "wss:");
    return noStoreJson(
      {
        ws_url: `${wsOrigin}/v1/projects/${scope.projectId}/environments/${envSelector}/runtime/database/ws?ticket=${encodeURIComponent(ticket)}`,
      },
      200,
    );
  });

  app.get(`${prefix}/database/ws`, async (context) => {
    const bridge = dependencies.localRuntimeBridge;
    if (bridge === undefined) {
      return noStoreJson({ code: "runtime_bridge_unavailable" }, 503);
    }
    if (hooks.enforceWsBaseLimit !== undefined) {
      const limited = await hooks.enforceWsBaseLimit(context);
      if (limited !== null) return limited;
    }
    if (context.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return noStoreJson({ code: "upgrade_required" }, 426);
    }
    const projectId = context.req.param("project_id");
    const envSelector = parseEnvSelector(context.req.param("env_selector"));
    const ticket = context.req.query("ticket") ?? "";
    if (!ULID.test(projectId) || envSelector === null || !ticket) {
      return noStoreJson({ code: "unauthorized" }, 401);
    }
    const verified = await verifyWsTicket(
      ticket,
      bridge.ticketSigningKeyBase64,
      projectId,
      envSelector,
    );
    if (verified === null) return noStoreJson({ code: "unauthorized" }, 401);
    const dbBinding = verified.region === "eu" ? bridge.databaseEu : bridge.databaseUs;
    if (dbBinding === undefined) {
      return noStoreJson({ code: "runtime_bridge_unavailable" }, 503);
    }
    const upgradeHeader = encodeBase64UrlUtf8(
      encodeBridgeValue({
        scope: {
          organizationId: verified.organizationId,
          projectId: verified.projectId,
          environmentId: verified.environmentId,
          physicalEnvironmentId: verified.physicalEnvironmentId,
          registrationVersion: verified.registrationVersion,
          region: verified.region,
        },
        mode: verified.mode,
        identity: verified.identity,
        nonce: verified.nonce,
        exp: verified.exp,
      }),
    );
    const upgradeReq = new Request("https://database.local-bridge.invalid/local-bridge-ws", {
      method: "GET",
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "x-omh-local-db-ws": upgradeHeader,
      },
    });
    return dbBinding.fetch(upgradeReq);
  });

  app.post(`${prefix}/database/:operation`, async (context) => {
    const operation = context.req.param("operation");
    if (operation !== "query" && operation !== "transaction") {
      return noStoreJson({ code: "resource_not_found" }, 404);
    }
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (scope.database === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const dbBinding = scope.database.region === "eu" ? bridge.databaseEu : bridge.databaseUs;
    if (dbBinding === undefined) {
      return noStoreJson({ code: "runtime_bridge_unavailable" }, 503);
    }
    const text = await readBoundedText(context.req.raw, MAX_DB_BODY_BYTES);
    if (text === null) return noStoreJson({ code: "invalid_request" }, 413);
    let payload: unknown;
    try {
      payload = decodeBridgeValue(text);
    } catch {
      return noStoreJson({ code: "invalid_request" }, 400);
    }
    const dbScope = {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      physicalEnvironmentId: scope.database.physicalEnvironmentId,
      registrationVersion: scope.database.registrationVersion,
      region: scope.database.region,
    };
    const result =
      operation === "query"
        ? await dbBinding.query(dbScope, payload)
        : await dbBinding.transaction(dbScope, payload);
    return new Response(encodeBridgeValue(result), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  });

  app.post(`${prefix}/storage/*`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.storage === undefined) {
      return noStoreJson({ code: "storage_gateway_unavailable" }, 503);
    }
    if (scope.storage === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    if (scope.storage.blocked) {
      return noStoreJson({ code: "data_change_in_progress" }, 409);
    }
    const url = new URL(context.req.url);
    const marker = "/runtime/storage";
    const subPath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    const forwarded = sanitizeForwardedRequest(
      `https://storage.local-bridge.invalid${subPath}`,
      context.req.raw,
    );
    return bridge.storage.fetchTrusted(forwarded, {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      bucketName: scope.storage.bucketName,
      jurisdiction: scope.storage.jurisdiction,
      quotaBytes: scope.storage.quotaBytes,
      dataEnvironmentId: scope.storage.dataEnvironmentId,
    });
  });

  app.post(`${prefix}/mail/v1/send`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.mail === undefined) {
      return noStoreJson({ code: "mail_gateway_unavailable" }, 503);
    }
    if (scope.mail === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const forwarded = sanitizeForwardedRequest(
      "https://mail.local-bridge.invalid/v1/send",
      context.req.raw,
    );
    return bridge.mail.send(forwarded, {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      domain: scope.mail.domain,
    });
  });

  app.post(`${prefix}/mail/v1/attachments/download`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.mail?.downloadAttachment === undefined) {
      return noStoreJson({ code: "mail_gateway_unavailable" }, 503);
    }
    if (scope.mail === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const forwarded = sanitizeForwardedRequest(
      "https://mail.local-bridge.invalid/v1/attachments/download",
      context.req.raw,
    );
    return bridge.mail.downloadAttachment(forwarded, {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      domain: scope.mail.domain,
    });
  });

  app.all(`${prefix}/ai/:jurisdiction/v1/*`, async (context) => {
    const requested = context.req.param("jurisdiction");
    if (requested !== "any" && requested !== "eu") {
      return noStoreJson({ code: "resource_not_found" }, 404);
    }
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.ai === undefined) {
      return noStoreJson({ code: "ai_unavailable" }, 503);
    }
    // Preserve an active EU-only jurisdiction lock while defaulting unlocked projects to caller choice (`any` default).
    const effectiveJurisdiction: "any" | "eu" =
      scope.lockedAiJurisdiction === "eu" ? "eu" : requested;
    const url = new URL(context.req.url);
    const marker = `/runtime/ai/${requested}`;
    const subPath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    const forwarded = sanitizeForwardedRequest(
      `https://ai.local-bridge.invalid${subPath}${url.search}`,
      context.req.raw,
    );
    return bridge.ai.fetchTrusted(forwarded, {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      jurisdiction: effectiveJurisdiction,
    });
  });

  app.post(`${prefix}/browser/v1/*`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.browser === undefined) {
      return noStoreJson({ code: "browser_unavailable" }, 503);
    }
    if (scope.browser === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const url = new URL(context.req.url);
    const marker = "/runtime/browser";
    const subPath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    const forwarded = sanitizeForwardedRequest(
      `https://browser.local-bridge.invalid${subPath}`,
      context.req.raw,
    );
    return bridge.browser.fetchTrusted(forwarded, scope.browser);
  });

  app.all(`${prefix}/jobs/v1/*`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    if (bridge.jobs === undefined) {
      return noStoreJson({ code: "service_unavailable" }, 503);
    }
    if (scope.activeDeploymentId === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    const url = new URL(context.req.url);
    const marker = "/runtime/jobs";
    const subPath = url.pathname.slice(url.pathname.indexOf(marker) + marker.length);
    const forwarded = sanitizeForwardedRequest(
      `https://jobs.local-bridge.invalid${subPath}`,
      context.req.raw,
    );
    return bridge.jobs.fetchTrusted(forwarded, {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      deploymentId: scope.activeDeploymentId,
    });
  });

  app.post(`${prefix}/native-auth/session`, async (context) => {
    const resolved = await resolveAuthorized(context);
    if (!resolved.ok) return resolved.response;
    const { bridge, scope } = resolved;
    const authBinding = scope.region === "eu" ? bridge.nativeAuthEu : bridge.nativeAuthUs;
    const cookie = context.req.raw.headers.get("cookie") ?? "";
    if (authBinding === undefined || cookie.length > 16_384) {
      return noStoreJson({ code: "auth_unavailable" }, 503);
    }
    if (scope.activeDeploymentId === null) {
      return noStoreJson({ code: "gateway_not_enabled" }, 403);
    }
    try {
      const session = await authBinding.validateLocalSession({
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        deploymentId: scope.activeDeploymentId,
        cookie,
      });
      return new Response(encodeBridgeValue(session ?? null), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    } catch {
      return noStoreJson({ code: "auth_unavailable" }, 503);
    }
  });
}
