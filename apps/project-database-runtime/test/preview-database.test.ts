import { expect, it } from "vitest";
import type { PreviewRuntimeRecord } from "@ohmyhost/contracts/previews";
import { authorizePreviewDatabase } from "../src/preview-database.js";
import { readDatabaseRegistrationReceipt } from "../src/registry.js";
import {
  assertGuestDatabaseWithinLimits,
  connectBoundedProjectDatabase,
  connectRlsProjectDatabase,
  executePreviewDatabase,
  GuestDatabaseLimitError,
  type ProjectDatabaseClient,
} from "../src/service.js";

it("uses the current logical assignment for shared data and rejects foreign or changed scope", async () => {
  const id = (n: number) => String(n).padStart(26, "0");
  const fence = { previewId: id(1), runtimeGeneration: 1, tokenGeneration: 1 };
  let preview = {
    ...fence,
    organizationId: id(2),
    projectId: id(3),
    environmentId: id(4),
    dataEnvironmentId: id(5),
    region: "eu",
    retirement: "none",
    state: "ready",
    assignmentVersion: 1,
    authGeneration: 1,
  } as unknown as PreviewRuntimeRecord;
  const binding = readDatabaseRegistrationReceipt({
    organizationId: id(2),
    projectId: id(3),
    physicalEnvironmentId: id(5),
    region: "eu",
    operationId: id(6),
    registrationVersion: 1,
    provider: "pgcf",
    providerProjectId: "p1234567890123456789",
    databaseId: "d1234567890123456789",
    originHost: "database.example.com",
    originDatabase: "d1234567890123456789",
    originUser: `ohmyho_rw_${id(5)}`,
    authorizedEnvironmentIds: [id(4), id(7)],
    status: "active",
  });
  if (binding.provider !== "pgcf") throw new Error("test registration is not PGCF");
  const authority = {
    PROJECT_PREVIEW_AUTHORITY: { authorizeDatabase: async () => ({ preview, binding }) },
  };
  const inspect = async () => binding;
  const admitted = await authorizePreviewDatabase(authority, fence, inspect);
  expect(admitted.scope).toMatchObject({ environmentId: id(4), physicalEnvironmentId: id(5) });
  preview = { ...preview, assignmentVersion: 2 };
  await expect(authorizePreviewDatabase(authority, fence, inspect, admitted)).rejects.toThrow();
  preview = { ...preview, environmentId: id(8) };
  await expect(authorizePreviewDatabase(authority, fence, inspect)).rejects.toThrow();
  preview = { ...preview, environmentId: id(4), dataEnvironmentId: id(8) };
  await expect(authorizePreviewDatabase(authority, fence, inspect)).rejects.toThrow();
});

it("enforces the 5-table / 5-MiB guest database limit before commit and rolls back with SQLSTATE OH001", async () => {
  let tableCount = 5;
  let totalBytes = 5 * 1024 * 1024;
  const commands: string[] = [];
  const createClient = (): ProjectDatabaseClient => ({
    connect: async () => undefined,
    end: async () => undefined,
    query: async ({ text }) => {
      commands.push(text);
      if (text.includes("pg_try_advisory_xact_lock")) {
        return { command: "SELECT", rows: [{ held: true }], rowCount: 1 };
      }
      if (text.includes("pg_total_relation_size")) {
        return {
          command: "SELECT",
          rows: [{ table_count: tableCount, total_bytes: totalBytes }],
          rowCount: 1,
        };
      }
      return { command: text.split(/\s+/u)[0] ?? "SELECT", rows: [], rowCount: 0 };
    },
  });
  const deadline = { run: <T>(op: () => Promise<T>) => op() };
  const authorize = async () => undefined;

  // At the exact 5-table / 5-MiB boundary, preview writes succeed.
  await expect(
    executePreviewDatabase(
      "postgres://app:pass@db.test/guest",
      { createClient },
      "query",
      { text: "INSERT INTO items(title) VALUES ($1)", values: ["ok"] },
      authorize,
      deadline,
      assertGuestDatabaseWithinLimits,
    ),
  ).resolves.toMatchObject({ command: "INSERT" });

  // Crossing 5 tables rolls back and rejects with GuestDatabaseLimitError (OH001).
  tableCount = 6;
  await expect(
    executePreviewDatabase(
      "postgres://app:pass@db.test/guest",
      { createClient },
      "query",
      { text: "CREATE TABLE t6(id int)", values: [] },
      authorize,
      deadline,
      assertGuestDatabaseWithinLimits,
    ),
  ).rejects.toSatisfy((e: unknown) => e instanceof GuestDatabaseLimitError && e.code === "OH001");
  expect(commands.at(-1)).toBe("ROLLBACK");

  // Crossing 5 MiB rolls back on held bounded connections and RLS transactions too.
  tableCount = 2;
  totalBytes = 5 * 1024 * 1024 + 1;
  const held = await connectBoundedProjectDatabase(
    "postgres://app:pass@db.test/guest",
    { createClient },
    1,
    () => 1_000,
    authorize,
    assertGuestDatabaseWithinLimits,
  );
  await held.query({ text: "BEGIN", values: [] });
  await held.query({ text: "INSERT INTO items(title) VALUES ($1)", values: ["big"] });
  await expect(held.query({ text: "COMMIT", values: [] })).rejects.toBeInstanceOf(
    GuestDatabaseLimitError,
  );
  await expect(
    held.query({ text: "INSERT INTO items(title) VALUES ($1)", values: ["auto"] }),
  ).rejects.toBeInstanceOf(GuestDatabaseLimitError);
  await held.close();

  const rls = await connectRlsProjectDatabase(
    "postgres://app:pass@db.test/guest",
    { createClient },
    1,
    null,
    authorize,
    () => 1_000,
    assertGuestDatabaseWithinLimits,
  );
  await expect(
    rls.query({ text: "INSERT INTO items(title) VALUES ($1)", values: ["rls"] }),
  ).rejects.toBeInstanceOf(GuestDatabaseLimitError);
  await rls.close();
});
