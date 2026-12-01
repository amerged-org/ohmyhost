import { isIP } from "node:net";

export interface PreviewIngressEnvironment {
  readonly PREVIEW_HOST_SUFFIX?: string;
  /** A private service binding; only the runtime resolves capability authority. */
  readonly PREVIEW_RUNTIME?: { fetch(request: Request): Promise<Response> };
}

const MALFORMED_LINK_MESSAGE =
  "This preview link is incomplete or damaged. Ask your assistant to give you the preview link again.";

/** A mangled or miscopied link: a short body, and the preview worker's page for a person's browser. */
function malformedLinkResponse(request: Request): Response {
  const navigation =
    request.headers.get("sec-fetch-mode") === "navigate" ||
    (request.headers.get("accept") ?? "")
      .toLowerCase()
      .split(",")
      .some((range) => {
        const [type, ...parameters] = range.split(";").map((part) => part.trim());
        const quality = parameters.find((part) => part.startsWith("q="));
        return type === "text/html" && (quality === undefined || Number(quality.slice(2)) > 0);
      });
  if (!navigation)
    return new Response(MALFORMED_LINK_MESSAGE, {
      status: 404,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-ohmyhost-preview-status": "malformed_link",
      },
    });
  // Mirrors invalidLinkPage() of apps/preview-runtime; the dispatch Worker does not import the runtime.
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#faf9f6;color:#28241f}main{max-width:30rem;padding:2rem}p{line-height:1.5}</style><main><h1>Preview</h1><p>${MALFORMED_LINK_MESSAGE}</p></main></html>`,
    {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff",
        "x-ohmyhost-preview-status": "malformed_link",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

/** Return null for other hosts; reserved preview hosts never fall through to project routing. */
export async function routePreviewRequest(
  request: Request,
  environment: PreviewIngressEnvironment,
): Promise<Response | null> {
  const suffix = environment.PREVIEW_HOST_SUFFIX;
  if (suffix !== "preview.dev.omh.st" && suffix !== "preview.omh.st") return null;
  const url = new URL(request.url);
  if (url.hostname !== suffix && !url.hostname.endsWith(`.${suffix}`)) return null;
  const label = url.hostname.slice(0, -(suffix.length + 1));
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    !/^[a-z2-7]{51}[aq]$/u.test(label)
  )
    return malformedLinkResponse(request);
  if (
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    request.headers.get("origin") !== url.origin
  )
    return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
  if (environment.PREVIEW_RUNTIME === undefined)
    return new Response("Service unavailable", {
      status: 503,
      headers: { "cache-control": "no-store" },
    });
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith("x-ohmyhost-") ||
      name.startsWith("cf-") ||
      name.startsWith("x-forwarded-") ||
      name === "forwarded" ||
      name === "host"
    )
      headers.delete(name);
  }
  // Only the gateway may add this header; the private runtime consumes it before the guest.
  const clientAddress = request.headers.get("cf-connecting-ip");
  if (clientAddress !== null && isIP(clientAddress) !== 0)
    headers.set("x-ohmyhost-preview-client-address", clientAddress);
  try {
    return await environment.PREVIEW_RUNTIME.fetch(new Request(request, { headers }));
  } catch {
    return new Response("Service unavailable", {
      status: 503,
      headers: { "cache-control": "no-store" },
    });
  }
}
