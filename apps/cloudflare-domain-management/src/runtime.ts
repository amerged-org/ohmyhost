import { createHash, timingSafeEqual } from "node:crypto";
import {
  CLOUDFLARE_DNS_CONFIRMATION_PATH,
  CLOUDFLARE_DNS_CONFIRMATION_COOKIE,
  CLOUDFLARE_DNS_FORWARD_TOKEN,
} from "@ohmyhost/contracts/platform-origins";
import { CloudflareAuthorizationClosedError } from "@ohmyhost/database";
import { parseProjectHandle } from "@ohmyhost/project-handles";
import { parseUlid } from "@ohmyhost/platform";

const AUTHORIZATION_TTL_MILLISECONDS = 24 * 60 * 60 * 1_000;
const ZONE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

interface CloudflareDomainManagementClock {
  now(): Date;
}

export interface CloudflareDomainManagementIds {
  next(): string;
}

export interface CloudflareOAuthStateSigner {
  sign(input: string): Promise<string>;
}

export interface CloudflareTokenCipher {
  seal(
    plaintext: string,
    associatedData: string,
  ): Promise<{
    readonly ciphertext: string;
    readonly nonce: string;
    readonly keyVersion: number;
  }>;
}

export interface CloudflareCustomerOAuthProvider {
  authorizationUrl(input: { readonly state: string; readonly codeChallenge?: string }): string;
  exchangeAuthorizationCode(
    code: string,
    codeVerifier?: string,
  ): Promise<{
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly expiresInSeconds: number;
    readonly scopes: readonly ["dns.write", "zone.read"];
  }>;
  observeZone(
    accessToken: string,
    zone: string,
  ): Promise<
    | { readonly state: "absent"; readonly zoneName: string }
    | {
        readonly state: "found";
        readonly zoneId: string;
        readonly zoneName: string;
        readonly accountId: string;
      }
  >;
  revokeRefreshToken(refreshToken: string): Promise<void>;
}

export interface CloudflareDomainManagementPersistence {
  claimAuthorization(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly authorizationId: string;
    readonly principalId: string;
    readonly zoneName: string;
    readonly idempotencyKeySha256: string;
    readonly requestSha256: string;
    readonly stateSha256: Uint8Array;
    readonly issuedAt: string;
    readonly expiresAt: string;
  }): Promise<{
    readonly organizationId: string;
    readonly projectId: string;
    readonly authorizationId: string;
    readonly principalId: string;
    readonly zoneName: string;
    readonly idempotencyKeySha256: string;
    readonly requestSha256: string;
    readonly stateSha256: Uint8Array;
    readonly issuedAt: string;
    readonly expiresAt: string;
  }>;
  readAuthorization(input: {
    readonly authorizationId: string;
    readonly stateSha256: Uint8Array;
    readonly now: string;
  }): Promise<{
    readonly organizationId: string;
    readonly projectId: string;
    readonly principalId: string;
    readonly workosOrganizationId: string;
    readonly projectName: string;
    readonly zone: string;
  } | null>;
  /** Only the authenticated browser-state proof may request consumption. */
  consumeAuthorization(input: {
    readonly authorizationId: string;
    readonly stateSha256: Uint8Array;
    readonly consumedAt: string;
  }): Promise<
    | {
        readonly organizationId: string;
        readonly projectId: string;
        readonly authorizationId: string;
        readonly principalId: string;
        readonly zoneName: string;
      }
    | "refresh_in_progress"
    | null
  >;
  putGrant(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly authorizationId: string;
    readonly principalId: string;
    readonly zoneName: string;
    readonly zoneId: string;
    readonly accountId: string;
    readonly scopes: readonly ["dns.write", "zone.read"];
    readonly accessCiphertext: string;
    readonly accessNonce: string;
    readonly refreshCiphertext: string;
    readonly refreshNonce: string;
    readonly keyVersion: number;
    readonly accessExpiresAt: string;
    readonly connectedAt: string;
  }): Promise<"created" | "existing">;
  readStatus(input: { readonly organizationId: string; readonly projectId: string }): Promise<{
    readonly status: "not_authorized" | "pending" | "authorized" | "expired" | "revoked";
    readonly zone: string | null;
    readonly scopes: readonly ("dns.write" | "zone.read")[];
    readonly expiresAt: string | null;
  }>;
  configureDomains(input: {
    readonly platform: "development" | "production";
    readonly organizationId: string;
    readonly projectId: string;
    readonly principalId: string;
    readonly idempotencyKeySha256: string;
    readonly requestSha256: string;
    readonly projectHandle: string;
    readonly configuredAt: string;
  }): Promise<{
    readonly status: 202;
    readonly location: string;
    readonly body: Readonly<Record<string, unknown>>;
  }>;
}

