import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createControlStore } from "../../src/store.js";
import { newUlid } from "../../src/catalog/common.js";
import {
  accountView,
  buildAdmissionDenial,
  runtimeDecision,
  setPaid,
} from "../../src/catalog/credit/index.js";
import {
  GUEST_POOL_ORGANIZATION_ID,
  GUEST_POOL_PRINCIPAL_ID,
  GUEST_PROJECT_BUDGET_MICROS,
} from "../../src/catalog/previews/guest.js";
import { createTestControl, type TestControl } from "../support/control-d1.js";
import { NOW } from "../support/platform-fixtures.js";

const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
});
afterAll(async () => control.dispose());

it("creates, resolves by edit token, bounds budget, leases claims, cleans up, and expires guest drafts", async () => {
  const store = createControlStore(control.bindings);
  const subjectHash = sha("openai-subject:sub-1");
  const claimToken1 = "A".repeat(43);
  const editToken1 = "E".repeat(43);

  const draft1 = await store.previews.createGuestDraft({
    name: "Booking Form",
    editTokenHash: sha(editToken1),
    claimTokenHash: sha(claimToken1),
    claimTokenPublic: claimToken1,
    subjectHash,
    now: NOW,
  });
  expect(draft1.state).toBe("active");
  expect(draft1.claimTokenPublic).toBe(claimToken1);

  // Resolve strictly by editTokenHash (with or without explicit draftId).
  expect(
    (
      await store.previews.resolveGuestDraftByEdit({
        draftId: draft1.draftId,
        editTokenHash: sha(editToken1),
        now: NOW,
      })
    )?.draftId,
  ).toBe(draft1.draftId);
  expect(
    (
      await store.previews.resolveGuestDraftByEdit({
        editTokenHash: sha(editToken1),
        now: NOW,
      })
    )?.draftId,
  ).toBe(draft1.draftId);
  expect(
    await store.previews.resolveGuestDraftByEdit({
      draftId: draft1.draftId,
      editTokenHash: sha("wrong"),
      now: NOW,
    }),
  ).toBeNull();

  // Each guest draft gets a $0.50 stop budget and the guest pool can never be upgraded to Paid.
  const creditRow = await control.core
    .prepare(
      "SELECT budget_micros, budget_mode FROM project_credit WHERE organization_id = ? AND project_id = ?",
    )
    .bind(draft1.organizationId, draft1.projectId)
    .first<{ budget_micros: number; budget_mode: string }>();
  expect(creditRow).toEqual({ budget_micros: GUEST_PROJECT_BUDGET_MICROS, budget_mode: "stop" });
  expect(() =>
    setPaid(control.core, {
      organizationId: GUEST_POOL_ORGANIZATION_ID,
      paidUntil: new Date(Date.parse(NOW) + 86_400_000).toISOString(),
      source: "manual",
      now: NOW,
    }),
  ).toThrow("guest_pool_cannot_be_paid");

  // Guest pool never starves launches on org-level credit exhaustion while keeping per-draft stop budgets.
  const exhaustedPool = accountView(
    GUEST_POOL_ORGANIZATION_ID,
    {
      monthly_micros: 0,
      monthly_ends_at: "2099-01-01T00:00:00.000000Z",
      onetime_micros: 0,
      reserved_micros: 0,
      overrun_micros: 9_000_000_000,
      exhausted_at: "2020-01-01T00:00:00.000000Z",
      paid_until: null,
      paid_source: null,
    },
    NOW,
  );
  expect(
    runtimeDecision({
      now: NOW,
      active: true,
      account: exhaustedPool,
      project: null,
      poweredBy: false,
    }),
  ).toMatchObject({ allowed: true, reason: null });
  expect(
    buildAdmissionDenial({
      now: NOW,
      account: exhaustedPool,
      project: null,
      amountMicros: 1_000_000,
      requirePaid: false,
    }),
  ).toBeNull();

  // Opening a preview for the guest-pool project exposes the guest banner metadata to preview-runtime.
  const prepared = await store.previews.prepare({
    organizationId: draft1.organizationId,
    projectId: draft1.projectId,
    environment: "prod",
    principalId: GUEST_POOL_PRINCIPAL_ID,
    now: NOW,
  });
  const tokenHash = sha("preview-token-1");
  await store.previews.ensure({
    organizationId: draft1.organizationId,
    projectId: draft1.projectId,
    environment: "prod",
    principalId: GUEST_POOL_PRINCIPAL_ID,
    environmentId: prepared.environmentId,
    previewId: newUlid(),
    capability: {
      lookupSha256: tokenHash,
      ciphertext: "C".repeat(91),
      nonce: "N".repeat(16),
      keyVersion: 1,
      tokenGeneration: 1,
    },
    now: NOW,
  });
  const runtimeBeforeClaim = await store.previews.resolveTokenHash({ tokenHash, now: NOW });
  expect(runtimeBeforeClaim?.guest).toEqual({
    expiresAt: draft1.expiresAt,
    claimToken: claimToken1,
  });

  // Enforce per-subject active draft cap (max 2) when openai/subject is present; callers without subject are not NAT-locked.
  const claimToken2 = "B".repeat(43);
  const draft2 = await store.previews.createGuestDraft({
    name: "Second Draft",
    editTokenHash: sha("E2".repeat(22)),
    claimTokenHash: sha(claimToken2),
    claimTokenPublic: claimToken2,
    subjectHash,
    now: NOW,
  });
  await expect(
    store.previews.createGuestDraft({
      name: "Third Draft",
      editTokenHash: sha("E3".repeat(22)),
      claimTokenHash: sha("C3".repeat(22)),
      claimTokenPublic: "D".repeat(43),
      subjectHash,
      now: NOW,
    }),
  ).rejects.toThrow("guest_draft_limit_reached");

  const nullSubjectDraft = await store.previews.createGuestDraft({
    name: "Claude Or Web Draft",
    editTokenHash: sha("E4".repeat(22)),
    claimTokenHash: sha("C4".repeat(22)),
    claimTokenPublic: "F".repeat(43),
    subjectHash: null,
    now: NOW,
  });
  expect(nullSubjectDraft.state).toBe("active");

  // Reserving a claim blocks concurrent different users AND freezes edit_token updates during claim.
  const claimedOrg = newUlid();
  const claimedProject = newUlid();
  await store.previews.reserveGuestDraftClaim({
    draftId: draft1.draftId,
    claimTokenHash: sha(claimToken1),
    claimedOrganizationId: claimedOrg,
    claimedByUserId: "user:user_claimer",
    now: NOW,
  });
  expect(
    await store.previews.resolveGuestDraftByEdit({
      draftId: draft1.draftId,
      editTokenHash: sha(editToken1),
      now: NOW,
    }),
  ).toBeNull();
  await expect(
    store.previews.reserveGuestDraftClaim({
      draftId: draft1.draftId,
      claimTokenHash: sha(claimToken1),
      claimedOrganizationId: newUlid(),
      claimedByUserId: "user:user_rival",
      now: NOW,
    }),
  ).rejects.toThrow("guest_draft_already_claimed");
  await expect(
    store.previews.completeGuestDraftClaim({
      draftId: draft1.draftId,
      claimTokenHash: sha(claimToken1),
      claimedOrganizationId: newUlid(),
      claimedProjectId: newUlid(),
      claimedByUserId: "user:user_rival",
      now: NOW,
    }),
  ).rejects.toThrow("guest_draft_already_claimed");

  // Seed a managed-source publication and blob for draft1 so cleanup listing returns both repo & R2 blob metadata.
  const sourceOpId = newUlid();
  const sourceConnId = newUlid();
  const blobSha = sha("hello-guest");
  await store.managedSource.beginApiManagedSourcePublication({
    organizationId: draft1.organizationId,
    projectId: draft1.projectId,
    principalId: GUEST_POOL_PRINCIPAL_ID,
    environmentId: prepared.environmentId,
    operationId: sourceOpId,
    operationEventId: newUlid(),
    auditEventId: newUlid(),
    outboxEventId: newUlid(),
    requestId: "guest-cleanup-seed",
    idempotencyKey: "guest-cleanup-seed",
    canonicalRequestDigest: new Uint8Array(32).fill(7),
    mode: "initialize",
    sourceConnectionId: sourceConnId,
    expectedSourceConnectionId: null,
    expectedSourceGeneration: 0,
    expectedManagedCommit: null,
    namespace: "omh-development-us",
    repositoryName: `guest-${draft1.projectId.toLowerCase()}`,
    message: "Initial guest draft",
    now: NOW,
    expiresAt: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
  });
  await store.managedSource.reserveApiManagedSourceBlob({
    organizationId: draft1.organizationId,
    projectId: draft1.projectId,
    principalId: GUEST_POOL_PRINCIPAL_ID,
    operationId: sourceOpId,
    path: "index.html",
    sha256: blobSha,
    byteLength: 11,
    executable: false,
    now: NOW,
  });
  await store.managedSource.recordApiManagedSourceBlob({
    organizationId: draft1.organizationId,
    projectId: draft1.projectId,
    principalId: GUEST_POOL_PRINCIPAL_ID,
    operationId: sourceOpId,
    path: "index.html",
    sha256: blobSha,
    byteLength: 11,
    executable: false,
    bucket: "ohmyho-builds-development",
    key: `managed-staging/${sourceOpId}/${draft1.organizationId}/${draft1.projectId}/${blobSha}`,
    versionId: "b".repeat(32),
    eTag: `"${"c".repeat(32)}"`,
    now: NOW,
  });

  // Lease holder completes claim; draft1 enters pending external cleanup until markGuestDraftCleaned runs.
  const claimed = await store.previews.completeGuestDraftClaim({
    draftId: draft1.draftId,
    claimTokenHash: sha(claimToken1),
    claimedOrganizationId: claimedOrg,
    claimedProjectId: claimedProject,
    claimedByUserId: "user:user_claimer",
    now: NOW,
  });
  expect(claimed.state).toBe("claimed");
  expect(claimed.claimTokenPublic).toBeNull();
  expect(claimed.claimedProjectId).toBe(claimedProject);
  expect(await store.previews.resolveTokenHash({ tokenHash, now: NOW })).toBeNull();

  const pendingCleanup = await store.previews.listPendingGuestDraftCleanups({
    limit: 10,
    now: NOW,
  });
  expect(pendingCleanup.map((c) => c.draftId)).toEqual([draft1.draftId]);
  expect(pendingCleanup[0]?.repositories).toEqual([
    { namespace: "omh-development-us", repositoryName: `guest-${draft1.projectId.toLowerCase()}` },
  ]);
  expect(pendingCleanup[0]?.blobOperations).toHaveLength(1);
  expect(pendingCleanup[0]?.blobOperations[0]?.blobs[0]?.path).toBe("index.html");
  await store.previews.markGuestDraftCleaned({ draftId: draft1.draftId, now: NOW });
  expect(await store.previews.listPendingGuestDraftCleanups({ limit: 10, now: NOW })).toEqual([]);

  // Mark draft2 as holding an unclaimed guest DB; after 25 hours (> 24h live TTL) it enters R2 archival.
  await store.previews.markGuestDraftDatabaseActive({ draftId: draft2.draftId, now: NOW });
  const after25Hours = new Date(Date.parse(NOW) + 25 * 60 * 60 * 1000).toISOString();
  const dueForArchive = await store.previews.listGuestDraftsDueForArchive({
    limit: 10,
    now: after25Hours,
  });
  expect(dueForArchive.map((d) => d.draftId).sort()).toEqual(
    [draft2.draftId, nullSubjectDraft.draftId].sort(),
  );

  // Archive draft2 and nullSubjectDraft for 30 days: live project stops, claim_url remains valid.
  const archived2 = await store.previews.archiveGuestDraft({
    draftId: draft2.draftId,
    archiveBucket: "ohmyho-builds-development",
    archiveKey: `guest-archives/${draft2.draftId}.json.gz`,
    archiveSha256: "a".repeat(64),
    archiveBytes: 256,
    now: after25Hours,
  });
  expect(archived2.state).toBe("archived");
  expect(archived2.databaseStatus).toBe("archived");
  expect(archived2.claimTokenPublic).toBe(claimToken2);
  expect(archived2.archiveExpiresAt).toBeTruthy();

  // While archived, live cleanup runs without deleting the 30-day R2 archive object.
  const archivedCleanup = await store.previews.listPendingGuestDraftCleanups({
    limit: 10,
    now: after25Hours,
  });
  const archivedEntry = archivedCleanup.find((c) => c.draftId === draft2.draftId);
  expect(archivedEntry?.state).toBe("archived");
  expect(archivedEntry?.archive).toBeNull();
  await store.previews.retireGuestDraftDatabase({
    draftId: draft2.draftId,
    organizationId: draft2.organizationId,
    projectId: draft2.projectId,
    physicalEnvironmentId: prepared.environmentId,
    providerProjectId: "prj_guesttest00000000001",
    databaseId: "db_guest_2",
    now: after25Hours,
  });
  await store.previews.markGuestDraftCleaned({ draftId: draft2.draftId, now: after25Hours });

  // Claiming an archived draft on day 10 succeeds and schedules R2 archive deletion.
  const day10 = new Date(Date.parse(NOW) + 10 * 24 * 60 * 60 * 1000).toISOString();
  expect(
    (await store.previews.readGuestDraftByClaim({ claimTokenHash: sha(claimToken2), now: day10 }))
      ?.state,
  ).toBe("archived");
  await store.previews.reserveGuestDraftClaim({
    draftId: draft2.draftId,
    claimTokenHash: sha(claimToken2),
    claimedOrganizationId: claimedOrg,
    claimedByUserId: "user:user_claimer",
    now: day10,
  });
  const claimedFromArchive = await store.previews.completeGuestDraftClaim({
    draftId: draft2.draftId,
    claimTokenHash: sha(claimToken2),
    claimedOrganizationId: claimedOrg,
    claimedProjectId: newUlid(),
    claimedByUserId: "user:user_claimer",
    now: day10,
  });
  expect(claimedFromArchive.state).toBe("claimed");
  expect(claimedFromArchive.claimTokenPublic).toBeNull();
  const postClaimArchiveCleanup = await store.previews.listPendingGuestDraftCleanups({
    limit: 10,
    now: day10,
  });
  expect(postClaimArchiveCleanup.find((c) => c.draftId === draft2.draftId)?.archive).toEqual({
    bucket: "ohmyho-builds-development",
    key: `guest-archives/${draft2.draftId}.json.gz`,
  });
  await store.previews.markGuestDraftCleaned({ draftId: draft2.draftId, now: day10 });

  // Archive nullSubjectDraft and verify it expires cleanly after 30 days.
  await store.previews.archiveGuestDraft({
    draftId: nullSubjectDraft.draftId,
    archiveBucket: "ohmyho-builds-development",
    archiveKey: `guest-archives/${nullSubjectDraft.draftId}.json.gz`,
    archiveSha256: "b".repeat(64),
    archiveBytes: 128,
    now: after25Hours,
  });
  const day32 = new Date(Date.parse(NOW) + 32 * 24 * 60 * 60 * 1000).toISOString();
  expect(
    (
      await store.previews.readGuestDraftByClaim({
        claimTokenHash: sha("C4".repeat(22)),
        now: day32,
      })
    )?.state,
  ).toBe("expired");
  expect(await store.previews.expireArchivedGuestDrafts({ limit: 10, now: day32 })).toEqual({
    expired: 1,
  });
  expect(await store.previews.expireArchivedGuestDrafts({ limit: 10, now: day32 })).toEqual({
    expired: 0,
  });
  // Also cover direct expireGuestDrafts on an empty unarchived draft past 24h.
  const emptyDraft = await store.previews.createGuestDraft({
    name: "Empty Draft",
    editTokenHash: sha("E5".repeat(22)),
    claimTokenHash: sha("C5".repeat(22)),
    claimTokenPublic: "G".repeat(43),
    subjectHash: null,
    now: NOW,
  });
  expect(emptyDraft.state).toBe("active");
  // Guest projects have no cloudflare_project_domains row; readApiPlanningSource must still resolve once source is ready.
  const guestEpoch = await control.core
    .prepare(
      "SELECT active_billing_epoch_id FROM projects WHERE organization_id=?1 AND project_id=?2",
    )
    .bind(GUEST_POOL_ORGANIZATION_ID, emptyDraft.projectId)
    .first<{ active_billing_epoch_id: string }>();
  const guestSrcId = newUlid();
  const guestMicros = `${NOW.slice(0, -1)}000Z`;
  await control.core.batch([
    control.core
      .prepare(
        "INSERT INTO source_connections(source_connection_id,organization_id,project_id,billing_epoch_id,provider,external_repository_id,created_at) VALUES (?1,?2,?3,?4,'managed','ohmyhost-us/guest-repo',?5)",
      )
      .bind(
        guestSrcId,
        GUEST_POOL_ORGANIZATION_ID,
        emptyDraft.projectId,
        guestEpoch?.active_billing_epoch_id,
        guestMicros,
      ),
    control.core
      .prepare(
        "INSERT INTO repository_grants(grant_id,organization_id,project_id,billing_epoch_id,source_connection_id,provider,github_installation_id,external_repository_id,repository_owner,repository_name,permission,granted_at) VALUES (?1,?2,?3,?4,?1,'managed',NULL,'ohmyhost-us/guest-repo','ohmyhost-us','guest-repo','contents:read',?5)",
      )
      .bind(
        guestSrcId,
        GUEST_POOL_ORGANIZATION_ID,
        emptyDraft.projectId,
        guestEpoch?.active_billing_epoch_id,
        guestMicros,
      ),
    control.core
      .prepare(
        "INSERT INTO project_sources(organization_id,project_id,source_id,billing_epoch_id,grant_id,provider,installation_id,external_repository_id,repository_owner,repository_name,state,revision,created_at,updated_at) VALUES (?1,?2,?3,?4,?3,'managed',NULL,'ohmyhost-us/guest-repo','ohmyhost-us','guest-repo','ready',1,?5,?5)",
      )
      .bind(
        GUEST_POOL_ORGANIZATION_ID,
        emptyDraft.projectId,
        guestSrcId,
        guestEpoch?.active_billing_epoch_id,
        guestMicros,
      ),
    control.core
      .prepare(
        "INSERT INTO project_source_bindings(organization_id,project_id,source_connection_id,provider,generation,commit_sha,updated_at) VALUES (?1,?2,?3,'managed',1,?4,?5)",
      )
      .bind(
        GUEST_POOL_ORGANIZATION_ID,
        emptyDraft.projectId,
        guestSrcId,
        "c".repeat(40),
        guestMicros,
      ),
  ]);
  const guestPlanning = await store.productApi.readApiPlanningSource({
    organizationId: GUEST_POOL_ORGANIZATION_ID,
    projectId: emptyDraft.projectId,
    environmentName: "prod",
  });
  expect(guestPlanning).toMatchObject({
    organizationId: GUEST_POOL_ORGANIZATION_ID,
    projectId: emptyDraft.projectId,
    provider: "managed",
    environmentName: "prod",
  });
  expect(await store.previews.expireGuestDrafts({ limit: 10, now: day32 })).toEqual({
    expired: 1,
  });
  expect(await store.previews.expireGuestDrafts({ limit: 10, now: day32 })).toEqual({
    expired: 0,
  });

  // Connect auto-workspace adopts a referred user's frozen origin rather than failing 403.
  const referredUser = "user_referred_connect_1";
  const nowMicros = `${NOW.slice(0, -1)}000Z`;
  await control.core
    .prepare(
      "INSERT INTO user_signup (workos_user_id, origin_source, recorded_at, origin_present) VALUES (?, ?, ?, 1)",
    )
    .bind(referredUser, "referral", nowMicros)
    .run();
  const referredPrepared = await store.identity.prepareWorkosOnboarding({
    request: {
      initial: true,
      userId: referredUser,
      sessionId: null,
      name: "My workspace",
      signupSource: "direct",
      idempotencyKey: `initial-workspace:${referredUser}`,
    },
    proposedRequestId: newUlid(),
    now: nowMicros,
  });
  expect(referredPrepared.request.signupSource).toBe("referral");
});
