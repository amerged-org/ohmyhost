import { createHash } from "node:crypto";
import {
  createClient,
  getAccountProfile,
  getCurrentIdentity,
  openProjectPreview,
} from "@ohmyhost/sdk-ts";
import { parseUlid } from "@ohmyhost/platform";
import type { GuestDatabaseSnapshot } from "@ohmyhost/contracts/previews";
import type { GuestArchiveFile, GuestPreviewPort } from "./guest-preview.js";
import {
  CLEAR_PORTAL_SESSION,
  closeBrowserSession,
  exchangeWorkosToken,
  openBrowserSession,
  type BrowserSession,
  type WorkosTokenExchange,
} from "./browser-session.js";
import { STRICT_TRANSPORT_SECURITY } from "./portal-page.js";
import { renderStandalonePage } from "./standalone-page.js";
import { readBoundedText } from "./workos-session-status.js";

const CLAIM_PATH = /^\/claim\/([A-Za-z0-9_-]{32,128})$/u;
const MAX_CLAIM_FORM_BYTES = 4096;

export interface GuestClaimDependencies {
  readonly origin: string;
  readonly sessionPassword: string;
  readonly guestPreview: GuestPreviewPort;
  readonly workos: WorkosTokenExchange;
  readonly now: () => Date;
  readonly resumeAfterLogin?: (url: URL) => Promise<Response | null>;
  readonly apiFetch: (request: Request) => Promise<Response>;
  readonly executeManagedSource?: (scope: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly principalId: string;
    readonly operationId: string;
  }) => Promise<"staging" | "committed" | "failed">;
  readonly notifyPreviewSource?: (scope: {
    readonly organizationId: string;
    readonly projectId: string;
  }) => Promise<void>;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function statusOf(error: unknown): number | null {
  if (error && typeof error === "object") {
    if ("status" in error && typeof error.status === "number") return error.status;
    if ("code" in error && error.code === "unauthenticated") return 401;
  }
  return null;
}

function withHeaders(response: Response, extra: Headers): Response {
  const headers = new Headers(response.headers);
  headers.set("strict-transport-security", STRICT_TRANSPORT_SECURITY);
  for (const cookie of extra.getSetCookie()) headers.append("set-cookie", cookie);
  return new Response(response.body, { status: response.status, headers });
}

