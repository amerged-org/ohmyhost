import { FRAMEWORK_ADMISSION_CONFORMANCE_CORPUS } from "@ohmyhost/contracts/framework-admission-corpus";
import type { SourceArchiveProvider, SourceArchiveReceipt } from "@ohmyhost/platform";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubSourceArchiveProvider,
  GithubProviderInputError,
  GithubProviderTransportError,
} from "@ohmyhost/provider-github";

import {
  createSourceFetcher,
  normalizeSourceFetcherFailure,
  SourceFetcherCommitNotFoundError,
  SourceFetcherWorkersIncompatibleError,
  SourceFetcherFrameworkConversionRequiredError,
  SourceFetcherInputError,
  SourceFetcherMigrationFilenameNoncanonicalError,
  SourceFetcherUncertainError,
  type SourceFetchRequest,
} from "../src/source-fetcher.js";
import {
  gzipTar,
  nextEdgeEntries,
  sourceEntries,
  tanStackEdgeEntries,
  viteCompanionEntries,
  viteEntries,
} from "./tar-fixture.js";
import type { ArchiveObjectReceipt, BuildArchiveSink } from "../src/build-archive-sink.js";
import { MigrationBundleInvalidError } from "../src/migration-bundle.js";

const ULIDS = {
  organization: "01J00000000000000000000000",
  billingEpoch: "01J00000000000000000000001",
  project: "01J00000000000000000000002",
  environment: "01J00000000000000000000003",
  operation: "01J00000000000000000000004",
  connection: "01J00000000000000000000005",
  grant: "01J00000000000000000000006",
} as const;
const COMMIT = "e".repeat(40);
const DIGEST = "a".repeat(64);

function request(): SourceFetchRequest {
  return {
    organizationId: ULIDS.organization,
    billingEpochId: ULIDS.billingEpoch,
    projectId: ULIDS.project,
    environmentId: ULIDS.environment,
    operationId: ULIDS.operation,
    idempotencyKey: "deploy:one",
    sourceConnectionId: ULIDS.connection,
    region: "us",
    knownArchiveSha256: null,
    expectedSourceSha256: DIGEST,
    repository: {
      owner: "aixyte",
      name: "ohmyho.st",
      externalRepositoryId: "1339976528",
    },
    commitSha: COMMIT,
    grant: {
      status: "approved",
      grantId: ULIDS.grant,
      organizationId: ULIDS.organization,
      billingEpochId: ULIDS.billingEpoch,
      projectId: ULIDS.project,
      sourceConnectionId: ULIDS.connection,
      installationId: 154436098,
      repositoryId: 1339976528,
      owner: "aixyte",
      repository: "ohmyho.st",
      permission: "contents:read",
      grantedAt: "2026-08-19T18:00:00.000Z",
      revokedAt: null,
    },
  };
}

function receipt(input: SourceFetchRequest): SourceArchiveReceipt {
  return {
    identity: {
      context: {
        projectId: input.projectId as never,
        environmentId: input.environmentId as never,
        operationId: input.operationId as never,
        idempotencyKey: input.idempotencyKey,
      },
      source: {
        provider: "github",
        sourceConnectionId: input.sourceConnectionId as never,
        externalRepositoryId: input.repository.externalRepositoryId,
        repository: { owner: input.repository.owner, name: input.repository.name },
        requestedCommitSha: input.commitSha,
      },
    },
    archiveId: `r2-version:ohmyho-builds-development/runs/${input.projectId}/${input.environmentId}/${input.operationId}/input/source.tar.gz#0123456789abcdef0123456789abcdef`,
    archiveFormat: "tar.gz",
    byteLength: 42,
    sha256: DIGEST,
  };
}

function archive(input: SourceFetchRequest): ArchiveObjectReceipt {
  const scope = {
    projectId: input.projectId,
    environmentId: input.environmentId,
    operationId: input.operationId,
  };
  return {
    bucket: "ohmyho-builds-development",
    key: `runs/${scope.projectId}/${scope.environmentId}/${scope.operationId}/input/source.tar.gz`,
    versionId: "0123456789abcdef0123456789abcdef",
    eTag: '"object-etag"',
    byteLength: 42,
    scope,
    sourceSha256: DIGEST,
  };
}

const config = {
  maximumArchiveBytes: 25_000_000,
  operationTimeoutMs: 30_000,
};