export function createCloudflareDomainManagementRuntime(dependencies: {
  readonly platform: "development" | "production";
  readonly clock: CloudflareDomainManagementClock;
  readonly ids: CloudflareDomainManagementIds;
  readonly stateSigner: CloudflareOAuthStateSigner;
  readonly tokenCipher: CloudflareTokenCipher;
  readonly oauth: CloudflareCustomerOAuthProvider;
  readonly persistence: CloudflareDomainManagementPersistence;
  readonly grantAccess: {
    refreshAccess(scope: {
      organizationId: string;
      projectId: string;
    }): Promise<{ readonly status: string }>;
  };
}) {
  return Object.freeze({
    async beginAuthorization(rawInput: unknown) {
      const input = parseBeginAuthorizationInput(rawInput);
      const authorizationId = dependencies.ids.next();
      const state = await handoffToken(dependencies.stateSigner, authorizationId, input);
      const issuedAt = dependencies.clock.now();
      const expiresAt = new Date(issuedAt.getTime() + AUTHORIZATION_TTL_MILLISECONDS);
      const claimed = await dependencies.persistence.claimAuthorization({
        ...input,
        authorizationId,
        principalId: input.actorId,
        zoneName: input.zone,
        stateSha256: sha256(state),
        issuedAt: issuedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      });
      const claimedState = await handoffToken(dependencies.stateSigner, claimed.authorizationId, {
        organizationId: claimed.organizationId,
        projectId: claimed.projectId,
        actorId: claimed.principalId,
        idempotencyKeySha256: claimed.idempotencyKeySha256,
        requestSha256: claimed.requestSha256,
        zone: claimed.zoneName,
      });
      if (!equalDigest(claimed.stateSha256, sha256(claimedState))) {
        throw new CloudflareAuthorizationClosedError();
      }
      const origin =
        dependencies.platform === "production"
          ? "https://app.ohmyho.st"
          : "https://dev.app.ohmyho.st";
      const url = new URL(CLOUDFLARE_DNS_CONFIRMATION_PATH, origin);
      url.searchParams.set("request", claimedState);
      return Object.freeze({
        authorizationId: claimed.authorizationId,
        authorizationUrl: url.href,
        expiresAt: claimed.expiresAt,
      });
    },

    async readAuthorization(rawInput: unknown) {
      const input = exactRecord(rawInput, ["request"]);
      const request = String(input["request"]);
      const authorizationId = CLOUDFLARE_DNS_FORWARD_TOKEN.exec(request)?.[1];
      if (!authorizationId) return null;
      return dependencies.persistence.readAuthorization({
        authorizationId,
        stateSha256: sha256(request),
        now: dependencies.clock.now().toISOString(),
      });
    },

    async startAuthorization(rawInput: unknown) {
      const input = exactRecord(rawInput, ["request", "confirmation"]);
      const request = String(input["request"]);
      const confirmation = String(input["confirmation"]);
      const authorizationId = CLOUDFLARE_DNS_FORWARD_TOKEN.exec(request)?.[1];
      if (!authorizationId || !CLOUDFLARE_DNS_CONFIRMATION_COOKIE.test(confirmation)) return null;
      const stateSha256 = sha256(request);
      if (!equalDigest(stateSha256, Buffer.from(confirmation.slice(44), "hex"))) return null;
      const pending = await dependencies.persistence.readAuthorization({
        authorizationId,
        stateSha256,
        now: dependencies.clock.now().toISOString(),
      });
      if (pending === null) return null;
      const state = await browserState(dependencies.stateSigner, authorizationId, confirmation);
      const verifier = await codeVerifier(dependencies.stateSigner, authorizationId, confirmation);
      return dependencies.oauth.authorizationUrl({
        state,
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      });
    },

    async getStatus(rawInput: unknown) {
      const input = parseScope(rawInput, ["actorId", "organizationId", "projectId"]);
      const status = await dependencies.persistence.readStatus(input);
      // An expired access token of a stored grant is renewed first; the grant stays expired only
      // when Cloudflare refuses its refresh token, and a refresh outage stays unavailable.
      if (status.status !== "expired" || status.zone === null) return status;
      const access = await dependencies.grantAccess.refreshAccess({
        organizationId: parseUlid(input.organizationId),
        projectId: parseUlid(input.projectId),
      });
      return access.status === "ready" ? dependencies.persistence.readStatus(input) : status;
    },

    async configureDomains(rawInput: unknown) {
      const input = parseConfigureDomainsInput(rawInput);
      return dependencies.persistence.configureDomains({
        ...input,
        platform: dependencies.platform,
        principalId: input.actorId,
        configuredAt: dependencies.clock.now().toISOString(),
      });
    },

    async completeAuthorization(rawInput: unknown) {
      const input = parseCallbackInput(rawInput);
      const authorizationId = CLOUDFLARE_DNS_FORWARD_TOKEN.exec(input.state)?.[1];
      if (!authorizationId) return Object.freeze({ status: "invalid" as const });
      const expected = await browserState(
        dependencies.stateSigner,
        authorizationId,
        input.confirmation,
      );
      if (!equalDigest(sha256(expected), sha256(input.state)))
        return Object.freeze({ status: "invalid" as const });
      const verifier = await codeVerifier(
        dependencies.stateSigner,
        authorizationId,
        input.confirmation,
      );
      const consumed = await dependencies.persistence.consumeAuthorization({
        authorizationId,
        stateSha256: Uint8Array.from(Buffer.from(input.confirmation.slice(44), "hex")),
        consumedAt: dependencies.clock.now().toISOString(),
      });
      if (consumed === null || consumed === "refresh_in_progress")
        return Object.freeze({ status: consumed ?? ("invalid" as const) });
      let tokens;
      try {
        tokens = await dependencies.oauth.exchangeAuthorizationCode(input.code, verifier);
      } catch {
        return Object.freeze({ status: "token_exchange_failed" as const });
      }
      // Ask Cloudflare to revoke a token pair that could not be stored as a project grant.
      const abandon = async (
        status:
          | "wrong_zone"
          | "zone_observe_failed"
          | "token_encrypt_failed"
          | "grant_persist_failed",
      ) => {
        try {
          await dependencies.oauth.revokeRefreshToken(tokens.refreshToken);
        } catch {
          console.warn("CLOUDFLARE_OAUTH_REVOCATION_FAILED", { authorizationId, status });
          return Object.freeze({
            status:
              status === "wrong_zone"
                ? ("wrong_zone_revocation_failed" as const)
                : ("revocation_failed" as const),
          });
        }
        return Object.freeze({ status });
      };
      let zone;
      try {
        zone = await dependencies.oauth.observeZone(tokens.accessToken, consumed.zoneName);
      } catch {
        return abandon("zone_observe_failed");
      }
      if (zone.state !== "found" || zone.zoneName !== consumed.zoneName) {
        return abandon("wrong_zone");
      }
      const connectedAt = dependencies.clock.now();
      const associatedData = grantAssociatedData(consumed);
      let access;
      let refresh;
      try {
        [access, refresh] = await Promise.all([
          dependencies.tokenCipher.seal(tokens.accessToken, `${associatedData}:access`),
          dependencies.tokenCipher.seal(tokens.refreshToken, `${associatedData}:refresh`),
        ]);
      } catch {
        return abandon("token_encrypt_failed");
      }
      if (access.keyVersion !== refresh.keyVersion) {
        return abandon("token_encrypt_failed");
      }
      try {
        await dependencies.persistence.putGrant({
          ...consumed,
          zoneId: zone.zoneId,
          accountId: zone.accountId,
          scopes: tokens.scopes,
          accessCiphertext: access.ciphertext,
          accessNonce: access.nonce,
          refreshCiphertext: refresh.ciphertext,
          refreshNonce: refresh.nonce,
          keyVersion: access.keyVersion,
          accessExpiresAt: new Date(
            connectedAt.getTime() + tokens.expiresInSeconds * 1_000,
          ).toISOString(),
          connectedAt: connectedAt.toISOString(),
        });
      } catch {
        return abandon("grant_persist_failed");
      }
      return Object.freeze({ status: "authorized" as const });
    },
  });
}

