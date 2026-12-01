import { createHash, randomBytes } from "node:crypto";
import { getPath } from "hono/utils/url";
import {
  CLOUDFLARE_DNS_CONFIRMATION_COOKIE,
  CLOUDFLARE_DNS_CONFIRMATION_PATH,
  CLOUDFLARE_DNS_FORWARD_TOKEN,
  CLOUDFLARE_DNS_OAUTH_SCOPES,
} from "@ohmyhost/contracts/platform-origins";
import type { CloudflareDomainManagementPort, ControlApiDependencies } from "./contracts.js";
import { escapeHtml, renderStandalonePage } from "./standalone-page.js";
import { readBoundedText } from "./workos-session-status.js";

const cookiePrefix = "__Host-omh-cf-dns-";
const cookieAttributes = "Path=/; Secure; HttpOnly; SameSite=Lax";

export const CLOUDFLARE_DNS_CALLBACK_PATH = "/v1/cloudflare/oauth/callback";

export function isPrivateCloudflareDnsRequest(request: Request): boolean {
  const path = getPath(request);
  return path === CLOUDFLARE_DNS_CONFIRMATION_PATH || path === CLOUDFLARE_DNS_CALLBACK_PATH;
}

export function cloudflareDnsVerificationCode(handoff: string): string {
  return createHash("sha256")
    .update("ohmyhost.cloudflare-dns-verification/v1:")
    .update(handoff)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
}

export class CloudflareRequesterUnverifiedError extends Error {}

export function cloudflareConfirmationCookieName(authorizationId: string): string {
  return cookiePrefix + authorizationId;
}

export function readCloudflareConfirmationCookie(request: Request, authorizationId: string) {
  const prefix = cloudflareConfirmationCookieName(authorizationId) + "=";
  let confirmation: string | undefined;
  for (const item of (request.headers.get("cookie") ?? "").split(";")) {
    const pair = item.trim();
    if (!pair.startsWith(prefix)) continue;
    const value = pair.slice(prefix.length);
    if (confirmation !== undefined || !CLOUDFLARE_DNS_CONFIRMATION_COOKIE.test(value))
      return undefined;
    confirmation = value;
  }
  return confirmation;
}

export async function confirmCloudflareDns(
  request: Request,
  domains: CloudflareDomainManagementPort,
  requesterIdentity: NonNullable<ControlApiDependencies["cloudflareRequesterIdentity"]>,
): Promise<Response | null> {
  const url = new URL(request.url);
  const post = request.method === "POST";
  // Native ChatGPT can append this marker to links it opens.
  if (
    !post &&
    url.searchParams.getAll("utm_source").length === 1 &&
    url.searchParams.get("utm_source") === "chatgpt.com"
  )
    url.searchParams.delete("utm_source");
  let params = url.searchParams;
  if (post) {
    if (
      url.search ||
      request.headers.get("origin") !== url.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
    )
      return null;
    try {
      params = new URLSearchParams(await readBoundedText(new Response(request.body), 512));
    } catch {
      return null;
    }
  }
  const handoff = params.get("request") ?? "";
  const authorizationId = CLOUDFLARE_DNS_FORWARD_TOKEN.exec(handoff)?.[1];
  if (!authorizationId || params.getAll("request").length !== 1 || params.size !== (post ? 2 : 1))
    return null;
  const digest = createHash("sha256").update(handoff).digest("hex");
  const cookie = readCloudflareConfirmationCookie(request, authorizationId);
  const existing = cookie?.endsWith("." + digest) ? cookie : undefined;
  if (post) {
    if (!existing || params.get("csrf") !== existing.slice(0, 43)) return null;
    const confirmation = `${randomBytes(32).toString("base64url")}.${digest}`;
    const target = await domains.startAuthorization({ request: handoff, confirmation });
    if (target === null) return null;
    return new Response(null, {
      status: 303,
      headers: {
        location: target,
        "set-cookie": `${cloudflareConfirmationCookieName(authorizationId)}=${confirmation}; ${cookieAttributes}; Max-Age=1200`,
      },
    });
  }

  const pending = await domains.readAuthorization({ request: handoff });
  if (pending === null) return null;
  const requester = await requesterIdentity(pending.principalId, pending.workosOrganizationId);
  if (!requester?.workspaceName) return null;
  const confirmation = existing ?? `${randomBytes(32).toString("base64url")}.${digest}`;
  const scopes = CLOUDFLARE_DNS_OAUTH_SCOPES.map((scope) => `<code>${scope}</code>`).join(", ");
  const response = renderStandalonePage({
    title: "Authorize Cloudflare DNS",
    message:
      "Continue only if the requester confirmed the verification code through a channel you trust.",
    status: 200,
    head: request.method === "HEAD",
    development: url.origin === "https://dev.app.ohmyho.st",
    // A same-origin form POST needs an Origin header. Strict-origin sends only the origin, never the handoff URL.
    referrerPolicy: "strict-origin",
    formRedirectOrigin: "https://dash.cloudflare.com",
    body: `<dl><dt>Requested by</dt><dd><bdi>${escapeHtml(requester.email)}</bdi></dd><dt>Verification code</dt><dd><code>${cloudflareDnsVerificationCode(handoff)}</code></dd><dt>Workspace name</dt><dd><bdi>${escapeHtml(requester.workspaceName)}</bdi> <code>${pending.organizationId}</code></dd><dt>Project name</dt><dd><bdi>${escapeHtml(pending.projectName)}</bdi> <code>${pending.projectId}</code></dd><dt>Zone</dt><dd>${escapeHtml(pending.zone)}</dd><dt>Cloudflare scopes</dt><dd>${scopes}</dd></dl><p>Cloudflare grants these scopes for the accounts you select. ohmyho.st checks the zone shown above and limits its DNS changes to the hostnames declared for this project.</p><form method="post" action="${CLOUDFLARE_DNS_CONFIRMATION_PATH}"><input type="hidden" name="request" value="${handoff}"><input type="hidden" name="csrf" value="${confirmation.slice(0, 43)}"><button class="portal-button" type="submit">Continue to Cloudflare</button></form>`,
  });
  if (!existing && request.method !== "HEAD")
    response.headers.set(
      "Set-Cookie",
      `${cloudflareConfirmationCookieName(authorizationId)}=${confirmation}; ${cookieAttributes}; Max-Age=1200`,
    );
  return response;
}
