const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;
const TOKEN_PREFIX = "omh_jobs_v1";
const MIN_SECRET_LENGTH = 32;
const ALLOWED_ORIGINS = new Set(["https://jobs.dev.ohmyho.st", "https://jobs.ohmyho.st"]);

export const JOB_GATEWAY_ORIGIN_PRODUCTION = "https://jobs.ohmyho.st";
export const JOB_GATEWAY_ORIGIN_DEVELOPMENT = "https://jobs.dev.ohmyho.st";
export const JOB_TRANSFER_ORIGIN_PRODUCTION = "https://job-files.ohmyho.st";
export const JOB_TRANSFER_ORIGIN_DEVELOPMENT = "https://job-files.dev.ohmyho.st";
export const JOBS_BASE_URL_NAME = "OHMYHOST_JOBS_BASE_URL";
export const JOBS_TOKEN_NAME = "OHMYHOST_JOBS_TOKEN";

export interface JobAppTokenScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly deploymentId: string;
  readonly origin: typeof JOB_GATEWAY_ORIGIN_PRODUCTION | typeof JOB_GATEWAY_ORIGIN_DEVELOPMENT;
}

export function jobGatewayOriginForProduction(
  isProduction: boolean,
): typeof JOB_GATEWAY_ORIGIN_PRODUCTION | typeof JOB_GATEWAY_ORIGIN_DEVELOPMENT {
  return isProduction ? JOB_GATEWAY_ORIGIN_PRODUCTION : JOB_GATEWAY_ORIGIN_DEVELOPMENT;
}

export function jobTransferOriginForGateway(origin: string): string | null {
  if (origin === JOB_GATEWAY_ORIGIN_PRODUCTION) return JOB_TRANSFER_ORIGIN_PRODUCTION;
  if (origin === JOB_GATEWAY_ORIGIN_DEVELOPMENT) return JOB_TRANSFER_ORIGIN_DEVELOPMENT;
  return null;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const padded =
    value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (encodeBase64Url(bytes) !== value) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new TypeError("Invalid job app token secret");
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function validateScope(scope: JobAppTokenScope): void {
  if (
    !ULID.test(scope.organizationId) ||
    !ULID.test(scope.projectId) ||
    !ULID.test(scope.environmentId) ||
    !ULID.test(scope.deploymentId) ||
    !ALLOWED_ORIGINS.has(scope.origin)
  ) {
    throw new TypeError("Invalid job app token scope");
  }
}

/**
 * Signs a deployment-scoped bearer token for app-to-jobs gateway requests.
 * Core still enforces active deployment, route status and egress grant on every call.
 */
export async function signJobAppToken(scope: JobAppTokenScope, secret: string): Promise<string> {
  validateScope(scope);
  const key = await importHmacKey(secret, "sign");
  const payload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        d: scope.deploymentId,
        e: scope.environmentId,
        o: scope.organizationId,
        p: scope.projectId,
        u: scope.origin,
      }),
    ),
  );
  const signingInput = `${TOKEN_PREFIX}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)),
  );
  return `${signingInput}.${encodeBase64Url(signature)}`;
}

/**
 * Verifies a deployment-scoped jobs bearer token in constant time and binds it to the
 * expected jobs gateway origin so tokens cannot replay across environments.
 */
export async function verifyJobAppToken(
  token: string,
  expectedOrigin: string,
  secret: string,
): Promise<Omit<JobAppTokenScope, "origin"> | null> {
  if (
    typeof token !== "string" ||
    !ALLOWED_ORIGINS.has(expectedOrigin) ||
    typeof secret !== "string" ||
    secret.length < MIN_SECRET_LENGTH
  ) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const [, payloadPart, sigPart] = parts as [string, string, string];
  const sigBytes = decodeBase64Url(sigPart);
  if (sigBytes === null || sigBytes.byteLength !== 32) return null;
  const key = await importHmacKey(secret, "verify");
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(`${TOKEN_PREFIX}.${payloadPart}`),
  );
  if (!valid) return null;
  const payloadBytes = decodeBase64Url(payloadPart);
  if (payloadBytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "d,e,o,p,u") return null;
  const { o, p, e, d, u } = record;
  if (
    typeof o !== "string" ||
    typeof p !== "string" ||
    typeof e !== "string" ||
    typeof d !== "string" ||
    u !== expectedOrigin ||
    ![o, p, e, d].every((id) => ULID.test(id))
  ) {
    return null;
  }
  return Object.freeze({
    organizationId: o,
    projectId: p,
    environmentId: e,
    deploymentId: d,
  });
}
