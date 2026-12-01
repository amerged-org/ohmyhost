import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseUlid, type Clock, type UlidFactory } from "@ohmyhost/platform";
import {
  GUEST_DATABASE_LIMIT_ERROR_CODE,
  GUEST_DATABASE_LIMIT_SQLSTATE,
  GUEST_DATABASE_MAX_BYTES,
  GUEST_DATABASE_MAX_TABLES,
  GUEST_POOL_ORGANIZATION_ID,
  type GuestDatabaseSnapshot,
  type GuestDraftRecord,
  type ProductApiPreviewRuntime,
} from "@ohmyhost/contracts/previews";
import { normalizeMcpSourceChanges } from "@ohmyhost/contracts/mcp-source-codec";
import {
  createD1DatabaseMigrationPort,
  runDatabaseMigrationJob,
  type DatabaseMigrationPlacement,
  type DatabaseMigrationRuntime,
  type DatabaseMigrationSource,
} from "./database-migrations.js";
import type { ManagedSourcePrivateBinding } from "./managed-source-composition.js";
import type { ManagedSourceSurface } from "./managed-source-surface.js";
import type { PreviewExecutionBinding, PreviewSurface } from "./preview-surface.js";
import { notifyPreviewSources } from "./preview-surface.js";
import type { ProductSurfaceDataPort } from "./product-surface-data-port.js";
import { rateLimitClientKey } from "./rate-limit-client-key.js";
import type { OperationView } from "./contracts.js";

/** Matches apps/control-store/src/catalog/previews/guest.ts without creating a cross-app import. */
export { GUEST_POOL_ORGANIZATION_ID };
export const GUEST_POOL_PRINCIPAL_ID = "user:user_ohmyhost_guest_pool";
export const GUEST_ARCHIVE_RETENTION_DAYS = 30;
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;

export interface GuestPreviewCallerContext {
  readonly clientIp: string | null;
  readonly openaiSubject: string | null;
}

export interface GuestPreviewFileChange {
  readonly path: string;
  readonly content_text?: string;
  readonly content_base64?: string | null;
  readonly executable?: boolean;
}

export interface GuestPreviewDraftInput {
  readonly name?: string;
  readonly draft_id?: string;
  readonly edit_token?: string;
  readonly message?: string;
  readonly files: readonly GuestPreviewFileChange[];
}

export interface GuestPreviewDraftResult {
  readonly draft_id: string;
  readonly edit_token?: string;
  readonly preview_url: string;
  readonly claim_url: string;
  readonly commit_sha: string | null;
  readonly status: string;
  readonly ready_to_show: boolean;
  readonly database_status?: "none" | "ready" | "provisioning" | "failed" | "limit_exceeded";
  readonly database_error?: {
    readonly code: string;
    readonly message: string;
    readonly claim_url: string;
  };
  readonly failure?: unknown;
  readonly retry_after_seconds?: number | null;
  readonly expires_at: string;
  readonly archive_retention_days: number;
  readonly next_action: string;
}

export interface GuestArchiveFile {
  readonly path: string;
  readonly content_base64: string;
  readonly executable: boolean;
}

export interface GuestArchivePayload {
  readonly version: 1;
  readonly draftId: string;
  readonly name: string;
  readonly commitSha: string | null;
  readonly files: readonly GuestArchiveFile[];
  readonly database: GuestDatabaseSnapshot | null;
}

export interface GuestDatabaseBinding {
  exportGuestDatabase?(input: {
    readonly organizationId: string;
    readonly projectId: string;
  }): Promise<GuestDatabaseSnapshot | null>;
  importGuestDatabase?(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly snapshot: GuestDatabaseSnapshot;
  }): Promise<{ readonly restoredTables: number; readonly restoredRows: number }>;
  deleteGuestDatabase?(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly physicalEnvironmentId: string;
    readonly providerProjectId: string;
    readonly databaseId: string;
    readonly region: "us" | "eu";
  }): Promise<{ readonly deleted: boolean }>;
}

