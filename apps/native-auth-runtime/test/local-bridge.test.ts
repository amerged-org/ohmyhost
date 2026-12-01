import { describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    readonly isDurableObject = true;
  },
  WorkerEntrypoint: class {
    constructor(
      protected readonly ctx: unknown,
      protected readonly env: unknown,
    ) {}
  },
}));
import { NativeAdminService } from "../src/worker-main.js";

describe("NativeAdminService.validateLocalSession", () => {
  it("validates scope bounds and forwards valid local session checks to the scoped realm DO", async () => {
    const validateSession = vi.fn(async () => ({
      user: { id: "u1", email: "owner@example.test" },
      session: { id: "s1", expiresAt: "2026-12-01T00:00:00.000Z" },
    }));
    const env = {
      NATIVE_AUTH_ENVIRONMENTS: {
        jurisdiction: () => ({
          getByName: () => ({ validateSession }),
        }),
      },
      NATIVE_AUTH_REGION_ID: "eu-dev",
    };
    const service = new NativeAdminService({} as never, env as never);
    const projectId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const environmentId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const deploymentId = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

    await expect(
      service.validateLocalSession({
        projectId,
        environmentId,
        deploymentId: "not-a-ulid",
        cookie: "__Host-s=1",
      }),
    ).rejects.toThrow("auth_unavailable");

    const session = await service.validateLocalSession({
      projectId,
      environmentId,
      deploymentId,
      cookie: "__Host-s=1",
    });
    expect(session).toEqual({
      user: { id: "u1", email: "owner@example.test" },
      session: { id: "s1", expiresAt: "2026-12-01T00:00:00.000Z" },
    });
    expect(validateSession).toHaveBeenCalledOnce();
  });
});
