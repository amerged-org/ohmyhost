import { PREVIEW_FAILURE_CODES, previewFailureSay } from "@ohmyhost/contracts/previews";

// The page says exactly what the assistant tells the user for the same typed failure.
const failureMessages = JSON.stringify(
  Object.fromEntries(PREVIEW_FAILURE_CODES.map((code) => [code, previewFailureSay(code)])),
);
const nativeAuthUnavailableMessage =
  "Native Auth is unavailable for this project. Ask the project owner to check Native Auth access.";
const paidPlanRequiredMessage =
  "Native Auth requires a Paid workspace. Ask the project owner to check the workspace plan.";
export type PublicPreviewPhase =
  | "starting"
  | "sleeping"
  | "unavailable"
  | "admission"
  | "native_auth_launch_unavailable"
  | "paid_plan_required";

export interface GuestStatusBanner {
  readonly expiresAt: string;
  readonly claimUrl: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

export function guestBannerFor(
  guest: { readonly expiresAt: string; readonly claimToken: string } | null | undefined,
  hostSuffix: string,
): GuestStatusBanner | null {
  if (!guest) return null;
  const portalOrigin =
    hostSuffix === "preview.omh.st" ? "https://app.ohmyho.st" : "https://dev.app.ohmyho.st";
  return {
    expiresAt: guest.expiresAt,
    claimUrl: `${portalOrigin}/claim/${encodeURIComponent(guest.claimToken)}`,
  };
}

export function guestBannerScript(guest: GuestStatusBanner): string {
  return `<script>(()=>{const exp=${safeScriptJson(guest.expiresAt)},claim=${safeScriptJson(guest.claimUrl)};const host=document.createElement('div');host.setAttribute('data-ohmyhost-guest','1');const root=host.attachShadow({mode:'closed'});const hours=Math.max(1,Math.ceil((Date.parse(exp)-Date.now())/3600000));const label=Number.isFinite(hours)?'Temporary preview · Expires in '+hours+'h':'Temporary preview';const style=document.createElement('style');style.textContent=':host{all:initial;position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;font-family:system-ui,-apple-system,sans-serif}.bar{display:flex;align-items:center;gap:10px;padding:6px 10px 6px 14px;border-radius:999px;background:rgba(17,17,17,.92);color:#f5f5f4;font-size:13px;line-height:1.2;box-shadow:0 6px 24px rgba(0,0,0,.22);backdrop-filter:blur(8px);white-space:nowrap}.dot{width:7px;height:7px;border-radius:50%;background:#22c55e;flex:none}a{display:inline-flex;align-items:center;padding:5px 12px;border-radius:999px;background:#fff;color:#111;font-weight:600;text-decoration:none}a:hover{background:#e7e5e4}button{all:unset;cursor:pointer;color:#a8a29e;padding:2px 4px;font-size:15px;line-height:1}button:hover{color:#fff}';const bar=document.createElement('div');bar.className='bar';const dot=document.createElement('span');dot.className='dot';const text=document.createElement('span');text.textContent=label;const link=document.createElement('a');link.setAttribute('href',claim);link.setAttribute('target','_top');link.setAttribute('rel','noopener');link.textContent='Save project';const close=document.createElement('button');close.setAttribute('type','button');close.setAttribute('aria-label','Dismiss');close.textContent='×';close.addEventListener('click',()=>host.remove());bar.append(dot,text,link,close);root.append(style,bar);document.body.appendChild(host)})()</script>`;
}

/** The page polls only status. Only an explicit wake action can wake a sleeping preview. */
export function statusPage(phase: PublicPreviewPhase, guest?: GuestStatusBanner | null): Response {
  const message =
    phase === "starting"
      ? "Starting your preview…"
      : phase === "sleeping"
        ? "This preview is sleeping."
        : phase === "admission"
          ? "Preview could not start. Check available credits and project access."
          : phase === "native_auth_launch_unavailable"
            ? nativeAuthUnavailableMessage
            : phase === "paid_plan_required"
              ? paidPlanRequiredMessage
              : "This preview is unavailable.";
  const guestAction = guest
    ? `<p style="margin-top:1.5rem;font-size:.9rem;color:#5c564e">Temporary preview · <a href="${escapeHtml(guest.claimUrl)}" style="color:#111;font-weight:600">Save project to ohmyho.st</a></p>`
    : "";
  // An accepted wake can still report sleeping or cold before its starting state is persisted.
  const body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#faf9f6;color:#28241f}main{max-width:30rem;padding:2rem}button{border:0;border-radius:.4rem;background:#222;color:white;padding:.7rem 1rem;font:inherit;cursor:pointer}p{line-height:1.5}</style><main><h1>Preview</h1><p id="status">${message}</p><button id="wake"${phase === "sleeping" || phase === "native_auth_launch_unavailable" || phase === "paid_plan_required" ? "" : " hidden"}>Wake preview</button>${guestAction}</main><script>(()=>{const status=document.getElementById('status'),button=document.getElementById('wake');let active=${phase === "starting" ? "true" : "false"},checks=0,sawStarting=false;async function check(){if(!active)return;try{const r=await fetch('/__ohmyhost/preview/status',{cache:'no-store'});if(!r.ok)throw 0;const s=await r.json();if(s.state==='ready'){location.reload();return}if(s.failure){active=false;const messages={admission:'Preview could not start. Check available credits and project access.',source:'The saved source is unavailable or could not be applied.',containment:'This preview cannot start because its required isolation is unavailable.',backup:'The preview backup requires recovery before it can start.',native_auth_launch_unavailable:${JSON.stringify(nativeAuthUnavailableMessage)},paid_plan_required:${JSON.stringify(paidPlanRequiredMessage)},native_preparing:'Sign-in is being prepared. Try again shortly.',startup:'The preview could not start. Try again.'};status.textContent=${failureMessages}[s.failureCode]||messages[s.failure]||messages.startup;button.hidden=false;return}if(s.state==='starting')sawStarting=true;else if(sawStarting||!['sleeping','cold'].includes(s.state)){active=false;status.textContent=s.state==='sleeping'?'This preview is sleeping.':'This preview is unavailable.';button.hidden=s.state!=='sleeping';return}}catch{active=false;status.textContent='This preview is unavailable.';return}if(++checks<240)setTimeout(check,500);else{active=false;status.textContent='This preview is taking longer than expected.'}}button.addEventListener('click',async()=>{button.disabled=true;try{const r=await fetch('/__ohmyhost/preview/wake',{method:'POST'});if(!r.ok)throw 0;button.hidden=true;status.textContent='Starting your preview…';active=true;checks=0;sawStarting=false;check()}catch{status.textContent='This preview is unavailable.'}finally{button.disabled=false}});check()})();</script></html>`;
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

/** Unknown and expired links look the same on purpose: the page cannot say which one it is. */
export function invalidLinkPage(): Response {
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#faf9f6;color:#28241f}main{max-width:30rem;padding:2rem}p{line-height:1.5}</style><main><h1>Preview</h1><p>This preview link is not valid or has expired. Ask your assistant to open a new preview.</p></main></html>',
    {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff",
        "x-ohmyhost-preview-status": "invalid_link",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}