export interface GuestDatabaseMigrationDeps {
  readonly runtime: DatabaseMigrationRuntime;
  readonly placement: DatabaseMigrationPlacement;
  readonly persistence: Pick<ProductSurfaceDataPort, "readPlanningSource" | "readProductProject">;
  readonly sourceReader: DatabaseMigrationSource;
  readonly readOperation: (
    organizationId: ReturnType<typeof parseUlid>,
    operationId: ReturnType<typeof parseUlid>,
  ) => Promise<OperationView | null>;
  readonly clock: Clock;
  readonly ids: UlidFactory;
}

export class GuestPreviewError extends Error {
  constructor(
    public readonly code:
      | "invalid_request"
      | "rate_limited"
      | "forbidden"
      | "not_found"
      | "service_unavailable",
    message: string,
  ) {
    super(message);
  }
}

export interface GuestPreviewPort {
  saveDraft(
    input: GuestPreviewDraftInput,
    caller: GuestPreviewCallerContext,
  ): Promise<GuestPreviewDraftResult>;
  readDraftForClaim(claimToken: string): Promise<GuestDraftRecord | null>;
  readDraftHead?(draft: GuestDraftRecord): Promise<string | null>;
  readDraftFiles(draft: GuestDraftRecord): Promise<readonly GuestArchiveFile[]>;
  readDraftArchive?(draft: GuestDraftRecord): Promise<GuestArchivePayload | null>;
  exportDraftDatabase?(draft: GuestDraftRecord): Promise<GuestDatabaseSnapshot | null>;
  executeDatabaseMigration?(scope: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly operationId: string;
  }): Promise<"busy" | "done" | "succeeded" | "failed">;
  importDraftDatabase?(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly snapshot: GuestDatabaseSnapshot;
  }): Promise<void>;
  reserveClaim?(input: {
    readonly draftId: string;
    readonly claimToken: string;
    readonly claimedOrganizationId: string;
    readonly claimedByUserId: string;
  }): Promise<GuestDraftRecord>;
  completeClaim(input: {
    readonly draftId: string;
    readonly claimToken: string;
    readonly claimedOrganizationId: string;
    readonly claimedProjectId: string;
    readonly claimedByUserId: string;
  }): Promise<GuestDraftRecord>;
  executeManagedSource?(scope: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly principalId: string;
    readonly operationId: string;
  }): Promise<"staging" | "committed" | "failed">;
  notifyPreviewSource?(scope: {
    readonly organizationId: string;
    readonly projectId: string;
  }): Promise<void>;
  expireDrafts(limit?: number): Promise<{ readonly expired: number }>;
  cleanupRetiredDrafts?(limit?: number): Promise<{ readonly cleaned: number }>;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomBase64Url(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes)))
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

const VALID_OPENAI_SUBJECT = /^[A-Za-z0-9._:-]{16,256}$/u;

function subjectHashOf(caller: GuestPreviewCallerContext): string | null {
  const subject = caller.openaiSubject?.trim() ?? "";
  if (!VALID_OPENAI_SUBJECT.test(subject)) return null;
  return sha256Hex(`openai-subject:${subject}`);
}

/** Compresses a guest draft snapshot (source files + optional Postgres rows) for 30-day R2 archival. */
export function encodeGuestArchive(payload: GuestArchivePayload): {
  readonly bytesBase64: string;
  readonly sha256: string;
  readonly byteLength: number;
} {
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  if (gz.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("guest_archive_too_large");
  }
  return {
    bytesBase64: gz.toString("base64"),
    sha256: sha256Hex(gz),
    byteLength: gz.byteLength,
  };
}

/** Decompresses and validates a 30-day R2 guest archive payload. */
export function decodeGuestArchive(bytesBase64: string): GuestArchivePayload {
  const raw = gunzipSync(Buffer.from(bytesBase64, "base64"));
  const parsed = JSON.parse(raw.toString("utf8")) as unknown;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Reflect.get(parsed, "version") !== 1 ||
    !Array.isArray(Reflect.get(parsed, "files"))
  ) {
    throw new TypeError("Invalid guest archive payload");
  }
  return parsed as GuestArchivePayload;
}

