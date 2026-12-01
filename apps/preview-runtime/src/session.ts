import type {
  PreviewSourceDatabase,
  PreviewFailureCode,
  PreviewFailureDetail,
  PreviewRuntimeFence,
  PreviewRuntimeRecord,
  ProjectPreviewRuntime,
  SourceVersion,
} from "@ohmyhost/contracts/previews";
import type { FrameworkPlan } from "@ohmyhost/platform";
import { PreviewBackups, type BackupMetadata } from "./backup.js";
import { applySourceDelta, type SourceWriter } from "./source-sync.js";
import type { PreviewSourcePort, PreviewSourceResult, PreviewStorage } from "./runtime-types.js";

const IDLE_MS = 10 * 60_000;
const HOLD_MS = 45_000;
// Individual SDK commands have shorter deadlines; this also bounds a whole guest exchange.
const GUEST_WAIT_MS = 270_000;
const SESSION_KEY = "product-session-v1";
const RUN_KEY = "product-run-v1";
const TARGET_KEY = "product-source-notification-v1";
const INTENT_KEY = "product-run-intent-v1";
const STOP_KEY = "product-stop-intent-v1";
// The preview's immutable deadline, kept so the actor stops its VM there without asking Core.
const EXPIRY_KEY = "product-expiry-v1";

function reservationRejected(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "preview_version_conflict" ||
      /CHECK constraint failed: guard_insufficient_credits(?:$|:)/u.test(error.message))
  );
}

interface Run {
  readonly fence: PreviewRuntimeFence;
  readonly intervalId: string;
  readonly applicationId: string;
  readonly startedAt: number | null;
  readonly holdSequence: number;
  readonly holdAt: number;
}
interface RunIntent {
  readonly fence: PreviewRuntimeFence;
  readonly intervalId: string;
  readonly applicationId: string;
  readonly rowVersion: number;
  readonly startedAt: number;
}
interface SessionState {
  readonly state: "cold" | "starting" | "ready" | "sleeping";
  readonly phase:
    | "idle"
    | "admission"
    | "source"
    | "native_auth"
    | "container"
    | "restore"
    | "apply"
    | "install"
    | "backup"
    | "configuration"
    | "server"
    | "ready"
    | "failed";
  readonly failure:
    | "admission"
    | "source"
    | "containment"
    | "backup"
    | "startup"
    | "native_preparing"
    | "native_auth_launch_unavailable"
    | "paid_plan_required"
    | null;
  readonly failedAt: SessionState["phase"] | null;
  /** The typed reason, recorded in Core as well; the status page names it. */
  readonly failureCode?: PreviewFailureCode | null;
  readonly fence: PreviewRuntimeFence | null;
  readonly applied: SourceVersion | null;
  readonly plan: FrameworkPlan | null;
  readonly planHash: string | null;
  readonly region: "eu" | "us" | null;
  readonly lastActivityAt: number;
}
export function isNativeAuthPolicyFailure(
  value: unknown,
): value is "native_auth_launch_unavailable" | "paid_plan_required" {
  return value === "native_auth_launch_unavailable" || value === "paid_plan_required";
}
function classifyWakeFailure(
  phase: SessionState["phase"],
  error: unknown,
): NonNullable<SessionState["failure"]> {
  if (phase === "native_auth" && error instanceof Error && isNativeAuthPolicyFailure(error.message))
    return error.message;
  if (error instanceof Error && error.message === "preview_native_preparing")
    return "native_preparing";
  if (phase === "admission") return "admission";
  if (phase === "source" || phase === "apply") return "source";
  if (phase === "backup" || phase === "restore") return "backup";
  return "startup";
}

const shortText = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value.slice(0, 160) : null;

/**
 * The closed code and facts Core stores for a failed start. SourceFetcher's typed refusals arrive
 * with their own `code`; everything else is read from the phase and the platform's error names.
 * A transient admission race has no code: nothing is wrong with the app.
 */
