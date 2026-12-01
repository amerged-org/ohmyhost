import { z } from "zod";
import {
  GUEST_POOL_ORGANIZATION_ID,
  type GuestDatabaseTargetRef,
  type GuestDraftArchiveCandidate,
  type GuestDraftCleanupCandidate,
  type GuestDraftRecord,
} from "@ohmyhost/contracts/previews";
import { guard, classifyFailure } from "../../guards.js";
import { bucketOf } from "../../router.js";
import { shiftStored } from "../../timestamps.js";
import { ensureAccount } from "../credit/index.js";
import { hexBytes, instant, newUlid, ulid, type CatalogContext } from "../common.js";
import { nowOf, type PreviewRow } from "./common.js";

/** Fixed internal guest-pool scope; never exposed to customer auth, referrals, or Paid upgrades. */
export { GUEST_POOL_ORGANIZATION_ID };
export const GUEST_POOL_WORKOS_ORGANIZATION_ID = "org_ohmyhost_guest_pool";
export const GUEST_POOL_WORKOS_USER_ID = "user_ohmyhost_guest_pool";
export const GUEST_POOL_PRINCIPAL_ID = `user:${GUEST_POOL_WORKOS_USER_ID}`;
/** Live guest preview & unclaimed DB lifetime before archiving to R2 (24 hours). */
export const GUEST_DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Cold R2 claim-archive retention after the 24-hour live window ends (30 days). */
export const GUEST_DRAFT_ARCHIVE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const GUEST_ACTIVE_LIMIT_PER_SUBJECT = 2;
/** Per-draft stop budget (50 credits = $0.50; 1 credit = 1_000_000 micros = $0.01). */
export const GUEST_PROJECT_BUDGET_MICROS = 50_000_000;
const GUEST_CLAIM_LOCK_MS = 90_000;
const GUEST_POOL_GRANT_ID = "01000000000000000000000001";

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const time = { now: instant.optional(), clock: z.literal("execution").optional() };

const createGuestDraftInput = z.strictObject({
  draftId: ulid.optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !/\p{Cc}/u.test(value)),
  editTokenHash: sha256Hex,
  claimTokenHash: sha256Hex,
  claimTokenPublic: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/u),
  subjectHash: sha256Hex.nullable().optional(),
  ...time,
});

const resolveGuestDraftEditInput = z.strictObject({
  draftId: ulid.optional(),
  editTokenHash: sha256Hex,
  ...time,
});

const readGuestDraftClaimInput = z.strictObject({
  claimTokenHash: sha256Hex,
  ...time,
});

const reserveGuestDraftClaimInput = z.strictObject({
  draftId: ulid,
  claimTokenHash: sha256Hex,
  claimedOrganizationId: ulid,
  claimedByUserId: z.string().min(1).max(256),
  ...time,
});

const completeGuestDraftClaimInput = z.strictObject({
  draftId: ulid,
  claimTokenHash: sha256Hex,
  claimedOrganizationId: ulid,
  claimedProjectId: ulid,
  claimedByUserId: z.string().min(1).max(256),
  ...time,
});

const limitInput = z.strictObject({
  limit: z.number().int().min(1).max(100),
  ...time,
});

const archiveGuestDraftInput = z.strictObject({
  draftId: ulid,
  archiveBucket: z.string().min(1).max(128),
  archiveKey: z.string().min(1).max(512),
  archiveSha256: sha256Hex,
  archiveBytes: z.number().int().min(0),
  ...time,
});

const draftIdInput = z.strictObject({
  draftId: ulid,
  ...time,
});

const retireGuestDatabaseInput = z.strictObject({
  draftId: ulid,
  organizationId: ulid,
  projectId: ulid,
  physicalEnvironmentId: ulid,
  providerProjectId: z.string().min(1).max(128),
  databaseId: z.string().min(1).max(128),
  ...time,
});