async function readManagedDraftFiles(
  managedSources: ManagedSourceSurface,
  scope: {
    readonly organizationId: ReturnType<typeof parseUlid>;
    readonly projectId: ReturnType<typeof parseUlid>;
    readonly principalId: string;
    readonly requestId: string;
  },
): Promise<readonly GuestArchiveFile[]> {
  if (typeof managedSources.readAllFiles === "function") {
    return managedSources.readAllFiles(scope);
  }
  const listing = await managedSources.files(scope, {});
  const listBody = listing?.body as
    | { commit_sha?: string; files?: readonly { path: string; executable: boolean }[] }
    | undefined;
  if (!listBody?.commit_sha || !Array.isArray(listBody.files)) return [];
  const collected: GuestArchiveFile[] = [];
  for (const entry of listBody.files) {
    const read = await managedSources.files(scope, {
      commit_sha: listBody.commit_sha,
      path: entry.path,
    });
    const file = (read?.body as { file?: GuestArchiveFile } | undefined)?.file;
    if (file) {
      collected.push({
        path: file.path,
        content_base64: file.content_base64,
        executable: file.executable,
      });
    }
  }
  return collected;
}

/**
 * Snapshots 24h-elapsed active guest drafts (source files + optional unclaimed PGCF database rows)
 * into the 30-day R2 claim archive, then transitions each draft to `archived` so live compute and
 * live Postgres are immediately reclaimed by cleanup.
 */
export async function archiveExpiredGuestDrafts(input: {
  readonly core: Pick<
    ProductApiPreviewRuntime,
    "listGuestDraftsDueForArchive" | "archiveGuestDraft" | "expireGuestDrafts"
  >;
  readonly managedSources: ManagedSourceSurface;
  readonly sourceBinding: Pick<ManagedSourcePrivateBinding, "managedBlob">;
  readonly guestDatabase?: GuestDatabaseBinding;
  readonly ids: UlidFactory;
  readonly limit?: number;
}): Promise<{ readonly archived: number }> {
  if (
    typeof input.core.listGuestDraftsDueForArchive !== "function" ||
    typeof input.core.archiveGuestDraft !== "function"
  ) {
    return { archived: 0 };
  }
  const due = await input.core.listGuestDraftsDueForArchive({ limit: input.limit ?? 10 });
  let archived = 0;
  for (const draft of due) {
    try {
      const scope = {
        organizationId: parseUlid(draft.organizationId),
        projectId: parseUlid(draft.projectId),
        principalId: GUEST_POOL_PRINCIPAL_ID,
        requestId: input.ids.next(),
      };
      const source = await input.managedSources.getSource(scope);
      const commitSha =
        source?.body &&
        typeof source.body === "object" &&
        "current_commit_sha" in source.body &&
        typeof (source.body as { current_commit_sha?: unknown }).current_commit_sha === "string"
          ? (source.body as { current_commit_sha: string }).current_commit_sha
          : null;
      const files = commitSha ? await readManagedDraftFiles(input.managedSources, scope) : [];
      let database: GuestDatabaseSnapshot | null = null;
      if (
        (draft.database !== null || draft.databaseStatus === "active") &&
        typeof input.guestDatabase?.exportGuestDatabase === "function"
      ) {
        database = await input.guestDatabase.exportGuestDatabase({
          organizationId: draft.organizationId,
          projectId: draft.projectId,
        });
      }
      const encoded = encodeGuestArchive({
        version: 1,
        draftId: draft.draftId,
        name: draft.name,
        commitSha,
        files,
        database,
      });
      const receipt = (await input.sourceBinding.managedBlob("putGuestArchive", {
        draftId: draft.draftId,
        sha256: encoded.sha256,
        bytesBase64: encoded.bytesBase64,
      })) as { bucket?: string; key?: string; sha256?: string; byteLength?: number } | null;
      if (
        !receipt ||
        typeof receipt.bucket !== "string" ||
        typeof receipt.key !== "string" ||
        receipt.sha256 !== encoded.sha256 ||
        receipt.byteLength !== encoded.byteLength
      ) {
        throw new Error("guest_archive_put_invalid");
      }
      await input.core.archiveGuestDraft({
        draftId: draft.draftId,
        archiveBucket: receipt.bucket,
        archiveKey: receipt.key,
        archiveSha256: encoded.sha256,
        archiveBytes: encoded.byteLength,
      });
      archived += 1;
    } catch {
      /* Leave active so the next scheduled tick retries archiving cleanly. */
    }
  }
  return { archived };
}

