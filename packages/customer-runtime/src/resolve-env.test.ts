import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrivateDatabaseClient } from "./database.js";
import { createTransactionalMailClient } from "./mail.js";
import { decodePreviewValue, encodePreviewValue } from "./preview-transport.js";
import {
  clearResolvedOhMyHostEnvCache,
  resolveOhMyHostEnv,
  type WebSocketLike,
} from "./resolve-env.js";
import { createPrivateStorageClient } from "./storage.js";

const PROJECT_ID = "01J0000000000000000000PRJ1";
const ENV_ID = "01J0000000000000000000ENV1";
const TOKEN = "ohmyhost_api_test_token_0123456789";

class FakeWebSocket implements WebSocketLike {
  public readyState = 1;
  public readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(...args: never[]) => void>>();

  public constructor(
    public readonly url: string,
    private readonly onMessage: (frame: Record<string, unknown>, ws: FakeWebSocket) => void,
  ) {}

  public addEventListener(type: string, listener: (...args: never[]) => void): void {
    const bucket = this.listeners.get(type) ?? new Set();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }

  public send(data: string): void {
    this.sent.push(data);
    const frame = decodePreviewValue(data) as Record<string, unknown>;
    queueMicrotask(() => this.onMessage(frame, this));
  }

  public emit(type: string, arg?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      (listener as (value?: unknown) => void)(arg);
    }
  }

  public close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