function draftRecord(row: PreviewRow): GuestDraftRecord {
  return {
    draftId: String(row["draft_id"]),
    organizationId: String(row["organization_id"]),
    projectId: String(row["project_id"]),
    name: String(row["name"]),
    claimTokenPublic: row["claim_token_public"] === null ? null : String(row["claim_token_public"]),
    state: row["state"] as GuestDraftRecord["state"],
    databaseStatus: (row["database_status"] ?? "none") as GuestDraftRecord["databaseStatus"],
    archiveBucket: row["archive_bucket"] == null ? null : String(row["archive_bucket"]),
    archiveKey: row["archive_key"] == null ? null : String(row["archive_key"]),
    archiveSha256: row["archive_sha256"] == null ? null : String(row["archive_sha256"]),
    archiveBytes: row["archive_bytes"] == null ? null : Number(row["archive_bytes"]),
    archiveExpiresAt: row["archive_expires_at"] == null ? null : String(row["archive_expires_at"]),
    claimedOrganizationId:
      row["claimed_organization_id"] === null ? null : String(row["claimed_organization_id"]),
    claimedProjectId: row["claimed_project_id"] === null ? null : String(row["claimed_project_id"]),
    claimedByUserId: row["claimed_by_user_id"] === null ? null : String(row["claimed_by_user_id"]),
    claimedAt: row["claimed_at"] === null ? null : String(row["claimed_at"]),
    expiresAt: String(row["expires_at"]),
    createdAt: String(row["created_at"]),
  };
}

async function guestPoolDigest(): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(GUEST_POOL_WORKOS_ORGANIZATION_ID),
    ),
  );
}

const ACTIVE_PGCF_TARGET_SQL = `SELECT h.physical_environment_id,r.provider_project_id,r.database_id,r.region_id
  FROM database_provider_target_heads h
  JOIN database_provider_target_revisions r
    ON r.organization_id=h.organization_id AND r.project_id=h.project_id
   AND r.physical_environment_id=h.physical_environment_id AND r.target_version=h.target_version
 WHERE h.organization_id=?1 AND h.project_id=?2 AND h.state='active' AND r.provider='pgcf'
 LIMIT 1`;

function targetRefFromRow(
  row:
    | {
        physical_environment_id: string;
        provider_project_id: string;
        database_id: string;
        region_id: string;
      }
    | undefined,
): GuestDatabaseTargetRef | null {
  if (!row) return null;
  return {
    providerProjectId: row.provider_project_id,
    databaseId: row.database_id,
    physicalEnvironmentId: row.physical_environment_id,
    region: row.region_id === "eu-dev" ? "eu" : "us",
  };
}

