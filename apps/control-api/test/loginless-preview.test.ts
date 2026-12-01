import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { SystemClock, SystemEntropy, createUlidFactory, parseUlid } from "@ohmyhost/platform";
import type {
  GuestDatabaseSnapshot,
  GuestDraftArchiveCandidate,
  GuestDraftCleanupCandidate,
  GuestDraftRecord,
  ProductApiPreviewRuntime,
} from "@ohmyhost/contracts/previews";
import {
  archiveExpiredGuestDrafts,
  createGuestPreviewPort,
  decodeGuestArchive,
  encodeGuestArchive,
  GuestPreviewError,
} from "../src/guest-preview.js";
import { handleGuestClaimRequest } from "../src/guest-claim.js";
import { createRemoteOhmyhostMcpHandler } from "../src/remote-mcp.js";
import { createConnectInitialWorkspaceEnsurer } from "../src/organization-onboarding.js";
import { closeBrowserSession } from "../src/browser-session.js";
import { readPortalResume, redirectToPortalLogin } from "../src/portal-login-resume.js";

const ORIGIN = "https://app.ohmyho.st";
const SESSION_PASSWORD = "s".repeat(48);
const clock = new SystemClock();
const ids = createUlidFactory({ clock, entropy: new SystemEntropy() });

function sha(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function parseMcpJson<T>(response: Response | null): Promise<T> {
  if (!response) throw new Error("Expected MCP response");
  const text = await response.text();
  const dataLine = text.split(/\r?\n/u).find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text) as T;
}

it("exposes preview_draft as noauth in remote MCP while keeping all other tools OAuth-protected", async () => {
  const savedCalls: Array<{ input: unknown; caller: unknown }> = [];
  const handler = createRemoteOhmyhostMcpHandler({
    endpoint: `${ORIGIN}/mcp`,
    authorizationServers: ["https://issuer.example"],
    access: { origin: ORIGIN } as never,
    authenticate: async () => null,
    dispatch: async () => new Response(null, { status: 500 }),
    guestPreview: {
      saveDraft: async (input, caller) => {
        savedCalls.push({ input, caller });
        return {
          draft_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          edit_token: "e".repeat(43),
          preview_url:
            "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaq.preview.omh.st",
          claim_url: `${ORIGIN}/claim/${"c".repeat(43)}`,
          commit_sha: "a".repeat(40),
          status: "ready",
          ready_to_show: true,
          database_status: "none" as const,
          expires_at: "2026-11-26T10:00:00.000Z",
          archive_retention_days: 30,
          next_action: "Open preview_url.",
        };
      },
      readDraftForClaim: async () => null,
      readDraftFiles: async () => [],
      completeClaim: async () => {
        throw new Error("unused");
      },
      expireDrafts: async () => ({ expired: 0 }),
    },
  });

  try {
    const listResp = await handler.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    const listJson = await parseMcpJson<{
      result: {
        tools: Array<{
          name: string;
          securitySchemes: unknown[];
          annotations?: { idempotentHint?: boolean; destructiveHint?: boolean };
        }>;
      };
    }>(listResp);
    const draftTool = listJson.result.tools.find((t) => t.name === "preview_draft");
    expect(draftTool?.securitySchemes).toEqual([
      { type: "noauth" },
      { type: "oauth2", scopes: ["openid", "profile", "email", "offline_access"] },
    ]);
    expect(draftTool?.annotations?.idempotentHint).toBe(false);
    expect(draftTool?.annotations?.destructiveHint).toBe(true);

    // Unauthenticated call to identity_get still returns 401 OAuth challenge.
    const unauthOther = await handler.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "identity_get", arguments: {} },
        }),
      }),
    );
    expect(unauthOther?.status).toBe(401);

    // Unauthenticated call to preview_draft succeeds, strips spoofed internal headers, and passes caller metadata!
    const guestCall = await handler.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "cf-connecting-ip": "203.0.113.9",
          "x-ohmyhost-internal-guest-caller": JSON.stringify({
            clientIp: "198.51.100.99",
            openaiSubject: "spoofed",
          }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "preview_draft",
            arguments: {
              name: "Booking App",
              message: "Initial booking draft",
              files: [{ path: "src/App.tsx", content_text: "export default () => <h1>Hi</h1>;" }],
            },
            _meta: { "openai/subject": "openai_subject_0123456789" },
          },
        }),
      }),
    );
    expect(guestCall?.status).toBe(200);
    const guestBody = await parseMcpJson<{ result: { content: Array<{ text: string }> } }>(
      guestCall,
    );
    expect(JSON.parse(guestBody.result.content[0]?.text ?? "{}")).toMatchObject({
      draft_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      ready_to_show: true,
    });
    expect(savedCalls[0]?.caller).toEqual({
      clientIp: "203.0.113.9",
      openaiSubject: "openai_subject_0123456789",
    });
  } finally {
    await handler.close();
  }
});

