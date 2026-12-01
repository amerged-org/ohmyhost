import { openMakeCredentialLink, sealMakeCredentialLink, type Ciphertext } from "./grant-vault.js";
import { observeMutation, readMakeGrantTokens, type CatalogCore } from "./management.js";
import type { MutationAuthority, OriginObserver } from "./ports.js";
import { listMakeOrganizations, listMakeTeams } from "./providers/make-catalog.js";
import {
  dispatchMakeCredentialRequest,
  fetchMakeCredentialRequest,
  makeCredentialStatus,
  makeCredentialUuid,
  matchesMakeCredentialLink,
  type MakeCredentialSelection,
} from "./providers/make-credential-requests.js";

interface RequestScope {
  organizationId: string;
  principalId: string;
  grantId: string;
}
export interface MakeCredentialRequestLookup extends RequestScope {
  requestId: string;
}
export interface MakeCredentialRequestInput extends RequestScope {
  providerOrganizationId: number;
  teamId: number;
  selections: MakeCredentialSelection[];
  idempotencyKey: string;
  mutationAuthority: MutationAuthority;
}
type RequestFailure =
  | "running"
  | "denied"
  | "uncertain"
  | "conflict"
  | "reconnect_required"
  | "not_found";
type RequestTerminal = "created" | "denied" | "uncertain";
export type MakeCredentialRequestResult =
  | {
      state: "created";
      requestId: string;
      providerStatus: string;
      authorizationUrl?: string;
      expiresAt?: string | null;
    }
  | { state: RequestFailure; requestId?: string };

type ProviderTarget = Pick<MakeCredentialRequestInput, "providerOrganizationId" | "teamId">;
export interface MakeCredentialRequestRecord extends ProviderTarget {
  state: "running" | RequestTerminal;
  inputDigest: string;
  zone: string;
  providerRequestId?: string;
  encryptedLink?: Ciphertext;
  createdAt: string;
}
export interface MakeCredentialRequestCore extends CatalogCore {
  readMakeCredentialRequest(
    input: MakeCredentialRequestLookup & { mutationAuthority?: MutationAuthority },
  ): Promise<MakeCredentialRequestRecord | null>;
  admitMakeCredentialRequest(
    input: MakeCredentialRequestLookup &
      ProviderTarget & {
        inputDigest: string;
        zone: string;
        grantGeneration: number;
        mutationAuthority: MutationAuthority;
      },
  ): Promise<"admitted" | "existing" | "denied">;
  finishMakeCredentialRequest(
    input: MakeCredentialRequestLookup & {
      state: RequestTerminal;
      providerRequestId?: string;
      encryptedLink?: Ciphertext;
    },
  ): Promise<boolean>;
}
interface Dependencies {
  environment: "development" | "production";
  registration: string;
  key: Uint8Array;
  core: MakeCredentialRequestCore;
  observer: OriginObserver;
  refresh: NonNullable<Parameters<typeof readMakeGrantTokens>[1]["refresh"]>;
  fetcher: typeof fetch;
}
const deadlineMs = 30_000;
const text = new TextEncoder();
const sha256Hex = /^[a-f0-9]{64}$/u;
const idempotencyKey = /^[A-Za-z0-9._:-]{1,128}$/u;
const appName = /^[A-Za-z0-9_-]{1,128}$/u;
const moduleId = /^[A-Za-z0-9_.:-]{1,128}$/u;
const positiveId = (value: number) => Number.isSafeInteger(value) && value > 0;
const readScopes = ["organizations:read", "teams:read", "credential-requests:read"];
const writeScopes = [...readScopes, "credential-requests:write"];

async function digest(parts: unknown[]): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", text.encode(JSON.stringify(parts))),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validSelectors(values: string[] | undefined, pattern: RegExp): boolean {
  return (
    values === undefined ||
    (Array.isArray(values) &&
      values.length > 0 &&
      values.length <= 64 &&
      values.every(
        (value) =>
          typeof value === "string" &&
          pattern.test(value) &&
          !/^(?:arbitrarycall|makeapicall)(?::|$)/iu.test(value.replace(/[-_.]/gu, "")),
      ))
  );
}

function validInput(input: MakeCredentialRequestInput): boolean {
  return (
    typeof input.idempotencyKey === "string" &&
    idempotencyKey.test(input.idempotencyKey) &&
    positiveId(input.providerOrganizationId) &&
    positiveId(input.teamId) &&
    Array.isArray(input.selections) &&
    input.selections.length > 0 &&
    input.selections.length <= 64 &&
    input.selections.every(
      (selection) =>
        selection &&
        typeof selection.appName === "string" &&
        appName.test(selection.appName) &&
        positiveId(selection.appVersion) &&
        (selection.moduleIds !== undefined || selection.endpointNames !== undefined) &&
        validSelectors(selection.moduleIds, moduleId) &&
        validSelectors(selection.endpointNames, appName),
    )
  );
}

