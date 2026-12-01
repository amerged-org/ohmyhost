import { describe, expect, it, vi } from "vitest";
import { createEnvironmentSecretCipherKeyring } from "../src/environment-secret-cipher.js";
import { createPreviewSurface } from "../src/preview-surface.js";
import type { PreviewCustomerRecord, ProductApiPreviewRuntime } from "@ohmyhost/contracts/previews";
import { createControlApi } from "../src/app.js";
import { API, BEARER, PROJECT_ID, routeDependencies } from "./helpers/app-routes-fixture.js";

const organizationId = "01J00000000000000000000001";
const projectId = "01J00000000000000000000002";
const environmentId = "01J00000000000000000000003";
const previewId = "01J00000000000000000000004";
const scope = {
  organizationId,
  projectId,
  environment: "prod" as const,
  principalId: "user:owner",
};
const record = {
  previewId,
  organizationId,
  projectId,
  environment: "prod",
  environmentId,
  dataEnvironmentId: environmentId,
  assignmentVersion: 1,
  billingEpochId: organizationId,
  ownershipVersion: 1,
  lifecycleVersion: 1,
  region: "eu",
  rowVersion: 1,
  runtimeGeneration: 1,
  tokenGeneration: 1,
  authGeneration: 1,
  state: "sleeping",
  targetSource: null,
  appliedSource: null,
  appliedDatabase: null,
  lastActivityAt: "2026-11-16T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000000Z",
  failure: null,
  paidUntil: null,
  retirement: "none",
} as const;
const savedSource = {
  sourceConnectionId: environmentId,
  sourceGeneration: 1,
  sequence: 2,
  commitSha: "a".repeat(40),
};
const previousSource = { ...savedSource, sequence: 1, commitSha: "b".repeat(40) };
const savedVersion = { sequence: savedSource.sequence, commit_sha: savedSource.commitSha };
const previousVersion = {
  sequence: previousSource.sequence,
  commit_sha: previousSource.commitSha,
};

function previewFixture(
  options: Partial<Parameters<typeof createPreviewSurface>[0]> = {},
  targetSource: PreviewCustomerRecord["preview"]["targetSource"] = null,
) {
  let stored: PreviewCustomerRecord | null = null;
  let databaseState = {
    dataMode: "shared" as const,
    registered: false,
    appliedPaths: [] as string[],
    filesApplied: false,
    developmentAvailable: false,
  };
  const get = vi.fn(async () => stored);
  const core = {
    prepare: async () => ({ environmentId, preview: stored }),
    get,
    readDatabaseState: async () => databaseState,
    ensure: async (value: Parameters<ProductApiPreviewRuntime["ensure"]>[0]) => {
      stored = {
        preview: { ...record, state: "cold", targetSource },
        capability: value.capability,
      };
      return stored;
    },
  } as unknown as ProductApiPreviewRuntime;
  const cipher = createEnvironmentSecretCipherKeyring({
    primaryKeyBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    currentKeyVersion: 1,
    crypto,
  });
  const decrypt = vi.fn(cipher.decrypt);
  const surface = createPreviewSurface({
    core,
    cipher: { ...cipher, decrypt },
    ids: { next: () => previewId as never },
    hostSuffix: "preview.dev.omh.st",
    runtime: { fence: async () => {} },
    ...options,
  });
  return {
    surface,
    get,
    decrypt,
    updatePreview(update: Partial<PreviewCustomerRecord["preview"]>) {
      if (!stored) throw new Error("Preview missing");
      stored = { ...stored, preview: { ...stored.preview, ...update } };
    },
    setDatabase(update: Partial<typeof databaseState>) {
      databaseState = { ...databaseState, ...update };
    },
  };
}

