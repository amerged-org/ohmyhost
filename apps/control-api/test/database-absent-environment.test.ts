import { parseUlid } from "@ohmyhost/platform";
import { describe, expect, it } from "vitest";

import { createD1DatabaseComputePort } from "../src/database-compute.js";
import { createProjectDatabaseDiagnosticsPort } from "../src/project-database-diagnostics.js";
import { createProjectDatabaseEventsPort } from "../src/project-database-events.js";
import { createProjectDatabaseWritePort } from "../src/project-database-write.js";
import { createControlApi, createUnavailableProductSurfacePort } from "../src/index.js";
import {
  API,
  BEARER,
  ENVIRONMENT_ID,
  JSON_BEARER,
  PROJECT_ID,
  routeDependencies,
} from "./helpers/app-routes-fixture.js";

const PROJECT = `${API}/v1/projects/${PROJECT_ID}`;
const UNKNOWN_PROJECT = `${API}/v1/projects/${parseUlid("0000000000000000000000000F")}`;

function computePort(readCompute: (input: unknown) => Promise<unknown>) {
  return createD1DatabaseComputePort(
    {
      readCompute,
      changeCompute: async () => {
        throw new Error("Unused compute change");
      },
      runComputeChange: async () => {
        throw new Error("Unused compute change");
      },
    },
    {
      readProjectDatabaseOperation: async () => {
        throw new Error("Unused operation read");
      },
      readProjectComputeContext: async () => {
        throw new Error("Unused compute context");
      },
    },
  );
}

describe("environment without a database", () => {
  it("reports database setup for table creation, queries and writes only in the visible environment", async () => {
    let computeUnavailable = false;
    const app = createControlApi(
      routeDependencies({
        databaseCompute: computePort(async (input) => {
          if ((input as { environment: string }).environment === "prod")
            throw new Error("Compute scope unavailable");
          if (computeUnavailable) throw new Error("Compute lookup timed out");
          return null;
        }),
        productSurface: {
          ...createUnavailableProductSurfacePort(),
          getProjectStatus: async () => ({
            status: 200,
            body: {
              project_id: PROJECT_ID,
              etag: `"sha256-${"a".repeat(64)}"`,
              handle: "calm-otter-waves",
              region: "us",
              dev_access_mode: "protected",
              lifecycle: "active",
              source: null,
              default_environment: null,
              head_deployment: null,
              dev_url: null,
              prod_url: null,
              latest_operation: null,
              cleanup_state: "not_started",
              environments: [{ id: ENVIRONMENT_ID, name: "dev" }],
            },
          }),
        },
        projectDatabaseEvents: createProjectDatabaseEventsPort(
          {
            databaseEvents: async () => ({ status: "absent" }),
            createDatabaseTable: async () => ({ status: "absent" }),
          },
          {
            readProjectDatabaseAdmission: async () => ({ status: "admitted" }),
            recordProjectDatabaseEventAudit: async () => ({ recorded: true }),
          },
          { now: () => new Date("2026-10-31T10:00:00.000Z") },
        ),
        projectDatabaseDiagnostics: createProjectDatabaseDiagnosticsPort({
          queryProject: async () => ({ status: "absent" }),
        }),
        projectDatabaseWrite: createProjectDatabaseWritePort({
          writeProject: async () => ({ status: "rejected", code: "scope" }),
        }),
      }),
    );

    const unknown = await app.request(`${UNKNOWN_PROJECT}/database/compute`, { headers: BEARER });
    expect(unknown.status).toBe(404);
    const reference = await unknown.json();

    const compute = await app.request(`${PROJECT}/database/compute?environment=dev`, {
      headers: BEARER,
    });
    expect(compute.status).toBe(200);
    expect(await compute.json()).toEqual({
      status: "not_set_up",
      next_step: expect.stringContaining("ohmyhost.yaml"),
    });

    const webhooks = await app.request(`${PROJECT}/database/webhooks?environment=dev`, {
      headers: BEARER,
    });
    expect(webhooks.status).toBe(404);
    await expect(webhooks.json()).resolves.toEqual(reference);

    for (const [route, body] of [
      ["query", { statement: "SELECT 1", parameters: [] }],
      ["write", { statement: "INSERT INTO entries (value) VALUES (1)", parameters: [] }],
      ["tables", { table: "entries", columns: [{ name: "value", type: "integer" }] }],
    ] as const) {
      computeUnavailable = false;
      const request = (project: string, environment: "dev" | "prod") =>
        app.request(`${project}/database/${route}`, {
          method: "POST",
          headers: { ...JSON_BEARER, "Idempotency-Key": "database-setup" },
          body: JSON.stringify({ ...body, environment }),
        });
      const response = await request(PROJECT, "dev");
      expect(response.status, route).toBe(409);
      expect(response.headers.get("Content-Type")).toContain("application/problem+json");
      await expect(response.json()).resolves.toMatchObject({
        code: "database_not_set_up",
        retryable: false,
        suggested_action: expect.stringMatching(/read requests.*do not change/i),
      });
      for (const hidden of [
        await request(UNKNOWN_PROJECT, "dev"),
        await request(PROJECT, "prod"),
      ]) {
        expect(hidden.status, route).toBe(404);
        await expect(hidden.json()).resolves.toEqual(reference);
      }
      computeUnavailable = true;
      const unavailable = await request(PROJECT, "dev");
      expect(unavailable.status, route).toBe(503);
      await expect(unavailable.json()).resolves.toMatchObject({
        code: "service_unavailable",
        retryable: true,
      });
    }
  });
});