export class CloudflareZoneNotBoundError extends Error {
  public constructor() {
    super(
      "Declare a Paid domain or mail sender in this project's requested zone before authorizing Cloudflare.",
    );
    this.name = "CloudflareZoneNotBoundError";
  }
}

async function handoffToken(
  signer: CloudflareOAuthStateSigner,
  authorizationId: string,
  input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly actorId: string;
    readonly idempotencyKeySha256: string;
    readonly requestSha256: string;
    readonly zone: string;
  },
): Promise<string> {
  requireUlid(authorizationId);
  const signature = await signer.sign(
    JSON.stringify([
      "ohmyhost.cloudflare-dns-handoff/v1",
      authorizationId,
      input.organizationId,
      input.projectId,
      input.actorId,
      input.idempotencyKeySha256,
      input.requestSha256,
      input.zone,
    ]),
  );
  if (!/^[A-Za-z0-9_-]{43}$/u.test(signature)) {
    throw new TypeError("Cloudflare OAuth state signer returned an invalid signature");
  }
  return `f1.${authorizationId}.${signature}`;
}

async function browserState(
  signer: CloudflareOAuthStateSigner,
  authorizationId: string,
  confirmation: string,
): Promise<string> {
  const signature = await signer.sign(
    JSON.stringify(["ohmyhost.cloudflare-dns-browser/v2", authorizationId, confirmation]),
  );
  if (!/^[A-Za-z0-9_-]{43}$/u.test(signature))
    throw new TypeError("Cloudflare OAuth state signer returned an invalid signature");
  return `f1.${authorizationId}.${signature}`;
}

