import { describe, expect, it, vi } from "vitest";
import { JobController } from "../src/controller.js";
import { collectOutputs } from "../src/files.js";
import type { Attempt, Claim, CorePort, DurableStorage, Guest, JobScope } from "../src/wire.js";

const scope: JobScope = { organizationId: "org", projectId: "project", environmentId: "dev" };
const attempt: Attempt = { scope, runId: "job-1", generation: 1 };
const digest = "sha256:" + "1".repeat(64);
const claim: Claim = {
  versionId: "v1",
  state: "starting",
  region: "eu",
  imageDigest: digest,
  entrypoint: ["python", "main.py"],
  inputRefs: [],
  parametersRef: null,
  maxRuntimeSeconds: 60,
  launchDeadline: new Date(Date.now() + 30000).toISOString(),
};
const pinned = { ...scope, versionId: "v1", region: "eu" as const, imageDigest: digest };
function fixture() {
  const records = new Map<string, unknown>();
  const storage: DurableStorage = {
    async get<T>(key: string) {
      return records.get(key) as T | undefined;
    },
    async put(key, v) {
      records.set(key, structuredClone(v));
    },
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
  };
  const core: CorePort = {
    claimAttempt: vi.fn(async () => claim),
    getAttempt: vi.fn(async () => ({ state: "running" })),
    markRunning: vi.fn(async () => ({
      state: "running",
      runDeadline: new Date(Date.now() + 60000).toISOString(),
    })),
    finishAttempt: vi.fn(async () => ({ state: "succeeded" })),
  };
  const guest: Guest = {
    start: vi.fn(),
    ready: vi.fn(async () => {}),
    execute: vi.fn(async () => ["opaque-output"]),
    destroy: vi.fn(async () => {}),
    stopped: vi.fn(async () => true),
  };
  const background: Promise<unknown>[] = [];
  const controller = new JobController(pinned, storage, core, guest, (p) => background.push(p));
  return { controller, core, guest, background, storage };
}
describe("one private execution per admitted generation", () => {
  it("persists a single start, delivers output after observed stop and replays an uncertain settlement", async () => {
    const { controller, core, guest, background } = fixture();
    vi.mocked(core.finishAttempt).mockRejectedValueOnce(Error("transport"));
    await controller.start(attempt);
    await controller.start(attempt);
    await Promise.all(background);
    expect(guest.start).toHaveBeenCalledTimes(1);
    expect(guest.destroy).toHaveBeenCalledOnce();
    expect(core.finishAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "succeeded",
        outputRefs: ["opaque-output"],
        stopObserved: true,
      }),
    );
    await controller.alarm();
    expect(core.finishAttempt).toHaveBeenCalledTimes(2);
    await controller.start(attempt);
    expect(guest.start).toHaveBeenCalledTimes(1);
  });
  it("destroys on cancel while execution is pending, fences late results and withholds settlement until stop", async () => {
    const { controller, core, guest, background } = fixture();
    let unblock!: () => void;
    const entered = new Promise<void>((resolve) => {
      vi.mocked(guest.execute).mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((r) => {
          unblock = r;
        });
        return ["late"];
      });
    });
    await controller.start(attempt);
    await entered;
    vi.useFakeTimers();
    try {
      vi.mocked(guest.destroy).mockImplementationOnce(() => new Promise<void>(() => {}));
      const cancelling = controller.cancel(attempt);
      await vi.advanceTimersByTimeAsync(5001);
      await cancelling;
    } finally {
      vi.useRealTimers();
    }
    vi.mocked(guest.stopped).mockResolvedValueOnce(false);
    await controller.cancel(attempt);
    expect(core.finishAttempt).not.toHaveBeenCalled();
    unblock();
    await Promise.all(background);
    await controller.alarm();
    expect(core.finishAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "cancelled", outputRefs: [], stopObserved: true }),
    );
    expect(core.finishAttempt).toHaveBeenCalledTimes(1);
  });
  it("rejects a changed image or scope before boot and enforces bounded unique output slots", async () => {
    const { controller, core, guest, background } = fixture();
    vi.mocked(core.claimAttempt).mockResolvedValueOnce({
      ...claim,
      imageDigest: "sha256:" + "f".repeat(64),
    });
    await controller.start(attempt);
    await Promise.all(background);
    expect(guest.start).not.toHaveBeenCalled();
    await expect(
      controller.start({ ...attempt, scope: { ...scope, projectId: "foreign" } }),
    ).rejects.toThrow();
    const files = { readInput: vi.fn(), readParameters: vi.fn(), stageOutput: vi.fn() };
    await expect(
      collectOutputs(
        attempt,
        { outputs: [{ path: "../wrong", media_type: "image/png" }] },
        vi.fn(),
        files,
      ),
    ).rejects.toThrow();
    await expect(
      collectOutputs(
        attempt,
        {
          outputs: [
            { path: "a", media_type: "image/png" },
            { path: "a", media_type: "image/png" },
          ],
        },
        vi.fn(),
        files,
      ),
    ).rejects.toThrow();
    const empty = fixture();
    vi.mocked(empty.guest.execute).mockImplementationOnce(() =>
      collectOutputs(attempt, { outputs: [] }, vi.fn(), files),
    );
    await empty.controller.start(attempt);
    await Promise.all(empty.background);
    expect(empty.core.finishAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", outputRefs: [], stopObserved: true }),
    );
    expect(await empty.controller.observe(attempt)).toEqual({ phase: "done" });
    expect(files.stageOutput).not.toHaveBeenCalled();
  });
});