it("creates, updates strictly by edit_token, rate-limits per /64, and cleans up retired Git/R2 resources", async () => {
  const drafts = new Map<string, GuestDraftRecord & { editHash: string; claimHash: string }>();
  const cleanedDraftIds: string[] = [];
  const initTemplates: string[] = [];
  const rateKeys: string[] = [];
  const deletedRepos: unknown[] = [];
  const deletedBlobs: unknown[] = [];
  let allowCreate = true;
  let currentSha = "1".repeat(40);
  const core = {
    createGuestDraft: async (input: {
      draftId?: string;
      name: string;
      editTokenHash: string;
      claimTokenHash: string;
      claimTokenPublic: string;
    }) => {
      const record: GuestDraftRecord = {
        draftId: input.draftId ?? ids.next(),
        organizationId: "01000000000000000000000000",
        projectId: ids.next(),
        name: input.name,
        claimTokenPublic: input.claimTokenPublic,
        state: "active",
        databaseStatus: "none",
        archiveBucket: null,
        archiveKey: null,
        archiveSha256: null,
        archiveBytes: null,
        archiveExpiresAt: null,
        claimedOrganizationId: null,
        claimedProjectId: null,
        claimedByUserId: null,
        claimedAt: null,
        expiresAt: "2026-11-27T04:00:00.000Z",
        createdAt: "2026-11-26T04:00:00.000Z",
      };
      drafts.set(record.draftId, {
        ...record,
        editHash: input.editTokenHash,
        claimHash: input.claimTokenHash,
      });
      return record;
    },
    resolveGuestDraftByEdit: async (input: { draftId?: string; editTokenHash: string }) => {
      for (const item of drafts.values()) {
        if (input.draftId && item.draftId !== input.draftId) continue;
        if (item.editHash === input.editTokenHash) return item;
      }
      return null;
    },
    readGuestDraftByClaim: async (input: { claimTokenHash: string }) =>
      [...drafts.values()].find((item) => item.claimHash === input.claimTokenHash) ?? null,
    reserveGuestDraftClaim: async (input: { draftId: string }) => {
      const existing = drafts.get(input.draftId);
      if (!existing) throw new Error("guest_draft_not_found");
      return existing;
    },
    completeGuestDraftClaim: async (input: {
      draftId: string;
      claimedOrganizationId: string;
      claimedProjectId: string;
      claimedByUserId: string;
    }) => {
      const existing = drafts.get(input.draftId);
      if (!existing) throw new Error("missing draft");
      const updated = {
        ...existing,
        state: "claimed" as const,
        claimTokenPublic: null,
        claimedOrganizationId: input.claimedOrganizationId,
        claimedProjectId: input.claimedProjectId,
        claimedByUserId: input.claimedByUserId,
        claimedAt: "2026-11-26T04:05:00.000Z",
      };
      drafts.set(input.draftId, updated);
      return updated;
    },
    expireGuestDrafts: async () => ({ expired: 0 }),
    retireGuestDraftDatabase: async (input: Record<string, unknown>) => {
      // Mirrors apps/control-store retireGuestDatabaseInput (z.strictObject — rejects extra keys like region).
      expect(Object.keys(input).sort()).toEqual([
        "databaseId",
        "draftId",
        "organizationId",
        "physicalEnvironmentId",
        "projectId",
        "providerProjectId",
      ]);
    },
    listPendingGuestDraftCleanups: async (): Promise<readonly GuestDraftCleanupCandidate[]> =>
      [...drafts.values()]
        .filter((d) => d.state === "claimed" && !cleanedDraftIds.includes(d.draftId))
        .map((d) => ({
          draftId: d.draftId,
          organizationId: d.organizationId,
          projectId: d.projectId,
          state: "claimed",
          repositories: [
            { namespace: "managed-us", repositoryName: `${d.projectId.toLowerCase()}-src` },
          ],
          blobOperations: [
            {
              operationId: "01ARZ3NDEKTSV4RRFFQ69G5FZ1",
              blobs: [
                {
                  path: "src/App.tsx",
                  sha256: "a".repeat(64),
                  byteLength: 5,
                  executable: false,
                  bucket: "ohmyho-builds-development",
                  key: "managed-staging/k",
                  versionId: "1".repeat(32),
                  eTag: '"e"',
                },
              ],
            },
          ],
          database: {
            providerProjectId: "prj_guesttest00000000001",
            databaseId: "db_guest_cleanup_1",
            physicalEnvironmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ2",
            region: "us",
          },
          archive: {
            bucket: "ohmyho-builds-development",
            key: `guest-archives/${d.draftId}.json.gz`,
          },
        })),
    markGuestDraftCleaned: async (input: { draftId: string }) => {
      cleanedDraftIds.push(input.draftId);
    },
    listProjectPendingSources: async () => [],
  } as unknown as ProductApiPreviewRuntime;

  const port = createGuestPreviewPort({
    origin: ORIGIN,
    core,
    previews: {
      open: async () => ({
        id: ids.next(),
        project_id: ids.next(),
        environment: "prod",
        status: "ready",
        url: "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaq.preview.omh.st",
        source: { sequence: 1, commit_sha: currentSha },
        applied_source: { sequence: 1, commit_sha: currentSha },
        ready_to_show: true,
        expires_at: "2026-11-26T10:00:00.000Z",
        failure: null,
        retry_after_seconds: null,
        data: null,
      }),
    } as never,
    managedSources: {
      initialize: async (_ctx: unknown, req: { template: string }) => {
        initTemplates.push(req.template);
        return { status: 202, body: { id: ids.next() } };
      },
      execute: async () => "committed",
      getSource: async () => ({
        status: 200,
        body: { source_generation: 1, current_commit_sha: currentSha },
      }),
      changes: async () => {
        currentSha = "2".repeat(40);
        return { status: 202, body: { id: ids.next() } };
      },
      files: async (_ctx: unknown, req: { path?: string }) =>
        req.path
          ? {
              status: 200,
              body: {
                file: {
                  path: req.path,
                  content_base64: Buffer.from("hello").toString("base64"),
                  executable: false,
                },
              },
            }
          : {
              status: 200,
              body: {
                commit_sha: currentSha,
                files: [{ path: "src/App.tsx", executable: false }],
              },
            },
    } as never,
    sourceBinding: {
      managedGit: async (method, payload) => {
        deletedRepos.push({ method, payload });
        return null;
      },
      managedBlob: async (method, payload) => {
        deletedBlobs.push({ method, payload });
        if (method === "getGuestArchive") {
          const encoded = encodeGuestArchive({
            version: 1,
            draftId: (payload as { draftId: string }).draftId,
            name: "Demo",
            commitSha: currentSha,
            files: [
              {
                path: "src/App.tsx",
                content_base64: Buffer.from("hello").toString("base64"),
                executable: false,
              },
            ],
            database: {
              databaseId: "db_guest_cleanup_1",
              tables: [{ name: "notes", columns: ["id"], rows: [[1]] }],
              sequences: [{ name: "notes_id_seq", lastValue: 1 }],
              truncated: false,
            },
          });
          return { bytesBase64: encoded.bytesBase64 };
        }
        return null;
      },
    },
    guestDatabase: {
      exportGuestDatabase: async () => ({
        databaseId: "db_guest_cleanup_1",
        tables: [{ name: "notes", columns: ["id"], rows: [[1]] }],
        sequences: [{ name: "notes_id_seq", lastValue: 1 }],
        truncated: false,
      }),
      importGuestDatabase: async () => ({ restoredTables: 1, restoredRows: 1 }),
      deleteGuestDatabase: async () => ({ deleted: true }),
    },
    createLimiter: {
      limit: async ({ key }) => {
        rateKeys.push(key);
        return { success: allowCreate };
      },
    },
    networkLimiter: {
      limit: async ({ key }) => {
        rateKeys.push(key);
        return { success: allowCreate };
      },
    },
    ids,
  });

  const callerA = {
    clientIp: "2001:db8:abcd:0012::9999",
    openaiSubject: "openai_subject_0123456789",
  };
  // Invalid file paths fail before consuming rate-limit or draft slots.
  await expect(
    port.saveDraft({ name: "Bad", files: [{ path: "../etc/passwd", content_text: "x" }] }, callerA),
  ).rejects.toThrow("MCP source changes are invalid");
  expect(drafts.size).toBe(0);
  expect(rateKeys).toEqual([]);

  // Callers with openai/subject are rate-limited per subject (so concurrent ChatGPT users never block each other).
  const created = await port.saveDraft(
    { name: "Demo", files: [{ path: "src/App.tsx", content_text: "export default 1;" }] },
    callerA,
  );
  expect(initTemplates).toEqual(["vite-react"]);
  expect(created.edit_token).toBeTruthy();
  expect(rateKeys).toEqual([
    `guest-draft:create:sub:${sha(`openai-subject:${callerA.openaiSubject}`)}`,
  ]);

  // Callers without openai/subject (Claude/web) use the high-throughput network limiter keyed by IPv6 /64.
  await port.saveDraft(
    { name: "Web Demo", files: [{ path: "src/App.tsx", content_text: "export default 3;" }] },
    { clientIp: "2001:db8:abcd:0012::9999", openaiSubject: null },
  );
  expect(rateKeys.at(-1)).toBe("guest-draft:create:net:2001:db8:abcd:12::/64");

  // Updates require edit_token; missing edit_token with draft_id is refused.
  await expect(
    port.saveDraft(
      { draft_id: created.draft_id, files: [{ path: "src/App.tsx", content_text: "x" }] },
      callerA,
    ),
  ).rejects.toBeInstanceOf(GuestPreviewError);

  const updated = await port.saveDraft(
    {
      draft_id: created.draft_id,
      edit_token: created.edit_token,
      files: [{ path: "src/App.tsx", content_text: "export default 2;" }],
    },
    callerA,
  );
  expect(updated.draft_id).toBe(created.draft_id);
  expect(updated.edit_token).toBeUndefined();

  // Burst rate-limit blocks rapid new creates without blocking edits.
  allowCreate = false;
  await expect(
    port.saveDraft({ files: [{ path: "src/App.tsx", content_text: "flood" }] }, callerA),
  ).rejects.toMatchObject({ code: "rate_limited" });

  const claimToken = created.claim_url.split("/claim/")[1] ?? "";
  const readDraft = await port.readDraftForClaim(claimToken);
  expect(readDraft?.draftId).toBe(created.draft_id);
  if (!readDraft) throw new Error("expected draft");
  expect(await port.readDraftHead?.(readDraft)).toBe(currentSha);
  expect(await port.readDraftFiles(readDraft)).toEqual([
    {
      path: "src/App.tsx",
      content_base64: Buffer.from("hello").toString("base64"),
      executable: false,
    },
  ]);
  const reserved = await port.reserveClaim?.({
    draftId: created.draft_id,
    claimToken,
    claimedOrganizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    claimedByUserId: "user:user_123",
  });
  expect(reserved?.draftId).toBe(created.draft_id);
  const completed = await port.completeClaim({
    draftId: created.draft_id,
    claimToken,
    claimedOrganizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    claimedProjectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
    claimedByUserId: "user:user_123",
  });
  expect(completed.state).toBe("claimed");

  // Retired draft cleanup erases R2 staging blobs, Managed Git repository, guest PGCF DB, and R2 archive before marking cleaned.
  expect(await port.cleanupRetiredDrafts?.(10)).toEqual({ cleaned: 1 });
  expect(deletedBlobs.some((b) => (b as { method: string }).method === "deleteOperation")).toBe(
    true,
  );
  expect(deletedBlobs.some((b) => (b as { method: string }).method === "deleteGuestArchive")).toBe(
    true,
  );
  expect(deletedRepos).toHaveLength(1);
  expect(cleanedDraftIds).toEqual([created.draft_id]);

  // Verify 24h-elapsed draft archival to R2 (source + DB snapshot) and readback decode.
  const archiveStored = new Map<string, string>();
  const archivedRecords: unknown[] = [];
  const sampleDb: GuestDatabaseSnapshot = {
    databaseId: "db_guest_arch_1",
    tables: [{ name: "tasks", columns: ["id", "title"], rows: [[1, "Ship 0.1.86"]] }],
    sequences: [{ name: "tasks_id_seq", lastValue: 1 }],
    truncated: false,
  };
  const archiveResult = await archiveExpiredGuestDrafts({
    core: {
      listGuestDraftsDueForArchive: async (): Promise<readonly GuestDraftArchiveCandidate[]> => [
        {
          draftId: created.draft_id,
          organizationId: "01000000000000000000000000",
          projectId: readDraft.projectId,
          name: "Demo",
          expiresAt: "2026-11-27T04:00:00.000Z",
          databaseStatus: "active",
          database: {
            providerProjectId: "prj_guesttest00000000001",
            databaseId: "db_guest_arch_1",
            physicalEnvironmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ2",
            region: "us",
          },
        },
      ],
      archiveGuestDraft: async (input) => {
        archivedRecords.push(input);
        return { ...readDraft, state: "archived", databaseStatus: "archived" };
      },
      expireGuestDrafts: async () => ({ expired: 0 }),
    },
    managedSources: {
      getSource: async () => ({
        status: 200,
        body: { source_generation: 1, current_commit_sha: currentSha },
      }),
      readAllFiles: async () => [
        {
          path: "src/App.tsx",
          content_base64: Buffer.from("hello").toString("base64"),
          executable: false,
        },
      ],
    } as never,
    sourceBinding: {
      managedBlob: async (_method, payload) => {
        const p = payload as { draftId: string; sha256: string; bytesBase64: string };
        archiveStored.set(p.draftId, p.bytesBase64);
        return {
          bucket: "ohmyho-builds-development",
          key: `guest-archives/${p.draftId}.json.gz`,
          sha256: p.sha256,
          byteLength: Buffer.from(p.bytesBase64, "base64").byteLength,
        };
      },
    },
    guestDatabase: { exportGuestDatabase: async () => sampleDb },
    ids,
  });
  expect(archiveResult).toEqual({ archived: 1 });
  expect(archivedRecords).toHaveLength(1);
  const decodedArchive = decodeGuestArchive(archiveStored.get(created.draft_id) ?? "");
  expect(decodedArchive.database).toEqual(sampleDb);
  expect(decodedArchive.files).toHaveLength(1);

  // Port readDraftArchive, exportDraftDatabase, executeDatabaseMigration, and importDraftDatabase work cleanly.
  const loadedArchive = await port.readDraftArchive?.({
    ...readDraft,
    state: "archived",
    archiveSha256: "a".repeat(64),
  });
  expect(loadedArchive?.database?.tables[0]?.name).toBe("notes");
  expect(
    (await port.exportDraftDatabase?.({ ...readDraft, databaseStatus: "active" }))?.databaseId,
  ).toBe("db_guest_cleanup_1");
  expect(
    await port.executeDatabaseMigration?.({
      organizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
      operationId: ids.next(),
    }),
  ).toBe("done");
  await port.importDraftDatabase?.({
    organizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
    snapshot: sampleDb,
  });

  expect(
    await port.executeManagedSource?.({
      organizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
      principalId: "user:user_123",
      operationId: ids.next(),
    }),
  ).toBe("committed");
  await port.notifyPreviewSource?.({
    organizationId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
  });
  expect(await port.expireDrafts(10)).toEqual({ expired: 0 });

  // When a guest migration exceeds the 5-table / 5-MiB limit (SQLSTATE OH001), preview_draft returns
  // database_status: "limit_exceeded" with database_error.code === "guest_database_limit_exceeded" and claim_url.
  const limitOpId = ids.next();
  let limitExecuteAttempts = 0;
  const limitPort = createGuestPreviewPort({
    origin: ORIGIN,
    core,
    previews: {
      open: async () => ({
        id: ids.next(),
        project_id: ids.next(),
        environment: "prod",
        status: "ready",
        url: "https://dddddddddddddddddddddddddddddddddddddddddddddddddddq.preview.omh.st",
        source: { sequence: 1, commit_sha: currentSha },
        applied_source: { sequence: 1, commit_sha: currentSha },
        ready_to_show: true,
        expires_at: "2026-11-27T04:00:00.000Z",
        failure: null,
        retry_after_seconds: null,
        data: null,
      }),
    } as never,
    managedSources: {
      initialize: async () => ({ status: 202, body: { id: ids.next() } }),
      execute: async () => {
        limitExecuteAttempts += 1;
        if (limitExecuteAttempts === 1) throw new Error("managed_source_unavailable");
        return "committed";
      },
      getSource: async () => ({
        status: 200,
        body: { source_generation: 1, current_commit_sha: currentSha },
      }),
      changes: async () => ({ status: 202, body: { id: ids.next() } }),
      files: async () => ({ status: 200, body: { commit_sha: currentSha, files: [] } }),
    } as never,
    databaseMigrations: {
      runtime: {
        replayProductMigration: async () => null,
        acceptProductMigration: async () => ({ outcome: "created", operationId: limitOpId }),
        claimProductMigration: async () => ({
          claimed: true,
          abandoned: false,
          authorized: true,
          operationId: limitOpId,
          environmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ3",
          environment: "prod",
          commitSha: currentSha,
        }),
        completeProductMigration: async () => undefined,
        readDueProductMigrations: async () => [],
      },
      persistence: {
        readPlanningSource: async () => ({
          provider: "managed",
          region: "us",
          projectId: ids.next(),
          environmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ3",
          environmentName: "prod",
          billingEpochId: ids.next(),
          sourceConnectionId: ids.next(),
          grantId: ids.next(),
          grantedAt: "2026-11-27T04:00:00.000Z",
          repositoryOwner: "managed-us",
          repositoryName: "guest-src",
          externalRepositoryId: "managed-us/guest-src",
          commitSha: currentSha,
        }),
        readProductProject: async () => null,
      } as never,
      sourceReader: {
        readMigrationBundle: async () => ({
          databaseEnabled: true,
          auth: { provider: "none" },
          migrations: [
            {
              path: "migrations/0001_big.sql",
              digest: `sha256:${"a".repeat(64)}`,
              body: new Uint8Array(),
              size: 0,
            },
          ],
        }),
      },
      placement: {
        placeProject: async () => ({ status: "ready" }),
        migrateProject: async () => ({
          status: "failed",
          errorCode: "DATABASE_MIGRATION_FAILED",
          migration: {
            reason: "execution_failed",
            path: "migrations/20261127165243_six_tables.sql",
            statementIndex: 1,
            sqlstate: "OH001",
          },
        }),
      },
      readOperation: async () =>
        ({
          operationId: limitOpId,
          organizationId: "01000000000000000000000000",
          projectId: ids.next(),
          environmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ3",
          type: "database_migrate",
          status: "failed",
          createdAt: "2026-11-27T04:00:00.000Z",
          updatedAt: "2026-11-27T04:00:01.000Z",
          failureDiagnostic: {
            reason: "execution_failed",
            file: "migrations/20261127165243_six_tables.sql",
            statement_index: 1,
            sqlstate: "OH001",
          },
        }) as never,
      clock,
      ids,
    },
    ids,
  });
  const limitDraft = await limitPort.saveDraft(
    {
      name: "Too Many Tables",
      files: [{ path: "src/App.tsx", content_text: "export default 1;" }],
    },
    { clientIp: "198.51.100.42", openaiSubject: null },
  );
  expect(limitDraft.database_status).toBe("limit_exceeded");
  expect(limitDraft.database_error).toEqual({
    code: "guest_database_limit_exceeded",
    message: expect.stringContaining("5 tables and 5 MiB"),
    claim_url: limitDraft.claim_url,
  });

  // A frontend-only draft without database.enabled throws ProductSurfaceConflictError("database_migrate_no_files")
  // (using .reason, not .code) and must report database_status: "none", not "failed".
  const staticPort = createGuestPreviewPort({
    origin: ORIGIN,
    core,
    previews: {
      open: async () => ({
        id: ids.next(),
        project_id: ids.next(),
        environment: "prod",
        status: "ready",
        url: "https://eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeq.preview.omh.st",
        source: { sequence: 1, commit_sha: currentSha },
        applied_source: { sequence: 1, commit_sha: currentSha },
        ready_to_show: true,
        expires_at: "2026-11-27T04:00:00.000Z",
        failure: null,
        retry_after_seconds: null,
        data: null,
      }),
    } as never,
    managedSources: {
      initialize: async () => ({ status: 202, body: { id: ids.next() } }),
      execute: async () => "committed",
      getSource: async () => ({
        status: 200,
        body: { source_generation: 1, current_commit_sha: currentSha },
      }),
      changes: async () => ({ status: 202, body: { id: ids.next() } }),
      files: async () => ({ status: 200, body: { commit_sha: currentSha, files: [] } }),
    } as never,
    databaseMigrations: {
      runtime: {
        replayProductMigration: async () => null,
        acceptProductMigration: async () => {
          throw new Error("should not accept");
        },
        claimProductMigration: async () => null,
        completeProductMigration: async () => undefined,
        readDueProductMigrations: async () => [],
      },
      persistence: {
        readPlanningSource: async () => ({
          provider: "managed",
          region: "us",
          projectId: ids.next(),
          environmentId: "01ARZ3NDEKTSV4RRFFQ69G5FZ3",
          environmentName: "prod",
          billingEpochId: ids.next(),
          sourceConnectionId: ids.next(),
          grantId: ids.next(),
          grantedAt: "2026-11-27T04:00:00.000Z",
          repositoryOwner: "managed-us",
          repositoryName: "guest-src",
          externalRepositoryId: "managed-us/guest-src",
          commitSha: currentSha,
        }),
        readProductProject: async () => null,
      } as never,
      sourceReader: {
        readMigrationBundle: async () => ({
          databaseEnabled: false,
          auth: { provider: "none" },
          migrations: [],
        }),
      },
      placement: {
        placeProject: async () => ({ status: "ready" }),
        migrateProject: async () => ({ status: "succeeded" }),
      },
      readOperation: async () => null,
      clock,
      ids,
    },
    ids,
  });
  const staticDraft = await staticPort.saveDraft(
    {
      name: "Static Landing Page",
      files: [{ path: "index.html", content_text: "<h1>Hello</h1>" }],
    },
    { clientIp: "198.51.100.43", openaiSubject: null },
  );
  expect(staticDraft.database_status).toBe("none");
  expect(staticDraft.database_error).toBeUndefined();
});

