import { expect, it, vi } from "vitest";
import type { Attempt, Claim, DurableStorage, FilePort, GuestProcess } from "../src/wire.js";
vi.mock("cloudflare:workers", () => {
  class Runtime {
    protected env: unknown;
    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  }
  return { WorkerEntrypoint: Runtime, DurableObject: Runtime, WorkflowEntrypoint: Runtime };
});
import worker, { JobAttempt, JobExecutor, JobInvocation } from "../src/worker-main.js";
import { ContainerGuest } from "../src/guest.js";

it("delivers a private workflow through the version's jurisdiction and streams only scoped input and output", async () => {
  const scope = { organizationId: "org", projectId: "project", environmentId: "dev" };
  const attempt: Attempt = { scope, runId: "run", generation: 1 };
  const sha = "sha256:" + "a".repeat(64);
  const image = "registry.cloudflare.com/account/job@" + sha;
  const claim: Claim = {
    versionId: "v1",
    region: "eu",
    state: "starting",
    entrypoint: ["/app/transform"],
    imageDigest: sha,
    parametersRef: "options",
    inputRefs: ["file"],
    maxRuntimeSeconds: 60,
    launchDeadline: new Date(Date.now() + 30000).toISOString(),
  };
  const db = new Map();
  const storage: DurableStorage = {
    async get(k) {
      return db.get(k);
    },
    async put(k, v) {
      db.set(k, structuredClone(v));
    },
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
  };
  let running = false,
    seenInput = "",
    seenManifest = "";
  const buffer = (s: string) => new Blob([s]).stream();
  const commands: string[][] = [];
  const container = {
    get running() {
      return running;
    },
    images: { job: image },
    start: vi.fn(() => {
      running = true;
    }),
    async inspect() {
      return running ? { image } : null;
    },
    signal: vi.fn((signo: number) => {
      expect(signo).toBe(15);
      running = false;
    }),
    monitor: vi.fn(async () => {}),
    destroy: vi.fn(async () => {
      running = false;
    }),
    async exec(
      argv: string[],
      options: { stdin?: ReadableStream<Uint8Array> },
    ): Promise<GuestProcess> {
      commands.push(argv);
      if (argv[1] === "input") seenInput = await new Response(options.stdin).text();
      if (argv[1] === "manifest") seenManifest = await new Response(options.stdin).text();
      return {
        exitCode: Promise.resolve(0),
        stdout:
          argv[1] === "outputs"
            ? buffer(
                JSON.stringify({
                  outputs: [{ path: "result.pdf", media_type: "application/pdf", size_bytes: 6 }],
                }),
              )
            : argv[1] === "output"
              ? buffer("result")
              : null,
      };
    },
  };
  let output = "";
  const files: FilePort = {
    readInput: vi.fn(async () => new Response("input")),
    readParameters: vi.fn(async () => Response.json({ quality: 90 })),
    stageOutput: vi.fn(async (_cmd, stream) => {
      output = await new Response(stream).text();
      return { fileRef: "output-ref" };
    }),
  };
  const core = {
    claimAttempt: vi.fn(async () => claim),
    markRunning: vi.fn(async () => ({
      state: "running",
      runDeadline: new Date(Date.now() + 60000).toISOString(),
    })),
    getAttempt: vi.fn(async () => ({ state: "running" })),
    finishAttempt: vi.fn(async () => ({ state: "succeeded" })),
  };
  const zone = { idFromName: vi.fn((s: string) => s), get: () => obj };
  const env = {
    JOB_SCOPE: { ...scope, versionId: "v1", region: "eu" as const, imageDigest: sha },
    JOB_AUTHORITY: core,
    JOB_FILES: files,
    JOB_ATTEMPTS: { jurisdiction: vi.fn(() => zone) },
  };
  const tasks: Promise<unknown>[] = [];
  const context = {
    id: { jurisdiction: "eu" },
    container,
    storage,
    waitUntil(p: Promise<unknown>) {
      tasks.push(p);
    },
  };
  const obj: JobAttempt = new JobAttempt(context, env);
  const lifecycle = new JobExecutor(context, env),
    workflow = new JobInvocation(context, env);
  const step = { do: <T>(_label: string, f: () => Promise<T>) => f() };
  expect(worker.fetch().status).toBe(404);
  expect(await lifecycle.observe(attempt)).toEqual({ phase: "absent" });
  await workflow.run({ payload: { ...attempt, action: "start" } }, step);
  await Promise.all(tasks);
  expect(output).toBe("result");
  expect(JSON.parse(seenManifest)).toEqual({
    inputs: [{ path: "0" }],
    parameters: { quality: 90 },
  });
  expect(seenInput).toBe("input");
  expect(commands).toContainEqual(["/omh-job-io", "run", "/app/transform"]);
  expect(files.stageOutput).toHaveBeenCalledWith(
    { ...attempt, ordinal: 0, mediaType: "application/pdf", sizeBytes: 6 },
    expect.any(ReadableStream),
  );
  expect(core.finishAttempt).toHaveBeenCalledWith(
    expect.objectContaining({ outputRefs: ["output-ref"], stopObserved: true }),
  );
  await lifecycle.start(attempt);
  await lifecycle.cancel(attempt);
  await workflow.run({ payload: { ...attempt, action: "cancel" } }, step);
  await obj.alarm();
  expect(await workflow.run({ payload: { ...attempt, action: "observe" } }, step)).toEqual({
    phase: "done",
  });
  expect(container.start).toHaveBeenCalledTimes(1);
  expect(container.signal).toHaveBeenCalledWith(15);
  expect(container.monitor).toHaveBeenCalledOnce();
  expect(container.destroy).not.toHaveBeenCalled();
  // An uncooperative guest remains alive through the grace period. Neither
  // signalling nor the expiry itself counts as verified termination.
  vi.useFakeTimers();
  try {
    running = true;
    container.signal.mockImplementationOnce(() => {});
    const monitoring = Promise.withResolvers<true>();
    container.monitor.mockImplementationOnce(() => {
      monitoring.resolve(true);
      return new Promise<void>(() => {});
    });
    const guest = new ContainerGuest(container, files);
    const stopping = guest.destroy();
    await monitoring.promise;
    await vi.advanceTimersByTimeAsync(1999);
    expect(container.destroy).not.toHaveBeenCalled();
    expect(await guest.stopped()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(await guest.stopped()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  expect(env.JOB_ATTEMPTS.jurisdiction).toHaveBeenCalledWith("eu");
  expect(zone.idFromName).toHaveBeenCalledWith("run/1");
  expect(() => lifecycle.start({ ...attempt, scope: { ...scope, projectId: "outsider" } })).toThrow(
    "invalid_job_attempt",
  );
  expect(() => new JobAttempt({ ...context, id: { jurisdiction: "us" } }, env)).toThrow(
    "wrong_job_jurisdiction",
  );
});
