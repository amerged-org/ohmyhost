import {
  CustomerJobError,
  type Attempt,
  type Claim,
  type Completion,
  type CorePort,
  type DurableStorage,
  type Guest,
  type Outcome,
  type VersionScope,
} from "./wire.js";

const RECORD = "attempt";
const RECHECK_MS = 5_000;
const MAX_RUNTIME_MS = 60_000;
const MAX_LAUNCH_MS = 60_000;
async function deadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("job_observation_timeout")), RECHECK_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Phase = "preparing" | "starting" | "running" | "stopping" | "settling" | "done";
interface RecordState {
  attempt: Attempt;
  phase: Phase;
  deadline: number;
  startedAt: number | null;
  completion: Completion | null;
}

function matches(attempt: Attempt, scope: VersionScope): boolean {
  return (
    attempt.scope.organizationId === scope.organizationId &&
    attempt.scope.projectId === scope.projectId &&
    attempt.scope.environmentId === scope.environmentId
  );
}

function executable(claim: Claim, scope: VersionScope): boolean {
  return (
    claim?.versionId === scope.versionId &&
    claim.region === scope.region &&
    claim.imageDigest === scope.imageDigest &&
    Number.isInteger(claim.maxRuntimeSeconds) &&
    claim.maxRuntimeSeconds > 0 &&
    claim.maxRuntimeSeconds * 1000 <= MAX_RUNTIME_MS &&
    Number.isFinite(Date.parse(claim.launchDeadline)) &&
    Array.isArray(claim.entrypoint) &&
    claim.entrypoint.length > 0 &&
    claim.entrypoint.length <= 64 &&
    claim.entrypoint.every(
      (x) => typeof x === "string" && x.length > 0 && x.length <= 2048 && !x.includes("\0"),
    ) &&
    Array.isArray(claim.inputRefs) &&
    claim.inputRefs.length <= 16 &&
    claim.inputRefs.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200) &&
    (claim.parametersRef === null ||
      (typeof claim.parametersRef === "string" &&
        claim.parametersRef.length > 0 &&
        claim.parametersRef.length <= 200))
  );
}

/** Short state updates serialize. Provider I/O and guest execution stay outside that queue, so cancellation can interrupt a blocked file transfer. */
export class JobController {
  private updates: Promise<void> = Promise.resolve();
  private execution: AbortController | null = null;
  private finishing: Promise<void> | null = null;

  constructor(
    private readonly scope: VersionScope,
    private readonly storage: DurableStorage,
    private readonly core: CorePort,
    private readonly guest: Guest,
    private readonly defer: (task: Promise<void>) => void,
  ) {}

