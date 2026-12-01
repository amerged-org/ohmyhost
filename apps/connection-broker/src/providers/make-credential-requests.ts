import { makeZoneOrigin, readBounded } from "./make-catalog.js";

export interface MakeCredentialSelection {
  appName: string;
  appVersion: number;
  moduleIds?: string[];
  endpointNames?: string[];
}
interface MakeTeamContext {
  zone: string;
  providerOrganizationId: number;
  teamId: number;
  accessToken: string;
}
interface CredentialRequestSnapshot {
  id: string;
  providerStatus: string;
  expiresAt?: string | null;
}

export const makeCredentialUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const makeCredentialStatus = /^[a-z][a-z_]{0,31}$/u;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseSnapshot(value: unknown, target: MakeTeamContext): CredentialRequestSnapshot {
  if (
    !record(value) ||
    value["organizationId"] !== target.providerOrganizationId ||
    value["teamId"] !== target.teamId ||
    typeof value["id"] !== "string" ||
    !makeCredentialUuid.test(value["id"]) ||
    typeof value["status"] !== "string" ||
    !makeCredentialStatus.test(value["status"])
  )
    throw new Error("make_credential_response_invalid");
  const expiresAt = value["expiresAt"];
  if (
    expiresAt !== undefined &&
    expiresAt !== null &&
    (typeof expiresAt !== "string" ||
      expiresAt.length > 64 ||
      !Number.isFinite(Date.parse(expiresAt)))
  )
    throw new Error("make_credential_response_invalid");
  return {
    id: value["id"],
    providerStatus: value["status"],
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

export function matchesMakeCredentialLink(
  uri: unknown,
  zone: string,
  teamId: number,
  providerRequestId: string,
): uri is string {
  return (
    uri ===
    `${makeZoneOrigin(zone)}/${teamId}/credentials-requests/inbox?requestId=${providerRequestId}`
  );
}

function send(
  target: MakeTeamContext,
  path: string,
  fetcher: typeof fetch,
  body?: object,
): Promise<Response> {
  return fetcher(`${makeZoneOrigin(target.zone)}/api/v2/credential-requests${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${target.accessToken}`,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
}

export async function dispatchMakeCredentialRequest(
  target: MakeTeamContext,
  selections: MakeCredentialSelection[],
  fetcher: typeof fetch,
): Promise<
  | ({ state: "created"; authorizationUrl: string } & CredentialRequestSnapshot)
  | { state: "denied" | "uncertain" }
> {
  try {
    const response = await send(target, "/actions/create", fetcher, {
      teamId: target.teamId,
      credentials: selections.map(({ appName, appVersion, moduleIds, endpointNames }) => ({
        appName,
        appVersion,
        ...(moduleIds === undefined ? {} : { appModules: moduleIds }),
        ...(endpointNames === undefined ? {} : { appEndpoints: endpointNames }),
      })),
    });
    if ([400, 401, 403, 404, 405, 422].includes(response.status)) return { state: "denied" };
    const body = await readBounded(response, 1024 * 1024);
    if (!record(body)) return { state: "uncertain" };
    const snapshot = parseSnapshot(body["request"], target);
    if (!matchesMakeCredentialLink(body["publicUri"], target.zone, target.teamId, snapshot.id))
      return { state: "uncertain" };
    return { state: "created", ...snapshot, authorizationUrl: body["publicUri"] };
  } catch {
    return { state: "uncertain" };
  }
}

export async function fetchMakeCredentialRequest(
  target: MakeTeamContext,
  providerRequestId: string,
  fetcher: typeof fetch,
): Promise<
  | ({ state: "created" } & CredentialRequestSnapshot)
  | { state: "denied" | "not_found" | "uncertain" }
> {
  if (!makeCredentialUuid.test(providerRequestId)) return { state: "uncertain" };
  try {
    const response = await send(target, `/requests/${providerRequestId}/detail`, fetcher);
    if (response.status === 404) return { state: "not_found" };
    if (response.status === 401 || response.status === 403) return { state: "denied" };
    const body = await readBounded(response, 1024 * 1024);
    if (!record(body)) return { state: "uncertain" };
    const snapshot = parseSnapshot(body["requestDetail"], target);
    if (snapshot.id !== providerRequestId) return { state: "uncertain" };
    return { state: "created", ...snapshot };
  } catch {
    return { state: "uncertain" };
  }
}