export async function handleGuestClaimRequest(
  request: Request,
  d: GuestClaimDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = CLAIM_PATH.exec(url.pathname);
  if (!match) return null;
  const claimToken = match[1] as string;
  const development = d.origin !== "https://app.ohmyho.st";
  const responseHeaders = new Headers();
  const page = (options: { title: string; message: string; status: number; body?: string }) =>
    withHeaders(
      renderStandalonePage({
        ...options,
        head: request.method === "HEAD",
        development,
        referrerPolicy: "same-origin",
        helpLink: true,
      }),
      responseHeaders,
    );

  if (url.origin !== d.origin || url.search !== "") {
    return page({
      status: 404,
      title: "Preview link unavailable",
      message: "This temporary preview link is invalid or has expired.",
    });
  }
  if (!["GET", "HEAD", "POST"].includes(request.method)) {
    return page({
      status: 405,
      title: "Method not allowed",
      message: "Open this link in your browser to save the project.",
    });
  }

  const draft = await d.guestPreview.readDraftForClaim(claimToken);
  if (!draft || draft.state === "expired") {
    return page({
      status: 404,
      title: "Temporary preview expired",
      message:
        "This temporary preview has expired or no longer exists. Ask your assistant to create a new preview.",
    });
  }

  const nowMs = d.now().getTime();
  let session = await openBrowserSession(
    request.headers.get("cookie"),
    d.sessionPassword,
    d.origin,
    nowMs,
  );
  if (!session) {
    if (request.method === "POST") {
      return page({
        status: 401,
        title: "Sign in required",
        message: "Sign in to save this project to your workspace.",
      });
    }
    const resumed = d.resumeAfterLogin ? await d.resumeAfterLogin(url) : null;
    if (resumed) return withHeaders(resumed, responseHeaders);
    return withHeaders(
      new Response(null, {
        status: 303,
        headers: {
          location: "/login",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      }),
      responseHeaders,
    );
  }

  const visitor = request.headers.get("cf-connecting-ip");
  const sdkFor = (accessToken: string) =>
    createClient({
      baseUrl: d.origin,
      auth: accessToken,
      throwOnError: true,
      fetch: (input, init) => {
        const apiRequest = new Request(input, init);
        if (visitor !== null) apiRequest.headers.set("cf-connecting-ip", visitor);
        return d.apiFetch(apiRequest);
      },
    });
  const callApi = async (
    accessToken: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
    });
    if (body !== undefined) headers.set("content-type", "application/json");
    if (idempotencyKey !== undefined) headers.set("idempotency-key", idempotencyKey);
    if (visitor !== null) headers.set("cf-connecting-ip", visitor);
    const response = await d.apiFetch(
      new Request(`${d.origin}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    let parsed: Record<string, unknown> = {};
    try {
      const value = (await response.json()) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      /* Non-JSON error bodies leave parsed empty. */
    }
    return { status: response.status, body: parsed };
  };

  let profile: Awaited<ReturnType<typeof getAccountProfile>>;
  try {
    profile = await getAccountProfile({ client: sdkFor(session.accessToken) });
  } catch (error) {
    if (statusOf(error) !== 401) {
      return page({
        status: 503,
        title: "Account temporarily unavailable",
        message: "Please try again in a moment.",
      });
    }
    let refreshed: BrowserSession;
    try {
      refreshed = await exchangeWorkosToken(
        d.workos,
        { grant_type: "refresh_token", refresh_token: session.refreshToken },
        session,
      );
    } catch (refreshError) {
      if (statusOf(refreshError) === 401) {
        responseHeaders.append("set-cookie", CLEAR_PORTAL_SESSION);
      }
      if (request.method === "POST") {
        return page({
          status: 401,
          title: "Sign in required",
          message: "Please sign in again.",
        });
      }
      const resumed = d.resumeAfterLogin ? await d.resumeAfterLogin(url) : null;
      return resumed
        ? withHeaders(resumed, responseHeaders)
        : page({ status: 401, title: "Sign in required", message: "Please sign in again." });
    }
    session = refreshed;
    // WorkOS rotates refresh tokens on use; emit the renewed session cookie before further calls.
    responseHeaders.append("set-cookie", await closeBrowserSession(session, d.sessionPassword));
    try {
      profile = await getAccountProfile({ client: sdkFor(session.accessToken) });
    } catch {
      return page({
        status: 503,
        title: "Account temporarily unavailable",
        message: "Please try again in a moment.",
      });
    }
  }

  if (draft.state === "claimed") {
    const own = draft.claimedByUserId === `user:${profile.user_id}`;
    return page({
      status: own ? 200 : 409,
      title: own ? "Project already saved" : "Preview already saved",
      message: own
        ? `"${draft.name}" is already saved in your ohmyho.st workspace.`
        : "This temporary preview has already been claimed.",
      body: `<div class="mcp-actions"><a class="portal-button" href="/">Open your workspace</a></div>`,
    });
  }

  if (profile.organizations.length === 0) {
    return page({
      status: 409,
      title: "Finish workspace setup first",
      message: "Create your first workspace in the portal, then reopen this claim link.",
      body: `<div class="mcp-actions"><a class="portal-button" href="/">Set up workspace</a></div>`,
    });
  }

  const selectedOrg =
    profile.organizations.find((org) => org.id === session?.organizationId) ??
    profile.organizations[0];
  if (!selectedOrg) {
    return page({
      status: 409,
      title: "Finish workspace setup first",
      message: "Create your first workspace in the portal, then reopen this claim link.",
      body: `<div class="mcp-actions"><a class="portal-button" href="/">Set up workspace</a></div>`,
    });
  }

  if (request.method === "GET" || request.method === "HEAD") {
    const isArchived = draft.state === "archived";
    const expectedCommitSha = isArchived
      ? ""
      : ((await d.guestPreview.readDraftHead?.(draft)) ?? "");
    const workspaceControl =
      profile.organizations.length === 1
        ? `<input type="hidden" name="organization_id" value="${escapeHtml(selectedOrg.id)}">`
        : `<div class="portal-field"><label for="claim-org">Workspace</label><select id="claim-org" name="organization_id">${profile.organizations
            .map(
              (org) =>
                `<option value="${escapeHtml(org.id)}"${org.id === selectedOrg.id ? " selected" : ""}>${escapeHtml(org.name)}</option>`,
            )
            .join("")}</select></div>`;
    const commitInput = expectedCommitSha
      ? `<input type="hidden" name="commit_sha" value="${escapeHtml(expectedCommitSha)}">`
      : "";
    const dbCopy =
      draft.databaseStatus === "active" || draft.databaseStatus === "archived"
        ? " and database"
        : "";
    return page({
      status: 200,
      title: isArchived ? `Restore & save "${draft.name}"` : `Save "${draft.name}"`,
      message: isArchived
        ? `This 24-hour preview has been archived. Restore its code${dbCopy} into ${selectedOrg.name} to keep and publish it anytime.`
        : `Move this temporary preview into ${selectedOrg.name} to keep its code${dbCopy}, live preview, and publish it anytime.`,
      body: `<form method="POST" action="${escapeHtml(url.pathname)}"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">${commitInput}${workspaceControl}<div class="mcp-actions"><button type="submit" class="portal-button">${isArchived ? "Restore & save project to ohmyho.st" : "Save project to ohmyho.st"}</button><a class="portal-button secondary" href="/">Cancel</a></div></form>`,
    });
  }

  // POST: validate same-origin, content type, bounded form body, and CSRF before mutating.
  if (request.headers.get("origin") !== d.origin) {
    return page({
      status: 403,
      title: "Request rejected",
      message: "Submit the form from the ohmyho.st claim page.",
    });
  }
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/x-www-form-urlencoded") {
    return page({
      status: 415,
      title: "Unsupported submission",
      message: "Submit the form directly from the ohmyho.st claim page.",
    });
  }
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(
      await readBoundedText(new Response(request.body), MAX_CLAIM_FORM_BYTES),
    );
  } catch {
    return page({
      status: 400,
      title: "Invalid submission",
      message: "Reload the page and try saving again.",
    });
  }
  if (form.get("csrf") !== session.csrf) {
    return page({
      status: 403,
      title: "Session check failed",
      message: "Reload the page and try saving again.",
    });
  }
  const requestedOrgId = form.get("organization_id") ?? selectedOrg.id;
  const targetOrg = profile.organizations.find((org) => org.id === requestedOrgId);
  if (!targetOrg) {
    return page({
      status: 403,
      title: "Workspace unavailable",
      message: "Choose a workspace that belongs to your account.",
    });
  }

  let activeSession: BrowserSession = session;
  if (activeSession.organizationId !== targetOrg.id) {
    try {
      activeSession = await exchangeWorkosToken(
        d.workos,
        {
          grant_type: "refresh_token",
          refresh_token: activeSession.refreshToken,
          organization_id: targetOrg.workos_id,
        },
        activeSession,
      );
      activeSession.organizationId = targetOrg.id;
      responseHeaders.append(
        "set-cookie",
        await closeBrowserSession(activeSession, d.sessionPassword),
      );
      await getCurrentIdentity({}, { client: sdkFor(activeSession.accessToken) });
    } catch {
      return page({
        status: 503,
        title: "Workspace switch unavailable",
        message: "Could not select that workspace right now. Please try again.",
      });
    }
  }

  const sleep =
    d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const principalId = `user:${profile.user_id}`;

  // 0. Atomically reserve the claim lease before creating a customer project so concurrent claimers cannot race.
  if (typeof d.guestPreview.reserveClaim === "function") {
    try {
      const reserved = await d.guestPreview.reserveClaim({
        draftId: draft.draftId,
        claimToken,
        claimedOrganizationId: targetOrg.id,
        claimedByUserId: principalId,
      });
      if (reserved.state === "claimed") {
        return page({
          status: 200,
          title: "Project already saved",
          message: `"${draft.name}" is already saved in your ohmyho.st workspace.`,
          body: `<div class="mcp-actions"><a class="portal-button" href="/">Open your workspace</a></div>`,
        });
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("guest_draft_expired")) {
        return page({
          status: 404,
          title: "Temporary preview expired",
          message:
            "This temporary preview has expired or no longer exists. Ask your assistant to create a new preview.",
        });
      }
      if (
        error instanceof Error &&
        (error.message.includes("guest_draft_already_claimed") ||
          error.message.includes("guest_draft_claim_in_progress"))
      ) {
        return page({
          status: 409,
          title: "Preview already saved",
          message: "This temporary preview is currently being saved or has already been claimed.",
          body: `<div class="mcp-actions"><a class="portal-button" href="/">Open your workspace</a></div>`,
        });
      }
      throw error;
    }
  }

  // 1. Read the temporary draft's files and optional Postgres snapshot (from live draft or 30-day R2 archive).
  let files: readonly GuestArchiveFile[];
  let databaseSnapshot: GuestDatabaseSnapshot | null = null;
  if (draft.state === "archived") {
    const archived = await d.guestPreview.readDraftArchive?.(draft);
    if (!archived) {
      return page({
        status: 404,
        title: "Temporary preview archive unavailable",
        message:
          "This archived preview could not be found or has expired. Ask your assistant to create a new preview.",
      });
    }
    files = archived.files;
    databaseSnapshot = archived.database;
  } else {
    // Verify the live draft has not been altered between confirmation GET and locked POST (prevents bait-and-switch).
    const expectedCommitSha = form.get("commit_sha")?.trim() ?? "";
    if (expectedCommitSha !== "" && typeof d.guestPreview.readDraftHead === "function") {
      const currentHead = await d.guestPreview.readDraftHead(draft);
      if (currentHead !== null && currentHead !== expectedCommitSha) {
        return page({
          status: 409,
          title: "Preview changed before saving",
          message:
            "This temporary preview was updated while you were reviewing it. Reload this page to review and save the latest version.",
          body: `<div class="mcp-actions"><a class="portal-button" href="${escapeHtml(url.pathname)}">Reload</a></div>`,
        });
      }
    }
    files = await d.guestPreview.readDraftFiles(draft);
    if (draft.databaseStatus === "active") {
      databaseSnapshot = (await d.guestPreview.exportDraftDatabase?.(draft)) ?? null;
    }
  }

  // 2. Create a real project in the customer's workspace via canonical REST.
  const created = await callApi(
    activeSession.accessToken,
    "POST",
    "/v1/projects",
    {
      organization_id: targetOrg.id,
      name: draft.name,
      region: "us",
      include_development_environment: false,
    },
    `guest-claim:${draft.draftId}`,
  );
  const projectId =
    typeof created.body["project_id"] === "string" ? created.body["project_id"] : null;
  const provisionOpId = typeof created.body["id"] === "string" ? created.body["id"] : null;
  if (created.status < 200 || created.status >= 300 || !projectId || !provisionOpId) {
    return page({
      status: 503,
      title: "Could not save project",
      message:
        "Project creation did not complete. Your temporary preview is still intact — please retry.",
    });
  }

  // Wait briefly for the initial provisioning operation to finish so managed source init can proceed.
  let provisioned = created.body["state"] === "succeeded";
  for (let attempt = 0; attempt < 20 && !provisioned; attempt++) {
    await sleep(300);
    const op = await callApi(activeSession.accessToken, "GET", `/v1/operations/${provisionOpId}`);
    const state = op.body["state"];
    if (state === "succeeded") {
      provisioned = true;
      break;
    }
    if (state === "failed" || state === "cancelled") break;
  }
  if (!provisioned) {
    return page({
      status: 503,
      title: "Could not save project",
      message:
        "Project setup did not finish in time. Your temporary preview is still intact — please retry.",
    });
  }

  const executeManagedSource =
    d.executeManagedSource ??
    (d.guestPreview.executeManagedSource
      ? d.guestPreview.executeManagedSource.bind(d.guestPreview)
      : undefined);
  const notifyPreviewSource =
    d.notifyPreviewSource ??
    (d.guestPreview.notifyPreviewSource
      ? d.guestPreview.notifyPreviewSource.bind(d.guestPreview)
      : undefined);
  if (files.length > 0) {
    const importError = () =>
      page({
        status: 503,
        title: "Could not import preview files",
        message:
          "The temporary preview files could not be copied yet. Your temporary preview is still intact — please retry.",
      });
    const existingSource = await callApi(
      activeSession.accessToken,
      "GET",
      `/v1/projects/${projectId}/source`,
    );
    const alreadyInitialized =
      existingSource.status >= 200 &&
      existingSource.status < 300 &&
      typeof existingSource.body["source_generation"] === "number" &&
      existingSource.body["source_generation"] > 0;
    if (!alreadyInitialized) {
      const initResp = await callApi(
        activeSession.accessToken,
        "POST",
        `/v1/projects/${projectId}/source:initialize`,
        { template: "empty", expected_source_generation: 0 },
        `guest-claim-init:${draft.draftId}`,
      );
      const initOpId =
        typeof initResp.body["id"] === "string"
          ? initResp.body["id"]
          : typeof initResp.body["operation_id"] === "string"
            ? initResp.body["operation_id"]
            : null;
      if (initResp.status < 200 || initResp.status >= 300 || !initOpId) {
        return importError();
      }
      if (executeManagedSource) {
        const initOutcome = await executeManagedSource({
          organizationId: parseUlid(targetOrg.id),
          projectId: parseUlid(projectId),
          principalId,
          operationId: initOpId,
        });
        if (initOutcome !== "committed") return importError();
      }
    }
    // Chunk files under the 2 MiB single-request managed source upload limit so multi-turn drafts up to 8 MiB import cleanly.
    const MAX_CHUNK_RAW_BYTES = 1_500_000;
    const chunks: Array<Array<{ path: string; content_base64: string; executable: boolean }>> = [];
    let currentChunk: Array<{ path: string; content_base64: string; executable: boolean }> = [];
    let currentBytes = 0;
    for (const file of files) {
      const approxBytes = Math.ceil((file.content_base64.length * 3) / 4);
      if (currentChunk.length > 0 && currentBytes + approxBytes > MAX_CHUNK_RAW_BYTES) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentBytes = 0;
      }
      currentChunk.push(file);
      currentBytes += approxBytes;
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    for (const [chunkIndex, chunk] of chunks.entries()) {
      const sourceResp = await callApi(
        activeSession.accessToken,
        "GET",
        `/v1/projects/${projectId}/source`,
      );
      if (
        sourceResp.status < 200 ||
        sourceResp.status >= 300 ||
        typeof sourceResp.body["source_generation"] !== "number"
      ) {
        return importError();
      }
      const generation = sourceResp.body["source_generation"];
      const commitSha =
        typeof sourceResp.body["current_commit_sha"] === "string"
          ? sourceResp.body["current_commit_sha"]
          : null;
      const chunkDigest = createHash("sha256")
        .update(JSON.stringify(chunk), "utf8")
        .digest("hex")
        .slice(0, 16);
      const changeResp = await callApi(
        activeSession.accessToken,
        "POST",
        `/v1/projects/${projectId}/source/changes`,
        {
          expected_source_generation: generation,
          expected_commit_sha: commitSha,
          message:
            chunks.length === 1
              ? "Import temporary preview"
              : `Import temporary preview (${chunkIndex + 1}/${chunks.length})`,
          changes: chunk,
        },
        `guest-claim-files:${draft.draftId}:${chunkIndex}:${generation}:${chunkDigest}`,
      );
      const changeOpId =
        typeof changeResp.body["id"] === "string"
          ? changeResp.body["id"]
          : typeof changeResp.body["operation_id"] === "string"
            ? changeResp.body["operation_id"]
            : null;
      if (changeResp.status < 200 || changeResp.status >= 300 || !changeOpId) {
        return importError();
      }
      if (executeManagedSource) {
        const changeOutcome = await executeManagedSource({
          organizationId: parseUlid(targetOrg.id),
          projectId: parseUlid(projectId),
          principalId,
          operationId: changeOpId,
        });
        if (changeOutcome !== "committed") return importError();
      }
    }
    if (executeManagedSource) {
      await notifyPreviewSource?.({ organizationId: targetOrg.id, projectId });
    }
  }

  // 2b. If the temporary draft used an unclaimed Postgres database, provision & migrate the customer's
  // new database from the imported commit and restore any captured table rows + sequences.
  const needsDatabaseRestore =
    databaseSnapshot !== null ||
    draft.databaseStatus === "active" ||
    draft.databaseStatus === "archived";
  if (needsDatabaseRestore) {
    const finalSource = await callApi(
      activeSession.accessToken,
      "GET",
      `/v1/projects/${projectId}/source`,
    );
    const importedHead =
      finalSource.status >= 200 &&
      finalSource.status < 300 &&
      typeof finalSource.body["current_commit_sha"] === "string"
        ? finalSource.body["current_commit_sha"]
        : null;
    if (importedHead) {
      const migResp = await callApi(
        activeSession.accessToken,
        "POST",
        `/v1/projects/${projectId}/database/migrations`,
        { environment: "prod", commit_sha: importedHead, confirm: true },
        `guest-claim-migrate:${draft.draftId}:${importedHead}`,
      );
      const migOpId =
        typeof migResp.body["id"] === "string"
          ? migResp.body["id"]
          : typeof migResp.body["operation_id"] === "string"
            ? migResp.body["operation_id"]
            : null;
      let migrated = false;
      if (migResp.status >= 200 && migResp.status < 300 && migOpId) {
        if (typeof d.guestPreview.executeDatabaseMigration === "function") {
          const outcome = await d.guestPreview.executeDatabaseMigration({
            organizationId: targetOrg.id,
            projectId,
            operationId: migOpId,
          });
          migrated = outcome === "succeeded" || outcome === "done";
        } else {
          migrated = migResp.body["state"] === "succeeded";
          for (let attempt = 0; attempt < 20 && !migrated; attempt++) {
            await sleep(300);
            const op = await callApi(activeSession.accessToken, "GET", `/v1/operations/${migOpId}`);
            if (op.body["state"] === "succeeded") {
              migrated = true;
              break;
            }
            if (op.body["state"] === "failed" || op.body["state"] === "cancelled") break;
          }
        }
      }
      if (!migrated) {
        return page({
          status: 503,
          title: "Could not restore database",
          message:
            "Your database could not be initialized yet. Your temporary preview is still intact — please retry.",
        });
      }
      if (
        databaseSnapshot &&
        (databaseSnapshot.tables.length > 0 || databaseSnapshot.sequences.length > 0) &&
        typeof d.guestPreview.importDraftDatabase === "function"
      ) {
        await d.guestPreview.importDraftDatabase({
          organizationId: targetOrg.id,
          projectId,
          snapshot: databaseSnapshot,
        });
      }
    }
  }

  let savedPreviewUrl: string | null = null;
  try {
    const opened = await openProjectPreview(
      { project_id: projectId, environment: "prod" },
      { client: sdkFor(activeSession.accessToken) },
    );
    if (opened && typeof opened === "object" && "url" in opened && typeof opened.url === "string") {
      savedPreviewUrl = opened.url;
    }
  } catch {
    /* Opening the new preview is best-effort; the project is already saved in the workspace. */
  }

  try {
    await d.guestPreview.completeClaim({
      draftId: draft.draftId,
      claimToken,
      claimedOrganizationId: targetOrg.id,
      claimedProjectId: projectId,
      claimedByUserId: principalId,
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("guest_draft_expired")) {
      return page({
        status: 404,
        title: "Temporary preview expired",
        message:
          "This temporary preview expired before saving completed. Ask your assistant to create a new preview.",
      });
    }
    if (error instanceof Error && error.message.includes("guest_draft_already_claimed")) {
      return page({
        status: 409,
        title: "Preview already saved",
        message: "This temporary preview has already been claimed.",
        body: `<div class="mcp-actions"><a class="portal-button" href="/">Open your workspace</a></div>`,
      });
    }
    throw error;
  }

  if (typeof d.guestPreview.cleanupRetiredDrafts === "function") {
    const cleanup = d.guestPreview.cleanupRetiredDrafts(10);
    if (d.waitUntil) d.waitUntil(cleanup);
    else await cleanup;
  }

  const actions = [
    ...(savedPreviewUrl
      ? [`<a class="portal-button" href="${escapeHtml(savedPreviewUrl)}">Open live preview</a>`]
      : []),
    `<a class="portal-button${savedPreviewUrl ? " secondary" : ""}" href="/">Open in workspace</a>`,
  ].join("");
  return page({
    status: 200,
    title: `"${draft.name}" is saved`,
    message: `Your project now lives in ${targetOrg.name}. You can keep editing it in ChatGPT or Claude, or publish it from your workspace.`,
    body: `<div class="mcp-actions">${actions}</div>`,
  });
}
