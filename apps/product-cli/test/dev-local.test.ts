import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { parseProductCliCommand } from "../src/command.js";
import {
  buildLocalEdgeWorkerEnv,
  createLocalEdgeEgressFetch,
  DevLocalError,
  startLocalEdgeServer,
} from "../src/dev-edge.js";
import { runDevCronTrigger } from "../src/dev-cron.js";
import { runDevWebhookReplay, signStandardWebhook } from "../src/dev-webhook.js";
import { verifyMailWebhook } from "../../../packages/customer-runtime/src/mail-webhook.js";

const PROJECT_ID = "01J0000000000000000000PRJ1";
const ENV_ID = "01J0000000000000000000ENV1";
const TOKEN = "ohmyhost_api_test_token_1234567890";

async function withTempProject(yaml: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omh-dev-local-"));
  try {
    await writeFile(join(dir, "ohmyhost.yaml"), yaml, "utf8");
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const VALID_YAML = [
  "version: 1",
  "project: local-edge-fixture",
  "build:",
  "  install: pnpm install --frozen-lockfile",
  "  command: pnpm run build",
  "  output: dist",
  "runtime:",
  "  mode: edge",
  "  egress:",
  "    allow:",
  "      - https://api.stripe.com",
  "functions:",
  "  crons:",
  '    - "*/15 * * * *"',
  '    - "0 4 * * *"',
  "",
].join("\n");

describe("W58 local dev edge, cron trigger, and webhook replay", () => {
  it("parses dev --edge, dev cron trigger, and dev webhook replay CLI commands", () => {
    expect(
      parseProductCliCommand(["dev", "--edge", "--port", "9090", "--environment", "dev"]),
    ).toMatchObject({
      kind: "dev-edge",
      port: 9090,
      environment: "dev",
    });
    expect(
      parseProductCliCommand([
        "dev",
        "cron",
        "trigger",
        "--cron",
        "*/15 * * * *",
        "--url",
        "http://127.0.0.1:8787",
      ]),
    ).toMatchObject({
      kind: "dev-cron-trigger",
      cron: "*/15 * * * *",
      all: false,
    });
    expect(parseProductCliCommand(["dev", "cron", "trigger", "--all"])).toMatchObject({
      kind: "dev-cron-trigger",
      all: true,
    });
    expect(
      parseProductCliCommand([
        "dev",
        "webhook",
        "replay",
        "--kind",
        "mail",
        "--url",
        "http://127.0.0.1:3000/api/mail",
        "--secret-env",
        "MAIL_WH",
      ]),
    ).toMatchObject({
      kind: "dev-webhook-replay",
      webhookKind: "mail",
      url: "http://127.0.0.1:3000/api/mail",
      secretEnv: "MAIL_WH",
    });
  });

  it("enforces runtime.egress.allow, blocks Neon/unlisted/redirects, and runs local Worker fetch + /__scheduled", async () => {
    const upstream = vi.fn(async (req: Request) => {
      if (req.url.endsWith("/runtime/resolve")) {
        return Response.json({
          project_id: PROJECT_ID,
          environment_id: ENV_ID,
          environment_name: "dev",
        });
      }
      if (req.url.endsWith("/runtime/database/query")) {
        return Response.json({ rows: [{ ok: 1 }] });
      }
      if (req.url.endsWith("/runtime/database/transaction")) {
        return Response.json([{ rows: [{ tx: 1 }] }]);
      }
      if (req.url.endsWith("/runtime/native-auth/session")) {
        return Response.json({ user: { id: "u1" } });
      }
      if (req.url === "https://api.stripe.com/v1/charges") {
        return Response.json({ ok: true });
      }
      if (req.url === "https://api.stripe.com/redirect") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/x" } });
      }
      return new Response("unexpected", { status: 500 });
    });

    const guarded = createLocalEdgeEgressFetch({
      allowedOrigins: ["https://api.stripe.com"],
      bridgeOrigin: "https://app.ohmyho.st",
      upstreamFetch: upstream as unknown as typeof globalThis.fetch,
    });
    expect((await guarded("https://api.stripe.com/v1/charges")).status).toBe(200);
    const blocked = await guarded("https://unlisted.example.com/v1");
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toContain(
      "is not listed in runtime.egress.allow in ohmyhost.yaml",
    );
    const neonBlocked = await guarded("https://ep-123.neon.tech/");
    expect(neonBlocked.status).toBe(403);
    const redirectBlocked = await guarded("https://api.stripe.com/redirect");
    expect(redirectBlocked.status).toBe(502);
    expect(await redirectBlocked.text()).toContain("ohmyho.st follows no redirect");

    await withTempProject(VALID_YAML, async (dir) => {
      const scheduledCalls: string[] = [];
      const controller = new AbortController();
      const server = await startLocalEdgeServer({
        directory: dir,
        port: 0,
        processEnv: { OHMYHOST_API_TOKEN: TOKEN, OHMYHOST_PROJECT_ID: PROJECT_ID },
        fetch: upstream as unknown as typeof globalThis.fetch,
        signal: controller.signal,
        workerModule: {
          async fetch(req, env, ctx) {
            ctx.passThroughOnException();
            ctx.waitUntil(Promise.reject(new Error("bg")));
            const url = new URL(req.url);
            if (url.pathname === "/blocked") {
              return globalThis.fetch("https://not-allowed.example.com/secret");
            }
            const db = env["OHMYHOST_DATABASE"] as {
              query(i: unknown): Promise<unknown>;
              transaction(i: unknown): Promise<unknown>;
            };
            const auth = env["OHMYHOST_AUTH"] as {
              validateSession(i: { cookie: string }): Promise<unknown>;
            };
            const q = await db.query({ text: "SELECT 1" });
            const tx = await db.transaction([{ text: "SELECT 1" }]);
            const session = await auth.validateSession({ cookie: "__Host-ohmyhost-session=x" });
            return Response.json({
              projectId: env["OHMYHOST_PROJECT_ID"],
              environmentId: env["OHMYHOST_ENVIRONMENT_ID"],
              aiBase: env["OHMYHOST_AI_BASE_URL"],
              hasDb: typeof db?.query === "function",
              hasAuth: typeof auth?.validateSession === "function",
              leakedToken: "OHMYHOST_API_TOKEN" in env,
              q,
              tx,
              session,
            });
          },
          async scheduled(ctrl, _env, ctx) {
            ctrl.noRetry();
            ctx.passThroughOnException();
            ctx.waitUntil(Promise.resolve());
            scheduledCalls.push(ctrl.cron);
          },
        },
      });
      try {
        const okRes = await fetch(`${server.url}/health`);
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
          projectId: PROJECT_ID,
          environmentId: ENV_ID,
          aiBase: `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/ai/any/v1`,
          hasDb: true,
          hasAuth: true,
          leakedToken: false,
          q: { rows: [{ ok: 1 }] },
          tx: [{ rows: [{ tx: 1 }] }],
          session: { user: { id: "u1" } },
        });

        const deniedRes = await fetch(`${server.url}/blocked`);
        expect(deniedRes.status).toBe(403);
        expect(await deniedRes.text()).toContain("runtime.egress.allow");

        // Trigger declared cron against the running local edge server.
        const cronRuns = await runDevCronTrigger({
          directory: dir,
          cron: "*/15 * * * *",
          url: server.url,
        });
        expect(cronRuns).toHaveLength(1);
        expect(cronRuns[0]?.status).toBe("succeeded");
        expect(scheduledCalls).toEqual(["*/15 * * * *"]);

        // Direct --entry cron execution loads worker.js and runs under AsyncLocalStorage egress guard.
        await writeFile(
          join(dir, "worker.js"),
          `export default {
            async scheduled(ctrl, _env, ctx) {
              ctrl.noRetry();
              ctx.passThroughOnException();
              ctx.waitUntil(Promise.resolve());
              const res = await globalThis.fetch("https://unlisted.example.com/nope");
              if (res.status !== 403) throw new Error("expected egress block");
            },
          };\n`,
          "utf8",
        );
        const directRuns = await runDevCronTrigger({
          directory: dir,
          all: true,
          processEnv: { OHMYHOST_API_TOKEN: TOKEN, OHMYHOST_PROJECT_ID: PROJECT_ID },
          fetch: upstream as unknown as typeof globalThis.fetch,
        });
        expect(directRuns).toHaveLength(2);
        expect(directRuns.every((r) => r.status === "succeeded")).toBe(true);

        // Reject undeclared cron expression.
        await expect(
          runDevCronTrigger({
            directory: dir,
            cron: "*/5 * * * *",
            url: server.url,
          }),
        ).rejects.toMatchObject({ code: "cron_not_declared" });
      } finally {
        controller.abort();
        await server.close();
      }
    });
  });

  it("signs and replays mail and database webhooks to loopback only without leaking secrets", async () => {
    const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
    let capturedHeaders: Headers | null = null;
    let capturedBody = "";
    const fakeFetch = vi.fn(async (req: Request) => {
      capturedHeaders = req.headers;
      capturedBody = await req.text();
      return new Response("ok", { status: 202 });
    });

    const result = await runDevWebhookReplay({
      directory: ".",
      kind: "mail",
      url: "http://127.0.0.1:3000/api/webhooks/mail",
      secretEnv: "TEST_WH_SECRET",
      processEnv: { TEST_WH_SECRET: secret },
      fetch: fakeFetch as unknown as typeof globalThis.fetch,
    });
    expect(result.status).toBe(202);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(capturedHeaders).not.toBeNull();
    if (capturedHeaders === null) throw new Error("Expected webhook headers");
    // Exact parity check against production `@amerged/ohmyhost-runtime` verifyMailWebhook!
    const verifiedId = await verifyMailWebhook({
      body: capturedBody,
      headers: capturedHeaders,
      secret,
    });
    expect(verifiedId).toBe(result.webhook_id);

    // Non-loopback target is strictly refused.
    await expect(
      runDevWebhookReplay({
        directory: ".",
        kind: "database",
        url: "https://external.example.com/hook",
        secretValue: secret,
        fetch: fakeFetch as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toBeInstanceOf(DevLocalError);

    expect(
      signStandardWebhook({ id: "msg_1", timestamp: "1700000000", body: "{}", secret }),
    ).toMatch(/^v1,[A-Za-z0-9+/]{43}=$/u);

    await expect(
      buildLocalEdgeWorkerEnv({
        env: { OHMYHOST_API_TOKEN: "short", OHMYHOST_PROJECT_ID: PROJECT_ID },
      }),
    ).rejects.toMatchObject({ code: "dev_env_invalid" });
  });
});