function boundedFetch(fetcher: typeof fetch): typeof fetch {
  const deadline = AbortSignal.timeout(deadlineMs);
  return (request, init) =>
    fetcher(request, {
      ...init,
      signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
    });
}

async function resolveTarget(
  scope: RequestScope,
  target: ProviderTarget,
  scopes: string[],
  deps: Dependencies,
  fetcher: typeof fetch,
) {
  let active;
  try {
    active = await readMakeGrantTokens(scope, deps);
  } catch (error) {
    if (error instanceof Error && error.message === "connection_refresh_in_progress")
      return { state: "running" as const };
    if (error instanceof Error && error.message === "connection_reconnect_required")
      return { state: "reconnect_required" as const };
    if (error instanceof Error && error.message === "connection_authority_denied")
      return { state: "denied" as const };
    throw error;
  }
  const { grant, tokens } = active;
  if (!scopes.every((scope) => tokens.scopes?.includes(scope))) {
    return { state: "reconnect_required" as const };
  }
  const accessToken = tokens.accessToken;
  try {
    const matches = (await listMakeOrganizations({ zone: "eu1", accessToken }, fetcher)).filter(
      ({ id }) => id === target.providerOrganizationId,
    );
    const [organization] = matches;
    if (!organization || matches.length !== 1) return { state: "denied" as const };
    const { zone } = organization;
    const teams = await listMakeTeams(
      { zone, accessToken, organizationId: organization.id },
      fetcher,
    );
    if (!teams.some(({ id }) => id === target.teamId)) return { state: "denied" as const };
    return {
      state: "ready" as const,
      provider: {
        providerOrganizationId: target.providerOrganizationId,
        teamId: target.teamId,
        zone,
        accessToken,
      },
      generation: grant.generation,
    };
  } catch {
    // Discovery failed before any credential action was dispatched.
    throw new Error("connection_provider_unavailable");
  }
}

function observeCaller(input: MakeCredentialRequestInput, deps: Dependencies): Promise<void> {
  return observeMutation(deps.observer, {
    organizationId: input.organizationId,
    principalId: input.principalId,
    resourceKind: "organization",
    mutationAuthority: input.mutationAuthority,
  });
}

async function readAsCaller(
  input: MakeCredentialRequestInput,
  ref: MakeCredentialRequestLookup,
  deps: Dependencies,
): Promise<MakeCredentialRequestRecord | null> {
  await observeCaller(input, deps);
  return deps.core.readMakeCredentialRequest({
    ...ref,
    mutationAuthority: input.mutationAuthority,
  });
}

function existingState(
  row: MakeCredentialRequestRecord,
  requestId: string,
): MakeCredentialRequestResult | undefined {
  if (row.state === "created") return undefined;
  if (row.state === "running" && !(Date.now() - Date.parse(row.createdAt) < deadlineMs))
    return { state: "uncertain", requestId };
  return { state: row.state, requestId };
}

function linkIdentity(
  ref: MakeCredentialRequestLookup,
  target: ProviderTarget & { zone: string },
  providerRequestId: string,
  environment: Dependencies["environment"],
) {
  return {
    ...ref,
    providerOrganizationId: target.providerOrganizationId,
    teamId: target.teamId,
    zone: target.zone,
    providerRequestId,
    environment,
  };
}

async function replayLink(
  input: MakeCredentialRequestInput,
  ref: MakeCredentialRequestLookup,
  inputDigest: string,
  zone: string,
  deps: Dependencies,
): Promise<MakeCredentialRequestResult> {
  const row = await readAsCaller(input, ref, deps);
  if (!row) return { state: "not_found", requestId: ref.requestId };
  if (row.inputDigest !== inputDigest) return { state: "conflict", requestId: ref.requestId };
  if (row.zone !== zone) return { state: "denied", requestId: ref.requestId };
  const previous = existingState(row, ref.requestId);
  if (previous) return previous;
  if (
    !row.providerRequestId ||
    !makeCredentialUuid.test(row.providerRequestId) ||
    !row.encryptedLink
  )
    return { state: "uncertain", requestId: ref.requestId };
  try {
    const payload = await openMakeCredentialLink(
      linkIdentity(ref, row, row.providerRequestId, deps.environment),
      row.encryptedLink,
      deps.key,
    );
    if (!payload || typeof payload !== "object")
      return { state: "uncertain", requestId: ref.requestId };
    const { authorizationUrl, providerStatus, expiresAt } = payload as Record<string, unknown>;
    if (
      !matchesMakeCredentialLink(authorizationUrl, row.zone, row.teamId, row.providerRequestId) ||
      typeof providerStatus !== "string" ||
      !makeCredentialStatus.test(providerStatus) ||
      (expiresAt !== undefined &&
        expiresAt !== null &&
        (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))))
    )
      return { state: "uncertain", requestId: ref.requestId };
    return {
      state: "created",
      requestId: ref.requestId,
      providerStatus,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(typeof expiresAt !== "string" || Date.parse(expiresAt) > Date.now()
        ? { authorizationUrl }
        : {}),
    };
  } catch {
    return { state: "uncertain", requestId: ref.requestId };
  }
}