/** Creates one isolated guest-pool project and its 24-hour live draft metadata with hard cost bounds. */
export async function createGuestDraft(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord> {
  const input = createGuestDraftInput.parse(raw);
  const now = nowOf(input);
  const expiresAt = shiftStored(now, GUEST_DRAFT_LIFETIME_MS);
  const db = (await context.router.routeShard(0)).db;
  const subjectBytes =
    input.subjectHash !== undefined && input.subjectHash !== null
      ? Array.from(hexBytes(input.subjectHash))
      : null;

  if (subjectBytes !== null) {
    const row = await db
      .prepare(
        "SELECT count(*) AS total FROM guest_drafts WHERE subject_hash=?1 AND state='active' AND expires_at>?2",
      )
      .bind(subjectBytes, now)
      .first<{ total?: number }>();
    if ((row?.total ?? 0) >= GUEST_ACTIVE_LIMIT_PER_SUBJECT) {
      throw new Error("guest_draft_limit_reached");
    }
  }

  const bucket = await bucketOf(GUEST_POOL_ORGANIZATION_ID);
  const poolDigest = Array.from(await guestPoolDigest());
  const draftId = input.draftId ?? newUlid();
  const projectId = newUlid();
  const billingEpochId = newUlid();
  const environmentId = newUlid();
  const dataEnvironmentId = newUlid();
  const createdEventId = newUlid();
  const handle = `guest-${projectId.toLowerCase().slice(-14)}`;
  const period = now.slice(0, 7);

  const batch = [
    ...(subjectBytes !== null
      ? [
          guard(
            db,
            "precondition_changed",
            "(SELECT count(*) FROM guest_drafts WHERE subject_hash=?1 AND state='active' AND expires_at>?2) >= ?3",
            [subjectBytes, now, GUEST_ACTIVE_LIMIT_PER_SUBJECT],
          ),
        ]
      : []),
    db
      .prepare(
        "INSERT INTO org_directory(organization_id,workos_organization_id,bucket,state,created_at,updated_at) VALUES (?1,?2,?3,'active',?4,?4) ON CONFLICT(organization_id) DO NOTHING",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, GUEST_POOL_WORKOS_ORGANIZATION_ID, bucket, now),
    db
      .prepare(
        "INSERT INTO organizations(organization_id,workos_organization_id,state,mapping_revision,snapshot_sha256,snapshot_fetched_at,synchronized_at,beta_admitted_at,created_at,updated_at,bucket) VALUES (?1,?2,'active',1,?3,?4,?4,?4,?4,?4,?5) ON CONFLICT(organization_id) DO NOTHING",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, GUEST_POOL_WORKOS_ORGANIZATION_ID, poolDigest, now, bucket),
    db
      .prepare(
        "INSERT INTO organization_memberships(organization_id,workos_user_id,role,state,mapping_revision,snapshot_sha256,effective_at,revoked_at,trigger_event_id) VALUES (?1,?2,'admin','active',1,?3,?4,NULL,'system:guest_pool') ON CONFLICT(organization_id,workos_user_id) DO NOTHING",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, GUEST_POOL_WORKOS_USER_ID, poolDigest, now),
    db
      .prepare(
        "INSERT INTO local_authorization_grants(organization_id,grant_id,project_id,environment_id,principal_kind,principal_id,role,ownership_version,billing_epoch_id,created_at) SELECT ?1,?2,NULL,NULL,'user',?3,'owner',NULL,NULL,?4 WHERE NOT EXISTS(SELECT 1 FROM local_authorization_grants WHERE organization_id=?1 AND principal_id=?3 AND role='owner' AND project_id IS NULL AND environment_id IS NULL)",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, GUEST_POOL_GRANT_ID, GUEST_POOL_PRINCIPAL_ID, now),
    ...ensureAccount(db, { organizationId: GUEST_POOL_ORGANIZATION_ID, now }).statements,
    db
      .prepare(
        "INSERT INTO project_directory(project_id,organization_id,handle,state,reserved_until,created_at) VALUES (?1,?2,?3,'active',NULL,?4)",
      )
      .bind(projectId, GUEST_POOL_ORGANIZATION_ID, handle, now),
    db
      .prepare(
        "INSERT INTO projects(organization_id,project_id,created_organization_id,name,created_event_id,handle,handle_version,handle_attempt,lifecycle_state,lifecycle_version,owner_state,ownership_version,active_billing_epoch_id,data_mode,region,dev_access_mode,created_at,updated_at) VALUES (?1,?2,?1,?3,?4,?5,1,1,'active',1,'active',1,?6,'shared','us','protected',?7,?7)",
      )
      .bind(
        GUEST_POOL_ORGANIZATION_ID,
        projectId,
        input.name,
        createdEventId,
        handle,
        billingEpochId,
        now,
      ),
    db
      .prepare(
        "INSERT INTO billing_epochs(organization_id,billing_epoch_id,project_id,started_at,created_by_principal_id) VALUES (?1,?2,?3,?4,?5)",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, billingEpochId, projectId, now, GUEST_POOL_PRINCIPAL_ID),
    db
      .prepare(
        "INSERT INTO environments(organization_id,environment_id,project_id,name,desired_state,head_version,dev_access_epoch,created_at,updated_at) VALUES (?1,?2,?3,'prod','{}',0,0,?4,?4)",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, environmentId, projectId, now),
    db
      .prepare(
        "INSERT INTO project_data_environments(organization_id,project_id,data_environment_id,created_at) VALUES (?1,?2,?3,?4)",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, projectId, dataEnvironmentId, now),
    db
      .prepare(
        "INSERT INTO environment_data_assignments(organization_id,environment_id,assignment_version,project_id,data_environment_id,assigned_at,operation_id) VALUES (?1,?2,1,?3,?4,?5,NULL)",
      )
      .bind(GUEST_POOL_ORGANIZATION_ID, environmentId, projectId, dataEnvironmentId, now),
    db
      .prepare(
        "INSERT INTO project_credit(project_id,organization_id,period,used_micros,budget_micros,budget_mode) VALUES (?1,?2,?3,0,?4,'stop')",
      )
      .bind(projectId, GUEST_POOL_ORGANIZATION_ID, period, GUEST_PROJECT_BUDGET_MICROS),
    db
      .prepare(
        "INSERT INTO guest_drafts(draft_id,organization_id,project_id,name,edit_token_sha256,claim_token_sha256,claim_token_public,subject_hash,state,database_status,expires_at,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'active','none',?9,?10,?10)",
      )
      .bind(
        draftId,
        GUEST_POOL_ORGANIZATION_ID,
        projectId,
        input.name,
        Array.from(hexBytes(input.editTokenHash)),
        Array.from(hexBytes(input.claimTokenHash)),
        input.claimTokenPublic,
        subjectBytes,
        expiresAt,
        now,
      ),
  ];

  try {
    await db.batch(batch);
  } catch (error) {
    const failure = classifyFailure(error);
    if (failure.kind === "guard" && failure.code === "precondition_changed") {
      throw new Error("guest_draft_limit_reached");
    }
    throw error;
  }
  return {
    draftId,
    organizationId: GUEST_POOL_ORGANIZATION_ID,
    projectId,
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
    expiresAt,
    createdAt: now,
  };
}

/** Resolves an active, unlocked, unexpired guest draft strictly by its 256-bit edit token. */
export async function resolveGuestDraftByEdit(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord | null> {
  const input = resolveGuestDraftEditInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const row =
    input.draftId !== undefined
      ? await db
          .prepare(
            "SELECT * FROM guest_drafts WHERE draft_id=?1 AND edit_token_sha256=?2 AND state='active' AND expires_at>?3 AND (claim_lock_until IS NULL OR claim_lock_until<=?3)",
          )
          .bind(input.draftId, Array.from(hexBytes(input.editTokenHash)), now)
          .first<PreviewRow>()
      : await db
          .prepare(
            "SELECT * FROM guest_drafts WHERE edit_token_sha256=?1 AND state='active' AND expires_at>?2 AND (claim_lock_until IS NULL OR claim_lock_until<=?2)",
          )
          .bind(Array.from(hexBytes(input.editTokenHash)), now)
          .first<PreviewRow>();
  if (!row) return null;
  await db
    .prepare(
      "UPDATE guest_drafts SET updated_at=?2 WHERE draft_id=?1 AND state='active' AND (claim_lock_until IS NULL OR claim_lock_until<=?2)",
    )
    .bind(row["draft_id"], now)
    .run();
  return draftRecord(row);
}

/** Reads a guest draft by its public claim token hash (active, archived within 30d, claimed, or expired). */
export async function readGuestDraftByClaim(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord | null> {
  const input = readGuestDraftClaimInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const row = await db
    .prepare("SELECT * FROM guest_drafts WHERE claim_token_sha256=?1")
    .bind(Array.from(hexBytes(input.claimTokenHash)))
    .first<PreviewRow>();
  if (!row) return null;
  const record = draftRecord(row);
  if (
    record.state === "archived" &&
    record.archiveExpiresAt !== null &&
    record.archiveExpiresAt <= now
  ) {
    return { ...record, state: "expired", claimTokenPublic: null };
  }
  return record;
}

/** Atomically acquires a 90-second claim lease on an active or unexpired archived draft. */
export async function reserveGuestDraftClaim(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord> {
  const input = reserveGuestDraftClaimInput.parse(raw);
  const now = nowOf(input);
  const lockUntil = shiftStored(now, GUEST_CLAIM_LOCK_MS);
  const db = (await context.router.routeShard(0)).db;
  const tokenBytes = Array.from(hexBytes(input.claimTokenHash));
  const row = await db
    .prepare("SELECT * FROM guest_drafts WHERE draft_id=?1 AND claim_token_sha256=?2")
    .bind(input.draftId, tokenBytes)
    .first<PreviewRow>();
  if (!row) throw new Error("guest_draft_not_found");
  const current = draftRecord(row);
  if (current.state === "claimed") {
    if (
      current.claimedByUserId === input.claimedByUserId &&
      current.claimedOrganizationId === input.claimedOrganizationId
    )
      return current;
    throw new Error("guest_draft_already_claimed");
  }
  if (
    current.state === "expired" ||
    (current.state === "archived" &&
      (current.archiveExpiresAt === null || current.archiveExpiresAt <= now))
  ) {
    throw new Error("guest_draft_expired");
  }
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE guest_drafts
             SET claim_lock_user_id=?3,claim_lock_org_id=?4,claim_lock_until=?5,updated_at=?6
           WHERE draft_id=?1 AND claim_token_sha256=?2
             AND (state='active' OR (state='archived' AND archive_expires_at>?6))
             AND (claim_lock_until IS NULL OR claim_lock_until<=?6 OR (claim_lock_user_id=?3 AND claim_lock_org_id=?4))`,
        )
        .bind(
          input.draftId,
          tokenBytes,
          input.claimedByUserId,
          input.claimedOrganizationId,
          lockUntil,
          now,
        ),
      guard(db, "precondition_changed", "changes()<>1"),
    ]);
  } catch (error) {
    const failure = classifyFailure(error);
    if (failure.kind === "guard" && failure.code === "precondition_changed") {
      throw new Error("guest_draft_already_claimed");
    }
    throw error;
  }
  return current;
}

/** Completes a leased claim on an active or archived draft and schedules external cleanup (including R2 archive deletion). */
export async function completeGuestDraftClaim(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord> {
  const input = completeGuestDraftClaimInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const tokenBytes = Array.from(hexBytes(input.claimTokenHash));
  const row = await db
    .prepare("SELECT * FROM guest_drafts WHERE draft_id=?1 AND claim_token_sha256=?2")
    .bind(input.draftId, tokenBytes)
    .first<PreviewRow>();
  if (!row) throw new Error("guest_draft_not_found");
  const current = draftRecord(row);
  if (current.state === "claimed") {
    if (
      current.claimedByUserId === input.claimedByUserId &&
      current.claimedOrganizationId === input.claimedOrganizationId
    )
      return current;
    throw new Error("guest_draft_already_claimed");
  }
  if (
    current.state === "expired" ||
    (current.state === "archived" &&
      (current.archiveExpiresAt === null || current.archiveExpiresAt <= now))
  ) {
    throw new Error("guest_draft_expired");
  }
  try {
    await db.batch([
      guard(
        db,
        "precondition_changed",
        "NOT EXISTS(SELECT 1 FROM guest_drafts WHERE draft_id=?1 AND claim_token_sha256=?2 AND (state='active' OR (state='archived' AND archive_expires_at>?3)) AND (claim_lock_until IS NULL OR claim_lock_until<=?3 OR (claim_lock_user_id=?4 AND claim_lock_org_id=?5)))",
        [input.draftId, tokenBytes, now, input.claimedByUserId, input.claimedOrganizationId],
      ),
      db
        .prepare(
          "UPDATE guest_drafts SET state='claimed',claim_token_public=NULL,claimed_organization_id=?3,claimed_project_id=?4,claimed_by_user_id=?5,claimed_at=?6,claim_lock_user_id=NULL,claim_lock_org_id=NULL,claim_lock_until=NULL,cleaned_at=NULL,updated_at=?6 WHERE draft_id=?1 AND claim_token_sha256=?2 AND (state='active' OR (state='archived' AND archive_expires_at>?6)) AND (claim_lock_until IS NULL OR claim_lock_until<=?6 OR (claim_lock_user_id=?5 AND claim_lock_org_id=?3))",
        )
        .bind(
          input.draftId,
          tokenBytes,
          input.claimedOrganizationId,
          input.claimedProjectId,
          input.claimedByUserId,
          now,
        ),
      guard(db, "precondition_changed", "changes()<>1"),
      db
        .prepare(
          "UPDATE projects SET lifecycle_state='deleted',lifecycle_version=lifecycle_version+1,updated_at=?3 WHERE organization_id=?1 AND project_id=?2 AND lifecycle_state='active'",
        )
        .bind(current.organizationId, current.projectId, now),
    ]);
  } catch (error) {
    const failure = classifyFailure(error);
    if (failure.kind === "guard" && failure.code === "precondition_changed") {
      throw new Error("guest_draft_already_claimed");
    }
    throw error;
  }
  const updated = await db
    .prepare("SELECT * FROM guest_drafts WHERE draft_id=?1")
    .bind(input.draftId)
    .first<PreviewRow>();
  if (!updated) throw new Error("guest_draft_not_found");
  return draftRecord(updated);
}

/** Marks an active guest draft as holding an unclaimed PGCF database. */
export async function markGuestDraftDatabaseActive(
  context: CatalogContext,
  raw: unknown,
): Promise<void> {
  const input = draftIdInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  await db
    .prepare(
      "UPDATE guest_drafts SET database_status='active',updated_at=?2 WHERE draft_id=?1 AND state='active'",
    )
    .bind(input.draftId, now)
    .run();
}

/** Lists active guest drafts whose 24-hour live window elapsed and are ready to snapshot into the 30-day R2 archive. */
export async function listGuestDraftsDueForArchive(
  context: CatalogContext,
  raw: unknown,
): Promise<readonly GuestDraftArchiveCandidate[]> {
  const input = limitInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const rows = await db
    .prepare(
      "SELECT draft_id,organization_id,project_id,name,expires_at,database_status FROM guest_drafts WHERE state='active' AND expires_at<=?1 AND (claim_lock_until IS NULL OR claim_lock_until<=?1) ORDER BY expires_at ASC LIMIT ?2",
    )
    .bind(now, input.limit)
    .all<{
      draft_id: string;
      organization_id: string;
      project_id: string;
      name: string;
      expires_at: string;
      database_status: GuestDraftRecord["databaseStatus"];
    }>();
  const candidates: GuestDraftArchiveCandidate[] = [];
  for (const row of rows.results) {
    const dbRow = await db
      .prepare(ACTIVE_PGCF_TARGET_SQL)
      .bind(row.organization_id, row.project_id)
      .first<{
        physical_environment_id: string;
        provider_project_id: string;
        database_id: string;
        region_id: string;
      }>();
    candidates.push({
      draftId: row.draft_id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      name: row.name,
      expiresAt: row.expires_at,
      databaseStatus: row.database_status,
      database: targetRefFromRow(dbRow ?? undefined),
    });
  }
  return candidates;
}

/**
 * Transitions a 24h-elapsed active draft into a 30-day R2 claim archive, stops its live preview
 * project immediately, and leaves cleaned_at NULL so Managed Git + unclaimed PGCF DB are purged now.
 */
export async function archiveGuestDraft(
  context: CatalogContext,
  raw: unknown,
): Promise<GuestDraftRecord> {
  const input = archiveGuestDraftInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const row = await db
    .prepare("SELECT * FROM guest_drafts WHERE draft_id=?1")
    .bind(input.draftId)
    .first<PreviewRow>();
  if (!row) throw new Error("guest_draft_not_found");
  const current = draftRecord(row);
  if (current.state !== "active") return current;
  const archiveExpiresAt = shiftStored(current.expiresAt, GUEST_DRAFT_ARCHIVE_LIFETIME_MS);
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE guest_drafts
              SET state='archived',
                  database_status=CASE WHEN database_status='active' THEN 'archived' ELSE database_status END,
                  archive_bucket=?2,archive_key=?3,archive_sha256=?4,archive_bytes=?5,
                  archived_at=?6,archive_expires_at=?7,
                  claim_lock_user_id=NULL,claim_lock_org_id=NULL,claim_lock_until=NULL,
                  cleaned_at=NULL,updated_at=?6
            WHERE draft_id=?1 AND state='active' AND (claim_lock_until IS NULL OR claim_lock_until<=?6)`,
        )
        .bind(
          input.draftId,
          input.archiveBucket,
          input.archiveKey,
          input.archiveSha256,
          input.archiveBytes,
          now,
          archiveExpiresAt,
        ),
      guard(db, "precondition_changed", "changes()<>1"),
      db
        .prepare(
          "UPDATE projects SET lifecycle_state='deleted',lifecycle_version=lifecycle_version+1,updated_at=?3 WHERE organization_id=?1 AND project_id=?2 AND lifecycle_state='active'",
        )
        .bind(current.organizationId, current.projectId, now),
    ]);
  } catch (error) {
    const failure = classifyFailure(error);
    if (failure.kind === "guard" && failure.code === "precondition_changed") {
      throw new Error("guest_draft_claim_in_progress");
    }
    throw error;
  }
  const updated = await db
    .prepare("SELECT * FROM guest_drafts WHERE draft_id=?1")
    .bind(input.draftId)
    .first<PreviewRow>();
  if (!updated) throw new Error("guest_draft_not_found");
  return draftRecord(updated);
}

