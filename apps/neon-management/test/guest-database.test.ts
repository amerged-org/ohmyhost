import { expect, it, vi } from "vitest";
import { GUEST_POOL_ORGANIZATION_ID } from "@ohmyhost/contracts/previews";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      protected readonly ctx: unknown,
      protected readonly env: unknown,
    ) {}
  },
}));

import { NeonManagementService } from "../src/pgcf-worker-main.js";
import { assertGuestMigrationLimits } from "../src/guest-database.js";

const PROJECT_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CUSTOMER_ORG_ID = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const ENV_ID = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
const PROVIDER_PROJECT = "prj_guesttest00000000001";
const GUEST_DB_ID = "dbguest0000000000001";
const OP_DEL_ID = "op_del00000000000000001";
const BASE_ENV = {
  RUNTIME_CONFIGURATION_STATE: "configured" as const,
  PGCF_API_URL: "https://pgcf.example.test",
  PGCF_APPS_API_KEY: "pgcf_secret_key_for_unit_tests_01",
  PGCF_APPS_PROJECT_ID: PROVIDER_PROJECT,
};

it("exports, imports, and deletes unclaimed guest PGCF databases while enforcing guest-pool scope", async () => {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const fakeProviderFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    if (url.includes("/connection-uri")) {
      return Response.json({
        database_id: GUEST_DB_ID,
        database: GUEST_DB_ID,
        role: "app",
        includes_password: true,
        host: "db.pgcf.test",
        uri: `postgres://app:pass@db.pgcf.test:5432/${GUEST_DB_ID}?sslmode=require`,
      });
    }
    if (url.endsWith(`/v1/databases/${GUEST_DB_ID}`) && method === "DELETE") {
      return Response.json(
        {
          database: {
            id: GUEST_DB_ID,
            name: "guest-db",
            project_id: PROVIDER_PROJECT,
            region_id: "us-dev",
            size_class_id: "r256-s500m",
            generation: 2,
            observed_generation: 1,
            desired_state: "deleted",
            observed_state: "deleting",
            suspension_reason: null,
            effective_sleep_after_seconds: 300,
            resources: { memory_mib: 256, cpu_millicores: 250, storage_mib: 500 },
          },
          operation: {
            id: OP_DEL_ID,
            database_id: GUEST_DB_ID,
            project_id: PROVIDER_PROJECT,
            kind: "database.delete",
            status: "pending",
            generation: 2,
            error: null,
          },
        },
        { status: 202 },
      );
    }
    if (url.includes(`/v1/operations/${OP_DEL_ID}`)) {
      return Response.json({
        id: OP_DEL_ID,
        database_id: GUEST_DB_ID,
        project_id: PROVIDER_PROJECT,
        kind: "database.delete",
        status: "succeeded",
        generation: 2,
        error: null,
      });
    }
    if (url.includes("/webhooks") && method === "GET") {
      return Response.json({ data: [], next_cursor: null });
    }
    return new Response("not found", { status: 404 });
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeProviderFetch as typeof globalThis.fetch;

  const revoked: unknown[] = [];
  const fakeAdmin = {
    register: async () => ({}),
    inspect: async () => ({
      provider: "pgcf",
      providerProjectId: PROVIDER_PROJECT,
      databaseId: GUEST_DB_ID,
      registrationVersion: 1,
      status: "active",
    }),
    revoke: async (req: unknown) => {
      revoked.push(req);
      return {};
    },
    rebind: async () => ({}),
  };
  const stubMgmtRuntime = Object.fromEntries(
    [
      "resolveClaim",
      "readTarget",
      "authorizeClaim",
      "nextTargetVersion",
      "reserveOperation",
      "readOperation",
      "beginOperation",
      "recordOperation",
      "activateNewTarget",
      "recordMigrationReceipt",
      "readRuntimeBinding",
      "reservePgcfDatabaseRegistration",
      "putPgcfDatabaseRegistration",
      "reservePgcfDatabaseReauthorization",
      "putPgcfDatabaseReauthorization",
      "readPgcfDatabaseDeletion",
      "recordPgcfDeletionRevocation",
      "retirePgcfDatabaseTarget",
    ].map((m) => [m, async () => null]),
  );

  let mode: "export" | "import" | "import_fail" = "export";
  const fakeConnect = async () => ({
    client: {
      async query(text: string | { text: string; values?: unknown[] }, values?: unknown[]) {
        const sql = typeof text === "string" ? text : text.text;
        const params = typeof text === "string" ? values : text.values;
        queries.push({ sql, ...(params ? { values: params } : {}) });
        if (mode === "export") {
          if (sql.includes("FROM pg_tables")) {
            return { rows: [{ tablename: "items" }, { tablename: "lists" }], rowCount: 2 };
          }
          if (sql.includes("FROM pg_constraint")) {
            return { rows: [{ child: "items", parent: "lists" }], rowCount: 1 };
          }
          if (sql.includes("information_schema.columns")) {
            const table = params?.[0];
            return {
              rows:
                table === "lists"
                  ? [{ column_name: "id" }, { column_name: "title" }]
                  : [
                      { column_name: "id" },
                      { column_name: "list_id" },
                      { column_name: "created_at" },
                    ],
              rowCount: 2,
            };
          }
          if (sql.includes('FROM "public"."lists"')) {
            return { rows: [{ id: 1, title: "Groceries" }], rowCount: 1 };
          }
          if (sql.includes('FROM "public"."items"')) {
            return {
              rows: [{ id: 10, list_id: 1, created_at: new Date("2026-11-27T10:00:00.000Z") }],
              rowCount: 1,
            };
          }
          if (sql.includes("FROM pg_sequences")) {
            return { rows: [{ sequencename: "items_id_seq", last_value: 10 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (mode === "import_fail" && sql.includes("INSERT INTO")) {
          throw new Error("simulated_insert_failure");
        }
        if (sql.includes("information_schema.columns")) {
          return {
            rows: [
              { table_name: "lists", column_name: "id" },
              { table_name: "lists", column_name: "title" },
              { table_name: "items", column_name: "id" },
              { table_name: "items", column_name: "list_id" },
              { table_name: "items", column_name: "created_at" },
            ],
            rowCount: 5,
          };
        }
        if (sql.includes("FROM pg_sequences")) {
          return { rows: [{ sequencename: "items_id_seq" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
    close: async () => {},
  });

  const service = new NeonManagementService(
    {},
    {
      ...BASE_ENV,
      DATABASE_MANAGEMENT_RUNTIME: stubMgmtRuntime,
      PROJECT_DATABASE_ADMIN_US: fakeAdmin,
      PROJECT_DATABASE_ADMIN_EU: fakeAdmin,
      DATABASE_PRODUCT_RUNTIME: new Proxy(
        {
          readProductDiagnosticTarget: async () => ({
            provider: "pgcf",
            providerProjectId: PROVIDER_PROJECT,
            databaseId: GUEST_DB_ID,
            dataEnvironmentId: ENV_ID,
            originHost: "db.pgcf.test",
            roleName: "ohmyho_ro_test",
          }),
        },
        {
          get(target, prop) {
            return prop in target ? Reflect.get(target, prop) : async () => null;
          },
        },
      ),
    } as never,
    fakeConnect as never,
    undefined,
    async () => {},
  );

  try {
    // Refuses export for any non-guest-pool organization.
    await expect(
      service.exportGuestDatabase({ organizationId: CUSTOMER_ORG_ID, projectId: PROJECT_ID }),
    ).rejects.toThrow("internal guest pool");

    // Exports guest tables in topological FK order (lists before items) plus sequences.
    const snapshot = await service.exportGuestDatabase({
      organizationId: GUEST_POOL_ORGANIZATION_ID,
      projectId: PROJECT_ID,
    });
    expect(snapshot).toEqual({
      databaseId: GUEST_DB_ID,
      tables: [
        { name: "lists", columns: ["id", "title"], rows: [[1, "Groceries"]] },
        {
          name: "items",
          columns: ["id", "list_id", "created_at"],
          rows: [[10, 1, "2026-11-27T10:00:00.000Z"]],
        },
      ],
      sequences: [{ name: "items_id_seq", lastValue: 10 }],
      truncated: false,
    });

    // Imports snapshot into a claimed customer project with parameterized INSERTs + setval.
    mode = "import";
    const imported = await service.importGuestDatabase({
      organizationId: CUSTOMER_ORG_ID,
      projectId: PROJECT_ID,
      snapshot,
    });
    expect(imported).toEqual({ restoredTables: 2, restoredRows: 2 });
    expect(queries.some((q) => q.sql.includes("OVERRIDING SYSTEM VALUE"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("setval"))).toBe(true);

    // Rolls back cleanly when an import query fails.
    mode = "import_fail";
    await expect(
      service.importGuestDatabase({
        organizationId: CUSTOMER_ORG_ID,
        projectId: PROJECT_ID,
        snapshot,
      }),
    ).rejects.toThrow("simulated_insert_failure");

    // Refuses delete for non-guest-pool organization; deletes guest DB + revokes registry.
    await expect(
      service.deleteGuestDatabase({
        organizationId: CUSTOMER_ORG_ID,
        projectId: PROJECT_ID,
        physicalEnvironmentId: ENV_ID,
        providerProjectId: PROVIDER_PROJECT,
        databaseId: GUEST_DB_ID,
        region: "us",
      }),
    ).rejects.toThrow("Invalid guest database deletion scope");

    const deleted = await service.deleteGuestDatabase({
      organizationId: GUEST_POOL_ORGANIZATION_ID,
      projectId: PROJECT_ID,
      physicalEnvironmentId: ENV_ID,
      providerProjectId: PROVIDER_PROJECT,
      databaseId: GUEST_DB_ID,
      region: "us",
    });
    expect(deleted).toEqual({ deleted: true });
    expect(revoked).toHaveLength(1);

    // Enforces 5-table / 5-MiB guest migration cap with custom SQLSTATE OH001.
    await expect(
      assertGuestMigrationLimits({
        query: async () => ({
          rows: [{ table_count: 5, total_bytes: 5 * 1024 * 1024 }],
          rowCount: 1,
        }),
      } as never),
    ).resolves.toBeUndefined();
    await expect(
      assertGuestMigrationLimits(
        {
          query: async () => ({ rows: [{ table_count: 6, total_bytes: 1024 }], rowCount: 1 }),
        } as never,
        "migrations/20261127165243_six_tables.sql",
      ),
    ).rejects.toMatchObject({
      reason: "execution_failed",
      path: "migrations/20261127165243_six_tables.sql",
      statementIndex: 1,
      sqlstate: "OH001",
    });
    await expect(
      assertGuestMigrationLimits(
        {
          query: async () => ({
            rows: [{ table_count: 2, total_bytes: 5 * 1024 * 1024 + 1 }],
            rowCount: 1,
          }),
        } as never,
        "migrations/20261127165244_oversize.sql",
      ),
    ).rejects.toMatchObject({
      reason: "execution_failed",
      path: "migrations/20261127165244_oversize.sql",
      statementIndex: 1,
      sqlstate: "OH001",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