/**
 * Deletes due external resources for archived, claimed, or expired guest drafts:
 * - Managed Git repositories & R2 staging blobs (archived / claimed / expired)
 * - Unclaimed/retired guest PGCF databases (archived / claimed / expired)
 * - 30-day R2 archive object ONLY once the draft is claimed or expired (never while archived!)
 */
export async function cleanupRetiredGuestDrafts(input: {
  readonly core: Pick<
    ProductApiPreviewRuntime,
    "listPendingGuestDraftCleanups" | "retireGuestDraftDatabase" | "markGuestDraftCleaned"
  >;
  readonly sourceBinding: Pick<ManagedSourcePrivateBinding, "managedGit" | "managedBlob">;
  readonly guestDatabase?: GuestDatabaseBinding;
  readonly limit?: number;
}): Promise<{ readonly cleaned: number }> {
  if (
    typeof input.core.listPendingGuestDraftCleanups !== "function" ||
    typeof input.core.markGuestDraftCleaned !== "function"
  ) {
    return { cleaned: 0 };
  }
  const pending = await input.core.listPendingGuestDraftCleanups({ limit: input.limit ?? 25 });
  let cleaned = 0;
  for (const draft of pending) {
    try {
      for (const op of draft.blobOperations) {
        if (op.blobs.length === 0) continue;
        const result = await input.sourceBinding.managedBlob("deleteOperation", {
          organizationId: draft.organizationId,
          projectId: draft.projectId,
          operationId: op.operationId,
          region: "us",
          blobs: op.blobs,
        });
        if (result !== null) throw new Error("managed_blob_cleanup_invalid");
      }
      for (const repository of draft.repositories) {
        const result = await input.sourceBinding.managedGit("deleteRepository", {
          organizationId: draft.organizationId,
          projectId: draft.projectId,
          operationId: draft.draftId,
          repository,
        });
        if (result !== null) throw new Error("managed_repo_cleanup_invalid");
      }
      if (draft.database !== null) {
        if (
          typeof input.guestDatabase?.deleteGuestDatabase !== "function" ||
          typeof input.core.retireGuestDraftDatabase !== "function"
        ) {
          continue;
        }
        const deleted = await input.guestDatabase.deleteGuestDatabase({
          organizationId: draft.organizationId,
          projectId: draft.projectId,
          ...draft.database,
        });
        if (!deleted.deleted) continue;
        await input.core.retireGuestDraftDatabase({
          draftId: draft.draftId,
          organizationId: draft.organizationId,
          projectId: draft.projectId,
          physicalEnvironmentId: draft.database.physicalEnvironmentId,
          providerProjectId: draft.database.providerProjectId,
          databaseId: draft.database.databaseId,
        });
      }
      if (draft.archive !== null) {
        await input.sourceBinding.managedBlob("deleteGuestArchive", {
          draftId: draft.draftId,
        });
      }
      await input.core.markGuestDraftCleaned({ draftId: draft.draftId });
      cleaned += 1;
    } catch {
      /* Leave cleaned_at NULL so the next scheduled tick retries cleanup safely. */
    }
  }
  return { cleaned };
}