export function classifyPreviewFailure(
  phase: SessionState["phase"],
  error: unknown,
): { readonly code: PreviewFailureCode; readonly detail: PreviewFailureDetail | null } | null {
  const refusal = typeof error === "object" && error !== null ? Reflect.get(error, "code") : null;
  if (refusal === "source_migration_filename_noncanonical") {
    const raw = Reflect.get(error as object, "paths");
    const paths = (Array.isArray(raw) ? raw : [])
      .map(shortText)
      .filter((path): path is string => path !== null)
      .sort()
      .slice(0, 5);
    return {
      code: "source_migration_filename_noncanonical",
      detail: paths.length === 0 ? null : { paths },
    };
  }
  if (refusal === "source_framework_conversion_required") {
    const diagnostic = Reflect.get(error as object, "diagnostic");
    const fact = (key: string) =>
      typeof diagnostic === "object" && diagnostic !== null
        ? shortText(Reflect.get(diagnostic, key))
        : null;
    const rule = fact("code") ?? shortText(Reflect.get(error as object, "requirement"));
    const path = fact("path");
    return {
      code: "source_refused",
      detail:
        rule === null && path === null
          ? null
          : { ...(rule ? { rule } : {}), ...(path ? { path } : {}) },
    };
  }
  if (refusal === "source_repository_configuration_missing")
    return { code: "source_configuration_missing", detail: null };
  const message = error instanceof Error ? error.message : "";
  if (/guard_insufficient_credits/u.test(message))
    return { code: "admission_credits", detail: null };
  if (message === "preview_native_preparing") return { code: "native_preparing", detail: null };
  if (phase === "native_auth" && isNativeAuthPolicyFailure(message))
    return { code: message, detail: null };
  if (message === "preview_install_configuration_invalid")
    return { code: "startup_install_failed", detail: null };
  if (
    phase === "install" &&
    /^preview_install_(?:lockfile_(?:outdated|update_failed|update_refused)|timeout)$/u.test(
      message,
    )
  )
    return {
      code: "startup_install_failed",
      detail: { rule: message.slice("preview_install_".length) },
    };
  if (message === "preview_framework_not_ready")
    return { code: "startup_server_not_ready", detail: null };
  if (message === "preview_framework_failed")
    return { code: "startup_server_exited", detail: null };
  switch (phase) {
    case "admission":
      return message === "preview_scope_unavailable"
        ? { code: "admission_scope", detail: null }
        : null;
    case "source":
    case "apply":
      return { code: "source_unavailable", detail: null };
    case "backup":
    case "restore":
      return { code: "backup_recovery", detail: null };
    case "install":
      return { code: "startup_install_failed", detail: null };
    default:
      return { code: "startup_failed", detail: null };
  }
}

export interface PreviewSessionDriver {
  running(): boolean;
  ensureUsageAuthority(): Promise<string>;
  start(
    fence: PreviewRuntimeFence,
    intervalId: string,
    source: PreviewSourceResult,
    publicOrigin: string,
    signal?: AbortSignal,
  ): Promise<void>;
  prepareWorkspace(signal?: AbortSignal): Promise<void>;
  prepareCaches(applicationRoot: string, signal?: AbortSignal): Promise<void>;
  readonly writer: SourceWriter | ((signal?: AbortSignal) => SourceWriter);
  install(source: PreviewSourceResult, signal?: AbortSignal): Promise<void>;
  ensurePrepared(fence: PreviewRuntimeFence, source: PreviewSourceResult): Promise<void>;
  prepare(source: PreviewSourceResult, publicOrigin: string, signal?: AbortSignal): Promise<void>;
  serve(publicOrigin: string, signal?: AbortSignal): Promise<void>;
  updateSource(
    fence: PreviewRuntimeFence,
    source: PreviewSourceResult,
    publicOrigin: string,
    signal?: AbortSignal,
  ): Promise<void>;
  destroy(): Promise<void>;
  closeConnections(): Promise<void>;
  drainNative(fence: PreviewRuntimeFence, region: "eu" | "us"): Promise<void>;
}
export interface PreviewSessionPorts {
  readonly core: ProjectPreviewRuntime;
  readonly source: PreviewSourcePort;
  readonly storage: PreviewStorage;
  readonly backups: PreviewBackups;
  readonly cancelBackup: () => Promise<void>;
  readonly reconcileBackup: () => Promise<void>;
  readonly driver: PreviewSessionDriver;
  readonly now?: () => number;
  readonly waitUntil: (operation: Promise<unknown>) => void;
}