describe("private preview capability", () => {
  it("reports readiness when the running preview has applied the saved version, whatever its database holds", async () => {
    const { surface, updatePreview, get } = previewFixture();
    await surface.open(scope);
    expect(get).not.toHaveBeenCalled();
    updatePreview({ state: "ready" });
    expect(await surface.get(scope)).toMatchObject({
      source: null,
      applied_source: null,
      ready_to_show: false,
    });

    updatePreview({ targetSource: savedSource });
    expect(await surface.get(scope)).toMatchObject({
      source: savedVersion,
      applied_source: null,
      ready_to_show: false,
    });
    updatePreview({ appliedSource: previousSource });
    expect(await surface.get(scope)).toMatchObject({
      source: savedVersion,
      applied_source: previousVersion,
      ready_to_show: false,
    });
    updatePreview({ state: "starting", appliedSource: savedSource });
    expect(await surface.get(scope)).toMatchObject({
      source: savedVersion,
      applied_source: savedVersion,
      ready_to_show: false,
    });
    updatePreview({ state: "ready" });
    // A source whose database was never recorded (an older runtime) has no data, and the running app still shows.
    expect(await surface.get(scope)).toMatchObject({ ready_to_show: true, data: null });

    // The database state informs and never delays the preview: the running app shows whatever its tables hold.
    const database = previewFixture(undefined, savedSource);
    await database.surface.open(scope);
    const migrations = ["20261123093000_create_inquiries.sql"];
    database.updatePreview({
      state: "ready",
      appliedSource: savedSource,
      appliedDatabase: { enabled: false, migrations: [] },
    });
    expect(await database.surface.get(scope)).toMatchObject({
      ready_to_show: true,
      data: { state: "not_required", options: [["prod"]], shares_data_with: null },
    });
    const filesSha256 = "b".repeat(64);
    database.updatePreview({ appliedDatabase: { enabled: true, migrations, filesSha256 } });
    expect(await database.surface.get(scope)).toMatchObject({
      ready_to_show: true,
      data: { state: "needs_database", pending_files: migrations },
    });
    database.setDatabase({ registered: true, appliedPaths: [] });
    expect(await database.surface.get(scope)).toMatchObject({
      ready_to_show: true,
      data: { state: "migrations_pending", pending_files: migrations },
    });
    // The same names are not enough: a file changed after it was applied is not the file the database holds.
    database.setDatabase({ appliedPaths: migrations });
    expect(await database.surface.get(scope)).toMatchObject({
      ready_to_show: true,
      data: { state: "migrations_pending", pending_files: [] },
    });
    database.setDatabase({ filesApplied: true });
    expect(await database.surface.get(scope)).toMatchObject({
      ready_to_show: true,
      data: { state: "ready", pending_files: [], options: [["prod"]] },
    });
    // A Paid project with Dev offers Dev from any preview, and a shared database says so.
    database.setDatabase({ developmentAvailable: true });
    expect(await database.surface.get(scope)).toMatchObject({
      data: { options: [["dev"], ["dev", "prod"]], shares_data_with: null },
    });
    database.updatePreview({ environment: "dev" });
    expect(await database.surface.get({ ...scope, environment: "dev" })).toMatchObject({
      data: { options: [["dev"], ["dev", "prod"]], shares_data_with: "prod" },
    });
  });

  it("opens a cold preview and returns the ready version or the last view at the deadline", async () => {
    const wake = vi.fn(async () => {
      updatePreview({ state: "starting" });
    });
    const sleep = vi.fn(async () => {
      updatePreview({
        state: "ready",
        appliedSource: savedSource,
        appliedDatabase: { enabled: false, migrations: [] },
      });
    });
    const { surface, get, updatePreview } = previewFixture(
      { runtime: { fence: async () => {}, wake }, openWaitMs: 20_000, sleep },
      savedSource,
    );
    await expect(surface.open(scope)).resolves.toMatchObject({
      status: "ready",
      source: savedVersion,
      applied_source: savedVersion,
      ready_to_show: true,
    });
    expect(wake).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000);

    vi.useFakeTimers();
    try {
      let markStalledWakeStarted: () => void = () => {};
      const stalledWakeStarted = new Promise<void>((resolve) => {
        markStalledWakeStarted = resolve;
      });
      const stalledWake = () => {
        stalled.updatePreview({ state: "starting", appliedSource: previousSource });
        markStalledWakeStarted();
        return new Promise<void>(() => {});
      };
      const stalled = previewFixture(
        { runtime: { fence: async () => {}, wake: stalledWake }, openWaitMs: 2_500 },
        savedSource,
      );
      const settled = vi.fn();
      const pending = stalled.surface.open(scope).then(settled);
      await stalledWakeStarted;

      await vi.advanceTimersByTimeAsync(1_999);
      expect(stalled.get).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stalled.get).toHaveBeenCalledExactlyOnceWith(scope);
      expect(stalled.decrypt).toHaveBeenCalledTimes(2);
      await stalled.decrypt.mock.results[1]?.value;

      await vi.advanceTimersByTimeAsync(499);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "starting",
          source: savedVersion,
          applied_source: previousVersion,
          ready_to_show: false,
        }),
      );
      await pending;

      await vi.advanceTimersByTimeAsync(500);
      expect(stalled.get).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for managed starter source before waking and returns retry guidance at the deadline", async () => {
    const initialManagedSourcePending = vi.fn(async () => true);
    const sleep = vi.fn(async () => {
      fixture.updatePreview({ targetSource: savedSource });
    });
    const wake = vi.fn(async () => {
      fixture.updatePreview({
        state: "ready",
        targetSource: savedSource,
        appliedSource: savedSource,
      });
    });
    const options = {
      initialManagedSourcePending,
      runtime: { fence: async () => {}, wake },
      sleep,
    };
    const fixture = previewFixture(options);
    await expect(fixture.surface.open(scope)).resolves.toMatchObject({
      source: savedVersion,
      applied_source: savedVersion,
      ready_to_show: true,
    });
    expect(initialManagedSourcePending).toHaveBeenCalledExactlyOnceWith(scope);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(1_000);
    const [sleepOrder] = sleep.mock.invocationCallOrder;
    const [wakeOrder] = wake.mock.invocationCallOrder;
    expect(sleepOrder).toBeLessThan(wakeOrder ?? 0);
    expect(wake).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    try {
      const polled = Promise.withResolvers<undefined>();
      const pendingWake = vi.fn(async () => {});
      let preparing = true;
      const stillPreparing = previewFixture({
        initialManagedSourcePending: async () => {
          polled.resolve(undefined);
          const wasPreparing = preparing;
          preparing = false;
          return wasPreparing;
        },
        runtime: { fence: async () => {}, wake: pendingWake },
      });
      const finalRead = Promise.withResolvers<PreviewCustomerRecord | null>();
      const readCurrent = stillPreparing.get.getMockImplementation();
      if (readCurrent === undefined) throw new Error("preview fixture lacks a read implementation");
      stillPreparing.get.mockImplementationOnce(readCurrent).mockReturnValueOnce(finalRead.promise);
      const settled = vi.fn();
      const pending = stillPreparing.surface.open(scope);
      void pending.then(settled);
      await polled.promise;
      await vi.advanceTimersByTimeAsync(44_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({
        source: null,
        ready_to_show: false,
        failure: null,
        retry_after_seconds: 10,
        next_step: expect.stringContaining("Call preview_open again"),
      });
      expect(pendingWake).not.toHaveBeenCalled();
      finalRead.resolve(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the wait at a recorded failure and wakes again only for a new saved version", async () => {
    let saved = savedSource.sequence;
    const wake = vi.fn(async () => {
      updatePreview({
        state: "cold",
        failure: {
          code: "source_migration_filename_noncanonical",
          detail: { paths: ["postgres/migrations/0001_inquiries.sql"] },
          sourceSequence: saved,
          failedAt: new Date(Date.now() + wake.mock.calls.length * 1_000).toISOString(),
        },
      });
    });
    const sleep = vi.fn(async () => {});
    const { surface, updatePreview } = previewFixture(
      { runtime: { fence: async () => {}, wake }, openWaitMs: 20_000, sleep },
      savedSource,
    );
    const failed = await surface.open(scope);
    expect(failed).toMatchObject({
      status: "cold",
      ready_to_show: false,
      retry_after_seconds: null,
      failure: {
        code: "source_migration_filename_noncanonical",
        retryable: false,
        detail: { paths: ["postgres/migrations/0001_inquiries.sql"] },
        next_step: expect.stringContaining("postgres/migrations/0001_inquiries.sql to"),
      },
    });
    expect(sleep).not.toHaveBeenCalled();
    await surface.open(scope);
    expect(wake).toHaveBeenCalledOnce();
    saved = 3;
    updatePreview({ targetSource: { ...savedSource, sequence: 3 } });
    // The new version gets its own attempt, which fails afresh and ends the wait again.
    expect(await surface.open(scope)).toMatchObject({ source: { sequence: 3 } });
    expect(wake).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("destroys a preview past its 24 hours and opens a fresh one with a new link and deadline", async () => {
    const events: string[] = [];
    let stored: PreviewCustomerRecord | null = null;
    const envelope = (n: string) => ({
      lookupSha256: n.repeat(64),
      ciphertext: "A".repeat(91),
      nonce: "A".repeat(16),
      keyVersion: 1,
      tokenGeneration: 1,
    });
    const old = { ...record, expiresAt: "2026-11-23T00:00:00.000000Z" };
    let sweepWins = false;
    const core = {
      prepare: async () => ({ environmentId, preview: stored }),
      get: async () => stored,
      destroy: async () => {
        events.push("destroy");
        if (!stored) throw new Error("missing");
        stored = { ...stored, preview: { ...stored.preview, retirement: "destroying" } };
        // The cleanup sweep claimed the row between the read and the destroy.
        if (sweepWins) throw new Error("preview_version_conflict");
        return stored.preview;
      },
      confirmDestroy: async () => {
        events.push("confirm");
        stored = null;
      },
      ensure: async (value: Parameters<ProductApiPreviewRuntime["ensure"]>[0]) => {
        events.push("ensure");
        stored = {
          preview: { ...record, state: "cold", expiresAt: "2099-01-01T00:00:00.000000Z" },
          capability: value.capability,
        };
        return stored;
      },
    } as unknown as ProductApiPreviewRuntime;
    const cipher = createEnvironmentSecretCipherKeyring({
      primaryKeyBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      currentKeyVersion: 1,
      crypto,
    });
    const surface = createPreviewSurface({
      core,
      cipher,
      ids: { next: () => previewId as never },
      hostSuffix: "preview.dev.omh.st",
      runtime: { fence: async () => void events.push("fence") },
    });
    stored = { preview: old, capability: envelope("a") };
    const reopened = await surface.open(scope);
    expect(events).toEqual(["destroy", "fence", "confirm", "ensure"]);
    expect(reopened?.expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(reopened?.url).toMatch(/^https:\/\/[a-z2-7]{51}[aq]\.preview\.dev\.omh\.st$/u);
    // An expired preview is not readable while it waits for destruction.
    stored = { preview: old, capability: envelope("b") };
    expect(await surface.get(scope)).toBeNull();
    // The sweep wins the race: the open finishes that retirement instead of failing.
    sweepWins = true;
    events.length = 0;
    expect((await surface.open(scope))?.expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(events).toEqual(["destroy", "fence", "confirm", "ensure"]);
    // A deadline that passes while waiting never returns the lapsed link: the open starts a fresh preview.
    sweepWins = false;
    events.length = 0;
    const soon = {
      ...record,
      state: "cold" as const,
      expiresAt: new Date(Date.now() + 30).toISOString(),
    };
    stored = { preview: soon, capability: (stored as PreviewCustomerRecord).capability };
    const waiting = createPreviewSurface({
      core,
      cipher,
      ids: { next: () => previewId as never },
      hostSuffix: "preview.dev.omh.st",
      runtime: {
        fence: async () => void events.push("fence"),
        wake: async () => void events.push("wake"),
      },
      openWaitMs: 300,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 60)),
    });
    expect((await waiting.open(scope))?.expires_at).toBe("2099-01-01T00:00:00.000Z");
    expect(events).toEqual(["wake", "destroy", "fence", "confirm", "ensure", "wake"]);
  });

  it("returns the same sealed URL on reads and closes old connections before rotation succeeds", async () => {
    let stored: PreviewCustomerRecord | null = null;
    const serialized: string[] = [];
    const events: string[] = [];
    const core: ProductApiPreviewRuntime = {
      prepare: async (value) => {
        expect(value).toEqual(scope);
        return { environmentId, preview: stored };
      },
      get: async () => stored,
      readDatabaseState: async () => ({
        dataMode: "shared",
        registered: false,
        appliedPaths: [],
        filesApplied: false,
        developmentAvailable: false,
      }),
      listProjectPendingSources: async () => [],
      readGithubCandidates: async () => [],
      acceptGithubSource: async () => {
        throw new Error("unused");
      },
      readInitialGithubCandidate: async () => null,
      acceptInitialGithubSource: async () => {
        throw new Error("unused");
      },
      ensure: async (value) => {
        serialized.push(JSON.stringify(value));
        stored = { preview: record, capability: value.capability };
        return stored;
      },
      rotate: async (value) => {
        serialized.push(JSON.stringify(value));
        stored = {
          preview: { ...record, rowVersion: 2, tokenGeneration: 2, retirement: "rotating" },
          capability: value.capability,
        };
        return stored;
      },
      confirmRotation: async () => {
        events.push("confirm");
        if (!stored) throw new Error("rotating preview missing");
        stored = { ...stored, preview: { ...stored.preview, retirement: "none" } };
      },
      destroy: async () => {
        throw new Error("unused");
      },
      confirmDestroy: async () => {
        throw new Error("unused");
      },
    };
    const cipher = createEnvironmentSecretCipherKeyring({
      primaryKeyBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      currentKeyVersion: 1,
      crypto,
    });
    const surface = createPreviewSurface({
      core,
      cipher,
      ids: { next: () => previewId as never },
      hostSuffix: "preview.dev.omh.st",
      runtime: {
        fence: async () => {
          events.push("fence");
        },
      },
    });
    const first = await surface.open(scope);
    if (!first) throw new Error("initial preview missing");
    expect(first?.url).toMatch(/^https:\/\/[a-z2-7]{51}[aq]\.preview\.dev\.omh\.st$/u);
    expect((await surface.get(scope))?.url).toBe(first?.url);
    const rotated = await surface.rotate(scope, "request-1");
    if (!rotated) throw new Error("rotated preview missing");
    expect(rotated?.url).not.toBe(first?.url);
    expect(events).toEqual(["fence", "confirm"]);
    expect(serialized.join(" ")).not.toContain(new URL(first.url).hostname.split(".")[0]);
    expect(serialized.join(" ")).not.toContain(new URL(rotated.url).hostname.split(".")[0]);
  });

  it("returns no capability when Core denies the concrete project", async () => {
    const core = { get: async () => null } as unknown as ProductApiPreviewRuntime;
    const cipher = createEnvironmentSecretCipherKeyring({
      primaryKeyBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      currentKeyVersion: 1,
      crypto,
    });
    const surface = createPreviewSurface({
      core,
      cipher,
      ids: { next: () => previewId as never },
      hostSuffix: "preview.dev.omh.st",
      runtime: { fence: async () => {} },
    });
    expect(await surface.get({ ...scope, projectId: "01J00000000000000000000005" })).toBeNull();
  });

  it("requires explicit environment and rejects a foreign project before calling the preview port", async () => {
    const get = vi.fn(async () => null);
    const previews = { get } as unknown as import("../src/preview-surface.js").PreviewSurface;
    const url = `${API}/v1/projects/${PROJECT_ID}/preview`;
    const app = createControlApi(routeDependencies({ previews }));
    expect((await app.request(url, { headers: BEARER })).status).toBe(400);
    const denied = createControlApi(
      routeDependencies({ previews, authorization: { check: async () => "deny" } }),
    );
    expect((await denied.request(`${url}?environment=prod`, { headers: BEARER })).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    const readerOnly = createControlApi(
      routeDependencies({
        previews,
        authorization: {
          check: async (input) => (input.action === "projects:read" ? "allow" : "deny"),
        },
      }),
    );
    for (const method of ["GET", "POST"])
      expect(
        (await readerOnly.request(`${url}?environment=prod`, { method, headers: BEARER })).status,
      ).toBe(404);
    expect(get).not.toHaveBeenCalled();
    const conflict = createControlApi(
      routeDependencies({
        previews: {
          ...previews,
          rotate: async () => {
            throw new Error("preview_version_conflict");
          },
        },
      }),
    );
    const response = await conflict.request(`${url}/token?environment=prod`, {
      method: "POST",
      headers: { ...BEARER, "Idempotency-Key": "same-rotation" },
    });
    expect(response.status, await response.clone().text()).toBe(409);
    expect((await response.json()).code).toBe("preview_version_conflict");
  });
});