/** Expires elapsed active guest drafts without an archive (e.g. empty drafts) and marks projects deleted. */
export async function expireGuestDrafts(
  context: CatalogContext,
  raw: unknown,
): Promise<{ readonly expired: number }> {
  const input = limitInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const rows = await db
    .prepare(
      "SELECT draft_id,organization_id,project_id FROM guest_drafts WHERE state='active' AND expires_at<=?1 AND (claim_lock_until IS NULL OR claim_lock_until<=?1) ORDER BY expires_at LIMIT ?2",
    )
    .bind(now, input.limit)
    .all<{ draft_id: string; organization_id: string; project_id: string }>();
  if (rows.results.length === 0) return { expired: 0 };
  const statements = rows.results.flatMap((row) => [
    db
      .prepare(
        "UPDATE guest_drafts SET state='expired',claim_token_public=NULL,claim_lock_user_id=NULL,claim_lock_org_id=NULL,claim_lock_until=NULL,cleaned_at=NULL,updated_at=?2 WHERE draft_id=?1 AND state='active'",
      )
      .bind(row.draft_id, now),
    db
      .prepare(
        "UPDATE projects SET lifecycle_state='deleted',lifecycle_version=lifecycle_version+1,updated_at=?3 WHERE organization_id=?1 AND project_id=?2 AND lifecycle_state='active'",
      )
      .bind(row.organization_id, row.project_id, now),
  ]);
  await db.batch(statements);
  return { expired: rows.results.length };
}