export function createGuestPreviewPort(input: {
  readonly origin: string;
  readonly core: ProductApiPreviewRuntime;
  readonly previews: PreviewSurface;
  readonly previewExecution?: PreviewExecutionBinding;
  readonly managedSources: ManagedSourceSurface;
  readonly sourceBinding?: Pick<ManagedSourcePrivateBinding, "managedGit" | "managedBlob">;
  readonly guestDatabase?: GuestDatabaseBinding;
  readonly databaseMigrations?: GuestDatabaseMigrationDeps;
  readonly createLimiter?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  readonly networkLimiter?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  readonly ids: UlidFactory;
}): GuestPreviewPort {
  const {
    origin,
    core,
    previews,
    previewExecution,
    managedSources,
    sourceBinding,
    guestDatabase,
    databaseMigrations,
    createLimiter,
    networkLimiter,
    ids,
  } = input;
  const requireCoreMethod = <T>(method: T | undefined): T => {
    if (typeof method !== "function") {
      throw new GuestPreviewError("service_unavailable", "Guest previews are unavailable.");
    }
    return method;
  };
  const guestScope = (projectId: string) => ({
    organizationId: parseUlid(GUEST_POOL_ORGANIZATION_ID),
    projectId: parseUlid(projectId),
    principalId: GUEST_POOL_PRINCIPAL_ID,
    requestId: ids.next(),
  });
  const requestDigest = (value: unknown): Uint8Array =>
    createHash("sha256").update(JSON.stringify(value), "utf8").digest();
  const retryManagedSourceBusy = async <T>(action: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await action();
      } catch (error) {
        if (
          attempt >= 4 ||
          !(error instanceof Error) ||
          error.message !== "managed_source_unavailable"
        ) {
          throw error;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  };
  const executeManagedSourceOperation = (
    targetScope: {
      readonly organizationId: ReturnType<typeof parseUlid>;
      readonly projectId: ReturnType<typeof parseUlid>;
      readonly principalId: string;
      readonly requestId: string;
    },
    operationId: string,
  ): Promise<"staging" | "committed" | "failed"> =>
    retryManagedSourceBusy(() => managedSources.execute(targetScope, operationId));
  const extractOperationId = (body: unknown): string => {
    const id =
      body && typeof body === "object"
        ? "id" in body && typeof (body as { id?: unknown }).id === "string"
          ? (body as { id: string }).id
          : "operation_id" in body &&
              typeof (body as { operation_id?: unknown }).operation_id === "string"
            ? (body as { operation_id: string }).operation_id
            : undefined
        : undefined;
    if (typeof id !== "string") {
      throw new GuestPreviewError(
        "service_unavailable",
        "Guest source save did not return an operation.",
      );
    }
    return id;
  };

  return {
    async saveDraft(request, caller): Promise<GuestPreviewDraftResult> {
      const createGuestDraft = requireCoreMethod(core.createGuestDraft);
      const resolveGuestDraftByEdit = requireCoreMethod(core.resolveGuestDraftByEdit);

      // Validate file payload BEFORE creating a draft or spending rate-limit / pool capacity.
      normalizeMcpSourceChanges({
        expected_source_generation: 0,
        expected_commit_sha: null,
        message: request.message?.trim() || "Create preview draft",
        changes: request.files.map((file) => ({
          path: file.path,
          ...(file.content_text !== undefined ? { content_text: file.content_text } : {}),
          ...(file.content_base64 !== undefined ? { content_base64: file.content_base64 } : {}),
          executable: file.executable ?? false,
        })),
      });

      let draft: GuestDraftRecord | null = null;
      let issuedEditToken: string | undefined;

      if (request.draft_id !== undefined || request.edit_token !== undefined) {
        if (request.edit_token === undefined) {
          throw new GuestPreviewError(
            "forbidden",
            "Pass edit_token together with draft_id to update an existing temporary preview.",
          );
        }
        draft = await resolveGuestDraftByEdit({
          ...(request.draft_id ? { draftId: request.draft_id } : {}),
          editTokenHash: sha256Hex(request.edit_token),
        });
        if (!draft) {
          throw new GuestPreviewError(
            "not_found",
            "This temporary preview draft was not found, has expired, is currently being claimed, or the edit_token does not match.",
          );
        }
      }

      const isCreate = draft === null;
      let activeDraft: GuestDraftRecord;
      if (draft === null) {
        const subjectHash = subjectHashOf(caller);
        // Key by individual openai/subject when present (so concurrent ChatGPT users behind one
        // shared egress IP never block each other); fall back to the high-throughput network limiter
        // for direct/Claude callers so viral launch traffic behind NAT is never throttled.
        const activeLimiter =
          subjectHash !== null ? createLimiter : (networkLimiter ?? createLimiter);
        if (activeLimiter !== undefined) {
          const bucketKey =
            subjectHash !== null
              ? `guest-draft:create:sub:${subjectHash}`
              : `guest-draft:create:net:${rateLimitClientKey(caller.clientIp ?? undefined)}`;
          const allowed = await activeLimiter.limit({ key: bucketKey });
          if (!allowed.success) {
            throw new GuestPreviewError(
              "rate_limited",
              "Too many temporary previews created right now. Try again in a minute, or sign in to create unlimited projects.",
            );
          }
        }
        issuedEditToken = randomBase64Url(32);
        const claimToken = randomBase64Url(32);
        const name = (request.name?.trim() || "Preview app").slice(0, 128);
        try {
          activeDraft = await createGuestDraft({
            draftId: ids.next(),
            name,
            editTokenHash: sha256Hex(issuedEditToken),
            claimTokenHash: sha256Hex(claimToken),
            claimTokenPublic: claimToken,
            subjectHash,
          });
        } catch (error) {
          if (error instanceof Error && error.message.includes("guest_draft_limit_reached")) {
            throw new GuestPreviewError(
              "rate_limited",
              "Active temporary preview limit reached. Update an existing draft with draft_id and edit_token, or sign in to keep more projects.",
            );
          }
          throw new GuestPreviewError(
            "service_unavailable",
            "Could not create temporary preview draft.",
          );
        }
      } else {
        activeDraft = draft;
      }

      const scope = guestScope(activeDraft.projectId);
      const hasPackageJson = request.files.some(
        (file) => file.path === "package.json" && file.content_base64 !== null,
      );

      if (isCreate) {
        const initBody = {
          template: hasPackageJson ? ("empty" as const) : ("vite-react" as const),
          expected_source_generation: 0,
        };
        const initResult = await retryManagedSourceBusy(() =>
          managedSources.initialize(
            {
              ...scope,
              idempotencyKey: `guest-init:${activeDraft.draftId}`,
              canonicalRequestDigest: requestDigest(["guest-init", activeDraft.draftId, initBody]),
            },
            initBody,
          ),
        );
        const initOpId = extractOperationId(initResult.body);
        const initOutcome = await executeManagedSourceOperation(scope, initOpId);
        if (initOutcome !== "committed") {
          throw new GuestPreviewError(
            "service_unavailable",
            "Could not initialize preview source.",
          );
        }
      }

      const sourceResult = await managedSources.getSource(scope);
      const sourceBody = sourceResult?.body as {
        source_generation?: unknown;
        current_commit_sha?: unknown;
      } | null;
      if (
        !sourceBody ||
        typeof sourceBody.source_generation !== "number" ||
        (sourceBody.current_commit_sha !== null &&
          typeof sourceBody.current_commit_sha !== "string")
      ) {
        throw new GuestPreviewError("service_unavailable", "Guest preview source is unavailable.");
      }

      const normalized = normalizeMcpSourceChanges({
        expected_source_generation: sourceBody.source_generation,
        expected_commit_sha: (sourceBody.current_commit_sha as string | null) ?? null,
        message:
          request.message?.trim() || (isCreate ? "Create preview draft" : "Update preview draft"),
        changes: request.files.map((file) => ({
          path: file.path,
          ...(file.content_text !== undefined ? { content_text: file.content_text } : {}),
          ...(file.content_base64 !== undefined ? { content_base64: file.content_base64 } : {}),
          executable: file.executable ?? false,
        })),
      });

      const changeIdempotencyKey = `guest-change:${ids.next()}`;
      const changeResult = await retryManagedSourceBusy(() =>
        managedSources.changes(
          {
            ...scope,
            idempotencyKey: changeIdempotencyKey,
            canonicalRequestDigest: requestDigest([
              "guest-change",
              changeIdempotencyKey,
              normalized,
            ]),
          },
          normalized,
        ),
      );
      const changeOpId = extractOperationId(changeResult.body);
      const changeOutcome = await executeManagedSourceOperation(scope, changeOpId);
      if (changeOutcome !== "committed") {
        throw new GuestPreviewError("service_unavailable", "Could not save preview files.");
      }

      await notifyPreviewSources(core, previewExecution, {
        organizationId: activeDraft.organizationId,
        projectId: activeDraft.projectId,
      });

      const updatedSource = await managedSources.getSource(scope);
      const commitSha =
        updatedSource?.body &&
        typeof updatedSource.body === "object" &&
        "current_commit_sha" in updatedSource.body &&
        typeof (updatedSource.body as { current_commit_sha?: unknown }).current_commit_sha ===
          "string"
          ? (updatedSource.body as { current_commit_sha: string }).current_commit_sha
          : null;

      // If the guest draft declares a Postgres database + SQL migrations in ohmyhost.yaml, provision
      // an unclaimed guest PGCF database and apply migrations immediately so the live preview persists data.
      let databaseStatus: "none" | "ready" | "provisioning" | "failed" | "limit_exceeded" = "none";
      if (commitSha !== null && databaseMigrations !== undefined) {
        try {
          const port = createD1DatabaseMigrationPort(databaseMigrations);
          const idempotencyKey = `guest-migrate:${activeDraft.draftId}:${commitSha}`;
          const migrateOp = await port.migrate({
            ...scope,
            environment: "prod",
            commitSha,
            idempotencyKey,
            canonicalRequestDigest: requestDigest([
              "guest-migrate",
              activeDraft.draftId,
              commitSha,
            ]),
          });
          const opId = extractOperationId(migrateOp.body);
          const jobResult = await runDatabaseMigrationJob(databaseMigrations, {
            organizationId: activeDraft.organizationId,
            projectId: activeDraft.projectId,
            operationId: opId,
          });
          if (jobResult === "succeeded" || jobResult === "done") {
            databaseStatus = "ready";
            await core.markGuestDraftDatabaseActive?.({ draftId: activeDraft.draftId });
          } else if (jobResult === "busy") {
            databaseStatus = "provisioning";
          } else {
            let diagSqlstate: string | undefined;
            try {
              const opView = await databaseMigrations.readOperation(
                scope.organizationId,
                parseUlid(opId),
              );
              const diag = opView?.failureDiagnostic;
              if (diag && "sqlstate" in diag && typeof diag.sqlstate === "string") {
                diagSqlstate = diag.sqlstate;
              }
            } catch {
              /* Ignore read error and treat as generic migration failure. */
            }
            databaseStatus =
              diagSqlstate === GUEST_DATABASE_LIMIT_SQLSTATE ? "limit_exceeded" : "failed";
          }
        } catch (error) {
          const reason =
            typeof error === "object" && error !== null
              ? "reason" in error
                ? String((error as { reason?: unknown }).reason)
                : "code" in error
                  ? String((error as { code?: unknown }).code)
                  : ""
              : "";
          if (reason !== "database_migrate_no_files") {
            databaseStatus = "failed";
          }
        }
      }

      const preview = await previews.open({
        organizationId: activeDraft.organizationId,
        projectId: activeDraft.projectId,
        environment: "prod",
        principalId: GUEST_POOL_PRINCIPAL_ID,
      });
      if (!preview) {
        throw new GuestPreviewError("service_unavailable", "Could not open temporary preview.");
      }

      const claimToken = activeDraft.claimTokenPublic;
      if (!claimToken) {
        throw new GuestPreviewError("not_found", "This temporary preview is no longer claimable.");
      }
      const claimUrl = `${origin}/claim/${encodeURIComponent(claimToken)}`;
      const databaseError =
        databaseStatus === "limit_exceeded"
          ? {
              code: GUEST_DATABASE_LIMIT_ERROR_CODE,
              message: `Temporary guest preview databases are limited to ${GUEST_DATABASE_MAX_TABLES} tables and ${Math.round(GUEST_DATABASE_MAX_BYTES / (1024 * 1024))} MiB. Claim your preview and sign up at ${claimUrl} to unlock full Postgres databases.`,
              claim_url: claimUrl,
            }
          : undefined;

      return {
        draft_id: activeDraft.draftId,
        ...(issuedEditToken === undefined ? {} : { edit_token: issuedEditToken }),
        preview_url: preview.url,
        claim_url: claimUrl,
        commit_sha: commitSha,
        status: preview.status,
        ready_to_show: preview.ready_to_show,
        database_status: databaseStatus,
        ...(databaseError === undefined ? {} : { database_error: databaseError }),
        ...(preview.failure ? { failure: preview.failure } : {}),
        ...(preview.retry_after_seconds !== null && preview.retry_after_seconds !== undefined
          ? { retry_after_seconds: preview.retry_after_seconds }
          : {}),
        expires_at: new Date(Date.parse(activeDraft.expiresAt)).toISOString(),
        archive_retention_days: GUEST_ARCHIVE_RETENTION_DAYS,
        next_action:
          databaseStatus === "limit_exceeded"
            ? `This guest preview exceeded the temporary Postgres limit (max ${GUEST_DATABASE_MAX_TABLES} tables / ${Math.round(GUEST_DATABASE_MAX_BYTES / (1024 * 1024))} MiB). Ask the user to sign up and claim the project at ${claimUrl} to unlock full Postgres databases, or reduce the guest schema to at most ${GUEST_DATABASE_MAX_TABLES} tables.`
            : "Open preview_url to test the live app (runs live for 24 hours, including an optional temporary Postgres database up to 5 tables / 5 MiB). Pass draft_id and edit_token on follow-up edits to update this same preview in place. Open claim_url (or click Save project in the preview bar) to sign in to ohmyho.st and unlock full Postgres storage permanently — unclaimed drafts are archived to R2 after 24 hours and remain claimable for 30 days.",
      };
    },

    async readDraftForClaim(claimToken) {
      if (!/^[A-Za-z0-9_-]{32,128}$/u.test(claimToken)) return null;
      const readGuestDraftByClaim = requireCoreMethod(core.readGuestDraftByClaim);
      return readGuestDraftByClaim({ claimTokenHash: sha256Hex(claimToken) });
    },

    async readDraftHead(draft) {
      const sourceResult = await managedSources.getSource(guestScope(draft.projectId));
      const commitSha =
        sourceResult?.body &&
        typeof sourceResult.body === "object" &&
        "current_commit_sha" in sourceResult.body &&
        typeof (sourceResult.body as { current_commit_sha?: unknown }).current_commit_sha ===
          "string"
          ? (sourceResult.body as { current_commit_sha: string }).current_commit_sha
          : null;
      return commitSha;
    },

    async readDraftFiles(draft) {
      return readManagedDraftFiles(managedSources, guestScope(draft.projectId));
    },

    async readDraftArchive(draft) {
      if (!sourceBinding || !draft.archiveSha256) return null;
      const found = (await sourceBinding.managedBlob("getGuestArchive", {
        draftId: draft.draftId,
        expectedSha256: draft.archiveSha256,
      })) as { bytesBase64?: string } | null;
      if (!found || typeof found.bytesBase64 !== "string") return null;
      return decodeGuestArchive(found.bytesBase64);
    },

    async exportDraftDatabase(draft) {
      if (draft.databaseStatus !== "active") return null;
      if (typeof guestDatabase?.exportGuestDatabase !== "function") return null;
      return guestDatabase.exportGuestDatabase({
        organizationId: draft.organizationId,
        projectId: draft.projectId,
      });
    },

    async executeDatabaseMigration(scope) {
      if (!databaseMigrations) return "done";
      return runDatabaseMigrationJob(databaseMigrations, scope);
    },

    async importDraftDatabase(importInput) {
      if (typeof guestDatabase?.importGuestDatabase !== "function") return;
      await guestDatabase.importGuestDatabase(importInput);
    },

    async reserveClaim(claimInput) {
      const reserveGuestDraftClaim = requireCoreMethod(core.reserveGuestDraftClaim);
      return reserveGuestDraftClaim({
        draftId: claimInput.draftId,
        claimTokenHash: sha256Hex(claimInput.claimToken),
        claimedOrganizationId: claimInput.claimedOrganizationId,
        claimedByUserId: claimInput.claimedByUserId,
      });
    },

    async completeClaim(claimInput) {
      const completeGuestDraftClaim = requireCoreMethod(core.completeGuestDraftClaim);
      return completeGuestDraftClaim({
        draftId: claimInput.draftId,
        claimTokenHash: sha256Hex(claimInput.claimToken),
        claimedOrganizationId: claimInput.claimedOrganizationId,
        claimedProjectId: claimInput.claimedProjectId,
        claimedByUserId: claimInput.claimedByUserId,
      });
    },

    async executeManagedSource(scope) {
      return executeManagedSourceOperation(
        {
          organizationId: parseUlid(scope.organizationId),
          projectId: parseUlid(scope.projectId),
          principalId: scope.principalId,
          requestId: ids.next(),
        },
        scope.operationId,
      );
    },

    async notifyPreviewSource(scope) {
      await notifyPreviewSources(core, previewExecution, scope);
    },

    async expireDrafts(limit = 50) {
      if (typeof core.expireGuestDrafts !== "function") return { expired: 0 };
      return core.expireGuestDrafts({ limit });
    },

    async cleanupRetiredDrafts(limit = 25) {
      if (!sourceBinding) return { cleaned: 0 };
      return cleanupRetiredGuestDrafts({
        core,
        sourceBinding,
        ...(guestDatabase ? { guestDatabase } : {}),
        limit,
      });
    },
  };
}
