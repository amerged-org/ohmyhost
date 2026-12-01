import {
  isNormalizedRuntimeDiagnosticRoute,
  isRuntimeDiagnosticStatusCode,
  isRuntimeLimitDiagnosticRoute,
  isRuntimeLogExcerpt,
  normalizeDiagnosticDurationMs,
  normalizeDiagnosticExceptionClass,
  normalizeDiagnosticRequestId,
  RUNTIME_LIMIT_DIAGNOSTIC_CODES,
} from "@ohmyhost/contracts/wfp-dispatch";
import {
  DEPLOYMENT_DIAGNOSTIC_CATALOG,
  type DeploymentDiagnosticCode,
  type DiagnosticSource,
} from "@ohmyhost/database";
const markerKeys = [
  "code",
  "deploymentId",
  "diagnosticId",
  "environmentId",
  "occurredAt",
  "organizationId",
  "projectId",
  "schemaVersion",
  "source",
];
const optionalDetailKeys = [
  "route",
  "statusCode",
  "requestId",
  "durationMs",
  "exceptionClass",
] as const;
const signedMarkerKeys = [...markerKeys, "markerSignature"].sort();
const payloadKeys = [...markerKeys, "catalogMessage"];
const RUNTIME_DETAIL_CODES = new Set<string>(["RUNTIME_FAILED", "RUNTIME_EXCEPTION"]);
const excerptKeys = ["excerpt", "excerptTruncated"] as const;
export interface DiagnosticPayload {
  readonly schemaVersion: "ohmyhost.diagnostic/v1";
  readonly diagnosticId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly deploymentId: string;
  readonly source: DiagnosticSource;
  readonly code: string;
  readonly catalogMessage: string;
  readonly occurredAt: string;
  readonly route?: string;
  readonly statusCode?: number;
  readonly requestId?: string;
  readonly durationMs?: number;
  readonly exceptionClass?: string;
  readonly excerpt?: string;
  readonly excerptTruncated?: boolean;
}
export interface QueueEnvelope {
  readonly schemaVersion: "ohmyhost.diagnostic-queue/v1";
  readonly producerId: string;
  readonly payload: DiagnosticPayload;
  readonly signature: string;
}
interface DispatchCorrelation {
  readonly scriptName: string;
  readonly nonce: string;
}
export function parseMarker(value: unknown): DiagnosticPayload | null {
  const parsed = value;
  if (
    !record(parsed) ||
    !hasMarkerKeys(parsed, markerKeys) ||
    parsed["schemaVersion"] !== "ohmyhost.diagnostic-marker/v1"
  )
    return null;
  const code = parsed["code"] as DeploymentDiagnosticCode;
  const catalogMessage = DEPLOYMENT_DIAGNOSTIC_CATALOG[code];
  if (!Object.hasOwn(DEPLOYMENT_DIAGNOSTIC_CATALOG, code) || !validDetails(parsed)) return null;
  const payload = {
    ...parsed,
    catalogMessage,
    schemaVersion: "ohmyhost.diagnostic/v1",
  } as unknown as DiagnosticPayload;
  try {
    for (const id of [
      payload.diagnosticId,
      payload.organizationId,
      payload.projectId,
      payload.environmentId,
      payload.deploymentId,
    ])
      asUlid(id);
    if (
      !["build", "control", "runtime", "function"].includes(payload.source) ||
      new Date(payload.occurredAt).toISOString() !== payload.occurredAt
    )
      return null;
  } catch {
    return null;
  }
  return payload;
}
export async function verifyMarker(
  value: unknown,
  keyBase64: string,
): Promise<{ payload: DiagnosticPayload; dispatch: DispatchCorrelation | undefined } | null> {
  if (!record(value)) return null;
  const { dispatch, ...fields } = value;
  if (
    !hasMarkerKeys(fields, signedMarkerKeys) ||
    typeof fields["markerSignature"] !== "string" ||
    fields["code"] === "CPU_LIMIT_EXCEEDED"
  )
    return null;
  const unsigned: Record<string, unknown> = {
    schemaVersion: value["schemaVersion"],
    diagnosticId: value["diagnosticId"],
    organizationId: value["organizationId"],
    projectId: value["projectId"],
    environmentId: value["environmentId"],
    deploymentId: value["deploymentId"],
    source: value["source"],
    code: value["code"],
    occurredAt: value["occurredAt"],
  };
  for (const key of optionalDetailKeys) {
    if (Object.hasOwn(value, key)) unsigned[key] = value[key];
  }
  const payload = parseMarker(unsigned);
  if (payload === null) return null;
  let correlation: DispatchCorrelation | undefined;
  if (Object.hasOwn(value, "dispatch")) {
    if (
      payload.source !== "runtime" ||
      (payload.code !== "RUNTIME_RESOURCE_LIMIT_EXCEEDED" &&
        !RUNTIME_DETAIL_CODES.has(payload.code)) ||
      !record(dispatch) ||
      Object.keys(dispatch).length !== 2 ||
      typeof dispatch["scriptName"] !== "string" ||
      !/^[a-z0-9_-]{1,128}$/u.test(dispatch["scriptName"]) ||
      typeof dispatch["nonce"] !== "string" ||
      !/^[a-f0-9]{32}$/u.test(dispatch["nonce"])
    )
      return null;
    correlation = { scriptName: dispatch["scriptName"], nonce: dispatch["nonce"] };
  }
  let signature: Uint8Array;
  try {
    signature = Uint8Array.from(Buffer.from(fields["markerSignature"], "base64url"));
  } catch {
    return null;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(keyBase64, "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signatureBytes = new Uint8Array(signature.byteLength);
  signatureBytes.set(signature);
  return (await crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    new TextEncoder().encode(
      JSON.stringify(correlation === undefined ? unsigned : { ...unsigned, dispatch: correlation }),
    ),
  ))
    ? { payload, dispatch: correlation }
    : null;
}
export async function signEnvelope(
  payload: DiagnosticPayload,
  producerId: string,
  keyBase64: string,
): Promise<QueueEnvelope> {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(keyBase64, "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = Buffer.from(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify(payload))),
  ).toString("base64url");
  return { schemaVersion: "ohmyhost.diagnostic-queue/v1", producerId, payload, signature };
}
export async function verifyEnvelope(
  value: unknown,
  producerId: string,
  keyBase64: string,
): Promise<DiagnosticPayload | null> {
  if (
    !record(value) ||
    Object.keys(value).sort().join() !== "payload,producerId,schemaVersion,signature" ||
    value["schemaVersion"] !== "ohmyhost.diagnostic-queue/v1" ||
    value["producerId"] !== producerId ||
    typeof value["signature"] !== "string"
  )
    return null;
  const payload = validatePayload(value["payload"]);
  if (payload === null) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(keyBase64, "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  let signature: Buffer;
  try {
    signature = Buffer.from(value["signature"], "base64url");
  } catch {
    return null;
  }
  return (await crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(signature),
    new TextEncoder().encode(JSON.stringify(payload)),
  ))
    ? payload
    : null;
}
export interface DiagnosticPersistence {
  recordDiagnostic(input: {
    id: string;
    organizationId: string;
    projectId: string;
    environmentId: string;
    deploymentId: string;
    source: DiagnosticSource;
    code: string;
    catalogMessage: string;
    occurredAt: string;
    route?: string;
    statusCode?: number;
    requestId?: string;
    durationMs?: number;
    exceptionClass?: string;
    excerpt?: string;
    excerptTruncated?: boolean;
    recordedAt: string;
  }): Promise<unknown>;
}
export function createConsumer(
  persistence: DiagnosticPersistence,
  producerId: string,
  keyBase64: string,
) {
  return async (batch: { messages: readonly { body: unknown; ack(): void; retry(): void }[] }) => {
    for (const message of batch.messages) {
      try {
        const value = typeof message.body === "string" ? JSON.parse(message.body) : message.body;
        const payload = await verifyEnvelope(value, producerId, keyBase64);
        if (payload === null) {
          message.ack();
          continue;
        }
        const input = {
          id: asUlid(payload.diagnosticId),
          organizationId: asUlid(payload.organizationId),
          projectId: asUlid(payload.projectId),
          environmentId: asUlid(payload.environmentId),
          deploymentId: asUlid(payload.deploymentId),
          source: payload.source,
          code: payload.code,
          catalogMessage: payload.catalogMessage,
          occurredAt: payload.occurredAt,
          ...(payload.route === undefined ? {} : { route: payload.route }),
          ...(payload.statusCode === undefined ? {} : { statusCode: payload.statusCode }),
          ...(payload.requestId === undefined ? {} : { requestId: payload.requestId }),
          ...(payload.durationMs === undefined ? {} : { durationMs: payload.durationMs }),
          ...(payload.exceptionClass === undefined
            ? {}
            : { exceptionClass: payload.exceptionClass }),
          ...(payload.excerpt === undefined ? {} : { excerpt: payload.excerpt }),
          ...(payload.excerptTruncated === undefined
            ? {}
            : { excerptTruncated: payload.excerptTruncated }),
        };
        await persistence.recordDiagnostic({ ...input, recordedAt: new Date().toISOString() });
        message.ack();
      } catch {
        message.retry();
      }
    }
  };
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validatePayload(value: unknown): DiagnosticPayload | null {
  if (
    !record(value) ||
    !hasMarkerKeys(value, payloadKeys, [...optionalDetailKeys, ...excerptKeys]) ||
    !validDetails(value) ||
    value["schemaVersion"] !== "ohmyhost.diagnostic/v1"
  )
    return null;
  const code = value["code"] as DeploymentDiagnosticCode;
  if (
    !Object.hasOwn(DEPLOYMENT_DIAGNOSTIC_CATALOG, code) ||
    DEPLOYMENT_DIAGNOSTIC_CATALOG[code] !== value["catalogMessage"] ||
    (excerptKeys.some((key) => Object.hasOwn(value, key)) &&
      (value["source"] !== "runtime" ||
        !RUNTIME_DETAIL_CODES.has(code) ||
        !isRuntimeLogExcerpt(value["excerpt"]) ||
        typeof value["excerptTruncated"] !== "boolean"))
  )
    return null;
  try {
    for (const key of [
      "diagnosticId",
      "organizationId",
      "projectId",
      "environmentId",
      "deploymentId",
    ] as const)
      asUlid(String(value[key]));
    if (
      !["build", "control", "runtime", "function"].includes(String(value["source"])) ||
      typeof value["occurredAt"] !== "string" ||
      new Date(value["occurredAt"]).toISOString() !== value["occurredAt"]
    )
      return null;
  } catch {
    return null;
  }
  return value as unknown as DiagnosticPayload;
}
function hasMarkerKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = optionalDetailKeys,
): boolean {
  const keys = Object.keys(value);
  const optionalCount = optional.reduce(
    (count, key) => count + Number(Object.hasOwn(value, key)),
    0,
  );
  return (
    keys.length === required.length + optionalCount &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

function validDetails(value: Record<string, unknown>): boolean {
  const isLimit = RUNTIME_LIMIT_DIAGNOSTIC_CODES.some((code) => code === value["code"]);
  const isRuntimeDetail =
    value["source"] === "runtime" && RUNTIME_DETAIL_CODES.has(String(value["code"]));
  if (Object.hasOwn(value, "route")) {
    if (isLimit && value["source"] === "runtime") {
      if (!isRuntimeLimitDiagnosticRoute(value["route"])) return false;
    } else if (isRuntimeDetail) {
      if (!isNormalizedRuntimeDiagnosticRoute(value["route"])) return false;
    } else {
      return false;
    }
  }
  if (
    Object.hasOwn(value, "statusCode") &&
    (!isRuntimeDetail || !isRuntimeDiagnosticStatusCode(value["statusCode"]))
  )
    return false;
  if (
    Object.hasOwn(value, "requestId") &&
    (!isRuntimeDetail ||
      typeof value["requestId"] !== "string" ||
      normalizeDiagnosticRequestId(value["requestId"]) !== value["requestId"])
  )
    return false;
  if (
    Object.hasOwn(value, "durationMs") &&
    (!isRuntimeDetail ||
      typeof value["durationMs"] !== "number" ||
      normalizeDiagnosticDurationMs(value["durationMs"]) !== value["durationMs"])
  )
    return false;
  if (
    Object.hasOwn(value, "exceptionClass") &&
    (!isRuntimeDetail ||
      typeof value["exceptionClass"] !== "string" ||
      normalizeDiagnosticExceptionClass(value["exceptionClass"]) !== value["exceptionClass"])
  )
    return false;
  return true;
}

function asUlid(value: string): never {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value)) throw new TypeError("Invalid diagnostic ULID");
  return value as never;
}