/** Expires archived guest drafts whose 30-day R2 claim window has elapsed and queues R2 archive erasure. */
export async function expireArchivedGuestDrafts(
  context: CatalogContext,
  raw: unknown,
): Promise<{ readonly expired: number }> {
  const input = limitInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  const rows = await db
    .prepare(
      "SELECT draft_id FROM guest_drafts WHERE state='archived' AND archive_expires_at<=?1 AND (claim_lock_until IS NULL OR claim_lock_until<=?1) ORDER BY archive_expires_at LIMIT ?2",
    )
    .bind(now, input.limit)
    .all<{ draft_id: string }>();
  if (rows.results.length === 0) return { expired: 0 };
  await db.batch(
    rows.results.map((row) =>
      db
        .prepare(
          "UPDATE guest_drafts SET state='expired',claim_token_public=NULL,claim_lock_user_id=NULL,claim_lock_org_id=NULL,claim_lock_until=NULL,cleaned_at=NULL,updated_at=?2 WHERE draft_id=?1 AND state='archived'",
        )
        .bind(row.draft_id, now),
    ),
  );
  return { expired: rows.results.length };
}

/** Retires an unclaimed guest-pool PGCF target in Core after provider deletion succeeds. */
export async function retireGuestDraftDatabase(
  context: CatalogContext,
  raw: unknown,
): Promise<void> {
  const input = retireGuestDatabaseInput.parse(raw);
  if (input.organizationId !== GUEST_POOL_ORGANIZATION_ID) {
    throw new Error("guest_database_scope_invalid");
  }
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  await db.batch([
    db
      .prepare(
        "UPDATE database_provider_target_heads SET state='retired',updated_at=?4 WHERE organization_id=?1 AND project_id=?2 AND physical_environment_id=?3 AND state='active'",
      )
      .bind(input.organizationId, input.projectId, input.physicalEnvironmentId, now),
    db
      .prepare(
        "INSERT OR IGNORE INTO pgcf_database_claim_aborts(provider_project_id,database_id,organization_id,claim_id,aborted_at) SELECT provider_project_id,database_id,organization_id,claim_id,?6 FROM pgcf_database_claims WHERE provider_project_id=?1 AND database_id=?2 AND organization_id=?3 AND project_id=?4 AND physical_environment_id=?5",
      )
      .bind(
        input.providerProjectId,
        input.databaseId,
        input.organizationId,
        input.projectId,
        input.physicalEnvironmentId,
        now,
      ),
    db
      .prepare(
        "DELETE FROM pgcf_database_claims WHERE provider_project_id=?1 AND database_id=?2 AND organization_id=?3 AND project_id=?4 AND physical_environment_id=?5 AND EXISTS(SELECT 1 FROM pgcf_database_claim_aborts a WHERE a.provider_project_id=pgcf_database_claims.provider_project_id AND a.database_id=pgcf_database_claims.database_id AND a.claim_id=pgcf_database_claims.claim_id)",
      )
      .bind(
        input.providerProjectId,
        input.databaseId,
        input.organizationId,
        input.projectId,
        input.physicalEnvironmentId,
      ),
    db
      .prepare(
        "UPDATE guest_drafts SET database_status=CASE WHEN database_status='archived' THEN 'archived' ELSE 'deleted' END,updated_at=?2 WHERE draft_id=?1",
      )
      .bind(input.draftId, now),
  ]);
}

