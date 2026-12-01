import { signEnvelope, verifyMarker } from "./runtime.js";
import {
  normalizeDiagnosticExceptionClass,
  RUNTIME_LOG_EXCERPT_FORBIDDEN_LINE_CHARACTERS,
  RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH,
  RUNTIME_LOG_EXCERPT_MAX_LINES,
} from "@ohmyhost/contracts/wfp-dispatch";
import { DEPLOYMENT_DIAGNOSTIC_CATALOG } from "@ohmyhost/database";

interface DispatchTrace {
  readonly scriptName?: string;
  readonly outcome?: string;
  readonly exceptions?: readonly { readonly name?: unknown }[];
  readonly logs?: readonly { readonly level?: unknown; readonly message?: unknown }[];
  readonly event?: { request?: { headers?: Record<string, string> } };
}

export default {
  async tail(
    events: readonly unknown[],
    env: {
      RUNTIME_CONFIGURATION_STATE: string;
      DIAGNOSTIC_PRODUCER_ID: string;
      DIAGNOSTIC_QUEUE: { send(value: string): Promise<void> };
      DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64: string;
    },
  ) {
    if (env.RUNTIME_CONFIGURATION_STATE !== "configured") return;
    const traces = events.slice(0, 100);
    for (const event of traces) {
      if (typeof event !== "object" || event === null) continue;
      const channelEvents = Reflect.get(event, "diagnosticsChannelEvents");
      if (!Array.isArray(channelEvents)) continue;
      for (const channelEvent of channelEvents.slice(0, 100)) {
        if (
          typeof channelEvent !== "object" ||
          channelEvent === null ||
          Reflect.get(channelEvent, "channel") !== "ohmyhost.diagnostic.v1"
        )
          continue;
        const marker = await verifyMarker(
          Reflect.get(channelEvent, "message"),
          env.DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64,
        );
        if (marker === null) continue;
        const { payload, dispatch } = marker;
        // Cloudflare delivers the gateway and dispatched Worker traces together. Only match
        // the specific child invocation named by the signed marker and its overwritten nonce.
        const childTrace =
          dispatch === undefined
            ? undefined
            : (traces.find((candidate) => {
                const trace = candidate as DispatchTrace | null | undefined;
                return (
                  candidate !== event &&
                  trace?.scriptName === dispatch.scriptName &&
                  trace.event?.request?.headers?.["x-nonce"] === dispatch.nonce
                );
              }) as DispatchTrace | undefined);
        const confirmedCpu =
          payload.code === "RUNTIME_RESOURCE_LIMIT_EXCEEDED" &&
          childTrace?.outcome === "exceededCpu";
        // Extract only the safe exception class name (never untrusted exception messages).
        const exceptionClass =
          payload.code === "RUNTIME_FAILED" && Array.isArray(childTrace?.exceptions)
            ? normalizeDiagnosticExceptionClass(childTrace.exceptions[0]?.name)
            : undefined;
        const enriched = confirmedCpu
          ? {
              ...payload,
              code: "CPU_LIMIT_EXCEEDED",
              catalogMessage: DEPLOYMENT_DIAGNOSTIC_CATALOG.CPU_LIMIT_EXCEEDED,
            }
          : exceptionClass !== undefined
            ? {
                ...payload,
                code: "RUNTIME_EXCEPTION",
                catalogMessage: DEPLOYMENT_DIAGNOSTIC_CATALOG.RUNTIME_EXCEPTION,
                exceptionClass,
              }
            : payload;
        const excerpt =
          enriched.code === "RUNTIME_FAILED" || enriched.code === "RUNTIME_EXCEPTION"
            ? runtimeLogExcerpt(childTrace)
            : {};
        await env.DIAGNOSTIC_QUEUE.send(
          JSON.stringify(
            await signEnvelope(
              { ...enriched, ...excerpt },
              env.DIAGNOSTIC_PRODUCER_ID,
              env.DIAGNOSTIC_QUEUE_SIGNING_KEY_BASE64,
            ),
          ),
        );
      }
    }
  },
};

const unsafeLogCharacters = new RegExp(RUNTIME_LOG_EXCERPT_FORBIDDEN_LINE_CHARACTERS.source, "gu");

function runtimeLogExcerpt(trace: DispatchTrace | undefined) {
  if (!Array.isArray(trace?.logs)) return {};
  const lines: string[] = [];
  let excerptTruncated = false;
  for (const log of trace.logs) {
    if ((log?.level !== "error" && log?.level !== "warn") || !Array.isArray(log.message)) continue;
    const line = log.message
      .map((value: unknown) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join(" ")
      .replace(/[\r\n\u2028\u2029]+/gu, " ")
      .replace(unsafeLogCharacters, "")
      .trim();
    if (line.length === 0) continue;
    if (lines.length === RUNTIME_LOG_EXCERPT_MAX_LINES) {
      excerptTruncated = true;
      break;
    }
    excerptTruncated ||= line.length > RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH;
    // Drop a lone surrogate if truncation split a Unicode code point.
    lines.push(
      line
        .slice(0, RUNTIME_LOG_EXCERPT_MAX_LINE_LENGTH)
        .replace(/\p{Cs}$/u, "")
        .trimEnd(),
    );
  }
  return lines.length === 0 ? {} : { excerpt: lines.join("\n"), excerptTruncated };
}
