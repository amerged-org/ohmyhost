import type { UlidFactory } from "@ohmyhost/platform";
import {
  MANAGED_STARTER_PREVIEW_NEXT_STEP,
  previewDataView,
  previewFailureView,
  previewRetryAfterSeconds,
  type PreviewDataView,
  type PreviewView,
} from "@ohmyhost/contracts";
import {
  PREVIEW_RETRY_AFTER_SECONDS,
  previewFailureNeedsNewSource,
  type PreviewCapabilityEnvelope,
  type PreviewCustomerRecord,
  type PreviewCustomerScope,
  type PreviewRecord,
  type ProductApiPreviewRuntime,
} from "@ohmyhost/contracts/previews";
import type { createEnvironmentSecretCipherKeyring } from "./environment-secret-cipher.js";

export interface PreviewExecutionBinding {
  fence(input: {
    previewId: string;
    runtimeGeneration: number;
    tokenGeneration: number;
    reason: "rotate" | "destroy";
  }): Promise<void>;
  sourceChanged?(input: { previewId: string; sequence: number }): Promise<void>;
  wake?(input: {
    previewId: string;
    runtimeGeneration: number;
    tokenGeneration: number;
    publicOrigin: string;
  }): Promise<void>;
}

/** A latency optimization only: Core's durable pending record remains the retry authority. */
export async function notifyPreviewSources(
  core: Pick<ProductApiPreviewRuntime, "listProjectPendingSources"> | undefined,
  runtime: PreviewExecutionBinding | undefined,
  scope: { organizationId: string; projectId: string },
): Promise<void> {
  if (!core || !runtime?.sourceChanged) return;
  try {
    await Promise.race([
      (async () => {
        const pending = await core.listProjectPendingSources({
          organizationId: scope.organizationId,
          projectId: scope.projectId,
        });
        if (
          !Array.isArray(pending) ||
          pending.length > 2 ||
          pending.some(
            (item) =>
              !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(item.previewId) ||
              !Number.isSafeInteger(item.sequence) ||
              item.sequence <= 0,
          )
        )
          return;
        await Promise.allSettled(pending.map((item) => runtime.sourceChanged?.(item)));
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  } catch {
    /* Scheduled outbox delivery retries independently of the saved source. */
  }
}
export interface PreviewSurface {
  get(scope: PreviewCustomerScope): Promise<PreviewView | null>;
  open(scope: PreviewCustomerScope): Promise<PreviewView | null>;
  rotate(scope: PreviewCustomerScope, requestId: string): Promise<PreviewView | null>;
  stop(scope: PreviewCustomerScope, requestId: string): Promise<PreviewView | null>;
}
const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes: Uint8Array): string {
  let buffer = 0,
    bits = 0,
    output = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += alphabet[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) output += alphabet[(buffer << (5 - bits)) & 31];
  return output;
}
function encode(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
function decode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new TypeError("Invalid preview capability envelope");
  const binary = atob(
    value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4),
  );
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encode(bytes) !== value) throw new TypeError("Invalid preview capability envelope");
  return bytes;
}
const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
function unhex(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/u.test(value)) throw new TypeError("Invalid preview capability hash");
  const parts = value.match(/../gu);
  if (parts === null) throw new TypeError("Invalid preview capability hash");
  return Uint8Array.from(parts, (part) => parseInt(part, 16));
}
function secretIdentity(
  scope: PreviewCustomerScope,
  environmentId: string,
  previewId: string,
  generation: number,
) {
  return {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    environmentId,
    name: `PREVIEW_CAPABILITY_${previewId}_${generation}`,
  };
}
async function privateRequestId(scope: PreviewCustomerScope, requestId: string): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      "preview-request-v1",
      scope.organizationId,
      scope.projectId,
      scope.environment,
      requestId,
    ]),
  );
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Plaintext capability exists only inside this authorized Control API surface. */
export function createPreviewSurface(input: {
  readonly core: ProductApiPreviewRuntime;
  readonly runtime: PreviewExecutionBinding;
  readonly cipher: ReturnType<typeof createEnvironmentSecretCipherKeyring>;
  readonly ids: UlidFactory;
  readonly hostSuffix: "preview.dev.omh.st" | "preview.omh.st";
  readonly ensureInitialSource?: (scope: PreviewCustomerScope) => Promise<void>;
  readonly initialManagedSourcePending?: (scope: PreviewCustomerScope) => Promise<boolean>;
  readonly openWaitMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): PreviewSurface {
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const seal = async (
    scope: PreviewCustomerScope,
    environmentId: string,
    previewId: string,
    generation: number,
  ): Promise<PreviewCapabilityEnvelope> => {
    const token = base32(crypto.getRandomValues(new Uint8Array(32)));
    const encrypted = await input.cipher.encrypt({
      ...secretIdentity(scope, environmentId, previewId, generation),
      value: token,
    });
    return {
      lookupSha256: hex(encrypted.valueSha256),
      ciphertext: encode(encrypted.ciphertext),
      nonce: encode(encrypted.nonce),
      keyVersion: encrypted.keyVersion,
      tokenGeneration: generation,
    };
  };
  /** What the app's database needs; the environment's database is read only when the applied source declares one. */
  const dataOf = async (
    scope: PreviewCustomerScope,
    preview: PreviewRecord,
  ): Promise<PreviewDataView | null> => {
    const database = preview.appliedDatabase;
    if (database === null) return null;
    const state = database.enabled
      ? await input.core.readDatabaseState({
          organizationId: scope.organizationId,
          projectId: scope.projectId,
          environment: scope.environment,
          ...(database.filesSha256 === undefined ? {} : { filesSha256: database.filesSha256 }),
        })
      : {
          dataMode: "shared" as const,
          registered: false,
          appliedPaths: [],
          filesApplied: false,
          developmentAvailable: false,
        };
    return previewDataView({
      environment: preview.environment,
      appliedDatabase: database,
      ...state,
    });
  };
  /** The saved version runs in the preview; its database state informs the user but never delays showing it. */
  const started = (view: PreviewView) =>
    view.status === "ready" &&
    view.source !== null &&
    view.applied_source !== null &&
    view.applied_source.sequence === view.source.sequence;
  const view = async (
    scope: PreviewCustomerScope,
    value: PreviewCustomerRecord,
  ): Promise<PreviewView> => {
    const { preview, capability } = value;
    if (
      preview.organizationId !== scope.organizationId ||
      preview.projectId !== scope.projectId ||
      preview.environment !== scope.environment ||
      preview.tokenGeneration !== capability.tokenGeneration ||
      preview.retirement !== "none"
    )
      throw new Error("Preview is unavailable");
    const token = await input.cipher.decrypt({
      ...secretIdentity(scope, preview.environmentId, preview.previewId, preview.tokenGeneration),
      ciphertext: decode(capability.ciphertext),
      nonce: decode(capability.nonce),
      valueSha256: unhex(capability.lookupSha256),
      keyVersion: capability.keyVersion,
    });
    if (!/^[a-z2-7]{51}[aq]$/u.test(token)) throw new Error("Preview capability is invalid");
    const { targetSource, appliedSource } = preview;
    const failure = previewFailureView(preview.failure, targetSource?.sequence ?? null);
    const data = await dataOf(scope, preview);
    return {
      id: preview.previewId,
      project_id: preview.projectId,
      environment: preview.environment,
      status: preview.state,
      url: `https://${token}.${input.hostSuffix}`,
      source:
        targetSource === null
          ? null
          : { sequence: targetSource.sequence, commit_sha: targetSource.commitSha },
      applied_source:
        appliedSource === null
          ? null
          : { sequence: appliedSource.sequence, commit_sha: appliedSource.commitSha },
      ready_to_show:
        preview.state === "ready" &&
        targetSource !== null &&
        appliedSource !== null &&
        appliedSource.sequence === targetSource.sequence,
      expires_at: new Date(Date.parse(preview.expiresAt)).toISOString(),
      failure,
      retry_after_seconds: previewRetryAfterSeconds(preview.failure, failure, Date.now()),
      data,
    };
  };
  const lapsed = (preview: PreviewRecord) => Date.parse(preview.expiresAt) <= Date.now();
  const settle = async (
    scope: PreviewCustomerScope,
    value: PreviewCustomerRecord,
  ): Promise<PreviewCustomerRecord | null> => {
    const preview = value.preview;
    if (
      preview.organizationId !== scope.organizationId ||
      preview.projectId !== scope.projectId ||
      preview.environment !== scope.environment
    )
      throw new Error("Preview is unavailable");
    if (preview.retirement === "none") return value;
    const fence = {
      previewId: preview.previewId,
      runtimeGeneration: preview.runtimeGeneration,
      tokenGeneration: preview.tokenGeneration,
    };
    if (preview.retirement === "rotating") {
      await input.runtime.fence({ ...fence, reason: "rotate" });
      await input.core.confirmRotation(fence);
    } else {
      await input.runtime.fence({ ...fence, reason: "destroy" });
      await input.core.confirmDestroy(fence);
    }
    const current = await input.core.get(scope);
    // A destroyed preview past its deadline is retired by the confirmation, not revived.
    if (current === null && preview.retirement === "destroying" && lapsed(preview)) return null;
    if (current === null || current.preview.retirement !== "none")
      throw new Error("Preview is unavailable");
    return current;
  };
  /** Past its deadline the preview is destroyed with its saved state; the next open starts afresh. */
  const retireLapsed = async (scope: PreviewCustomerScope, preview: PreviewRecord) => {
    let destroyed: PreviewRecord;
    try {
      destroyed = await input.core.destroy({
        ...scope,
        previewId: preview.previewId,
        expectedRowVersion: preview.rowVersion,
        requestId: await privateRequestId(scope, `lifetime:${preview.previewId}`),
      });
    } catch (error) {
      // The cleanup sweep may have claimed the row first: read it again and finish its retirement.
      const current = await input.core.get(scope);
      if (current === null) return;
      if (current.preview.retirement === "none") throw error;
      await settle(scope, current);
      return;
    }
    const fence = {
      previewId: destroyed.previewId,
      runtimeGeneration: destroyed.runtimeGeneration,
      tokenGeneration: destroyed.tokenGeneration,
    };
    if (destroyed.retirement === "destroying") {
      await input.runtime.fence({ ...fence, reason: "destroy" });
      await input.core.confirmDestroy(fence);
    }
  };
  /** The live preview of this scope, or null when none exists or the last one has lapsed. */
  const live = async (
    scope: PreviewCustomerScope,
    record: PreviewCustomerRecord | null,
    retire = true,
  ): Promise<PreviewCustomerRecord | null> => {
    if (record === null) return null;
    const settled = await settle(scope, record);
    if (settled === null) return null;
    if (!lapsed(settled.preview)) return settled;
    if (retire) await retireLapsed(scope, settled.preview);
    return null;
  };
  const waitForManagedStarter = async (
    scope: PreviewCustomerScope,
    record: PreviewCustomerRecord,
    isPending: NonNullable<typeof input.initialManagedSourcePending>,
    deadlineAt: number,
  ) => {
    let current = record;
    let waited = false;
    let pending: boolean | undefined;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          expired = true;
          resolve();
        },
        Math.max(0, deadlineAt - Date.now()),
      );
    });
    const poll = async () => {
      while (!expired) {
        const preparing = await isPending(scope);
        if (expired) return;
        if (preparing) {
          pending = true;
          waited = true;
          await sleep(1_000);
        } else if (!waited) {
          pending = false;
          return;
        }
        if (expired) return;
        // A final read also observes a publication that finished after the previous preview read.
        const next = await input.core.get(scope);
        if (expired) return;
        if (next === null) throw new Error("preview_scope_unavailable");
        current = next;
        if (current.preview.targetSource !== null || !preparing) {
          pending = false;
          return;
        }
      }
    };
    try {
      await Promise.race([poll(), deadline]);
      if (pending === undefined) throw new Error("Preview source preparation state is unavailable");
      return { current, pending, waited };
    } finally {
      clearTimeout(timer);
    }
  };
  const openView = async (
    scope: PreviewCustomerScope,
    record: PreviewCustomerRecord,
    reopen: (() => Promise<PreviewView>) | null,
    deadlineAt: number,
  ): Promise<PreviewView> => {
    let current = record;
    let gone = false;
    const initialManagedSourcePending = input.initialManagedSourcePending;
    const starter =
      current.preview.targetSource === null && initialManagedSourcePending
        ? await waitForManagedStarter(scope, current, initialManagedSourcePending, deadlineAt)
        : null;
    if (starter?.waited) {
      const refreshed = await live(scope, starter.current);
      if (refreshed === null) {
        if (reopen !== null) return reopen();
        throw new Error("preview_scope_unavailable");
      }
      current = refreshed;
      if (starter.pending && current.preview.targetSource === null) {
        return {
          ...(await view(scope, current)),
          failure: null,
          retry_after_seconds: PREVIEW_RETRY_AFTER_SECONDS,
          next_step: MANAGED_STARTER_PREVIEW_NEXT_STEP,
        };
      }
    } else if (input.ensureInitialSource) {
      await input.ensureInitialSource(scope);
      current = (await input.core.get(scope)) ?? current;
      current = (await settle(scope, current)) ?? current;
    }
    let latest = await view(scope, current);
    const waitMs = Math.min(input.openWaitMs ?? 20_000, deadlineAt - Date.now());
    if (!input.runtime.wake || waitMs <= 0) return latest;
    // The same saved version fails the same way, and a retry waits out its cool-down.
    if (
      latest.failure !== null &&
      (previewFailureNeedsNewSource(latest.failure.code) || latest.retry_after_seconds !== null)
    )
      return latest;
    const failedBefore = current.preview.failure?.failedAt ?? null;

    const { previewId, runtimeGeneration, tokenGeneration } = current.preview;
    let expired = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(() => {
        expired = true;
        resolve();
      }, waitMs);
    });
    const refresh = async () => {
      while (!expired) {
        const next = await input.core.get(scope);
        if (expired) return;
        const settled = next === null ? null : await settle(scope, next);
        if (settled === null || lapsed(settled.preview)) {
          gone = true;
          return;
        }
        current = settled;
        latest = await view(scope, settled);
        if (expired || started(latest)) return;
        // A failure that this attempt recorded ends the wait; an older one does not.
        if (latest.failure !== null && settled.preview.failure?.failedAt !== failedBefore) return;
        await sleep(1_000);
      }
    };
    try {
      try {
        await Promise.race([
          input.runtime.wake({
            previewId,
            runtimeGeneration,
            tokenGeneration,
            publicOrigin: latest.url,
          }),
          new Promise<void>((resolve) => {
            wakeTimer = setTimeout(resolve, 2_000);
          }),
          deadline,
        ]);
      } catch {
        /* The browser can retry the stable URL. */
      }
      await Promise.race([refresh(), deadline]);
    } catch {
      /* Keep the last view that could be read, settled and decrypted. */
    } finally {
      clearTimeout(wakeTimer);
      clearTimeout(deadlineTimer);
    }
    // The deadline passed while waiting: never hand out a link the ingress already refuses.
    if ((gone || lapsed(current.preview)) && reopen !== null) return reopen();
    return latest;
  };
  return {
    async get(scope) {
      const record = await live(scope, await input.core.get(scope), false);
      return record === null ? null : view(scope, record);
    },
    async open(scope) {
      const deadlineAt = Date.now() + (input.openWaitMs ?? 45_000);
      const openOnce = async (again: boolean): Promise<PreviewView | null> => {
        const reopen = again ? null : async () => (await openOnce(true)) as PreviewView;
        let prepared = await input.core.prepare(scope);
        if (prepared.preview !== null) {
          const record = await live(scope, prepared.preview);
          if (record !== null) return openView(scope, record, reopen, deadlineAt);
          prepared = await input.core.prepare(scope);
          if (prepared.preview !== null)
            return openView(scope, prepared.preview, reopen, deadlineAt);
        }
        const previewId = input.ids.next();
        const capability = await seal(scope, prepared.environmentId, previewId, 1);
        return openView(
          scope,
          await input.core.ensure({
            ...scope,
            environmentId: prepared.environmentId,
            previewId,
            capability,
          }),
          reopen,
          deadlineAt,
        );
      };
      return openOnce(false);
    },
    async rotate(scope, requestId) {
      const current = await live(scope, await input.core.get(scope));
      if (current === null) return null;
      const preview = current.preview;
      const capability = await seal(
        scope,
        preview.environmentId,
        preview.previewId,
        preview.tokenGeneration + 1,
      );
      const rotated = await input.core.rotate({
        ...scope,
        previewId: preview.previewId,
        expectedRowVersion: preview.rowVersion,
        expectedTokenGeneration: preview.tokenGeneration,
        requestId: await privateRequestId(scope, requestId),
        capability,
      });
      const settled = await settle(scope, rotated);
      if (settled === null) throw new Error("Preview is unavailable");
      return view(scope, settled);
    },
    async stop(scope, requestId) {
      const current = await live(scope, await input.core.get(scope));
      if (current === null) return null;
      const preview = current.preview;
      const destroyed = await input.core.destroy({
        ...scope,
        previewId: preview.previewId,
        expectedRowVersion: preview.rowVersion,
        requestId: await privateRequestId(scope, requestId),
      });
      const fence = {
        previewId: destroyed.previewId,
        runtimeGeneration: destroyed.runtimeGeneration,
        tokenGeneration: destroyed.tokenGeneration,
      };
      if (destroyed.retirement === "destroying") {
        await input.runtime.fence({ ...fence, reason: "destroy" });
        await input.core.confirmDestroy(fence);
      }
      const result = await input.core.get(scope);
      const settled = result === null ? null : await settle(scope, result);
      return settled === null ? null : view(scope, settled);
    },
  };
}