it("handles /claim/:token login resume, commit_sha pinning, confirmation page, and project creation claim", async () => {
  const claimToken = "T".repeat(43);
  const claimUrl = new URL(`${ORIGIN}/claim/${claimToken}`);
  const now = new Date("2026-11-26T10:00:00.000Z");

  const redirect = await redirectToPortalLogin(claimUrl, SESSION_PASSWORD, now.getTime());
  expect(redirect?.status).toBe(303);
  const location = new URL(redirect?.headers.get("location") ?? "", ORIGIN);
  const resumeId = location.searchParams.get("resume") ?? "";
  const cookie = redirect?.headers.get("set-cookie") ?? "";
  expect(await readPortalResume(cookie, SESSION_PASSWORD, ORIGIN, now.getTime(), resumeId)).toBe(
    `/claim/${claimToken}`,
  );

  const orgId = parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV");
  const createdProjectId = parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAW");
  const draft: GuestDraftRecord = {
    draftId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAX"),
    organizationId: "01000000000000000000000000",
    projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAY"),
    name: "Booking Form",
    claimTokenPublic: claimToken,
    state: "active",
    databaseStatus: "none",
    archiveBucket: null,
    archiveKey: null,
    archiveSha256: null,
    archiveBytes: null,
    archiveExpiresAt: null,
    claimedOrganizationId: null,
    claimedProjectId: null,
    claimedByUserId: null,
    claimedAt: null,
    expiresAt: "2026-11-26T16:00:00.000Z",
    createdAt: "2026-11-26T10:00:00.000Z",
  };
  let claimedState: GuestDraftRecord = draft;
  let sourceInitialized = false;
  let draftHead = "a".repeat(40);
  let cleanupTriggered = false;
  const apiCalls: string[] = [];

  const sessionCookie = await closeBrowserSession(
    {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      csrf: "C".repeat(43),
      origin: ORIGIN,
      createdAt: now.getTime(),
      organizationId: orgId,
    },
    SESSION_PASSWORD,
  );

  const deps = {
    origin: ORIGIN,
    sessionPassword: SESSION_PASSWORD,
    guestPreview: {
      saveDraft: async () => {
        throw new Error("unused");
      },
      readDraftForClaim: async (token: string) => (token === claimToken ? claimedState : null),
      readDraftHead: async () => draftHead,
      readDraftFiles: async () => [
        {
          path: "src/App.tsx",
          content_base64: Buffer.from("app").toString("base64"),
          executable: false,
        },
      ],
      completeClaim: async (input: {
        draftId: string;
        claimedOrganizationId: string;
        claimedProjectId: string;
        claimedByUserId: string;
      }) => {
        claimedState = {
          ...draft,
          state: "claimed",
          claimTokenPublic: null,
          claimedOrganizationId: input.claimedOrganizationId,
          claimedProjectId: input.claimedProjectId,
          claimedByUserId: input.claimedByUserId,
          claimedAt: now.toISOString(),
        };
        return claimedState;
      },
      expireDrafts: async () => ({ expired: 0 }),
      cleanupRetiredDrafts: async () => {
        cleanupTriggered = true;
        return { cleaned: 1 };
      },
    },
    workos: {
      origin: ORIGIN,
      clientId: "client_test",
      crypto: globalThis.crypto,
      providerFetch: async () => new Response(null, { status: 500 }),
    },
    now: () => now,
    resumeAfterLogin: (url: URL) => redirectToPortalLogin(url, SESSION_PASSWORD, now.getTime()),
    apiFetch: async (request: Request) => {
      const url = new URL(request.url);
      apiCalls.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/v1/me/profile") {
        return Response.json({
          user_id: "user_123",
          name: "Test User",
          email: "test@example.test",
          email_verified: true,
          signup_source: "direct",
          initial_workspace_id: orgId,
          organizations: [{ id: orgId, workos_id: "org_123", name: "My workspace", role: "owner" }],
        });
      }
      if (url.pathname === "/v1/projects" && request.method === "POST") {
        return Response.json(
          { id: "01ARZ3NDEKTSV4RRFFQ69G5FB1", project_id: createdProjectId, state: "succeeded" },
          { status: 202 },
        );
      }
      if (url.pathname.endsWith("/source:initialize")) {
        sourceInitialized = true;
        return Response.json({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB2" }, { status: 202 });
      }
      if (url.pathname.endsWith("/source")) {
        return Response.json(
          sourceInitialized
            ? { source_generation: 1, current_commit_sha: "1".repeat(40) }
            : { source_generation: 0, current_commit_sha: null },
        );
      }
      if (url.pathname.endsWith("/source/changes")) {
        return Response.json({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB3" }, { status: 202 });
      }
      if (url.pathname.endsWith("/preview")) {
        return Response.json({
          id: "01ARZ3NDEKTSV4RRFFQ69G5FB4",
          project_id: createdProjectId,
          environment: "prod",
          status: "ready",
          url: "https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbq.preview.omh.st",
          source: null,
          applied_source: null,
          ready_to_show: true,
          expires_at: "2026-11-26T16:00:00.000Z",
          failure: null,
          retry_after_seconds: null,
          data: null,
        });
      }
      return Response.json({}, { status: 404 });
    },
    executeManagedSource: async () => "committed" as const,
    notifyPreviewSource: async () => {},
    waitUntil: (promise: Promise<unknown>) => {
      void promise;
    },
    sleep: async () => {},
  };

  // Unauthenticated GET redirects to /login?resume=...
  const unauthGet = await handleGuestClaimRequest(new Request(claimUrl), deps);
  expect(unauthGet?.status).toBe(303);
  expect(unauthGet?.headers.get("location")).toMatch(/^\/login\?resume=/u);

  // Authenticated GET renders confirmation form with pinned commit_sha.
  const authGet = await handleGuestClaimRequest(
    new Request(claimUrl, { headers: { cookie: sessionCookie } }),
    deps,
  );
  expect(authGet?.status).toBe(200);
  const authGetHtml = await (authGet ?? new Response("")).text();
  expect(authGetHtml).toContain("Save project to ohmyho.st");
  expect(authGetHtml).toContain(`name="commit_sha" value="${draftHead}"`);

  // Bait-and-switch mutation before POST is rejected with 409.
  draftHead = "b".repeat(40);
  const swappedPost = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: "C".repeat(43),
        organization_id: orgId,
        commit_sha: "a".repeat(40),
      }).toString(),
    }),
    deps,
  );
  expect(swappedPost?.status).toBe(409);
  draftHead = "a".repeat(40);

  // Failed source import fails closed (503) and leaves the draft unclaimed for retry.
  const failedImport = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: "C".repeat(43),
        organization_id: orgId,
        commit_sha: draftHead,
      }).toString(),
    }),
    { ...deps, executeManagedSource: async () => "failed" as const },
  );
  expect(failedImport?.status).toBe(503);
  expect(claimedState.state).toBe("active");

  // Authenticated POST creates project, imports files, opens preview, marks claimed, and triggers cleanup.
  const authPost = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: "C".repeat(43),
        organization_id: orgId,
        commit_sha: draftHead,
      }).toString(),
    }),
    deps,
  );
  expect(authPost?.status).toBe(200);
  const html = await (authPost ?? new Response("")).text();
  expect(html).toContain("is saved");
  expect(html).toContain(
    "https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbq.preview.omh.st",
  );
  expect(claimedState.state).toBe("claimed");
  expect(cleanupTriggered).toBe(true);
  expect(apiCalls).toContain("POST /v1/projects");
  expect(apiCalls).toContain(`POST /v1/projects/${createdProjectId}/source:initialize`);
  expect(apiCalls).toContain(`POST /v1/projects/${createdProjectId}/source/changes`);

  // Concurrent claim conflict returns 409 cleanly, and lease-time expiration returns 404 cleanly.
  const raceConflict = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf: "C".repeat(43), organization_id: orgId }).toString(),
    }),
    {
      ...deps,
      guestPreview: {
        ...deps.guestPreview,
        readDraftForClaim: async () => draft,
        reserveClaim: async () => {
          throw new Error("guest_draft_claim_in_progress");
        },
      },
    },
  );
  expect(raceConflict?.status).toBe(409);

  const expiredOnLease = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf: "C".repeat(43), organization_id: orgId }).toString(),
    }),
    {
      ...deps,
      guestPreview: {
        ...deps.guestPreview,
        readDraftForClaim: async () => draft,
        reserveClaim: async () => {
          throw new Error("guest_draft_expired");
        },
      },
    },
  );
  expect(expiredOnLease?.status).toBe(404);

  // Calling connect-initial-workspace ensurer hits AUTH_STATUS privately.
  const ensuredUsers: string[] = [];
  const ensure = createConnectInitialWorkspaceEnsurer({
    fetch: async (req) => {
      const payload = (await req.json()) as { userId: string };
      ensuredUsers.push(payload.userId);
      return Response.json({ status: "created" });
    },
  });
  await ensure("user_connect99");
  expect(ensuredUsers).toEqual(["user_connect99"]);
  expect(sha("ok")).toHaveLength(64);
});

