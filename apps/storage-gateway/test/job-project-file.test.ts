import { expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      _ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
import { JobProjectFileReader } from "../src/job-project-file.js";

it("reads the exact project bucket through Core's pin and discards a changed or deleted object", async () => {
  const organizationId = "01ARZ3NDEKTSV4RRFFQ69G5FAX",
    projectId = "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    environmentId = "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    scope = { organizationId, projectId, environmentId };
  const input = {
    scope,
    runId: "01ARZ3NDEKTSV4RRFFQ69G5FAY",
    generation: 1,
    fileRef: "01ARZ3NDEKTSV4RRFFQ69G5FAZ",
  };
  const digest = "b".repeat(32);
  const pin = {
    kind: "project",
    scope,
    bucketEnvironmentId: environmentId,
    region: "eu" as const,
    physicalKey: "private/images/receipt.png",
    sizeBytes: 3,
    etag: digest,
    mediaType: "image/png",
  };
  const resolveAttemptFile = vi.fn(async () => pin);
  const job = new JobProjectFileReader({} as never, {
    CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000001",
    CLOUDFLARE_R2_API_TOKEN: "x".repeat(32),
    CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID: "a".repeat(32),
    RUNTIME_CONFIGURATION_STATE: "configured",
    JOB_INPUT_AUTHORITY: { resolveAttemptFile },
  });
  const bytes = new Uint8Array([137, 80, 78]);
  const headers = {
    "content-length": "3",
    "content-type": "image/png",
    etag: '"' + digest + '"',
    "last-modified": new Date().toUTCString(),
  };
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(bytes, { headers }));
  try {
    const response = await job.readInput(input);
    expect(resolveAttemptFile).toHaveBeenCalledWith({ ...input, kind: "input" });
    expect(new URL(String(request.mock.calls[0]?.[0])).pathname).toBe(
      "/ohmyho-" +
        projectId.toLowerCase() +
        "-" +
        environmentId.toLowerCase() +
        "/private/images/receipt.png",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const cancel = vi.fn();
    request.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), {
        headers: { ...headers, etag: '"' + "c".repeat(32) + '"' },
      }),
    );
    await expect(job.readInput(input)).rejects.toThrow("job_file_changed");
    expect(cancel).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(job.readInput(input)).rejects.toThrow("job_file_changed");
    resolveAttemptFile.mockResolvedValueOnce({ ...pin, kind: "temporary" });
    await expect(job.readInput(input)).rejects.toThrow("job_not_found");
    resolveAttemptFile.mockRejectedValueOnce(new Error("job_scope_denied"));
    await expect(
      job.readInput({ ...input, scope: { ...scope, environmentId: organizationId } }),
    ).rejects.toThrow("job_scope_denied");
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    request.mockRestore();
  }
});