describe("resolveOhMyHostEnv", () => {
  afterEach(() => {
    clearResolvedOhMyHostEnvCache();
  });

  it("returns hosted Worker env untouched with zero network calls", async () => {
    const fetcher = vi.fn();
    const hosted = {
      OHMYHOST_PROJECT_ID: PROJECT_ID,
      OHMYHOST_ENVIRONMENT_ID: ENV_ID,
      OHMYHOST_DATABASE: {
        query: vi.fn(),
        transaction: vi.fn(),
      },
      CUSTOM_SECRET: "from-worker",
    };
    const resolved = await resolveOhMyHostEnv(hosted, { fetch: fetcher });
    expect(resolved).toBe(hosted);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("resolves local cloud runtime bindings with default 'any' AI jurisdiction, DB HTTPS/WS, Storage and Mail", async () => {
    const requests: { url: string; method: string; auth: string | null }[] = [];
    const fetcher = vi.fn(async (request: Request) => {
      requests.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get("authorization"),
      });
      if (request.url.endsWith("/runtime/resolve")) {
        return Response.json({
          project_id: PROJECT_ID,
          environment_id: ENV_ID,
          environment_name: "dev",
        });
      }
      if (request.url.endsWith("/runtime/database/query")) {
        const body = decodePreviewValue(await request.text()) as { text: string };
        expect(body.text).toBe("SELECT 1 AS ok");
        return new Response(
          encodePreviewValue({ command: "SELECT", rows: [{ ok: 1 }], rowCount: 1 }),
          { status: 200 },
        );
      }
      if (request.url.endsWith("/runtime/database/transaction")) {
        return new Response(
          encodePreviewValue([{ command: "SELECT", rows: [{ ok: 1 }], rowCount: 1 }]),
          { status: 200 },
        );
      }
      if (request.url.endsWith("/runtime/database/session")) {
        return Response.json({
          ws_url: `wss://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/database/ws?ticket=t1`,
        });
      }
      if (request.url.endsWith("/runtime/mail/v1/send")) {
        return Response.json(
          { state: "accepted", request_id: "01M86PRYGH1168CQPQ2ZV519Z9", message_id: "msg_1" },
          { status: 202 },
        );
      }
      if (request.url.endsWith("/runtime/storage/v1/downloads")) {
        return Response.json({
          state: "ready",
          capability: {
            operation: "GET",
            objectKey: "docs/a.pdf",
            url: "https://r2.example.test/signed",
            expiresAt: "2026-11-27T13:00:00.000Z",
            expectedContentLength: 4,
            requiredHeaders: {},
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const sockets: FakeWebSocket[] = [];
    const WebSocketCtor = class extends FakeWebSocket {
      public constructor(url: string) {
        super(url, (frame, sock) => {
          const id = frame["id"] as number;
          const op = frame["op"] as string;
          if (op === "query") {
            sock.emit("message", {
              data: encodePreviewValue({
                id,
                ok: true,
                result: { command: "SELECT", rows: [{ rls: true }], rowCount: 1 },
              }),
            });
          } else if (op === "commit") {
            sock.emit("message", {
              data: encodePreviewValue({
                id,
                ok: true,
                result: { type: "ohmyhost.database-rls-commit/v1" },
              }),
            });
          } else if (op === "close") {
            sock.emit("message", { data: encodePreviewValue({ id, ok: true, result: null }) });
          }
        });
        sockets.push(this);
      }
    } as unknown as new (url: string) => WebSocketLike;

    const env = await resolveOhMyHostEnv(undefined, {
      processEnv: {
        OHMYHOST_API_TOKEN: TOKEN,
        OHMYHOST_PROJECT_ID: PROJECT_ID,
      },
      fetch: fetcher,
      webSocket: WebSocketCtor,
    });

    expect(env.OHMYHOST_PROJECT_ID).toBe(PROJECT_ID);
    expect(env.OHMYHOST_ENVIRONMENT_ID).toBe(ENV_ID);
    expect(env.OHMYHOST_AI_BASE_URL).toBe(
      `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/ai/any/v1`,
    );
    expect(env.OHMYHOST_AI_KEY).toBe(TOKEN);
    expect(env.OHMYHOST_BROWSER_BASE_URL).toBe(
      `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/browser/v1`,
    );
    expect(env.OHMYHOST_BROWSER_GATEWAY_URL).toBe(
      `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/browser`,
    );
    expect(env.OHMYHOST_JOBS_BASE_URL).toBe(
      `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/jobs`,
    );

    const db = createPrivateDatabaseClient(env.OHMYHOST_DATABASE);
    expect(await db.query({ text: "SELECT 1 AS ok", values: [] })).toEqual({
      command: "SELECT",
      rows: [{ ok: 1 }],
      rowCount: 1,
    });
    expect(await db.transaction([{ text: "SELECT 1 AS ok", values: [] }])).toEqual([
      { command: "SELECT", rows: [{ ok: 1 }], rowCount: 1 },
    ]);
    const openRows = await db.withConnection((conn) =>
      conn.query({ text: "SELECT true AS rls", values: [] }),
    );
    expect(openRows.rows).toEqual([{ rls: true }]);
    const rlsRows = await db.withRls({ subject: "user-1" }, (tx) =>
      tx.query({ text: "SELECT true AS rls", values: [] }),
    );
    expect(rlsRows.rows).toEqual([{ rls: true }]);
    expect(sockets).toHaveLength(2);

    const mail = createTransactionalMailClient({
      endpoint: env.OHMYHOST_MAIL_GATEWAY_URL,
      key: env.OHMYHOST_MAIL_KEY,
      projectId: env.OHMYHOST_PROJECT_ID,
      fetch: fetcher,
    });
    expect(
      await mail.send({
        idempotencyKey: "k1",
        to: "dev@example.com",
        subject: "Hi",
        text: "Hello",
      }),
    ).toEqual({
      state: "accepted",
      requestId: "01M86PRYGH1168CQPQ2ZV519Z9",
      messageId: "msg_1",
    });

    const storage = createPrivateStorageClient({
      endpoint: env.OHMYHOST_STORAGE_GATEWAY_URL,
      key: env.OHMYHOST_STORAGE_KEY,
      projectId: env.OHMYHOST_PROJECT_ID,
      environmentId: env.OHMYHOST_ENVIRONMENT_ID,
      fetch: fetcher,
      capabilityFetch: fetcher,
    });
    const dl = await storage.createSignedRead("docs/a.pdf");
    expect(dl.url).toBe("https://r2.example.test/signed");

    // Local OHMYHOST_AUTH session validation via bridge
    const authFetcher = vi.fn(async (req: Request) => {
      expect(req.url).toBe(
        `https://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/native-auth/session`,
      );
      expect(req.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(req.headers.get("cookie")).toBe("__Host-ohmyhost-session=tok");
      return new Response(
        encodePreviewValue({
          user: { id: "u1", email: "a@b.test" },
          session: { id: "s1", expiresAt: "2026-12-01T00:00:00.000Z" },
        }),
        { status: 200 },
      );
    });
    const authEnv = await resolveOhMyHostEnv(undefined, {
      processEnv: {
        OHMYHOST_API_TOKEN: TOKEN,
        OHMYHOST_PROJECT_ID: PROJECT_ID,
        OHMYHOST_ENVIRONMENT_ID: ENV_ID,
      },
      fetch: authFetcher,
    });
    expect(
      await authEnv.OHMYHOST_AUTH.validateSession({ cookie: "__Host-ohmyhost-session=tok" }),
    ).toEqual({
      user: { id: "u1", email: "a@b.test" },
      session: { id: "s1", expiresAt: "2026-12-01T00:00:00.000Z" },
    });

    // Second call uses cached environment ID without another /runtime/resolve request.
    const resolveCallsBefore = requests.filter((r) => r.url.endsWith("/runtime/resolve")).length;
    await resolveOhMyHostEnv(undefined, {
      processEnv: { OHMYHOST_API_TOKEN: TOKEN, OHMYHOST_PROJECT_ID: PROJECT_ID },
      fetch: fetcher,
    });
    expect(requests.filter((r) => r.url.endsWith("/runtime/resolve")).length).toBe(
      resolveCallsBefore,
    );

    // HTTP 400 and 413 from the database bridge surface as database_query_invalid, not database_unavailable.
    for (const [status, expected] of [
      [400, "HTTP 400"],
      [413, "HTTP 413"],
    ] as const) {
      const errorEnv = await resolveOhMyHostEnv(undefined, {
        processEnv: {
          OHMYHOST_API_TOKEN: TOKEN,
          OHMYHOST_PROJECT_ID: PROJECT_ID,
          OHMYHOST_ENVIRONMENT_ID: ENV_ID,
        },
        fetch: vi.fn(async () => new Response("rejected", { status })),
      });
      const errorDb = createPrivateDatabaseClient(errorEnv.OHMYHOST_DATABASE);
      await expect(errorDb.query({ text: "SELECT 1", values: [] })).rejects.toMatchObject({
        code: "database_query_invalid",
        retryable: false,
        message: expect.stringContaining(expected),
      });
    }
  });

  it("supports explicit prod environment, explicit eu AI jurisdiction, and refuses invalid/plaintext config without leaking token", async () => {
    const env = await resolveOhMyHostEnv(undefined, {
      processEnv: {
        OHMYHOST_API_TOKEN: TOKEN,
        OHMYHOST_PROJECT_ID: PROJECT_ID,
        OHMYHOST_ENVIRONMENT_ID: ENV_ID,
        OHMYHOST_ENVIRONMENT: "prod",
        OHMYHOST_AI_JURISDICTION: "eu",
        OHMYHOST_PLATFORM_ENVIRONMENT: "development",
      },
      fetch: vi.fn(),
    });
    expect(env.OHMYHOST_AI_BASE_URL).toBe(
      `https://dev.app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/prod/runtime/ai/eu/v1`,
    );

    await expect(
      resolveOhMyHostEnv(undefined, {
        processEnv: { OHMYHOST_PROJECT_ID: PROJECT_ID },
      }),
    ).rejects.toThrow("OHMYHOST_API_TOKEN");

    await expect(
      resolveOhMyHostEnv(undefined, {
        processEnv: {
          OHMYHOST_API_TOKEN: TOKEN,
          OHMYHOST_PROJECT_ID: PROJECT_ID,
          OHMYHOST_API_ORIGIN: "http://localhost:8787",
        },
      }),
    ).rejects.toThrow("https origin");

    // Hosted string-key binding detection (without OHMYHOST_DATABASE) returns untouched.
    const storageOnlyHosted = { OHMYHOST_STORAGE_KEY: "hosted-key" };
    expect(await resolveOhMyHostEnv(storageOnlyHosted)).toBe(storageOnlyHosted);

    // Default process.env + globalThis.fetch fallback when options are omitted.
    const prevToken = process.env["OHMYHOST_API_TOKEN"];
    const prevProject = process.env["OHMYHOST_PROJECT_ID"];
    const prevEnvId = process.env["OHMYHOST_ENVIRONMENT_ID"];
    const globalFetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        project_id: PROJECT_ID,
        environment_id: ENV_ID,
        environment_name: "dev",
      }),
    );
    try {
      process.env["OHMYHOST_API_TOKEN"] = TOKEN;
      process.env["OHMYHOST_PROJECT_ID"] = PROJECT_ID;
      delete process.env["OHMYHOST_ENVIRONMENT_ID"];
      const fromProcess = await resolveOhMyHostEnv(undefined, { bypassCache: true });
      expect(fromProcess.OHMYHOST_ENVIRONMENT_ID).toBe(ENV_ID);
      expect(globalFetchSpy).toHaveBeenCalledOnce();
    } finally {
      globalFetchSpy.mockRestore();
      if (prevToken === undefined) delete process.env["OHMYHOST_API_TOKEN"];
      else process.env["OHMYHOST_API_TOKEN"] = prevToken;
      if (prevProject === undefined) delete process.env["OHMYHOST_PROJECT_ID"];
      else process.env["OHMYHOST_PROJECT_ID"] = prevProject;
      if (prevEnvId === undefined) delete process.env["OHMYHOST_ENVIRONMENT_ID"];
      else process.env["OHMYHOST_ENVIRONMENT_ID"] = prevEnvId;
    }

    // Async WebSocket lifecycle: open, error, close, and RPC rejection / timeout.
    const sessionFetch = vi.fn(async () =>
      Response.json({
        ws_url: `wss://app.ohmyho.st/v1/projects/${PROJECT_ID}/environments/default/runtime/database/ws?ticket=t2`,
      }),
    );
    for (const outcome of ["open", "error", "close", "timeout"] as const) {
      vi.useFakeTimers();
      try {
        const DelayedWs = class extends FakeWebSocket {
          public constructor(url: string) {
            super(url, (frame, sock) => {
              const id = frame["id"] as number;
              const op = frame["op"] as string;
              if (op === "query") {
                sock.emit("message", { data: encodePreviewValue({ id, ok: false }) });
              } else if (op === "commit") {
                // Leave pending so RPC timeout fires.
              } else if (op === "close") {
                sock.emit("message", { data: encodePreviewValue({ id, ok: true, result: null }) });
              }
            });
            this.readyState = 0;
            if (outcome !== "timeout") {
              queueMicrotask(() => {
                if (outcome === "open") this.readyState = 1;
                this.emit(outcome);
              });
            }
          }
        } as unknown as new (url: string) => WebSocketLike;
        const wsEnv = await resolveOhMyHostEnv(undefined, {
          processEnv: {
            OHMYHOST_API_TOKEN: TOKEN,
            OHMYHOST_PROJECT_ID: PROJECT_ID,
            OHMYHOST_ENVIRONMENT_ID: ENV_ID,
          },
          fetch: sessionFetch,
          webSocket: DelayedWs,
        });
        const openFn = wsEnv.OHMYHOST_DATABASE.open;
        if (openFn === undefined) throw new Error("expected open");
        const openPromise = openFn();
        if (outcome === "timeout") {
          const guarded = openPromise.catch((e) => e);
          await vi.advanceTimersByTimeAsync(31_000);
          expect(await guarded).toBeInstanceOf(Error);
        } else if (outcome === "open") {
          const conn = await openPromise;
          await expect(conn.query({ text: "SELECT 1" })).rejects.toThrow(
            "project_database_unavailable",
          );
          const commitPromise = (conn as unknown as { commit(): Promise<unknown> })
            .commit()
            .catch((e) => e);
          await vi.advanceTimersByTimeAsync(31_000);
          expect(await commitPromise).toBeInstanceOf(Error);
          await conn.close();
        } else {
          await expect(openPromise).rejects.toThrow("project_database_unavailable");
        }
      } finally {
        vi.useRealTimers();
      }
    }
  });
});