/** Lists archived, claimed, or expired guest drafts whose live Git/R2/PGCF or expired R2 archive objects await erasure. */
export async function listPendingGuestDraftCleanups(
  context: CatalogContext,
  raw: unknown,
): Promise<readonly GuestDraftCleanupCandidate[]> {
  const input = limitInput.parse(raw);
  const db = (await context.router.routeShard(0)).db;
  const drafts = await db
    .prepare(
      "SELECT draft_id,organization_id,project_id,state,archive_bucket,archive_key FROM guest_drafts WHERE state IN ('archived','claimed','expired') AND cleaned_at IS NULL ORDER BY updated_at ASC LIMIT ?1",
    )
    .bind(input.limit)
    .all<{
      draft_id: string;
      organization_id: string;
      project_id: string;
      state: "archived" | "claimed" | "expired";
      archive_bucket: string | null;
      archive_key: string | null;
    }>();
  if (drafts.results.length === 0) return [];
  const results: GuestDraftCleanupCandidate[] = [];
  for (const draft of drafts.results) {
    const [reposResult, blobsResult, dbTargetResult] = await db.batch([
      db
        .prepare(
          "SELECT namespace,repository_name FROM managed_source_repositories WHERE organization_id=?1 AND project_id=?2",
        )
        .bind(draft.organization_id, draft.project_id),
      db
        .prepare(
          `SELECT p.operation_id,b.path,b.sha256,b.byte_length,b.executable,b.bucket,b.object_key,b.version_id,b.etag
             FROM managed_source_publications p
             JOIN managed_source_blobs b ON b.operation_id=p.operation_id
            WHERE p.organization_id=?1 AND p.project_id=?2
            ORDER BY p.operation_id ASC,b.path ASC`,
        )
        .bind(draft.organization_id, draft.project_id),
      db.prepare(ACTIVE_PGCF_TARGET_SQL).bind(draft.organization_id, draft.project_id),
    ]);
    const repositories = (
      (reposResult?.results ?? []) as Array<{ namespace: string; repository_name: string }>
    ).map((r) => ({ namespace: r.namespace, repositoryName: r.repository_name }));
    const grouped = new Map<
      string,
      Array<{
        path: string;
        sha256: string;
        byteLength: number;
        executable: boolean;
        bucket: string;
        key: string;
        versionId: string;
        eTag: string;
      }>
    >();
    for (const row of (blobsResult?.results ?? []) as Array<{
      operation_id: string;
      path: string;
      sha256: string;
      byte_length: number;
      executable: number;
      bucket: string;
      object_key: string;
      version_id: string;
      etag: string;
    }>) {
      const list = grouped.get(row.operation_id) ?? [];
      list.push({
        path: row.path,
        sha256: row.sha256,
        byteLength: Number(row.byte_length),
        executable: Number(row.executable) === 1,
        bucket: row.bucket,
        key: row.object_key,
        versionId: row.version_id,
        eTag: row.etag,
      });
      grouped.set(row.operation_id, list);
    }
    const dbRow = (dbTargetResult?.results?.[0] ?? undefined) as
      | {
          physical_environment_id: string;
          provider_project_id: string;
          database_id: string;
          region_id: string;
        }
      | undefined;
    results.push({
      draftId: draft.draft_id,
      organizationId: draft.organization_id,
      projectId: draft.project_id,
      state: draft.state,
      repositories,
      blobOperations: [...grouped.entries()].map(([operationId, blobs]) => ({
        operationId,
        blobs,
      })),
      database: targetRefFromRow(dbRow),
      // Keep the R2 archive object intact while state='archived' (30-day claim window); delete once claimed or expired.
      archive:
        draft.state !== "archived" && draft.archive_bucket && draft.archive_key
          ? { bucket: draft.archive_bucket, key: draft.archive_key }
          : null,
    });
  }
  return results;
}

/** Records confirmed erasure of a retired or archived guest draft's due external resources. */
export async function markGuestDraftCleaned(context: CatalogContext, raw: unknown): Promise<void> {
  const input = draftIdInput.parse(raw);
  const now = nowOf(input);
  const db = (await context.router.routeShard(0)).db;
  await db
    .prepare(
      "UPDATE guest_drafts SET cleaned_at=?2,updated_at=?2 WHERE draft_id=?1 AND state IN ('archived','claimed','expired') AND cleaned_at IS NULL",
    )
    .bind(input.draftId, now)
    .run();
}