describe("source fetcher", () => {
  it("plans a large GitHub archive in the remaining source window and types fixed refusals", async () => {
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = request();
    void _known;
    void _expected;
    void _region;
    const body = new Uint8Array(4096);
    const archive = await gzipTar(
      viteEntries(
        Array.from({ length: 6_000 }, (_, index) => ({
          path: `fixture/public/asset-${index}.bin`,
          content: body,
        })),
      ),
    );
    const overFileLimit = await gzipTar(
      viteEntries([
        { path: "fixture/public/big.bin", content: new Uint8Array(5 * 1024 * 1024 + 1) },
      ]),
    );
    const unsupported = await gzipTar(viteEntries([{ path: "fixture/public/link", type: 50 }]));
    const start = Date.parse("2026-08-19T20:00:00.000Z");
    let now = start;
    const fetch = vi.fn<typeof globalThis.fetch>();
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date(now),
      providerFactory: ({ resolver }) =>
        createGitHubSourceArchiveProvider({
          repositoryGrantResolver: resolver,
          appJwtIssuer: { issue: async () => "fixture.jwt" },
          clock: { now: () => new Date(now) },
          fetch,
          userAgent: "ohmyhost-test",
          requestTimeoutMs: 10_000,
        }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    const providerArchive = (response: Response, transferMs = 0, redirectStatus = 302) => {
      now = start;
      fetch
        .mockReset()
        .mockResolvedValueOnce(
          Response.json(
            {
              token: "fixture-token",
              expires_at: "2026-08-19T20:59:59.000Z",
              repository_selection: "selected",
              repositories: [{ id: inspection.grant.repositoryId }],
              permissions: { contents: "read" },
            },
            { status: 201 },
          ),
        )
        .mockResolvedValueOnce(new Response(inspection.commitSha))
        .mockImplementationOnce(async () => {
          now += 2_000;
          return new Response(null, {
            status: redirectStatus,
            headers: {
              Location: `https://codeload.github.com/${inspection.repository.owner}/${inspection.repository.name}/legacy.tar.gz/${inspection.commitSha}`,
            },
          });
        })
        .mockImplementationOnce(async () => {
          const budget = timeouts.mock.lastCall?.[0] ?? 0;
          now += Math.min(budget, transferMs);
          if (transferMs >= budget) throw new DOMException("Archive timed out", "TimeoutError");
          return response;
        });
    };
    try {
      providerArchive(new Response(new Uint8Array(archive)), 15_000);
      await expect(fetcher.inspectExact(inspection, start + 26_000)).resolves.toMatchObject({
        resolvedCommitSha: inspection.commitSha,
        byteLength: archive.byteLength,
        frameworkPlan: { adapter: "vite-static" },
      });
      expect(timeouts.mock.calls.slice(0, 4)).toEqual([[10_000], [10_000], [10_000], [24_000]]);

      for (const [response, code] of [
        [
          new Response(null, {
            headers: { "Content-Length": String(config.maximumArchiveBytes + 1) },
          }),
          "source_archive_too_large",
        ],
        [new Response(new Uint8Array(overFileLimit)), "source_archive_too_large"],
        [new Response(archive.slice(0, -8)), "source_fetch_transport_failed"],
      ] as const) {
        providerArchive(response);
        await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({ code });
      }

      providerArchive(new Response(null), 0, 301);
      await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
        code: "github_source_access_denied",
      });
      expect(fetch).toHaveBeenCalledTimes(3);

      providerArchive(new Response(new Uint8Array(unsupported)));
      const originalAbort = WritableStreamDefaultWriter.prototype.abort;
      const cleanup = vi
        .spyOn(WritableStreamDefaultWriter.prototype, "abort")
        .mockImplementationOnce(async function (
          this: WritableStreamDefaultWriter,
          reason: unknown,
        ) {
          await originalAbort.call(this, reason);
          throw new Error("pipe cleanup failed");
        });
      try {
        await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
          code: "source_archive_unsupported",
        });
        expect(cleanup).toHaveBeenCalledOnce();
      } finally {
        cleanup.mockRestore();
      }

      for (const [response, code] of [
        [new Response(null, { status: 404 }), "github_source_access_denied"],
        [
          new Response(null, { status: 403, headers: { "Retry-After": "10" } }),
          "source_fetch_transport_failed",
        ],
        [new Response(null, { status: 401 }), "source_fetch_transport_failed"],
        [
          Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
          "github_source_access_denied",
        ],
        [
          Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }),
          "source_fetch_transport_failed",
        ],
        [
          Response.json(
            {
              message:
                "There is at least one repository that does not exist or is not accessible to the parent installation.",
            },
            { status: 422 },
          ),
          "github_source_access_denied",
        ],
        [new Response(null, { status: 422 }), "source_fetch_contract_invalid"],
      ] as const) {
        now = start;
        fetch.mockReset().mockResolvedValueOnce(response);
        await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({ code });
      }

      for (const [response, code] of [
        [
          Response.json(
            { message: `No commit found for SHA: ${inspection.commitSha}` },
            { status: 422 },
          ),
          "source_commit_not_found",
        ],
        [
          new Response(null, { status: 422, headers: { "Retry-After": "10" } }),
          "source_fetch_transport_failed",
        ],
        [
          Response.json(
            { message: "Validation failed, or the endpoint has been spammed." },
            { status: 422 },
          ),
          "source_fetch_contract_invalid",
        ],
      ] as const) {
        now = start;
        fetch
          .mockReset()
          .mockResolvedValueOnce(
            Response.json(
              {
                token: "fixture-token",
                expires_at: "2026-08-19T20:59:59.000Z",
                repository_selection: "selected",
                repositories: [{ id: inspection.grant.repositoryId }],
                permissions: { contents: "read" },
              },
              { status: 201 },
            ),
          )
          .mockResolvedValueOnce(response);
        await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({ code });
        expect(fetch).toHaveBeenCalledTimes(2);
      }
    } finally {
      timeouts.mockRestore();
    }
  });

  it("bounds concurrent plan downloads and releases capacity after inspection fails", async () => {
    const { knownArchiveSha256, expectedSourceSha256, region, ...inspection } = request();
    void knownArchiveSha256;
    void expectedSourceSha256;
    void region;
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const acquireExact = vi.fn<SourceArchiveProvider["acquireExact"]>(async (input, sink) => {
      const writer = await sink.begin(input.identity);
      await writer.write(new Uint8Array([31, 139]));
      entered.resolve(undefined);
      await release.promise;
      return writer.commit({ archiveFormat: "tar.gz", byteLength: 2, sha256: DIGEST });
    });
    const makeFetcher = () =>
      createSourceFetcher({
        config,
        now: () => new Date("2026-08-19T20:00:00.000Z"),
        providerFactory: () => ({ acquireExact }),
        sinkFactory: vi.fn(),
        repositoryLinkValidator: vi.fn(),
      });
    const first = makeFetcher().inspectExact(inspection);
    const firstFailure = first.catch((error: unknown) => error);
    await entered.promise;
    try {
      await expect(makeFetcher().inspectExact(inspection)).rejects.toMatchObject({
        code: "source_fetch_transport_failed",
      });
      expect(acquireExact).toHaveBeenCalledOnce();
    } finally {
      release.resolve(undefined);
      expect(await firstFailure).toMatchObject({ code: "source_fetch_transport_failed" });
    }
    await expect(makeFetcher().inspectExact(inspection)).rejects.toMatchObject({
      code: "source_fetch_transport_failed",
    });
    expect(acquireExact).toHaveBeenCalledTimes(2);
  });

  it("binds the approved one-repository grant and returns only an immutable receipt", async () => {
    const observed = request();
    const provider: SourceArchiveProvider = {
      async acquireExact(input, sink) {
        expect(input.identity.source.requestedCommitSha).toBe(COMMIT);
        expect(input.maxBytes).toBe(config.maximumArchiveBytes);
        expect(input.deadline.toISOString()).toBe("2026-08-19T20:00:30.000Z");
        await sink.observe(input.identity);
        await providerFactory.mock.calls[0]?.[0].resolver.resolve({
          context: input.identity.context,
          source: input.identity.source,
          deadline: input.deadline,
        });
        return receipt(observed);
      },
    };
    const durableArchive = archive(observed);
    const sink: BuildArchiveSink = {
      observe: vi.fn().mockResolvedValue(null),
      begin: vi.fn(),
      archiveReceipt: () => durableArchive,
    };
    const providerFactory = vi.fn(({ grant }) => {
      expect(grant).toMatchObject({ installationId: 154436098, repositoryId: 1339976528 });
      return provider;
    });
    const sinkFactory = vi.fn(() => sink);
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory,
      sinkFactory,
      repositoryLinkValidator: vi.fn(),
    });

    await expect(fetcher.acquireExact(observed)).resolves.toEqual({
      organizationId: ULIDS.organization,
      billingEpochId: ULIDS.billingEpoch,
      projectId: ULIDS.project,
      environmentId: ULIDS.environment,
      operationId: ULIDS.operation,
      sourceConnectionId: ULIDS.connection,
      grantId: ULIDS.grant,
      repositoryId: "1339976528",
      repository: { owner: "aixyte", name: "ohmyho.st" },
      commitSha: COMMIT,
      archiveId: `r2-version:ohmyho-builds-development/runs/${ULIDS.project}/${ULIDS.environment}/${ULIDS.operation}/input/source.tar.gz#0123456789abcdef0123456789abcdef`,
      archiveFormat: "tar.gz",
      byteLength: 42,
      sha256: DIGEST,
      archive: durableArchive,
    });
    expect(providerFactory).toHaveBeenCalledOnce();
    expect(sinkFactory).toHaveBeenCalledOnce();
    expect(sinkFactory).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ region: "us" }) }),
    );
  });

  it("hands the sink an EU request and refuses a request without a hosting region", async () => {
    const observed = { ...request(), region: "eu" as const };
    const durableArchive = archive(observed);
    const sinkFactory = vi.fn(() => ({
      observe: vi.fn().mockResolvedValue(null),
      begin: vi.fn(),
      archiveReceipt: () => durableArchive,
    }));
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact: vi.fn().mockResolvedValue(receipt(observed)) }),
      sinkFactory,
      repositoryLinkValidator: vi.fn(),
    });

    await expect(fetcher.acquireExact(observed)).resolves.toMatchObject({
      archive: durableArchive,
    });
    expect(sinkFactory).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ region: "eu" }) }),
    );
    const { region: _region, ...withoutRegion } = observed;
    void _region;
    for (const value of [
      withoutRegion,
      { ...observed, region: "apac" },
      { ...observed, region: 1 },
    ]) {
      await expect(fetcher.acquireExact(value)).rejects.toBeInstanceOf(SourceFetcherInputError);
    }
    expect(sinkFactory).toHaveBeenCalledOnce();
  });

  it("rejects extra keys, cross-tenant grants, revoked grants and fixture substitution", async () => {
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: vi.fn(),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const extra = { ...request(), token: "must-not-cross-boundary" };
    const valid = request();
    const crossTenant = {
      ...valid,
      grant: { ...valid.grant, organizationId: ULIDS.project },
    };
    const revoked = {
      ...valid,
      grant: { ...valid.grant, revokedAt: "2026-08-19T19:00:00.000Z" },
    };
    const substituted = {
      ...valid,
      repository: { ...valid.repository, name: "other" },
    };
    const invalidCommit = { ...valid, commitSha: "main" };

    for (const value of [extra, crossTenant, revoked, substituted, invalidCommit]) {
      await expect(fetcher.acquireExact(value)).rejects.toBeInstanceOf(SourceFetcherInputError);
    }
  });

  it("rejects provider receipts that do not exactly match the operation", async () => {
    const invalidReceipt = receipt(request());
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi.fn().mockResolvedValue({ ...invalidReceipt, byteLength: 30_000_000 }),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.acquireExact(request())).rejects.toMatchObject({
      code: "source_fetch_contract_invalid",
    });
  });

  it("accepts deployment B at another exact full commit SHA", async () => {
    const second = { ...request(), commitSha: "d".repeat(40) };
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact: vi.fn().mockResolvedValue(receipt(second)) }),
      sinkFactory: () => ({
        observe: vi.fn(),
        begin: vi.fn(),
        archiveReceipt: () => archive(second),
      }),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.acquireExact(second)).resolves.toMatchObject({
      commitSha: "d".repeat(40),
    });
  });

  it("rejects a structured archive receipt that disagrees with the provider receipt", async () => {
    const observed = request();
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact: vi.fn().mockResolvedValue(receipt(observed)) }),
      sinkFactory: () => ({
        observe: vi.fn(),
        begin: vi.fn(),
        archiveReceipt: () => ({ ...archive(observed), versionId: "wrong-version" }),
      }),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.acquireExact(observed)).rejects.toMatchObject({
      code: "source_fetch_contract_invalid",
    });
  });

  it("redacts unknown provider failures and preserves reconciliation semantics", async () => {
    const failure = new Error("ghs_secret must not escape");
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact: vi.fn().mockRejectedValue(failure) }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.acquireExact(request())).rejects.toMatchObject({
      code: "source_fetch_transport_failed",
      message: "Source archive acquisition failed",
    });

    const uncertain = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi.fn().mockRejectedValue({ code: "build_broker_result_uncertain" }),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(uncertain.acquireExact(request())).rejects.toBeInstanceOf(
      SourceFetcherUncertainError,
    );

    const aggregate = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi
          .fn()
          .mockRejectedValue(
            new AggregateError(
              [new Error("download failed"), new SourceFetcherUncertainError()],
              "must be redacted",
            ),
          ),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(aggregate.acquireExact(request())).rejects.toBeInstanceOf(
      SourceFetcherUncertainError,
    );
  });

  it("inspects the exact archive without creating the persistent sink", async () => {
    const observed = request();
    const archive = await gzipTar(viteEntries());
    const sinkFactory = vi.fn();
    let inspectionResolver: Parameters<
      Parameters<typeof createSourceFetcher>[0]["providerFactory"]
    >[0]["resolver"];
    const provider: SourceArchiveProvider = {
      async acquireExact(input, sink) {
        await inspectionResolver.resolve({
          context: input.identity.context,
          source: input.identity.source,
          deadline: input.deadline,
        });
        const writer = await sink.begin(input.identity);
        await writer.write(archive);
        const result = await writer.commit({
          archiveFormat: "tar.gz",
          byteLength: archive.byteLength,
          sha256: DIGEST,
        });
        await writer.abort();
        return result;
      },
    };
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: ({ resolver }) => {
        inspectionResolver = resolver;
        return provider;
      },
      sinkFactory,
      repositoryLinkValidator: vi.fn(),
    });
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;

    await expect(fetcher.inspectExact(inspection)).resolves.toEqual({
      resolvedCommitSha: COMMIT,
      sourceSha256: DIGEST,
      byteLength: archive.byteLength,
      frameworkPlan: {
        schemaVersion: "ohmyhost.framework-plan/v5",
        applicationRoot: ".",
        adapter: "vite-static",
        runtime: "static",
        installCommand: "pnpm install --frozen-lockfile --ignore-scripts",
        buildCommand: "pnpm run build",
        outputDirectory: "dist",
        runtimePolicy: { healthCheckPath: "/", egressAllowedOrigins: [] },
        database: { enabled: false },
        auth: { provider: "none" },
        mail: { enabled: false },
        storage: { enabled: false },
      },
      buildPlanSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(sinkFactory).not.toHaveBeenCalled();
  });

  it("returns a redacted Workers-incompatibility blocker before provider mutation", async () => {
    const observed = request();
    const sourceArchive = await gzipTar(
      nextEdgeEntries([
        {
          path: "fixture/src/app/api/report/route.ts",
          content: `import { Worker } from "node:worker_threads"; export { Worker };`,
        },
      ]),
    );
    let resolver: Parameters<
      Parameters<typeof createSourceFetcher>[0]["providerFactory"]
    >[0]["resolver"];
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: (input) => {
        resolver = input.resolver;
        return {
          async acquireExact(request, sink) {
            await resolver.resolve({
              context: request.identity.context,
              source: request.identity.source,
              deadline: request.deadline,
            });
            const writer = await sink.begin(request.identity);
            await writer.write(sourceArchive);
            return writer.commit({
              archiveFormat: "tar.gz",
              byteLength: sourceArchive.byteLength,
              sha256: DIGEST,
            });
          },
        };
      },
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;

    await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
      code: "source_runtime_workers_incompatible",
      classification: "unsupported",
      message: "Source uses a native addon or a Node.js API that does not function on Workers",
      findings: [
        {
          code: "workers_node_stub_module",
          path: "src/app/api/report/route.ts",
          module: "node:worker_threads",
        },
      ],
    });
    await expect(fetcher.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherWorkersIncompatibleError,
    );
  });

  it("inspects customer SDK dependencies without requiring an auth or database migration", async () => {
    const observed = request();
    const sourceArchive = await gzipTar(
      nextEdgeEntries().map((entry) =>
        entry.path === "fixture/package.json" && typeof entry.content === "string"
          ? {
              ...entry,
              content: JSON.stringify({
                ...(JSON.parse(entry.content) as Record<string, unknown>),
                dependencies: {
                  ...(JSON.parse(entry.content) as { dependencies: Record<string, string> })
                    .dependencies,
                  "@supabase/ssr": "0.9.0",
                  "@supabase/supabase-js": "2.57.4",
                },
              }),
            }
          : entry,
      ),
    );
    let resolver: Parameters<
      Parameters<typeof createSourceFetcher>[0]["providerFactory"]
    >[0]["resolver"];
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: (input) => {
        resolver = input.resolver;
        return {
          async acquireExact(request, sink) {
            await resolver.resolve({
              context: request.identity.context,
              source: request.identity.source,
              deadline: request.deadline,
            });
            const writer = await sink.begin(request.identity);
            await writer.write(sourceArchive);
            return writer.commit({
              archiveFormat: "tar.gz",
              byteLength: sourceArchive.byteLength,
              sha256: DIGEST,
            });
          },
        };
      },
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;

    const result = await fetcher.inspectExact(inspection);
    expect(result).toMatchObject({
      resolvedCommitSha: COMMIT,
      sourceSha256: DIGEST,
      byteLength: sourceArchive.byteLength,
      frameworkPlan: { adapter: "nextjs", runtime: "edge", auth: { provider: "none" } },
    });
    await expect(fetcher.inspectExact(inspection)).resolves.toEqual(result);
  });

  it("returns a redacted actionable framework conversion requirement before planning", async () => {
    const observed = request();
    let sourceArchive = await gzipTar(
      tanStackEdgeEntries().map((entry) =>
        entry.path === "fixture/vite.config.ts" && typeof entry.content === "string"
          ? {
              ...entry,
              content: entry.content.replace(
                "cloudflare({ viteEnvironment: { name: 'ssr' } }), ",
                "",
              ),
            }
          : entry,
      ),
    );
    let resolver: Parameters<
      Parameters<typeof createSourceFetcher>[0]["providerFactory"]
    >[0]["resolver"];
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: (input) => {
        resolver = input.resolver;
        return {
          async acquireExact(request, sink) {
            await resolver.resolve({
              context: request.identity.context,
              source: request.identity.source,
              deadline: request.deadline,
            });
            const writer = await sink.begin(request.identity);
            await writer.write(sourceArchive);
            return writer.commit({
              archiveFormat: "tar.gz",
              byteLength: sourceArchive.byteLength,
              sha256: DIGEST,
            });
          },
        };
      },
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;

    await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
      code: "source_framework_conversion_required",
      adapter: "tanstack-start",
      requirement: "tanstack-adapter",
    });
    await expect(fetcher.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherFrameworkConversionRequiredError,
    );
    for (const applicationRoot of [".", "packages/site"]) {
      let entries = nextEdgeEntries([
        { path: "fixture/app/", type: 53 },
        {
          path: "fixture/app/page.tsx",
          content:
            'export default function Page() { return <div>invalid; const secret = "do-not-return-this";',
        },
      ]);
      if (applicationRoot !== ".") {
        entries = [
          { path: "fixture/", type: 53 },
          { path: "fixture/packages/", type: 53 },
          { path: "fixture/packages/site/", type: 53 },
          ...entries
            .filter((entry) => entry.path !== "fixture/")
            .map((entry) =>
              entry.path === "fixture/ohmyhost.yaml"
                ? {
                    ...entry,
                    content: String(entry.content).replace(
                      "version: 1\n",
                      "version: 1\napplicationRoot: packages/site\n",
                    ),
                  }
                : { ...entry, path: entry.path.replace("fixture/", "fixture/packages/site/") },
            ),
        ];
      }
      sourceArchive = await gzipTar(entries);
      let failure: unknown;
      try {
        await fetcher.inspectExact(inspection);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        code: "source_framework_conversion_required",
        adapter: "nextjs",
        requirement: "nextjs-adapter",
        diagnostic: {
          code: "source_syntax_error",
          path: applicationRoot === "." ? "app/page.tsx" : "packages/site/app/page.tsx",
          line: 1,
          column: 46,
        },
      });
      expect(JSON.stringify(failure)).not.toContain("do-not-return-this");
      expect(String(failure)).not.toContain("do-not-return-this");
    }
    // A refused framework version keeps its package, judged version and minimum; the lockfile that
    // resolved it is named, and nothing else of the customer's source leaves the inspector.
    const incident = FRAMEWORK_ADMISSION_CONFORMANCE_CORPUS.refused.find(
      ({ diagnostic }) =>
        diagnostic.code === "framework_version_unsupported" &&
        diagnostic.path === "package-lock.json",
    );
    const nextConfig = incident?.files["next.config.ts"];
    if (incident === undefined || nextConfig === undefined)
      throw new Error("conformance corpus has no lockfile refusal");
    sourceArchive = await gzipTar(
      sourceEntries({
        ...incident.files,
        "next.config.ts": `${nextConfig}// do-not-return-this\n`,
      }),
    );
    const refusal: unknown = await fetcher.inspectExact(inspection).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(SourceFetcherFrameworkConversionRequiredError);
    expect({ ...(refusal as SourceFetcherFrameworkConversionRequiredError) }).toEqual({
      name: "SourceFetcherFrameworkConversionRequiredError",
      code: "source_framework_conversion_required",
      adapter: "nextjs",
      requirement: "nextjs-adapter",
      diagnostic: incident.diagnostic,
    });
    expect(`${JSON.stringify(refusal)}${String(refusal)}`).not.toContain("do-not-return-this");
  });

  it("reads migration replacement effects from a bounded replay of the same GitHub commit", async () => {
    const { knownArchiveSha256, expectedSourceSha256, region, ...inspection } = request();
    void knownArchiveSha256;
    void expectedSourceSha256;
    void region;
    const archive = await gzipTar(
      viteCompanionEntries([
        {
          path: "fixture/migrations/20261124090000_replace.sql",
          content:
            "CREATE OR REPLACE FUNCTION public.touch(id integer) RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;\n",
        },
      ]),
    );
    const acquireExact = vi.fn<SourceArchiveProvider["acquireExact"]>(async (input, sink) => {
      const writer = await sink.begin(input.identity);
      await writer.write(archive);
      return writer.commit({
        archiveFormat: "tar.gz",
        byteLength: archive.byteLength,
        sha256: DIGEST,
      });
    });
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.inspectExact(inspection)).resolves.toMatchObject({
      migrationEffects: [expect.stringContaining("replaces function public.touch")],
    });
    expect(acquireExact).toHaveBeenCalledTimes(2);
    expect(acquireExact.mock.calls[1]?.[0]).toEqual(acquireExact.mock.calls[0]?.[0]);
  });

  it("returns a stable nonretryable migration naming requirement before provider build", async () => {
    const observed = request();
    let sourceArchive = await gzipTar(
      viteEntries([
        { path: "fixture/postgres/", type: 53 },
        { path: "fixture/postgres/migrations/", type: 53 },
        {
          path: "fixture/postgres/migrations/001_foundation.sql",
          content: "create table public.items(id uuid primary key);\n",
        },
      ]).map((entry) =>
        entry.path === "fixture/ohmyhost.yaml"
          ? {
              ...entry,
              content:
                "version: 1\nproject: vite-app\nbuild:\n  install: pnpm install --frozen-lockfile\n  command: pnpm build\n  output: dist\nruntime:\n  mode: static\ndatabase:\n  enabled: true\n  migrations: postgres/migrations\n",
            }
          : entry,
      ),
    );
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        async acquireExact(request, sink) {
          const writer = await sink.begin(request.identity);
          await writer.write(sourceArchive);
          return writer.commit({
            archiveFormat: "tar.gz",
            byteLength: sourceArchive.byteLength,
            sha256: DIGEST,
          });
        },
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;

    await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
      code: "source_migration_filename_noncanonical",
    });
    await expect(fetcher.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherMigrationFilenameNoncanonicalError,
    );
    // An unreadable migration file crosses the boundary as a typed refusal naming the file.
    expect(
      normalizeSourceFetcherFailure(new MigrationBundleInvalidError("20261123093000_a.sql")),
    ).toMatchObject({
      code: "source_migration_invalid",
      path: "20261123093000_a.sql",
    });
    sourceArchive = await gzipTar(
      viteEntries().map((entry) =>
        entry.path === "fixture/ohmyhost.yaml"
          ? { ...entry, path: "fixture/site/ohmyhost.yaml" }
          : entry,
      ),
    );
    await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
      name: "SourceFetcherRepositoryConfigurationMissingError",
      code: "source_repository_configuration_missing",
    });
    // A schema-invalid ohmyhost.yaml names no application yet; it is still the customer's to fix.
    sourceArchive = await gzipTar(
      viteEntries().map((entry) =>
        entry.path === "fixture/ohmyhost.yaml"
          ? { ...entry, content: String(entry.content).replace("mode: static", "mode: container") }
          : entry,
      ),
    );
    await expect(fetcher.inspectExact(inspection)).rejects.toMatchObject({
      name: "SourceFetcherFrameworkConversionRequiredError",
      code: "source_framework_conversion_required",
      adapter: null,
      requirement: null,
      diagnostic: { code: "repository_configuration_invalid", path: "ohmyhost.yaml" },
    });
  });

  it("fails closed for inspection grant substitution, timeout, and redacts provider details", async () => {
    const observed = request();
    const {
      knownArchiveSha256: _known,
      expectedSourceSha256: _expected,
      region: _region,
      ...inspection
    } = observed;
    void _known;
    void _expected;
    void _region;
    const deniedWithResolver = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: ({ resolver }) => {
        return {
          async acquireExact(input) {
            await resolver.resolve({
              context: input.identity.context,
              source: {
                ...input.identity.source,
                repository: { owner: input.identity.source.repository.owner, name: "other" },
              },
              deadline: input.deadline,
            });
            return receipt(observed);
          },
        };
      },
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(deniedWithResolver.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherInputError,
    );

    const timedOut = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi
          .fn()
          .mockRejectedValue(new GithubProviderTransportError("github_request_timeout")),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(timedOut.inspectExact(inspection)).rejects.toMatchObject({
      code: "source_fetch_transport_failed",
      message: "Source archive acquisition failed",
    });

    // GitHub answers 422 for a SHA the linked repository does not contain: an unpushed commit.
    const unpushed = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi
          .fn()
          .mockRejectedValue(new GithubProviderInputError("requested_commit_not_found" as never)),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    for (const attempt of [unpushed.inspectExact(inspection), unpushed.acquireExact(observed)]) {
      await expect(attempt).rejects.toMatchObject({
        code: "source_commit_not_found",
        message: "The linked GitHub repository has no such commit",
      });
    }
    await expect(unpushed.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherCommitNotFoundError,
    );
    const invalidSha = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({
        acquireExact: vi
          .fn()
          .mockRejectedValue(new GithubProviderInputError("invalid_requested_sha")),
      }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(invalidSha.inspectExact(inspection)).rejects.toBeInstanceOf(
      SourceFetcherInputError,
    );
  });

  it("rejects a durable receipt whose digest differs from the immutable plan", async () => {
    const invalid = { ...receipt(request()), sha256: "b".repeat(64) };
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: () => ({ acquireExact: vi.fn().mockResolvedValue(invalid) }),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: vi.fn(),
    });
    await expect(fetcher.acquireExact(request())).rejects.toMatchObject({
      code: "source_fetch_contract_invalid",
    });
  });

  it("validates any exact grantable repository link and returns no credential", async () => {
    const validator = vi.fn().mockResolvedValue({
      repositoryId: 24681012,
      owner: "aixyte",
      name: "stay-simpli",
    });
    const fetcher = createSourceFetcher({
      config,
      now: () => new Date("2026-08-19T20:00:00.000Z"),
      providerFactory: vi.fn(),
      sinkFactory: vi.fn(),
      repositoryLinkValidator: validator,
    });
    const link = {
      organizationId: ULIDS.organization,
      billingEpochId: ULIDS.billingEpoch,
      projectId: ULIDS.project,
      environmentId: ULIDS.environment,
      operationId: ULIDS.operation,
      installationId: 154436098,
      owner: "aixyte",
      name: "stay-simpli",
    };
    await expect(fetcher.validateRepositoryLink(link)).resolves.toEqual({
      installationId: 154436098,
      externalRepositoryId: "24681012",
      owner: "aixyte",
      name: "stay-simpli",
      permission: "contents:read",
    });
    expect(validator).toHaveBeenCalledWith({
      installationId: 154436098,
      owner: "aixyte",
      repository: "stay-simpli",
      deadline: new Date("2026-08-19T20:00:30.000Z"),
    });
    validator.mockResolvedValueOnce({
      repositoryId: 24681012,
      owner: "aixyte",
      name: "different-repository",
    });
    await expect(fetcher.validateRepositoryLink(link)).rejects.toMatchObject({
      code: "source_fetch_contract_invalid",
    });
  });
});
