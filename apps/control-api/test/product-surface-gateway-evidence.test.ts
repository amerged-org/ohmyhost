import { describe, expect, it } from "vitest";

import { createProductSurfacePort } from "../src/product-surface.js";

const organizationId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const projectId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

describe("customer project status gateway projection", () => {
  it("fails closed on a forged persisted gateway receipt", async () => {
    const surface = createProductSurfacePort({
      persistence: {
        readProjectStatus: async () => ({
          projection: {
            project_id: projectId,
            name: "Customer project",
            handle: "calm-river-studio",
            region: "us",
            dev_access_mode: "protected",
            lifecycle_state: "active",
            lifecycle_version: 1,
            gateway_evidence: {
              dev: { runtime_provider: "wfp", wfp_receipt_id: "foreign-receipt" },
              prod: null,
            },
            source: null,
            default_environment: null,
            environments: [],
            deployments: [],
          },
          headDeployment: null,
          latestOperation: undefined,
          cleanupState: undefined,
        }),
      } as never,
      clock: { now: () => new Date("2026-09-23T00:00:00.000Z") },
      ids: {} as never,
      sourceInspector: {} as never,
      dataChanges: {} as never,
    });
    await expect(surface.getProjectStatus({ organizationId, projectId } as never)).rejects.toThrow(
      "Persisted dev gateway evidence is invalid",
    );
  });

  it("reports deterministic expected_prod_url and expected_dev_url before the first deployment", async () => {
    const makeSurface = (
      environments: readonly { id: string; name: "dev" | "prod" }[],
      platform: "development" | "production",
    ) =>
      createProductSurfacePort({
        platform,
        persistence: {
          readProjectStatus: async () => ({
            projection: {
              project_id: projectId,
              name: "Customer project",
              handle: "calm-river-studio",
              region: "eu",
              dev_access_mode: "protected",
              lifecycle_state: "active",
              lifecycle_version: 1,
              gateway_evidence: { dev: null, prod: null },
              source: null,
              default_environment:
                environments[0] === undefined
                  ? null
                  : {
                      environment_id: environments[0].id,
                      name: environments[0].name,
                      active_deployment_id: null,
                    },
              environments,
              deployments: [],
            },
            headDeployment: null,
            latestOperation: undefined,
            cleanupState: undefined,
          }),
        } as never,
        clock: { now: () => new Date("2026-11-26T00:00:00.000Z") },
        ids: {} as never,
        sourceInspector: {} as never,
        dataChanges: {} as never,
      });

    const withDev = await makeSurface(
      [
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", name: "dev" },
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", name: "prod" },
      ],
      "production",
    ).getProjectStatus({ organizationId, projectId } as never);
    expect(withDev?.body).toMatchObject({
      dev_url: null,
      prod_url: null,
      expected_dev_url: "https://dev-calm-river-studio.check.omh.st",
      expected_prod_url: "https://calm-river-studio.check.omh.st",
    });

    const prodOnlyDevPlatform = await makeSurface(
      [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", name: "prod" }],
      "development",
    ).getProjectStatus({ organizationId, projectId } as never);
    expect(prodOnlyDevPlatform?.body).toMatchObject({
      dev_url: null,
      prod_url: null,
      expected_dev_url: null,
      expected_prod_url: "https://calm-river-studio.dev.check.omh.st",
    });
  });
});