it("refreshes expired browser sessions, supports multi-workspace selection, and polls provisioning during claim", async () => {
  const claimToken = "M".repeat(43);
  const claimUrl = new URL(`${ORIGIN}/claim/${claimToken}`);
  const now = new Date("2026-11-26T10:00:00.000Z");
  const org1 = parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV");
  const org2 = parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FC2");
  const createdProjectId = parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FC3");
  const draft: GuestDraftRecord = {
    draftId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FC4"),
    organizationId: "01000000000000000000000000",
    projectId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FC5"),
    name: "Multi Org App",
    claimTokenPublic: claimToken,
    state: "active",
    databaseStatus: "none",
    archiveBucket: null,
    archiveKey: null,
    archiveSha256: null,
    archiveBytes: null,
    archiveExpiresAt: null,
    claimedOrganizationId: null,
    claimedProjectId: null,
    claimedByUserId: null,
    claimedAt: null,
    expiresAt: "2026-11-26T16:00:00.000Z",
    createdAt: "2026-11-26T10:00:00.000Z",
  };
  let profileCalls = 0;
  let opCalls = 0;
  const sessionCookie = await closeBrowserSession(
    {
      accessToken: "expired-token",
      refreshToken: "refresh-token-1",
      csrf: "D".repeat(43),
      origin: ORIGIN,
      createdAt: now.getTime(),
      organizationId: org1,
    },
    SESSION_PASSWORD,
  );
  const deps = {
    origin: ORIGIN,
    sessionPassword: SESSION_PASSWORD,
    guestPreview: {
      saveDraft: async () => {
        throw new Error("unused");
      },
      readDraftForClaim: async () => draft,
      readDraftFiles: async () => [],
      completeClaim: async () => ({
        ...draft,
        state: "claimed" as const,
        claimTokenPublic: null,
        claimedOrganizationId: org2,
        claimedProjectId: createdProjectId,
        claimedByUserId: "user:user_multi",
        claimedAt: now.toISOString(),
      }),
      expireDrafts: async () => ({ expired: 0 }),
    },
    workos: {
      origin: ORIGIN,
      clientId: "client_test",
      crypto: globalThis.crypto,
      providerFetch: async () =>
        Response.json({ access_token: "fresh-token", refresh_token: "refresh-token-2" }),
    },
    now: () => now,
    apiFetch: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/me/profile") {
        profileCalls += 1;
        if (profileCalls === 1)
          return Response.json({ status: 401, code: "unauthenticated" }, { status: 401 });
        return Response.json({
          user_id: "user_multi",
          name: "Multi User",
          email: "multi@example.test",
          email_verified: true,
          signup_source: "direct",
          initial_workspace_id: org1,
          organizations: [
            { id: org1, workos_id: "org_1", name: "First", role: "owner" },
            { id: org2, workos_id: "org_2", name: "Second", role: "owner" },
          ],
        });
      }
      if (url.pathname === "/v1/me") {
        return Response.json({
          actor_id: "user:user_multi",
          organization_ids: [org2],
          email: "multi@example.test",
          organizations: [{ id: org2, name: "Second" }],
        });
      }
      if (url.pathname === "/v1/projects" && request.method === "POST") {
        return Response.json(
          { id: "01ARZ3NDEKTSV4RRFFQ69G5FC6", project_id: createdProjectId, state: "queued" },
          { status: 202 },
        );
      }
      if (url.pathname === "/v1/operations/01ARZ3NDEKTSV4RRFFQ69G5FC6") {
        opCalls += 1;
        return Response.json({ state: opCalls > 0 ? "succeeded" : "queued" });
      }
      return Response.json({}, { status: 500 });
    },
  };

  const getResp = await handleGuestClaimRequest(
    new Request(claimUrl, { headers: { cookie: sessionCookie } }),
    deps,
  );
  expect(getResp?.status).toBe(200);
  const getHtml = await (getResp ?? new Response("")).text();
  expect(getHtml).toContain("<select");
  expect(getHtml).not.toContain('style="');

  const postResp = await handleGuestClaimRequest(
    new Request(claimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf: "D".repeat(43), organization_id: org2 }).toString(),
    }),
    deps,
  );
  expect(postResp?.status).toBe(200);
  expect(opCalls).toBeGreaterThan(0);

  // Archived 30-day R2 draft restores both source files and Postgres rows/sequences on claim.
  const archivedClaimToken = "R".repeat(43);
  const archivedClaimUrl = new URL(`${ORIGIN}/claim/${archivedClaimToken}`);
  const archivedDraft: GuestDraftRecord = {
    ...draft,
    draftId: parseUlid("01ARZ3NDEKTSV4RRFFQ69G5FC7"),
    claimTokenPublic: archivedClaimToken,
    state: "archived",
    databaseStatus: "archived",
    archiveBucket: "ohmyho-builds-development",
    archiveKey: "guest-archives/01ARZ3NDEKTSV4RRFFQ69G5FC7.json.gz",
    archiveSha256: "a".repeat(64),
    archiveBytes: 256,
    archiveExpiresAt: "2026-12-27T10:00:00.000Z",
  };
  let migratedCustomerDb = false;
  let importedSnapshotRows = 0;
  let archivedSourceInit = false;
  const archivedDeps = {
    ...deps,
    guestPreview: {
      ...deps.guestPreview,
      readDraftForClaim: async () => archivedDraft,
      readDraftArchive: async () => ({
        version: 1 as const,
        draftId: archivedDraft.draftId,
        name: archivedDraft.name,
        commitSha: "f".repeat(40),
        files: [
          {
            path: "migrations/20261127000000_init.sql",
            content_base64: Buffer.from("CREATE TABLE items (id INT);").toString("base64"),
            executable: false,
          },
        ],
        database: {
          databaseId: "db_guest_arch",
          tables: [{ name: "items", columns: ["id"], rows: [[1], [2]] }],
          sequences: [{ name: "items_id_seq", lastValue: 2 }],
          truncated: false,
        },
      }),
      executeManagedSource: async () => "committed" as const,
      executeDatabaseMigration: async () => {
        migratedCustomerDb = true;
        return "succeeded" as const;
      },
      importDraftDatabase: async (input: { snapshot: GuestDatabaseSnapshot }) => {
        importedSnapshotRows = input.snapshot.tables[0]?.rows.length ?? 0;
      },
    },
    apiFetch: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/me/profile") {
        return Response.json({
          user_id: "user_multi",
          name: "Multi User",
          email: "multi@example.test",
          email_verified: true,
          signup_source: "direct",
          initial_workspace_id: org1,
          organizations: [{ id: org1, workos_id: "org_1", name: "First", role: "owner" }],
        });
      }
      if (url.pathname === "/v1/projects" && request.method === "POST") {
        return Response.json(
          { id: "01ARZ3NDEKTSV4RRFFQ69G5FC8", project_id: createdProjectId, state: "succeeded" },
          { status: 202 },
        );
      }
      if (url.pathname.endsWith("/source:initialize")) {
        archivedSourceInit = true;
        return Response.json({ id: "01ARZ3NDEKTSV4RRFFQ69G5FC9" }, { status: 202 });
      }
      if (url.pathname.endsWith("/source")) {
        return Response.json(
          archivedSourceInit
            ? { source_generation: 1, current_commit_sha: "f".repeat(40) }
            : { source_generation: 0, current_commit_sha: null },
        );
      }
      if (url.pathname.endsWith("/source/changes")) {
        return Response.json({ id: "01ARZ3NDEKTSV4RRFFQ69G5FCA" }, { status: 202 });
      }
      if (url.pathname.endsWith("/database/migrations")) {
        return Response.json({ id: "01ARZ3NDEKTSV4RRFFQ69G5FCB" }, { status: 202 });
      }
      if (url.pathname.endsWith("/preview")) {
        return Response.json({
          url: "https://cccccccccccccccccccccccccccccccccccccccccccccccccccq.preview.omh.st",
        });
      }
      return Response.json({}, { status: 404 });
    },
  };
  const archivedGet = await handleGuestClaimRequest(
    new Request(archivedClaimUrl, { headers: { cookie: sessionCookie } }),
    archivedDeps,
  );
  expect(archivedGet?.status).toBe(200);
  expect(await (archivedGet ?? new Response("")).text()).toContain("Restore &amp; save");
  const archivedPost = await handleGuestClaimRequest(
    new Request(archivedClaimUrl, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf: "D".repeat(43), organization_id: org1 }).toString(),
    }),
    archivedDeps,
  );
  expect(archivedPost?.status).toBe(200);
  expect(migratedCustomerDb).toBe(true);
  expect(importedSnapshotRows).toBe(2);
});
