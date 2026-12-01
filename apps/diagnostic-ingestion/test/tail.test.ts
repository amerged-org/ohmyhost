import { describe, expect, it, vi } from "vitest";
import worker from "../src/tail-main.js";
import { createConsumer } from "../src/runtime.js";
const key = Buffer.alloc(32, 7).toString("base64");
const marker = {
  schemaVersion: "ohmyhost.diagnostic-marker/v1",
  diagnosticId: "01H00000000000000000000901",
  organizationId: "01H00000000000000000000902",
  projectId: "01H00000000000000000000903",
  environmentId: "01H00000000000000000000904",
  deploymentId: "01H00000000000000000000905",
  source: "control",
  code: "DEPLOYMENT_FAILED",
  occurredAt: new Date().toISOString(),
};
const dispatch = { scriptName: "test-customer-worker", nonce: "a".repeat(32) };
async function signedMarker(
  value: typeof marker & {
    route?: string;
    statusCode?: number;
    requestId?: string;
    durationMs?: number;
    dispatch?: typeof dispatch;
  } = marker,
) {
  const imported = await crypto.subtle.importKey(
    "raw",
    Buffer.from(key, "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = Buffer.from(
    await crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(JSON.stringify(value))),
  ).toString("base64url");
  return { ...value, markerSignature: signature };
}
describe("diagnostic tail", () => {
  it("keeps bounded log lines and gateway details for returned 5xx and correlated exceptions", async () => {
    const send = vi.fn();
    const failure = {
      ...marker,
      source: "runtime",
      code: "RUNTIME_FAILED",
      route: "/api/auth/sign-in/email",
      statusCode: 500,
      requestId: "fixture-request-id",
      durationMs: 42,
      dispatch,
    };
    const exceptionDispatch = { ...dispatch, nonce: "c".repeat(32) };
    const exception = {
      ...failure,
      diagnosticId: "01H00000000000000000000906",
      statusCode: 502,
      dispatch: exceptionDispatch,
    };
    const log = (level: string, ...args: unknown[]) => ({ level, message: args });
    const child = (nonce: string, logs: unknown[]) => ({
      scriptName: dispatch.scriptName,
      event: { request: { headers: { "x-nonce": nonce } } },
      logs,
    });
    await worker.tail(
      [
        {
          diagnosticsChannelEvents: [
            { channel: "ohmyhost.diagnostic.v1", message: await signedMarker(failure) },
            { channel: "ohmyhost.diagnostic.v1", message: await signedMarker(exception) },
          ],
          logs: [log("error", "gateway text")],
        },
        child("b".repeat(32), [log("error", "unrelated invocation")]),
        child(dispatch.nonce, [
          log("info", "ordinary log"),
          log("error", "password hashing\u0000 failed", { name: "NotSupportedError" }),
          log("warn", `${"x".repeat(499)}😀omitted`),
          log("error", "last\nline"),
          log("warn", "fourth warning"),
        ]),
        {
          ...child(exceptionDispatch.nonce, [log("error", "last console line before throw")]),
          exceptions: [{ name: "TypeError", message: "private exception message" }],
        },
      ],
      {
        RUNTIME_CONFIGURATION_STATE: "configured",
        DIAGNOSTIC_PRODUCER_ID: "producer-a",
        DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64: key,
        DIAGNOSTIC_QUEUE: { send },
      },
    );
    expect(send).toHaveBeenCalledTimes(2);
    const recordDiagnostic = vi.fn();
    const ack = vi.fn();
    const retry = vi.fn();
    await createConsumer(
      { recordDiagnostic },
      "producer-a",
      key,
    )({
      messages: send.mock.calls.map(([body]) => ({ body, ack, retry })),
    });
    expect(retry).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(2);
    expect(recordDiagnostic).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        code: "RUNTIME_FAILED",
        catalogMessage: "CUSTOMER_RUNTIME_FAILED",
        route: "/api/auth/sign-in/email",
        statusCode: 500,
        requestId: "fixture-request-id",
        durationMs: 42,
        excerpt: `password hashing failed {"name":"NotSupportedError"}\n${"x".repeat(499)}\nlast line`,
        excerptTruncated: true,
      }),
    );
    expect(recordDiagnostic).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        code: "RUNTIME_EXCEPTION",
        catalogMessage: "CUSTOMER_RUNTIME_FAILED",
        statusCode: 502,
        requestId: "fixture-request-id",
        durationMs: 42,
        exceptionClass: "TypeError",
        excerpt: "last console line before throw",
        excerptTruncated: false,
      }),
    );
    expect(JSON.stringify(send.mock.calls)).not.toContain("private exception message");
  });

  it("queues only normalized signed payloads and never raw hostile arguments", async () => {
    const send = vi.fn();
    await worker.tail(
      [
        {
          logs: [{ message: ["password=secret"] }],
          exceptions: [{ message: "secret" }],
          diagnosticsChannelEvents: [
            { channel: "other", message: marker },
            {
              channel: "ohmyhost.diagnostic.v1",
              message: { ...marker, headers: { authorization: "secret" } },
            },
            { channel: "ohmyhost.diagnostic.v1", message: marker },
            {
              channel: "ohmyhost.diagnostic.v1",
              message: { ...marker, markerSignature: "A".repeat(43) },
            },
            { channel: "ohmyhost.diagnostic.v1", message: await signedMarker() },
            {
              channel: "ohmyhost.diagnostic.v1",
              message: await signedMarker({
                ...marker,
                source: "runtime",
                code: "RUNTIME_RESOURCE_LIMIT_EXCEEDED",
                route: "/api/auth/reset-password",
                dispatch,
              }),
            },
            {
              channel: "ohmyhost.diagnostic.v1",
              message: await signedMarker({
                ...marker,
                source: "runtime",
                code: "CPU_LIMIT_EXCEEDED",
                route: "/api/auth/reset-password",
              }),
            },
            {
              channel: "ohmyhost.diagnostic.v1",
              message: await signedMarker({
                ...marker,
                source: "runtime",
                code: "RUNTIME_RESOURCE_LIMIT_EXCEEDED",
                route: "/api/auth/reset-password?token=secret",
                dispatch,
              }),
            },
          ],
        },
        {
          scriptName: dispatch.scriptName,
          outcome: "exceededCpu",
          event: { request: { headers: { "x-nonce": dispatch.nonce } } },
        },
      ],
      {
        RUNTIME_CONFIGURATION_STATE: "configured",
        DIAGNOSTIC_PRODUCER_ID: "producer-a",
        DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64: key,
        DIAGNOSTIC_QUEUE: { send },
      },
    );
    expect(send).toHaveBeenCalledTimes(2);
    const recordDiagnostic = vi.fn();
    const retry = vi.fn();
    const ack = vi.fn();
    await createConsumer(
      { recordDiagnostic },
      "producer-a",
      key,
    )({
      messages: send.mock.calls.map(([body]) => ({ body, ack, retry })),
    });
    expect(ack).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
    expect(recordDiagnostic).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        source: "runtime",
        code: "CPU_LIMIT_EXCEEDED",
        catalogMessage: "CUSTOMER_CPU_LIMIT_EXCEEDED",
        route: "/api/auth/reset-password",
      }),
    );
    const serialized = JSON.stringify(send.mock.calls);
    expect(serialized).not.toContain("password=secret");
    expect(serialized).not.toContain("authorization");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain(dispatch.nonce);
    expect(serialized).not.toContain(dispatch.scriptName);
  });

  it("retains the generic limit code without a matching provider CPU outcome", async () => {
    const send = vi.fn();
    const message = await signedMarker({
      ...marker,
      source: "runtime",
      code: "RUNTIME_RESOURCE_LIMIT_EXCEEDED",
      dispatch,
    });
    const env = {
      RUNTIME_CONFIGURATION_STATE: "configured",
      DIAGNOSTIC_PRODUCER_ID: "producer-a",
      DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64: key,
      DIAGNOSTIC_QUEUE: { send },
    };
    const gateway = {
      outcome: "exceededCpu",
      diagnosticsChannelEvents: [
        { channel: "ohmyhost.diagnostic.v1", message },
        {
          channel: "ohmyhost.diagnostic.v1",
          message: { ...message, dispatch: { ...dispatch, nonce: "b".repeat(32) } },
        },
      ],
    };
    const trace = (scriptName: string, nonce: string, outcome: string) => ({
      scriptName,
      outcome,
      event: { request: { headers: { "x-nonce": nonce } } },
    });
    for (const child of [
      trace(dispatch.scriptName, dispatch.nonce, "exceededMemory"),
      trace(dispatch.scriptName, "b".repeat(32), "exceededCpu"),
      trace("unrelated-worker", dispatch.nonce, "exceededCpu"),
    ]) {
      await worker.tail([gateway, child], env);
    }
    expect(send).toHaveBeenCalledTimes(3);
    for (const [body] of send.mock.calls) {
      expect(JSON.parse(String(body))).toMatchObject({
        payload: { code: "RUNTIME_RESOURCE_LIMIT_EXCEEDED" },
      });
    }
  });

  it("enriches RUNTIME_FAILED markers with redacted route, status, requestId, durationMs and safe exceptionClass", async () => {
    const send = vi.fn();
    const message = await signedMarker({
      ...marker,
      source: "runtime",
      code: "RUNTIME_FAILED",
      route: "/api/uploads/reservations/:id/complete",
      statusCode: 500,
      requestId: "req_corr_123",
      durationMs: 42,
      dispatch,
    } as typeof marker & { route?: string; dispatch?: typeof dispatch });
    const badRoute = await signedMarker({
      ...marker,
      source: "runtime",
      code: "RUNTIME_FAILED",
      route: "/api/uploads?token=secret",
      statusCode: 500,
      dispatch,
    } as typeof marker & { route?: string; dispatch?: typeof dispatch });
    await worker.tail(
      [
        {
          diagnosticsChannelEvents: [
            { channel: "ohmyhost.diagnostic.v1", message },
            { channel: "ohmyhost.diagnostic.v1", message: badRoute },
          ],
        },
        {
          scriptName: dispatch.scriptName,
          outcome: "exception",
          exceptions: [{ name: "TypeError", message: "leaked-secret-value" }],
          event: { request: { headers: { "x-nonce": dispatch.nonce } } },
        },
      ],
      {
        RUNTIME_CONFIGURATION_STATE: "configured",
        DIAGNOSTIC_PRODUCER_ID: "producer-a",
        DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64: key,
        DIAGNOSTIC_QUEUE: { send },
      },
    );
    expect(send).toHaveBeenCalledTimes(1);
    const recordDiagnostic = vi.fn();
    const ack = vi.fn();
    const retry = vi.fn();
    await createConsumer(
      { recordDiagnostic },
      "producer-a",
      key,
    )({ messages: [{ body: send.mock.calls[0]?.[0], ack, retry }] });
    expect(ack).toHaveBeenCalledOnce();
    expect(recordDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "runtime",
        code: "RUNTIME_EXCEPTION",
        catalogMessage: "CUSTOMER_RUNTIME_FAILED",
        route: "/api/uploads/reservations/:id/complete",
        statusCode: 500,
        requestId: "req_corr_123",
        durationMs: 42,
        exceptionClass: "TypeError",
      }),
    );
    expect(JSON.stringify(send.mock.calls)).not.toContain("leaked-secret-value");
  });
});
