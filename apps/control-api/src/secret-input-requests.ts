import { createUlidFactory, intersectAuthorizationRestriction } from "@ohmyhost/platform";
import type { AuthenticatedPrincipal } from "./contracts.js";
import {
  type SecretInputRequestStatus,
  type SecretInputRequestsPort,
  type SecretInputResult,
} from "./secret-input-request-port.js";
export type { SecretInputRequestStatus, SecretInputRequestsPort, SecretInputResult };
import { observeCredentialOrigin } from "./integration-origin-observer.js";
import type { WorkosSessionStatusPort } from "./workos-session-status.js";
import type { WorkosUserApiKeyStatusPort } from "./workos-user-api-keys.js";

/** The stored request as the Core answers it. A token value is never part of it. */
export interface SecretInputRequestRecord {
  readonly requestHash: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly environmentName: string;
  readonly principalId: `user:${string}`;
  readonly credentialId: string;
  readonly origin: unknown;
  readonly names: readonly string[];
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly submissionId: string | null;
  readonly results: readonly SecretInputResult[] | null;
  readonly expired: boolean;
}

export interface SecretInputRequestRuntime {
  createSecretInputRequest(
    input: unknown,
  ): Promise<{ readonly expiresAt: string; readonly environmentName: string } | null>;
  readSecretInputRequest(input: unknown): Promise<SecretInputRequestRecord | null>;
  consumeSecretInputRequest(input: unknown): Promise<SecretInputRequestRecord | null>;
  completeSecretInputRequest(input: unknown): Promise<boolean>;
  readSecretInputRequestStatus(input: unknown): Promise<SecretInputRequestRecord | null>;
}

export function isSecretInputRequestRuntime(value: unknown): value is SecretInputRequestRuntime {
  return (
    typeof value === "object" &&
    value !== null &&
    [
      "createSecretInputRequest",
      "readSecretInputRequest",
      "consumeSecretInputRequest",
      "completeSecretInputRequest",
      "readSecretInputRequestStatus",
    ].every((method) => typeof Reflect.get(value, method) === "function")
  );
}

/** The stored microsecond form as the millisecond ISO string callers compare. */
const publicTimestamp = (stored: string) => `${stored.slice(0, 23)}Z`;