  private change<T>(callback: () => Promise<T>): Promise<T> {
    const work = this.updates.then(callback);
    this.updates = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  private async record(attempt: Attempt): Promise<RecordState | undefined> {
    if (
      !matches(attempt, this.scope) ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(attempt.runId) ||
      !Number.isSafeInteger(attempt.generation) ||
      attempt.generation < 1
    )
      throw new Error("invalid_job_attempt");
    const r = await this.storage.get<RecordState>(RECORD);
    if (r && (r.attempt.runId !== attempt.runId || r.attempt.generation !== attempt.generation))
      throw new Error("wrong_job_attempt");
    return r;
  }
  private async persist(record: RecordState): Promise<void> {
    await this.storage.put(RECORD, record);
    if (record.phase === "done") await this.storage.deleteAlarm();
    else
      await this.storage.setAlarm(
        Math.max(Date.now() + 1, Math.min(Date.now() + RECHECK_MS, record.deadline)),
      );
  }
  async start(attempt: Attempt): Promise<void> {
    await this.change(async () => {
      if (await this.record(attempt)) return;
      // An alarm precedes the record so a crash cannot strand a running guest.
      await this.storage.setAlarm(Date.now() + RECHECK_MS);
      await this.persist({
        attempt,
        phase: "preparing",
        completion: null,
        startedAt: null,
        deadline: Date.now() + MAX_LAUNCH_MS,
      });
      const active = new AbortController();
      this.execution = active;
      this.defer(
        this.drive(attempt, active).finally(() => {
          this.execution = null;
        }),
      );
    });
  }
  async observe(attempt: Attempt): Promise<{ phase: Phase | "absent" }> {
    return { phase: (await this.record(attempt))?.phase ?? "absent" };
  }
  private async drive(attempt: Attempt, active: AbortController): Promise<void> {
    try {
      const claim = await this.core.claimAttempt(attempt);
      if (claim?.state === "cancelling" || claim?.state === "cancelled") {
        await this.stop(attempt, "cancelled");
        return;
      }
      if (!executable(claim, this.scope) || claim.state !== "starting")
        throw new Error("unavailable_job_version");
      const shouldRun = await this.change(async () => {
        const r = await this.record(attempt);
        if (!r || r.phase !== "preparing") return false;
        r.deadline = Math.min(r.deadline, Date.parse(claim.launchDeadline));
        if (r.deadline <= Date.now()) throw new Error("job_launch_timeout");
        r.phase = "starting";
        await this.persist(r);
        this.guest.start(claim.imageDigest);
        return true;
      });
      if (!shouldRun) return;
      await this.guest.ready(active.signal);
      if (active.signal.aborted) return;
      const started = Date.now();
      const accepted = await this.core.markRunning(attempt);
      if (accepted.state === "cancelling" || accepted.state === "cancelled") {
        await this.stop(attempt, "cancelled");
        return;
      }
      const deadline = Date.parse(accepted.runDeadline ?? "");
      if (accepted.state !== "running" || !Number.isFinite(deadline))
        throw new Error("unavailable_job_deadline");
      const allowed = await this.change(async () => {
        const r = await this.record(attempt);
        if (!r || r.phase !== "starting") return false;
        r.startedAt = started;
        r.deadline = Math.min(deadline, started + claim.maxRuntimeSeconds * 1000);
        r.phase = "running";
        await this.persist(r);
        return true;
      });
      if (!allowed) return;
      if (deadline <= Date.now()) {
        await this.stop(attempt, "timed_out");
        return;
      }
      const outputs = await this.guest.execute(attempt, claim, active.signal);
      await this.stop(attempt, "succeeded", outputs);
    } catch (error) {
      await this.stop(
        attempt,
        error instanceof CustomerJobError ? "failed" : "infrastructure_failed",
      );
    }
  }
  async cancel(attempt: Attempt): Promise<void> {
    await this.stop(attempt, "cancelled");
  }

  private async stop(attempt: Attempt, outcome: Outcome, outputRefs: string[] = []): Promise<void> {
    await this.change(async () => {
      const now = Date.now();
      const r = (await this.record(attempt)) ?? {
        attempt,
        phase: "preparing",
        startedAt: null,
        completion: null,
        deadline: now + RECHECK_MS,
      };
      if (r.phase === "done" || r.phase === "settling") return;
      if (
        r.phase === "stopping" &&
        (outcome !== "cancelled" || r.completion?.outcome === "cancelled")
      )
        return;
      const timedOut = r.phase === "running" && now >= r.deadline && outcome !== "cancelled";
      const result = timedOut ? "timed_out" : outcome;
      const elapsedMs =
        result === "infrastructure_failed"
          ? null
          : r.startedAt === null
            ? 0
            : Math.max(0, Math.min(now, r.deadline) - r.startedAt);
      r.completion = {
        outcome: result,
        elapsedMs: r.completion ? r.completion.elapsedMs : elapsedMs,
        outputRefs: result === "succeeded" ? outputRefs : [],
      };
      r.phase = "stopping";
      r.deadline = now + RECHECK_MS;
      await this.persist(r);
      this.execution?.abort();
    });
    await this.finalize();
  }
  private async finalize(): Promise<void> {
    if (this.finishing) return this.finishing;
    this.finishing = this.deliver()
      .catch(() => {
        /* The durable alarm re-observes this same instance and retries the same settlement. */
      })
      .finally(() => {
        this.finishing = null;
      });
    return this.finishing;
  }
  private async deliver(): Promise<void> {
    let r = await this.storage.get<RecordState>(RECORD);
    if (!r || !r.completion || (r.phase !== "stopping" && r.phase !== "settling")) return;
    if (r.phase === "stopping") {
      await deadline(this.guest.destroy());
      if (!(await deadline(this.guest.stopped()))) return;
      await this.change(async () => {
        const latest = await this.storage.get<RecordState>(RECORD);
        if (!latest || latest.phase !== "stopping") return;
        latest.phase = "settling";
        latest.deadline = Date.now() + RECHECK_MS;
        await this.persist(latest);
      });
    }
    r = await this.storage.get<RecordState>(RECORD);
    if (!r || r.phase !== "settling" || !r.completion) return;
    try {
      const receipt = await deadline(
        this.core.finishAttempt({ ...r.attempt, ...r.completion, stopObserved: true }),
      );
      if (!["succeeded", "cancelled", "failed", "timed_out", "stale"].includes(receipt?.state))
        throw new Error("job_settlement_pending");
    } catch (error) {
      // Only Core's definitive generation fence can retire an old, confirmed-stopped attempt.
      if (!(error instanceof Error) || error.message !== "job_stale_attempt") throw error;
    }
    r.phase = "done";
    await this.persist(r);
  }
  async alarm(): Promise<void> {
    const r = await this.storage.get<RecordState>(RECORD);
    if (!r || r.phase === "done") return;
    // Rearm before any external request: uncertainty about a stop or response never drops the attempt.
    await this.storage.setAlarm(Date.now() + RECHECK_MS);
    if (r.phase === "settling" || r.phase === "stopping") {
      await this.finalize();
      return;
    }
    if (Date.now() >= r.deadline) {
      await this.stop(r.attempt, r.phase === "running" ? "timed_out" : "infrastructure_failed");
      return;
    }
    const current = await this.core.getAttempt(r.attempt);
    if (current.state === "cancelling" || current.state === "cancelled") {
      await this.cancel(r.attempt);
      return;
    }
    // No guest program is relaunched following DO eviction or unavailable execution state.
    if (!this.execution) {
      await this.stop(r.attempt, "infrastructure_failed");
      return;
    }
    await this.storage.setAlarm(Math.min(Date.now() + RECHECK_MS, r.deadline));
  }
}