async function codeVerifier(
  signer: CloudflareOAuthStateSigner,
  authorizationId: string,
  confirmation: string,
): Promise<string> {
  const verifier = await signer.sign(
    JSON.stringify(["ohmyhost.cloudflare-dns-pkce/v1", authorizationId, confirmation]),
  );
  if (!/^[A-Za-z0-9_-]{43}$/u.test(verifier))
    throw new TypeError("Cloudflare OAuth state signer returned an invalid verifier");
  return verifier;
}

function parseBeginAuthorizationInput(value: unknown) {
  const input = exactRecord(value, [
    "actorId",
    "idempotencyKeySha256",
    "organizationId",
    "projectId",
    "requestSha256",
    "zone",
  ]);
  const scope = parseScope(input, [
    "actorId",
    "idempotencyKeySha256",
    "organizationId",
    "projectId",
    "requestSha256",
    "zone",
  ]);
  if (
    typeof input["zone"] !== "string" ||
    !validCustomerZone(input["zone"]) ||
    !/^sha256:[a-f0-9]{64}$/u.test(String(input["idempotencyKeySha256"])) ||
    !/^sha256:[a-f0-9]{64}$/u.test(String(input["requestSha256"]))
  ) {
    throw new TypeError("Cloudflare authorization input is invalid");
  }
  return Object.freeze({
    ...scope,
    idempotencyKeySha256: String(input["idempotencyKeySha256"]),
    requestSha256: String(input["requestSha256"]),
    zone: input["zone"],
  });
}

function validCustomerZone(value: string): boolean {
  return (
    ZONE.test(value) &&
    !value.endsWith(".poc.installation.example.test") &&
    value !== "omh.st" &&
    !value.endsWith(".omh.st") &&
    value !== "ohmyho.st" &&
    !value.endsWith(".ohmyho.st")
  );
}

function parseConfigureDomainsInput(value: unknown) {
  const input = exactRecord(value, [
    "actorId",
    "idempotencyKeySha256",
    "organizationId",
    "projectHandle",
    "projectId",
    "requestSha256",
  ]);
  const scope = parseScope(input, Object.keys(input));
  const handle = parseProjectHandle(input["projectHandle"]);
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(String(input["idempotencyKeySha256"])) ||
    !/^sha256:[a-f0-9]{64}$/u.test(String(input["requestSha256"]))
  ) {
    throw new TypeError("Cloudflare project domains are invalid");
  }
  return Object.freeze({
    ...scope,
    idempotencyKeySha256: String(input["idempotencyKeySha256"]),
    requestSha256: String(input["requestSha256"]),
    projectHandle: handle,
  });
}

function parseCallbackInput(value: unknown) {
  const input = exactRecord(value, ["code", "confirmation", "state"]);
  const code = String(input["code"]);
  const state = String(input["state"]);
  const confirmation = String(input["confirmation"]);
  if (
    !/^[A-Za-z0-9._~-]{8,2048}$/u.test(code) ||
    !CLOUDFLARE_DNS_CONFIRMATION_COOKIE.test(confirmation)
  ) {
    throw new TypeError("Cloudflare OAuth callback is invalid");
  }
  return Object.freeze({ code, state, confirmation });
}

function parseScope(value: unknown, keys: readonly string[]) {
  const input = exactRecord(value, keys);
  const organizationId = String(input["organizationId"]);
  const projectId = String(input["projectId"]);
  const actorId = String(input["actorId"]);
  requireUlid(organizationId);
  requireUlid(projectId);
  if (actorId.length < 1 || actorId.length > 256 || containsControlCharacter(actorId)) {
    throw new TypeError("Cloudflare domain-management scope is invalid");
  }
  return Object.freeze({ organizationId, projectId, actorId });
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0);
    return code !== undefined && (code <= 0x1f || code === 0x7f);
  });
}

function grantAssociatedData(input: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly authorizationId: string;
}): string {
  return `ohmyhost.cloudflare-project-grant/v1:${input.organizationId}:${input.projectId}:${input.authorizationId}`;
}

function sha256(value: string): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(value).digest());
}

function equalDigest(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function requireUlid(value: string): void {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(value)) throw new TypeError("ULID is invalid");
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Cloudflare domain-management input is invalid");
  }
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError("Cloudflare domain-management input is invalid");
  }
  return record;
}