/** One actor owns all lifecycle/source writes; a separate alarm renews the current usage hold. */
export class PreviewSessionController {
  private queue: Promise<void> = Promise.resolve();
  private meterQueue: Promise<unknown> = Promise.resolve();
  private publicOrigin: string | null = null;
  private restartPending: object | null = null;
  private active: AbortController | null = null;
  private running: AbortController | null = null;
  private stopping: Promise<number> | null = null;
  private closing: Promise<void> | null = null;
  public constructor(private readonly ports: PreviewSessionPorts) {}
  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private meter<T>(run: () => Promise<T>): Promise<T> {
    const next = this.meterQueue.then(run, run);
    this.meterQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private assertActive(operation: AbortController): void {
    if (this.active !== operation || operation.signal.aborted)
      throw new Error("preview_operation_cancelled");
  }
  private beginOperation(): AbortController {
    const operation = new AbortController();
    this.active = operation;
    return operation;
  }
  private endOperation(operation: AbortController): void {
    if (this.active === operation) this.active = null;
  }
  private writer(signal: AbortSignal): SourceWriter {
    return typeof this.ports.driver.writer === "function"
      ? this.ports.driver.writer(signal)
      : this.ports.driver.writer;
  }
  /** Abort the exchange and its VM on timeout; abort also releases the serialized caller. */
  private async guest<T>(
    operation: AbortController,
    run: (signal: AbortSignal) => Promise<T>,
    timeoutFailure?: string,
  ): Promise<T> {
    this.assertActive(operation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new Error("preview_operation_cancelled"));
      operation.signal.addEventListener("abort", rejectAbort, { once: true });
      timer = setTimeout(() => {
        if (timeoutFailure) reject(new Error(timeoutFailure));
        void this.abortRun().catch(() => undefined);
      }, GUEST_WAIT_MS);
    });
    try {
      const value = await Promise.race([run(operation.signal), cancelled]);
      this.assertActive(operation);
      return value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (rejectAbort) operation.signal.removeEventListener("abort", rejectAbort);
    }
  }
  /** Revoke first and initiate native destruction without waiting on guest or serial work. */
  private abortRun(): Promise<number> {
    this.active?.abort();
    this.running?.abort();
    this.running = null;
    if (this.stopping) return this.stopping;
    const stopping = (async () => {
      const stoppedAt = this.now();
      try {
        void this.ports.cancelBackup?.().catch(() => undefined);
      } catch {
        // Native destruction must still run if cancellation itself fails.
      }
      try {
        this.closing = this.ports.driver.closeConnections();
      } catch (error) {
        this.closing = Promise.reject(error);
      }
      void this.closing.catch(() => undefined);
      await this.ports.driver.destroy();
      return stoppedAt;
    })();
    this.stopping = stopping;
    void stopping.catch(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    return stopping;
  }
  private async state(): Promise<SessionState> {
    return (
      (await this.ports.storage.get<SessionState>(SESSION_KEY)) ?? {
        state: "cold",
        phase: "idle",
        failure: null,
        failedAt: null,
        fence: null,
        applied: null,
        plan: null,
        planHash: null,
        region: null,
        lastActivityAt: 0,
      }
    );
  }
  private async phase(phase: SessionState["phase"], operation: AbortController): Promise<void> {
    this.assertActive(operation);
    const state = await this.state();
    this.assertActive(operation);
    await this.ports.storage.put(SESSION_KEY, {
      ...state,
      phase,
      failure: null,
      failureCode: null,
      failedAt: null,
    });
  }
  private async current(fence: PreviewRuntimeFence): Promise<PreviewRuntimeRecord> {
    const record = await this.ports.core.authorizeRuntime(fence);
    if (!record || record.retirement !== "none") throw new Error("preview_scope_unavailable");
    return record;
  }
  private async recordApplied(
    fence: PreviewRuntimeFence,
    source: SourceVersion,
    database: PreviewSourceDatabase,
    operation: AbortController,
  ): Promise<PreviewRuntimeRecord> {
    let current = await this.current(fence);
    for (;;) {
      const target = current.targetSource;
      if (
        !target ||
        target.sequence < source.sequence ||
        target.sourceConnectionId !== source.sourceConnectionId ||
        target.sourceGeneration !== source.sourceGeneration
      )
        throw new Error("preview_source_superseded");
      try {
        this.assertActive(operation);
        const result = await this.ports.core.recordAppliedSource({
          ...fence,
          expectedRowVersion: current.rowVersion,
          source,
          database,
        });
        this.assertActive(operation);
        return result;
      } catch (error) {
        this.assertActive(operation);
        const next = await this.current(fence);
        if (next.rowVersion <= current.rowVersion) throw error;
        current = next;
      }
    }
  }
  private async recordReady(
    fence: PreviewRuntimeFence,
    operation: AbortController,
  ): Promise<PreviewRuntimeRecord> {
    let current = await this.current(fence);
    for (;;) {
      try {
        this.assertActive(operation);
        const result = await this.ports.core.recordState({
          ...fence,
          expectedRowVersion: current.rowVersion,
          state: "ready",
        });
        this.assertActive(operation);
        return result;
      } catch (error) {
        this.assertActive(operation);
        const next = await this.current(fence);
        if (next.rowVersion <= current.rowVersion) throw error;
        current = next;
      }
    }
  }
  private async publishBackup(
    fence: PreviewRuntimeFence,
    backup: BackupMetadata | null,
    operation: AbortController,
  ): Promise<number | undefined> {
    let record = await this.current(fence);
    for (;;) {
      // A checkpoint lives exactly as long as its preview.
      const expiry = Date.parse(record.expiresAt);
      try {
        this.assertActive(operation);
        await this.ports.core.recordBackup({
          ...fence,
          expectedRowVersion: record.rowVersion,
          backup:
            backup === null
              ? null
              : {
                  handle: backup.record.id,
                  source: backup.source,
                  expiresAt: new Date(expiry).toISOString(),
                },
        });
        this.assertActive(operation);
        return backup === null ? undefined : expiry;
      } catch (error) {
        this.assertActive(operation);
        const next = await this.current(fence);
        if (next.rowVersion <= record.rowVersion) throw error;
        record = next;
      }
    }
  }
  private async acknowledgeDeletes(fence: PreviewRuntimeFence): Promise<void> {
    await this.ports.backups.retryDeletes();
    const deleted = new Set(await this.ports.backups.deletedHandles());
    const pending = await this.ports.core.listBackupCleanup(fence);
    for (const item of pending) {
      if (!deleted.has(item.handle)) throw new Error("preview_backup_reconciliation_required");
      await this.ports.core.acknowledgeBackupCleanup({
        ...fence,
        cleanupId: item.cleanupId,
        handle: item.handle,
      });
      await this.ports.backups.acknowledgeDeleted(item.handle);
    }
  }
  private async arm(): Promise<void> {
    const state = await this.state();
    const run = await this.ports.storage.get<Run>(RUN_KEY);
    const candidates: number[] = [];
    if (run) candidates.push(run.holdAt + HOLD_MS);
    if (state.state === "ready") candidates.push(state.lastActivityAt + IDLE_MS);
    const target = (await this.ports.storage.get<number>(TARGET_KEY)) ?? 0;
    if (state.state === "ready" && state.applied && target > state.applied.sequence)
      candidates.push(this.now() + 2_000);
    const backup = await this.ports.backups.current(this.now()).catch(() => null);
    if (backup) candidates.push(backup.expiresAt);
    // The deadline stops a running VM without waiting for the cleanup sweep.
    const expiresAt = await this.ports.storage.get<number>(EXPIRY_KEY);
    if (
      typeof expiresAt === "number" &&
      expiresAt > this.now() &&
      (run || state.state === "starting" || state.state === "ready")
    )
      candidates.push(expiresAt);
    if (candidates.length)
      await this.ports.storage.setAlarm(Math.max(this.now() + 1, Math.min(...candidates)));
    else await this.ports.storage.deleteAlarm();
  }

  public async status(): Promise<SessionState & { restartPending: boolean }> {
    return { ...(await this.state()), restartPending: this.restartPending !== null };
  }

  /** The capability origin is kept in memory only; an ingress request reestablishes it. */
  public async rememberOrigin(origin: string, synchronize = true): Promise<void> {
    this.publicOrigin = origin;
    if (!synchronize) return;
    const state = await this.state();
    const target = (await this.ports.storage.get<number>(TARGET_KEY)) ?? 0;
    if (state.state === "ready" && state.applied && target > state.applied.sequence)
      this.ports.waitUntil(this.synchronize());
  }

  private async recoverIntent(): Promise<void> {
    const stopped = await this.ports.storage.get<PreviewRuntimeFence | null>(STOP_KEY);
    if (stopped) {
      const scope = await this.ports.core.getCleanupState({ previewId: stopped.previewId });
      if (
        scope &&
        scope.runtimeGeneration === stopped.runtimeGeneration &&
        scope.tokenGeneration === stopped.tokenGeneration &&
        scope.retirement === "none"
      )
        await this.ports.core.recordStopped(stopped);
      await this.ports.storage.put(STOP_KEY, null);
    }
    const intent = await this.ports.storage.get<RunIntent | null>(INTENT_KEY);
    if (!intent) return;
    const known = await this.ports.storage.get<Run | null>(RUN_KEY);
    if (!known) {
      let result: Awaited<ReturnType<ProjectPreviewRuntime["reserveUsage"]>>;
      try {
        result = await this.reserveIntent(intent);
      } catch (error) {
        if (reservationRejected(error)) return;
        throw error;
      }
      const preview = result.preview;
      const fence = {
        previewId: preview.previewId,
        runtimeGeneration: preview.runtimeGeneration,
        tokenGeneration: preview.tokenGeneration,
      };
      await this.ports.storage.put(RUN_KEY, {
        fence,
        intervalId: intent.intervalId,
        applicationId: intent.applicationId,
        startedAt: null,
        holdSequence: 1,
        holdAt: intent.startedAt,
      } satisfies Run);
    }
    await this.ports.storage.put(INTENT_KEY, null);
    await this.stopRun();
  }

  private async reserveIntent(intent: RunIntent) {
    try {
      return await this.ports.core.reserveUsage({
        ...intent.fence,
        expectedRowVersion: intent.rowVersion,
        intervalId: intent.intervalId,
        applicationId: intent.applicationId,
        seconds: 60,
        holdSequence: 1,
        start: true,
      });
    } catch (error) {
      // Core checks an exact interval replay before its version/credit checks. These
      // rejections prove no reservation committed; unknown replies retain the intent.
      if (reservationRejected(error)) await this.ports.storage.put(INTENT_KEY, null);
      throw error;
    }
  }

  /** Notifications are durable before acknowledgement and never wake a sleeping actor. */
  public async sourceChanged(sequence: number): Promise<{ synchronization: Promise<void> }> {
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("preview_source_invalid");
    const old = (await this.ports.storage.get<number>(TARGET_KEY)) ?? 0;
    const accepted = sequence > old;
    if (accepted) await this.ports.storage.put(TARGET_KEY, sequence);
    const state = await this.state();
    if (state.fence)
      this.ports.waitUntil(
        this.serial(async () => {
          const scope = await this.ports.core.getCleanupState({
            previewId: (state.fence as PreviewRuntimeFence).previewId,
          });
          if (scope?.retirement === "none" && scope.backupExpiresAt)
            await this.ports.backups.synchronizeExpiry(Date.parse(scope.backupExpiresAt));
          const latest = await this.state();
          if (accepted && latest.state === "ready")
            await this.ports.storage.put(SESSION_KEY, { ...latest, lastActivityAt: this.now() });
          await this.arm();
        }),
      );
    if (state.state === "ready") {
      await this.arm();
      const synchronization = this.synchronize();
      this.ports.waitUntil(synchronization);
      return { synchronization };
    }
    return { synchronization: this.queue };
  }

  public async wake(fence: PreviewRuntimeFence, publicOrigin: string): Promise<void> {
    this.publicOrigin = publicOrigin;
    let failurePhase: SessionState["phase"] = "admission";
    let installTimedOut = false;
    let failureSequence: number | null = null;
    try {
      return await this.serial(async () => {
        await this.recoverIntent();
        const recovered = await this.ports.core.getCleanupState({ previewId: fence.previewId });
        if (
          recovered &&
          recovered.retirement === "none" &&
          recovered.tokenGeneration === fence.tokenGeneration
        )
          fence = { ...fence, runtimeGeneration: recovered.runtimeGeneration };
        let state = await this.state();
        let current = await this.current(fence);
        // An actor that ran before the deadline existed learns it on its next wake.
        await this.ports.storage.put(EXPIRY_KEY, Date.parse(current.expiresAt));
        if (
          state.state === "ready" &&
          this.ports.driver.running() &&
          state.fence &&
          state.fence.runtimeGeneration === fence.runtimeGeneration &&
          state.fence.tokenGeneration === fence.tokenGeneration
        ) {
          await this.touchCurrent(state);
          return;
        }
        if (state.state === "starting" || state.state === "ready" || this.ports.driver.running()) {
          await this.stopRun();
          current = await this.current(fence);
        }
        failureSequence = current.targetSource?.sequence ?? null;
        await this.ports.storage.put(EXPIRY_KEY, Date.parse(current.expiresAt));
        const operation = this.beginOperation();
        try {
          if (!current.targetSource) throw new Error("preview_source_unavailable");
          await this.ports.reconcileBackup();
          await this.phase("admission", operation);
          const applicationId = await this.ports.driver.ensureUsageAuthority();
          const now = this.now();
          this.assertActive(operation);
          current = await this.ports.core.renewActivity({
            ...fence,
            expectedRowVersion: current.rowVersion,
            occurredAt: new Date(now).toISOString(),
          });
          const intervalId = crypto.randomUUID();
          // Persist intent before reservation so a lost RPC reply cannot silently create another run.
          const intent: RunIntent = {
            fence,
            intervalId,
            applicationId,
            rowVersion: current.rowVersion,
            startedAt: now,
          };
          this.assertActive(operation);
          await this.ports.storage.put(INTENT_KEY, intent);
          const reservation = await this.reserveIntent(intent);
          this.assertActive(operation);
          current = reservation.preview;
          const runtimeFence = {
            previewId: current.previewId,
            runtimeGeneration: current.runtimeGeneration,
            tokenGeneration: current.tokenGeneration,
          };
          const run: Run = {
            fence: runtimeFence,
            intervalId,
            applicationId,
            startedAt: null,
            holdSequence: 1,
            holdAt: now,
          };
          this.assertActive(operation);
          await this.ports.storage.put(RUN_KEY, run);
          await this.ports.storage.put(INTENT_KEY, null);
          state = {
            state: "starting",
            phase: "source",
            failure: null,
            failedAt: null,
            fence: runtimeFence,
            applied: null,
            plan: null,
            planHash: null,
            region: current.region,
            lastActivityAt: now,
          };
          this.assertActive(operation);
          await this.ports.storage.put(SESSION_KEY, state);
          await this.arm();
          try {
            failurePhase = "backup";
            await this.ports.backups.reconcileHandoff((value) =>
              this.publishBackup(runtimeFence, value, operation),
            );
            await this.acknowledgeDeletes(runtimeFence);
            let backup = await this.ports.backups.current(now);
            if (
              backup &&
              (backup.source.sourceConnectionId !== current.targetSource?.sourceConnectionId ||
                backup.source.sourceGeneration !== current.targetSource?.sourceGeneration)
            )
              backup = null;
            let from = backup?.source ?? null;
            failurePhase = "source";
            await this.phase("source", operation);
            const source = await this.ports.source.previewDiff({
              previewId: current.previewId,
              runtimeGeneration: current.runtimeGeneration,
              tokenGeneration: current.tokenGeneration,
              from,
              to: current.targetSource as SourceVersion,
            });
            if (source.from === null) {
              backup = null;
              from = null;
            }
            if (source.inspection.frameworkPlan.auth.provider === "omh-native")
              failurePhase = "native_auth";
            await this.ports.driver.ensurePrepared(runtimeFence, source);
            failurePhase = "container";
            await this.phase("container", operation);
            if ((await this.ports.driver.ensureUsageAuthority()) !== applicationId)
              throw new Error("preview_usage_identity_changed");
            await this.meter(async () => {
              this.assertActive(operation);
              const active = await this.ports.storage.get<Run | null>(RUN_KEY);
              if (!active || active.intervalId !== intervalId)
                throw new Error("preview_usage_fenced");
              this.assertActive(operation);
              await this.ports.storage.put(RUN_KEY, { ...active, startedAt: this.now() });
            });
            this.assertActive(operation);
            this.stopping = null;
            this.closing = null;
            await this.guest(operation, (signal) =>
              this.ports.driver.start(runtimeFence, intervalId, source, publicOrigin, signal),
            );
            await this.guest(operation, (signal) => this.ports.driver.prepareWorkspace(signal));
            if (backup) {
              failurePhase = "restore";
              await this.phase("restore", operation);
              await this.guest(operation, () => this.ports.backups.restore(now));
              await this.guest(operation, (signal) => this.ports.driver.prepareWorkspace(signal));
            }
            failurePhase = "apply";
            await this.phase("apply", operation);
            await this.guest(operation, (signal) =>
              applySourceDelta(source, from, this.writer(signal), true),
            );
            await this.guest(operation, (signal) =>
              this.ports.driver.prepareCaches(
                source.inspection.frameworkPlan.applicationRoot,
                signal,
              ),
            );
            current = await this.recordApplied(runtimeFence, source.to, source.database, operation);
            if (!backup || source.dependenciesChanged) {
              failurePhase = "install";
              await this.phase("install", operation);
              await this.guest(
                operation,
                (signal) => this.ports.driver.install(source, signal),
                "preview_install_timeout",
              );
              failurePhase = "backup";
              await this.phase("backup", operation);
              await this.guest(operation, () =>
                this.ports.backups.checkpoint(
                  source.to,
                  Date.parse(current.lastActivityAt),
                  (value) => this.publishBackup(runtimeFence, value, operation),
                ),
              );
              await this.acknowledgeDeletes(runtimeFence);
            }
            failurePhase = "configuration";
            await this.phase("configuration", operation);
            await this.guest(operation, (signal) =>
              this.ports.driver.prepare(source, publicOrigin, signal),
            );
            await this.guest(operation, (signal) =>
              this.ports.driver.updateSource(runtimeFence, source, publicOrigin, signal),
            );
            failurePhase = "server";
            await this.phase("server", operation);
            await this.guest(operation, (signal) => this.ports.driver.serve(publicOrigin, signal));
            current = await this.recordReady(runtimeFence, operation);
            state = {
              state: "ready",
              phase: "ready",
              failure: null,
              failedAt: null,
              fence: runtimeFence,
              applied: source.to,
              plan: source.inspection.frameworkPlan,
              planHash: source.inspection.buildPlanSha256,
              region: current.region,
              lastActivityAt: now,
            };
            this.assertActive(operation);
            await this.ports.storage.put(SESSION_KEY, state);
            this.assertActive(operation);
            this.running = operation;
            await this.arm();
            if (current.targetSource && current.targetSource.sequence > source.to.sequence)
              this.ports.waitUntil(this.synchronize());
          } catch (error) {
            installTimedOut =
              failurePhase === "install" &&
              error instanceof Error &&
              error.message === "preview_install_timeout";
            if (installTimedOut) void this.abortRun().catch(() => undefined);
            else await this.stopRun().catch(() => undefined);
            throw error;
          }
        } finally {
          this.endOperation(operation);
        }
      });
    } catch (error) {
      try {
        const failure = classifyWakeFailure(failurePhase, error);
        const state = await this.state();
        if (
          state.state !== "ready" &&
          !(error instanceof Error && error.message === "preview_operation_cancelled")
        ) {
          const typed = classifyPreviewFailure(failurePhase, error);
          await this.ports.storage.put(SESSION_KEY, {
            ...state,
            phase: "failed",
            failure,
            failedAt: failurePhase,
            failureCode: typed?.code ?? null,
          });
          // Core, not the actor's private storage, is what the tools read; best effort, the next start retries.
          if (typed)
            try {
              await this.ports.core.recordFailure({
                ...(failurePhase === "admission" ? fence : (state.fence ?? fence)),
                code: typed.code,
                detail: typed.detail,
                sourceSequence: failureSequence,
              });
            } catch {
              /* The recorded failure is a courtesy; the original error still reaches the caller. */
            }
        }
      } finally {
        // Persist the install deadline even when native teardown is slow.
        if (installTimedOut) this.ports.waitUntil(this.stopRun().catch(() => undefined));
      }
      throw error;
    }
  }

  public touch(): Promise<void> {
    return this.serial(() => this.touchCurrent());
  }

  private async touchCurrent(state?: SessionState): Promise<void> {
    const selected = state ?? (await this.state());
    if (selected.state !== "ready" || !selected.fence) return;
    const now = this.now();
    const current = await this.current(selected.fence);
    if ((await this.ports.storage.get(EXPIRY_KEY)) === undefined)
      await this.ports.storage.put(EXPIRY_KEY, Date.parse(current.expiresAt));
    await this.ports.core.renewActivity({
      ...selected.fence,
      expectedRowVersion: current.rowVersion,
      occurredAt: new Date(now).toISOString(),
    });
    await this.ports.storage.put(SESSION_KEY, { ...selected, lastActivityAt: now });
    await this.arm();
  }

  public async synchronize(): Promise<void> {
    let restart: { fence: PreviewRuntimeFence; origin: string } | null = null;
    const restartMarker = {};
    const pending = this.serial(async () => {
      let state = await this.state();
      if (
        state.state !== "ready" ||
        !state.fence ||
        !state.applied ||
        !this.publicOrigin ||
        !this.ports.driver.running()
      )
        return;
      const operation = this.beginOperation();
      try {
        for (;;) {
          this.assertActive(operation);
          const fence = state.fence as PreviewRuntimeFence,
            applied = state.applied as SourceVersion,
            origin = this.publicOrigin as string;
          const current = await this.current(fence);
          const target = current.targetSource;
          if (!target || target.sequence <= applied.sequence) break;
          const sameIdentity =
            target.sourceConnectionId === applied.sourceConnectionId &&
            target.sourceGeneration === applied.sourceGeneration;
          if (!sameIdentity) {
            restart = { fence, origin };
            this.restartPending = restartMarker;
            await this.stopRun();
            break;
          }
          let source: PreviewSourceResult;
          try {
            source = await this.ports.source.previewDiff({
              previewId: current.previewId,
              runtimeGeneration: current.runtimeGeneration,
              tokenGeneration: current.tokenGeneration,
              from: applied,
              to: target,
            });
          } catch (error) {
            // A newer accepted target can supersede an immutable fetch before it writes anything.
            const latest = await this.current(fence);
            if (
              latest.targetSource &&
              latest.targetSource.sequence > target.sequence &&
              latest.targetSource.sourceConnectionId === target.sourceConnectionId &&
              latest.targetSource.sourceGeneration === target.sourceGeneration
            )
              continue;
            // A refused save must be visible while the previous version keeps running.
            const typed = classifyPreviewFailure("source", error);
            if (typed)
              try {
                await this.ports.core.recordFailure({
                  ...fence,
                  code: typed.code,
                  detail: typed.detail,
                  sourceSequence: target.sequence,
                });
              } catch {
                /* The original error still reaches the caller. */
              }
            throw error;
          }
          if (
            source.from === null ||
            source.dependenciesChanged ||
            source.inspection.buildPlanSha256 !== state.planHash
          ) {
            restart = { fence, origin };
            this.restartPending = restartMarker;
            await this.stopRun();
            break;
          }
          try {
            await this.ports.driver.ensurePrepared(fence, source);
          } catch (error) {
            if (
              error instanceof Error &&
              isNativeAuthPolicyFailure(error.message) &&
              source.inspection.frameworkPlan.auth.provider === "omh-native"
            ) {
              this.assertActive(operation);
              // Block the old revision while stopRun closes the run. A later wake can resume the stop.
              await this.ports.storage.put(SESSION_KEY, {
                ...state,
                state: "starting",
                phase: "failed",
                failedAt: "native_auth",
                failure: error.message,
              } satisfies SessionState);
              await this.stopRun();
            }
            throw error;
          }
          try {
            await this.guest(operation, (signal) =>
              applySourceDelta(source, applied, this.writer(signal), true),
            );
            // This acknowledges delivery of the accepted event, not the VM's executing code.
            const latest = await this.recordApplied(fence, target, source.database, operation);
            state = {
              ...state,
              applied: target,
              plan: source.inspection.frameworkPlan,
              planHash: source.inspection.buildPlanSha256,
            };
            this.assertActive(operation);
            await this.ports.storage.put(SESSION_KEY, state);
            if (latest.targetSource && latest.targetSource.sequence > target.sequence) continue;
            await this.guest(operation, (signal) =>
              this.ports.driver.updateSource(fence, source, origin, signal),
            );
            this.assertActive(operation);
            await this.touchCurrent(state);
          } catch (error) {
            await this.stopRun().catch(() => undefined);
            throw error;
          }
        }
      } finally {
        this.endOperation(operation);
      }
    });
    try {
      await pending;
      if (restart !== null) {
        const next: { fence: PreviewRuntimeFence; origin: string } = restart;
        await this.wake(next.fence, next.origin);
      }
    } finally {
      if (this.restartPending === restartMarker) this.restartPending = null;
    }
  }

  private async stopRun(alreadyStoppedAt?: number): Promise<void> {
    const stoppedAt = alreadyStoppedAt ?? (await this.abortRun());
    await this.meter(async () => {
      const run = await this.ports.storage.get<Run>(RUN_KEY);
      if (!run) return;
      await this.ports.core.closeUsage({
        previewId: run.fence.previewId,
        runtimeGeneration: run.fence.runtimeGeneration,
        intervalId: run.intervalId,
        activeMilliseconds: run.startedAt === null ? 0 : Math.max(0, stoppedAt - run.startedAt),
        containerStartAttempted: run.startedAt !== null,
      });
      await this.ports.storage.put(STOP_KEY, run.fence);
      await this.ports.storage.put(RUN_KEY, null);
      const state = await this.state();
      try {
        const scope = await this.ports.core.getCleanupState({ previewId: run.fence.previewId });
        if (
          scope &&
          scope.runtimeGeneration === run.fence.runtimeGeneration &&
          scope.tokenGeneration === run.fence.tokenGeneration &&
          scope.retirement === "none"
        )
          await this.ports.core.recordStopped(run.fence);
        await this.ports.storage.put(STOP_KEY, null);
      } finally {
        await this.ports.storage.put(SESSION_KEY, {
          ...state,
          state: state.applied ? "sleeping" : "cold",
        });
      }
    });
    await this.arm();
    await this.closing;
  }

  public async fence(fence: PreviewRuntimeFence, reason: "rotate" | "destroy"): Promise<void> {
    const current = await this.ports.core.getCleanupState({ previewId: fence.previewId });
    if (
      !current ||
      current.runtimeGeneration !== fence.runtimeGeneration ||
      current.tokenGeneration !== fence.tokenGeneration ||
      current.retirement !== (reason === "rotate" ? "rotating" : "destroying")
    )
      throw new Error("preview_fence_invalid");
    const stopping = this.abortRun();
    const draining = this.ports.driver.drainNative(fence, current.region);
    void draining.catch(() => undefined);
    const stoppedAt = await stopping;
    await this.serial(() => this.stopRun(stoppedAt));
    await draining;
    if (reason === "destroy")
      await this.serial(async () => {
        await this.ports.reconcileBackup();
        await this.ports.backups.deleteAll(async () => undefined);
        await this.acknowledgeDeletes(fence);
        await this.ports.storage.put(SESSION_KEY, {
          state: "cold",
          phase: "idle",
          failure: null,
          failedAt: null,
          fence: null,
          applied: null,
          plan: null,
          planHash: null,
          region: null,
          lastActivityAt: 0,
        });
      });
  }

  public async cleanupScope(fence: PreviewRuntimeFence): Promise<string | null> {
    const key = "product-scope-cleanup-intent-v1";
    const saved = await this.ports.storage.get<{
      fence: PreviewRuntimeFence;
      handle: string | null;
    } | null>(key);
    const matches =
      saved &&
      saved.fence.previewId === fence.previewId &&
      saved.fence.runtimeGeneration === fence.runtimeGeneration &&
      saved.fence.tokenGeneration === fence.tokenGeneration;
    const current = await this.ports.core.getCleanupState({ previewId: fence.previewId });
    if (
      !current ||
      current.runtimeGeneration !== fence.runtimeGeneration ||
      current.tokenGeneration !== fence.tokenGeneration ||
      current.retirement !== "destroying"
    )
      throw new Error("preview_fence_invalid");
    // A returned SDK handle may still be awaiting handoff while Core pins its predecessor.
    // Re-read Core even for a saved intent so an old actor-selected handle can recover.
    const handle = current.backupHandle;
    if (!matches || saved.handle !== handle) await this.ports.storage.put(key, { fence, handle });
    await this.fence(fence, "destroy");
    return handle;
  }

  /** Core has already claimed this exact expired handle before the SDK object is removed. */
  public async expireBackup(fence: PreviewRuntimeFence): Promise<void> {
    await this.serial(async () => {
      const current = await this.ports.backups.current(0);
      if (current && current.expiresAt <= this.now())
        await this.ports.backups.expire(this.now(), current.generation, async () => undefined);
      await this.acknowledgeDeletes(fence);
      await this.arm();
    });
  }

  public async alarm(): Promise<{ synchronization: Promise<void> }> {
    await this.meter(async () => {
      const run = await this.ports.storage.get<Run>(RUN_KEY);
      if (!run || this.now() < run.holdAt + HOLD_MS) return;
      const current = await this.current(run.fence);
      const holdSequence = run.holdSequence + 1;
      await this.ports.core.reserveUsage({
        ...run.fence,
        expectedRowVersion: current.rowVersion,
        intervalId: run.intervalId,
        applicationId: run.applicationId,
        seconds: 60,
        holdSequence,
        start: false,
      });
      await this.ports.storage.put(RUN_KEY, { ...run, holdSequence, holdAt: this.now() });
    }).catch(async () => {
      const stoppedAt = await this.abortRun();
      await this.serial(() => this.stopRun(stoppedAt));
    });
    const state = await this.state();
    if (
      (state.state === "ready" && !this.ports.driver.running()) ||
      (state.state === "starting" && isNativeAuthPolicyFailure(state.failure))
    ) {
      const stoppedAt = await this.abortRun();
      await this.serial(() => this.stopRun(stoppedAt));
      return { synchronization: this.queue };
    }
    const expiresAt = await this.ports.storage.get<number>(EXPIRY_KEY);
    if (
      (state.state === "ready" && this.now() >= state.lastActivityAt + IDLE_MS) ||
      ((state.state === "ready" || state.state === "starting") &&
        typeof expiresAt === "number" &&
        this.now() >= expiresAt)
    ) {
      const stoppedAt = await this.abortRun();
      await this.serial(() => this.stopRun(stoppedAt));
    }
    const target = (await this.ports.storage.get<number>(TARGET_KEY)) ?? 0;
    let synchronization: Promise<void>;
    if (state.state === "ready" && state.applied && target > state.applied.sequence) {
      synchronization = this.synchronize();
      this.ports.waitUntil(synchronization);
    } else synchronization = this.queue;
    await this.arm();
    return { synchronization };
  }
}