/** Admit each workspace intent exactly once before a credential action is sent to Make. */
export async function createMakeCredentialRequest(
  input: MakeCredentialRequestInput,
  deps: Dependencies,
): Promise<MakeCredentialRequestResult> {
  if (!validInput(input)) return { state: "denied" };
  const { organizationId, principalId, grantId, providerOrganizationId, teamId } = input;
  const scope = { organizationId, principalId, grantId };
  const requestId = await digest([
    "make-credential-request-v1",
    organizationId,
    principalId,
    grantId,
    input.idempotencyKey,
  ]);
  const ref = { ...scope, requestId };
  const inputDigest = await digest([
    providerOrganizationId,
    teamId,
    input.selections.map(({ appName, appVersion, moduleIds, endpointNames }) => [
      appName,
      appVersion,
      moduleIds ?? null,
      endpointNames ?? null,
    ]),
  ]);
  const existing = await readAsCaller(input, ref, deps);
  if (existing && existing.inputDigest !== inputDigest) return { state: "conflict", requestId };
  const disposition = existing && existingState(existing, requestId);
  if (disposition) return disposition;
  const fetcher = boundedFetch(deps.fetcher);
  const active = await resolveTarget(
    scope,
    { providerOrganizationId, teamId },
    writeScopes,
    deps,
    fetcher,
  );
  if (active.state !== "ready") {
    if (!existing && active.state === "running") throw new Error("connection_provider_unavailable");
    return { ...active, ...(existing ? { requestId } : {}) };
  }
  const { provider, generation } = active;
  if (existing) return replayLink(input, ref, inputDigest, provider.zone, deps);
  await observeCaller(input, deps);
  const admitted = await deps.core.admitMakeCredentialRequest({
    ...ref,
    inputDigest,
    providerOrganizationId,
    teamId,
    zone: provider.zone,
    grantGeneration: generation,
    mutationAuthority: input.mutationAuthority,
  });
  if (admitted === "denied") return { state: "denied" };
  if (admitted === "existing") return replayLink(input, ref, inputDigest, provider.zone, deps);

  const outcome = await dispatchMakeCredentialRequest(provider, input.selections, fetcher);
  try {
    if (outcome.state !== "created") {
      const saved = await deps.core.finishMakeCredentialRequest({ ...ref, state: outcome.state });
      return { state: saved ? outcome.state : "uncertain", requestId };
    }
    const { id: providerRequestId, state, ...link } = outcome;
    const encryptedLink = await sealMakeCredentialLink(
      linkIdentity(ref, provider, providerRequestId, deps.environment),
      link,
      deps.key,
    );
    if (
      !(await deps.core.finishMakeCredentialRequest({
        ...ref,
        state,
        providerRequestId,
        encryptedLink,
      }))
    )
      return { state: "uncertain", requestId };
  } catch {
    return { state: "uncertain", requestId };
  }
  return replayLink(input, ref, inputDigest, provider.zone, deps);
}

export async function getMakeCredentialRequest(
  ref: MakeCredentialRequestLookup,
  deps: Dependencies,
): Promise<MakeCredentialRequestResult> {
  if (!sha256Hex.test(ref.requestId)) return { state: "not_found" };
  const row = await deps.core.readMakeCredentialRequest(ref);
  if (!row) return { state: "not_found", requestId: ref.requestId };
  const disposition = existingState(row, ref.requestId);
  if (disposition) return disposition;
  if (!row.providerRequestId) return { state: "uncertain", requestId: ref.requestId };
  const fetcher = boundedFetch(deps.fetcher);
  const active = await resolveTarget(ref, row, readScopes, deps, fetcher);
  if (active.state !== "ready") return { ...active, requestId: ref.requestId };
  if (active.provider.zone !== row.zone) return { state: "denied", requestId: ref.requestId };
  const result = await fetchMakeCredentialRequest(active.provider, row.providerRequestId, fetcher);
  if (result.state !== "created") return { ...result, requestId: ref.requestId };
  const { state, providerStatus, expiresAt } = result;
  return {
    state,
    requestId: ref.requestId,
    providerStatus,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}
