import { expect, test, vi } from "vitest";
import { sealGrantTokens } from "../src/grant-vault.js";
import type { MakeCredentialRequestRecord } from "../src/make-credential-requests.js";
import { ConnectionBrokerManagementService } from "../src/worker-main.js";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      _context: unknown,
      readonly env: unknown,
    ) {}
  },
}));

test("journals one team-scoped Make credential action and keeps the link private on status and uncertainty", async () => {
  const organizationId = "01M145HEM4JWAP8KJBG92BSCGE";
  const principalId = "user:user_test";
  const grantId = "01M400GSJ36CCXDS2ZBATQ9ZFT";
  const registration = "make-development-3";
  const key = new Uint8Array(32);
  const expiresAt = "2035-01-01T00:00:00.000Z";
  const toolInput = {
    organizationId,
    principalId,
    grantId,
    providerOrganizationId: 6,
    teamId: 7,
    selections: [
      {
        appName: "google-sheets",
        appVersion: 2,
        endpointNames: ["getValues", "updateValues"],
        moduleIds: ["getSheetContent"],
      },
    ],
    idempotencyKey: "test-credential-action",
    mutationAuthority: {
      kind: "api_key" as const,
      keyId: "api_key_test",
      userId: "user_test",
      workosOrganizationId: "org_test",
    },
  };
  const providerId = "5964de38-0c19-4e65-afbf-d7182c9c5bb0";
  const link = `https://we.make.com/7/credentials-requests/inbox?requestId=${providerId}`;
  const encodeHex = (value: string) => Buffer.from(value, "base64").toString("hex");
  const sealed = await sealGrantTokens(
    {
      environment: "development",
      workspace: organizationId,
      human: principalId,
      provider: "make",
      registration,
      grantId,
      generation: 1,
      keyVersion: "1",
    },
    {
      accessToken: "test-token",
      scopes: [
        "organizations:read",
        "teams:read",
        "credential-requests:read",
        "credential-requests:write",
      ],
    },
    key,
  );
  const records = new Map<string, MakeCredentialRequestRecord>();
  let refuseMutationRead = false;
  const core = {
    readActiveConnectionGrant: vi.fn(async () => ({
      organizationId,
      principalId,
      grantId,
      registration,
      generation: 1,
      encryptedTokens: {
        nonce: encodeHex(sealed.nonce),
        ciphertext: encodeHex(sealed.ciphertext),
        keyVersion: 1,
      },
    })),
    readMakeCredentialRequest: vi.fn(
      async ({
        requestId,
        mutationAuthority,
      }: {
        requestId: string;
        mutationAuthority?: unknown;
      }) => {
        const found = records.get(requestId);
        if (!found) return null;
        if (mutationAuthority !== undefined) {
          expect(mutationAuthority).toEqual(toolInput.mutationAuthority);
          return refuseMutationRead ? null : found;
        }
        const status = { ...found };
        delete status.encryptedLink;
        return status;
      },
    ),
    admitMakeCredentialRequest: vi.fn(
      async ({
        requestId,
        ...target
      }: Omit<MakeCredentialRequestRecord, "state" | "createdAt"> & { requestId: string }) => {
        if (records.has(requestId)) return "existing";
        records.set(requestId, {
          ...target,
          state: "running",
          createdAt: new Date().toISOString(),
        });
        return "admitted";
      },
    ),
    finishMakeCredentialRequest: vi.fn(
      async ({
        requestId,
        ...outcome
      }: Pick<MakeCredentialRequestRecord, "state" | "providerRequestId" | "encryptedLink"> & {
        requestId: string;
      }) => {
        const row = records.get(requestId);
        if (!row) return false;
        records.set(requestId, { ...row, ...outcome });
        return true;
      },
    ),
  };
  let revoked = false;
  const observeIntegrationMutation = vi.fn(async () => {
    if (revoked) throw new Error("integration_origin_denied");
  });
  const env = {
    PLATFORM_ENVIRONMENT: "development",
    MAKE_CLIENT_ID: "client",
    MAKE_CLIENT_SECRET: "secret",
    GRANT_KEY: Buffer.from(key).toString("base64"),
    MAKE_OAUTH_ENABLED: "true",
    MAKE_DISCOVERY_ENABLED: "true",
    MAKE_CREDENTIAL_REQUESTS_ENABLED: "true",
    CONNECTION_CORE: core,
    CONNECTION_AUTHORITY: {
      async integrationAuthorityReadiness() {
        return { state: "ready" };
      },
      observeIntegrationMutation,
    },
  };
  const service = new ConnectionBrokerManagementService({}, env as never);
  const dispatch = vi.fn();
  let publicUri = link;
  let discoveryUnavailable = false;
  let revokeAtCatalog = false;
  let refuseReadAfterDispatch = false;
  const providerRequest = {
    id: providerId,
    organizationId: 6,
    teamId: 7,
    status: "pending",
    expiresAt,
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-token");
    expect(init.redirect).toBe("manual");
    if (url.pathname.endsWith("/organizations")) {
      if (discoveryUnavailable) return new Response(null, { status: 503 });
      return Response.json({ organizations: [{ id: 6, name: "Test", zone: "we.make.com" }] });
    }
    if (url.pathname.endsWith("/teams")) {
      if (revokeAtCatalog) revoked = true;
      return Response.json({ teams: [{ id: 7, name: "Test", organizationId: 6 }] });
    }
    if (url.pathname.endsWith("/detail")) {
      expect(url.href).toBe(
        `https://we.make.com/api/v2/credential-requests/requests/${providerId}/detail`,
      );
      return Response.json({ requestDetail: { ...providerRequest, status: "authorized" } });
    }
    dispatch();
    expect(url.href).toBe("https://we.make.com/api/v2/credential-requests/actions/create");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      teamId: 7,
      credentials: [
        {
          appName: "google-sheets",
          appVersion: 2,
          appEndpoints: ["getValues", "updateValues"],
          appModules: ["getSheetContent"],
        },
      ],
    });
    if (refuseReadAfterDispatch) refuseMutationRead = true;
    return Response.json({ request: providerRequest, publicUri });
  });
  try {
    const result = await service.createMakeCredentialRequest(toolInput);
    expect(result).toEqual({
      state: "created",
      requestId: expect.stringMatching(/^[a-f0-9]{64}$/u),
      providerStatus: "pending",
      expiresAt,
      authorizationUrl: link,
    });
    const requestId = result.requestId ?? "";
    const statusInput = { organizationId, principalId, grantId, requestId };
    expect(observeIntegrationMutation).toHaveBeenCalledWith({
      organizationId,
      principalId,
      resourceKind: "organization",
      mutationAuthority: toolInput.mutationAuthority,
    });
    expect(core.admitMakeCredentialRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId,
        providerOrganizationId: 6,
        teamId: 7,
        zone: "we",
        grantGeneration: 1,
      }),
    );
    expect(records.get(requestId)?.encryptedLink?.nonce).toMatch(/^[A-Za-z0-9_-]{16}$/u);
    expect(JSON.stringify(records.get(requestId))).not.toContain(link);
    expect(await service.createMakeCredentialRequest(toolInput)).toEqual(result);
    expect(await service.getMakeCredentialRequest(statusInput)).toEqual({
      state: "created",
      requestId,
      providerStatus: "authorized",
      expiresAt,
    });
    expect(await service.createMakeCredentialRequest({ ...toolInput, teamId: 8 })).toEqual({
      state: "conflict",
      requestId,
    });
    expect(
      await service.createMakeCredentialRequest({
        ...toolInput,
        idempotencyKey: "wrong-team",
        teamId: 8,
      }),
    ).toMatchObject({ state: "denied" });
    expect(
      await service.createMakeCredentialRequest({
        ...toolInput,
        selections: [{ appName: "google-sheets", appVersion: 2, endpointNames: ["arbitraryCall"] }],
      }),
    ).toMatchObject({ state: "denied" });
    expect(dispatch).toHaveBeenCalledTimes(1);

    publicUri = `https://wrong.example/7/credentials-requests/inbox?requestId=${providerId}`;
    const uncertainInput = { ...toolInput, idempotencyKey: "wrong-origin" };
    const uncertain = await service.createMakeCredentialRequest(uncertainInput);
    expect(uncertain).toEqual({ state: "uncertain", requestId: expect.any(String) });
    expect(await service.createMakeCredentialRequest(uncertainInput)).toEqual(uncertain);
    expect(dispatch).toHaveBeenCalledTimes(2);

    discoveryUnavailable = true;
    await expect(
      service.createMakeCredentialRequest({ ...toolInput, idempotencyKey: "offline-discovery" }),
    ).rejects.toThrow("connection_provider_unavailable");
    expect(core.admitMakeCredentialRequest).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);

    discoveryUnavailable = false;
    revokeAtCatalog = true;
    await expect(service.createMakeCredentialRequest(toolInput)).rejects.toThrow(
      "integration_origin_denied",
    );
    revoked = false;
    await expect(
      service.createMakeCredentialRequest({
        ...toolInput,
        idempotencyKey: "revoked-during-catalog",
      }),
    ).rejects.toThrow("integration_origin_denied");
    expect(core.admitMakeCredentialRequest).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(2);
    revokeAtCatalog = false;
    revoked = false;

    publicUri = link;
    refuseReadAfterDispatch = true;
    const refused = await service.createMakeCredentialRequest({
      ...toolInput,
      idempotencyKey: "revoke-after-dispatch",
    });
    expect(refused).toEqual({ state: "not_found", requestId: expect.any(String) });
    expect(core.readMakeCredentialRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ mutationAuthority: toolInput.mutationAuthority }),
    );
    expect(dispatch).toHaveBeenCalledTimes(3);
    refuseReadAfterDispatch = false;
    refuseMutationRead = false;

    core.readActiveConnectionGrant.mockRejectedValueOnce(
      new Error("connection_refresh_in_progress"),
    );
    await expect(
      service.createMakeCredentialRequest({ ...toolInput, idempotencyKey: "unclaimed-refresh" }),
    ).rejects.toThrow("connection_provider_unavailable");
    expect(core.admitMakeCredentialRequest).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});