function encodeToken(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** The caller's own credential, captured as the origin the form is later observed against. Never a token value. */
/** Null when the caller holds no credential that can own a request (a connected chat client uses `secret_input_request`). */
function originOf(principal: AuthenticatedPrincipal) {
  if (
    principal.connectUser ||
    principal.handoffDelegation !== undefined ||
    principal.secretRequestSubmission !== undefined ||
    principal.authorizationPrincipal.kind !== "user"
  )
    return null;
  const restriction = intersectAuthorizationRestriction(
    principal.authorizationRestriction,
    principal.authorizationScopeConstraint,
  );
  const common = restriction === undefined ? {} : { authorizationRestriction: restriction };
  if (principal.userApiKey) {
    const key = principal.userApiKey;
    if (principal.actorId !== `user:${key.userId}` || !key.permissions.includes("secrets:write"))
      return null;
    return {
      credentialId: key.id,
      origin: {
        kind: "api_key" as const,
        keyId: key.id,
        userId: key.userId,
        workosOrganizationId: key.organizationId,
        ...common,
      },
    };
  }
  const session = principal.session;
  if (
    !session ||
    principal.actorId !== `user:${session.userId}` ||
    !session.sessionId ||
    !Number.isSafeInteger(session.tokenExpiresAt) ||
    session.tokenExpiresAt <= 0
  )
    return null;
  return {
    credentialId: session.sessionId,
    origin: {
      kind: "session" as const,
      sessionId: session.sessionId,
      userId: session.userId,
      workosOrganizationId: session.organizationId,
      tokenExpiresAt: session.tokenExpiresAt,
      ...common,
    },
  };
}

export function createSecretInputRequests(input: {
  readonly origin: string;
  readonly runtime: SecretInputRequestRuntime;
  readonly crypto?: Crypto;
}): SecretInputRequestsPort {
  const crypto = input.crypto ?? globalThis.crypto;
  const digest = async (value: string) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  return {
    async create(request) {
      const captured = originOf(request.principal);
      if (captured === null) return null;
      const opaque = encodeToken(crypto.getRandomValues(new Uint8Array(32)));
      const requestHash = await digest(opaque);
      const created = await input.runtime.createSecretInputRequest({
        requestHash,
        organizationId: request.organizationId,
        projectId: request.projectId,
        environmentId: request.environmentId,
        principalId: request.principal.actorId,
        credentialId: captured.credentialId,
        origin: captured.origin,
        names: request.names,
      });
      if (created === null) return null;
      const url = new URL("/mcp/secrets", input.origin);
      url.searchParams.set("request", opaque);
      return {
        request_id: requestHash,
        url: url.href,
        expires_at: publicTimestamp(created.expiresAt),
      };
    },
    async status(request) {
      if (!/^[a-f0-9]{64}$/u.test(request.requestId)) return null;
      const row = await input.runtime.readSecretInputRequestStatus({
        requestHash: request.requestId,
        organizationId: request.organizationId,
        projectId: request.projectId,
        environmentId: request.environmentId,
        principalId: request.principalId,
      });
      if (row === null) return null;
      const base = { request_id: row.requestHash, expires_at: publicTimestamp(row.expiresAt) };
      if (row.consumedAt === null) {
        if (!row.expired) return { ...base, state: "pending" };
        // Nothing was written: every requested name is reported unconfirmed, as for a form that expired half-way.
        return {
          ...base,
          state: "expired",
          secrets: row.names.map((name) => ({ name, state: "unconfirmed" as const })),
        };
      }
      // A spent form without recorded results is still being written; once it expired, its writes are unconfirmed.
      if (row.results === null && !row.expired) return { ...base, state: "pending" };
      const secrets = row.names.map((name, index) => ({
        name,
        state: row.results?.[index] ?? ("unconfirmed" as const),
      }));
      return {
        ...base,
        state: secrets.every((secret) => secret.state === "saved") ? "saved" : "incomplete",
        secrets,
      };
    },
  };
}

/** What the anonymous form needs to show and write one link of a CLI or token. */
export type SecretFormRequest = SecretInputRequestRecord;

export type SecretFormConsumption =
  | {
      readonly outcome: "consumed";
      readonly request: SecretFormRequest;
      readonly submissionId: string;
    }
  | { readonly outcome: "refused" }
  | { readonly outcome: "unavailable" };

/**
 * The redemption of a link. The origin is observed at the provider before anything is spent: when the provider cannot
 * be asked, nothing is consumed and the link stays valid until it expires.
 */
export function createSecretFormRedemption(input: {
  readonly runtime: SecretInputRequestRuntime;
  readonly sessionStatus: WorkosSessionStatusPort;
  readonly apiKeyStatus: WorkosUserApiKeyStatusPort;
  readonly resolveOrganization: (workosOrganizationId: string) => Promise<string | null>;
  readonly now: () => Date;
  readonly crypto?: Crypto;
}) {
  const crypto = input.crypto ?? globalThis.crypto;
  const submissions = createUlidFactory({
    clock: { now: input.now },
    entropy: {
      fill: (bytes) => {
        crypto.getRandomValues(bytes);
      },
    },
  });
  const find = async (opaque: string) => {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(opaque)) return null;
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opaque));
    const requestHash = [...new Uint8Array(bytes)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return input.runtime.readSecretInputRequest({ requestHash });
  };
  return {
    /** A link that is still usable (unused and unexpired). */
    async read(opaque: string): Promise<SecretFormRequest | null> {
      const request = await find(opaque);
      return request !== null && request.consumedAt === null && !request.expired ? request : null;
    },
    /** A link that was used or expired; the form answers it with the fresh-link page. */
    async stale(opaque: string): Promise<boolean> {
      const request = await find(opaque);
      return request !== null && (request.consumedAt !== null || request.expired);
    },
    async consume(request: SecretFormRequest): Promise<SecretFormConsumption> {
      let current: boolean;
      try {
        current = await observeCredentialOrigin(
          {
            origin: request.origin,
            organizationId: request.organizationId,
            principalId: request.principalId,
            projectId: request.projectId,
            environmentId: request.environmentId,
            action: "secrets:write",
          },
          input,
        );
      } catch {
        return { outcome: "unavailable" };
      }
      if (!current) return { outcome: "refused" };
      const submissionId = submissions.next();
      const consumed = await input.runtime.consumeSecretInputRequest({
        requestHash: request.requestHash,
        submissionId,
      });
      return consumed === null
        ? { outcome: "refused" }
        : { outcome: "consumed", request: consumed, submissionId };
    },
    async complete(
      request: SecretFormRequest,
      submissionId: string,
      results: readonly SecretInputResult[],
    ) {
      // The values are already written; a failed record would leave the status unconfirmed, so it is tried again with the
      // same submission (the Core records the results once, so a repeat after a lost answer changes nothing).
      let failure: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await input.runtime.completeSecretInputRequest({
            requestHash: request.requestHash,
            submissionId,
            results,
          });
          return;
        } catch (error) {
          failure = error;
        }
      }
      throw failure;
    },
  };
}

export type SecretFormRedemption = ReturnType<typeof createSecretFormRedemption>;
