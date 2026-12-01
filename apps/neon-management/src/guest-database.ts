import {
  GUEST_DATABASE_LIMIT_SQLSTATE,
  GUEST_DATABASE_MAX_BYTES,
  GUEST_DATABASE_MAX_TABLES,
  GUEST_POOL_ORGANIZATION_ID,
  type GuestDatabaseSequenceSnapshot,
  type GuestDatabaseSnapshot,
  type GuestDatabaseTableSnapshot,
} from "@ohmyhost/contracts/previews";
import type { PgcfPostgresTarget, ProjectDatabaseSqlTarget } from "@ohmyhost/database";
import {
  DatabaseMigrationExecutionError,
  parseUlid,
  type DatabaseMigrationClient,
} from "@ohmyhost/platform";
import { PgcfProviderError, type PgcfProjectProvider } from "@ohmyhost/provider-pgcf";
import { databaseWebhooks, webhookCleanupKey } from "./pgcf-database-events.js";
import {
  pause,
  PGCF_DELETE_WAIT_ATTEMPTS,
  PGCF_DELETE_WAIT_INTERVAL_MS,
  type PgcfDatabaseAdminBinding,
} from "./pgcf-runtime.js";

const MAX_EXPORT_TABLES = 100;
const MAX_EXPORT_ROWS_PER_TABLE = 10_000;
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const INSERT_CHUNK_ROWS = 100;

interface PgcfSqlConnection {
  readonly client: DatabaseMigrationClient;
  close(): Promise<void>;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function parseRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("Invalid guest database request");
  }
  return raw as Record<string, unknown>;
}

function topologicalSortTables(
  tables: readonly string[],
  edges: readonly { readonly child: string; readonly parent: string }[],
): string[] {
  const tableSet = new Set(tables);
  const deps = new Map<string, Set<string>>();
  for (const name of tables) deps.set(name, new Set());
  for (const edge of edges) {
    if (edge.child !== edge.parent && tableSet.has(edge.child) && tableSet.has(edge.parent)) {
      deps.get(edge.child)?.add(edge.parent);
    }
  }
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (name: string) => {
    if (visited.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const parent of [...(deps.get(name) ?? [])].sort()) visit(parent);
    visiting.delete(name);
    visited.add(name);
    ordered.push(name);
  };
  for (const name of [...tables].sort()) visit(name);
  return ordered;
}

/**
 * Exports all user-table rows and sequences of an unclaimed guest-pool PGCF database into a
 * bounded JSON snapshot suitable for compressed R2 archival and later claim restoration.
 */
export async function exportGuestPgcfDatabase(
  deps: {
    readonly readTarget: (scope: {
      organizationId: string;
      projectId: string;
      environment: "dev" | "prod";
    }) => Promise<ProjectDatabaseSqlTarget | null>;
    readonly provider: Pick<PgcfProjectProvider, "projectId" | "readConnection">;
    readonly connect: (uri: string, target: PgcfPostgresTarget) => Promise<PgcfSqlConnection>;
  },
  raw: unknown,
): Promise<GuestDatabaseSnapshot | null> {
  const value = parseRecord(raw);
  const organizationId = parseUlid(String(value["organizationId"]));
  const projectId = parseUlid(String(value["projectId"]));
  if (organizationId !== GUEST_POOL_ORGANIZATION_ID) {
    throw new TypeError("Guest database export is restricted to the internal guest pool");
  }
  const target = await deps.readTarget({ organizationId, projectId, environment: "prod" });
  if (target === null) return null;
  if (target.provider !== "pgcf" || target.providerProjectId !== deps.provider.projectId) {
    throw new Error("Guest database target is unavailable");
  }
  const handle = await deps.provider.readConnection(target.databaseId, "app");
  return handle.consume(async (uri) => {
    const connection = await deps.connect(uri, {
      provider: "pgcf",
      host: handle.host,
      databaseId: target.databaseId,
      role: "app",
    });
    try {
      await connection.client.query("BEGIN READ ONLY");
      await connection.client.query("SET LOCAL statement_timeout='15s'");
      const tableRes = await connection.client.query(
        "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_ohmyhost_migrations' ORDER BY tablename ASC",
      );
      const rawTables = tableRes.rows
        .map((r) => String(r["tablename"] ?? ""))
        .filter((name) => name.length > 0)
        .slice(0, MAX_EXPORT_TABLES);
      const fkRes = await connection.client.query(
        `SELECT child.relname AS child, parent.relname AS parent
           FROM pg_constraint con
           JOIN pg_class child ON child.oid=con.conrelid
           JOIN pg_namespace cns ON cns.oid=child.relnamespace
           JOIN pg_class parent ON parent.oid=con.confrelid
           JOIN pg_namespace pns ON pns.oid=parent.relnamespace
          WHERE con.contype='f' AND cns.nspname='public' AND pns.nspname='public'`,
      );
      const orderedTables = topologicalSortTables(
        rawTables,
        fkRes.rows.map((r) => ({
          child: String(r["child"] ?? ""),
          parent: String(r["parent"] ?? ""),
        })),
      );

      let totalBytes = 0;
      let truncated = tableRes.rows.length > MAX_EXPORT_TABLES;
      const tables: GuestDatabaseTableSnapshot[] = [];

      for (const tableName of orderedTables) {
        const colRes = await connection.client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER' ORDER BY ordinal_position ASC",
          [tableName],
        );
        const columns = colRes.rows
          .map((r) => String(r["column_name"] ?? ""))
          .filter((c) => c.length > 0);
        if (columns.length === 0) continue;
        const colList = columns.map(quoteIdent).join(", ");
        const dataRes = await connection.client.query(
          `SELECT ${colList} FROM "public".${quoteIdent(tableName)} LIMIT ${MAX_EXPORT_ROWS_PER_TABLE + 1}`,
        );
        if (dataRes.rows.length > MAX_EXPORT_ROWS_PER_TABLE) truncated = true;
        const rows: unknown[][] = [];
        for (const row of dataRes.rows.slice(0, MAX_EXPORT_ROWS_PER_TABLE)) {
          const tuple = columns.map((col) => {
            const cell: unknown = row[col];
            return cell instanceof Date ? cell.toISOString() : (cell ?? null);
          });
          const approx = Buffer.byteLength(JSON.stringify(tuple), "utf8");
          if (totalBytes + approx > MAX_EXPORT_BYTES) {
            truncated = true;
            break;
          }
          totalBytes += approx;
          rows.push(tuple);
        }
        tables.push({ name: tableName, columns, rows });
      }

      const seqRes = await connection.client.query(
        "SELECT sequencename, last_value FROM pg_sequences WHERE schemaname='public' AND last_value IS NOT NULL ORDER BY sequencename ASC",
      );
      const sequences: GuestDatabaseSequenceSnapshot[] = seqRes.rows
        .map((r) => ({
          name: String(r["sequencename"] ?? ""),
          lastValue:
            typeof r["last_value"] === "number" ? r["last_value"] : String(r["last_value"] ?? "1"),
        }))
        .filter((s) => s.name.length > 0);

      await connection.client.query("ROLLBACK");
      return { databaseId: target.databaseId, tables, sequences, truncated };
    } finally {
      await connection.close();
    }
  });
}

/**
 * Restores an exported guest database snapshot into a newly claimed customer project's migrated
 * PGCF database using strictly validated identifiers and parameterized INSERT statements.
 */
export async function importGuestPgcfDatabase(
  deps: {
    readonly readTarget: (scope: {
      organizationId: string;
      projectId: string;
      environment: "dev" | "prod";
    }) => Promise<ProjectDatabaseSqlTarget | null>;
    readonly provider: Pick<PgcfProjectProvider, "projectId" | "readConnection">;
    readonly connect: (uri: string, target: PgcfPostgresTarget) => Promise<PgcfSqlConnection>;
  },
  raw: unknown,
): Promise<{ readonly restoredTables: number; readonly restoredRows: number }> {
  const value = parseRecord(raw);
  const organizationId = parseUlid(String(value["organizationId"]));
  const projectId = parseUlid(String(value["projectId"]));
  const snapshot = parseRecord(value["snapshot"]) as unknown as GuestDatabaseSnapshot;
  if (!Array.isArray(snapshot.tables) || !Array.isArray(snapshot.sequences)) {
    throw new TypeError("Invalid guest database snapshot");
  }
  const target = await deps.readTarget({ organizationId, projectId, environment: "prod" });
  if (target === null) {
    throw new Error("Target customer database is unavailable for restore");
  }
  if (target.provider !== "pgcf" || target.providerProjectId !== deps.provider.projectId) {
    throw new Error("Target customer database scope mismatch");
  }
  const handle = await deps.provider.readConnection(target.databaseId, "app");
  return handle.consume(async (uri) => {
    const connection = await deps.connect(uri, {
      provider: "pgcf",
      host: handle.host,
      databaseId: target.databaseId,
      role: "app",
    });
    let restoredTables = 0;
    let restoredRows = 0;
    try {
      await connection.client.query("BEGIN");
      await connection.client.query("SET LOCAL statement_timeout='30s'");
      const colMeta = await connection.client.query(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND is_generated='NEVER'",
      );
      const allowedColumns = new Map<string, Set<string>>();
      for (const row of colMeta.rows) {
        const t = String(row["table_name"] ?? "");
        const c = String(row["column_name"] ?? "");
        if (!t || !c || t === "_ohmyhost_migrations") continue;
        let set = allowedColumns.get(t);
        if (!set) {
          set = new Set();
          allowedColumns.set(t, set);
        }
        set.add(c);
      }

      for (const table of snapshot.tables) {
        const validCols = allowedColumns.get(table.name);
        if (!validCols || table.columns.length === 0 || table.rows.length === 0) continue;
        if (table.columns.some((col) => !validCols.has(col))) continue;
        const colSql = table.columns.map(quoteIdent).join(", ");
        for (let offset = 0; offset < table.rows.length; offset += INSERT_CHUNK_ROWS) {
          const chunk = table.rows.slice(offset, offset + INSERT_CHUNK_ROWS);
          const params: unknown[] = [];
          const placeholders: string[] = [];
          for (const row of chunk) {
            if (!Array.isArray(row) || row.length !== table.columns.length) continue;
            const tuplePlaceholders: string[] = [];
            for (const cell of row) {
              params.push(cell);
              tuplePlaceholders.push(`$${params.length}`);
            }
            placeholders.push(`(${tuplePlaceholders.join(", ")})`);
          }
          if (placeholders.length === 0) continue;
          await connection.client.query(
            `INSERT INTO "public".${quoteIdent(table.name)} (${colSql}) OVERRIDING SYSTEM VALUE VALUES ${placeholders.join(", ")} ON CONFLICT DO NOTHING`,
            params,
          );
          restoredRows += placeholders.length;
        }
        restoredTables += 1;
      }

      const seqMeta = await connection.client.query(
        "SELECT sequencename FROM pg_sequences WHERE schemaname='public'",
      );
      const allowedSequences = new Set(seqMeta.rows.map((r) => String(r["sequencename"] ?? "")));
      for (const seq of snapshot.sequences) {
        if (!allowedSequences.has(seq.name)) continue;
        const numeric = Number(seq.lastValue);
        if (!Number.isSafeInteger(numeric) || numeric < 1) continue;
        await connection.client.query(
          `SELECT setval('"public".${seq.name.replaceAll('"', '""')}', $1, true)`,
          [numeric],
        );
      }

      await connection.client.query("COMMIT");
      return { restoredTables, restoredRows };
    } catch (error) {
      try {
        await connection.client.query("ROLLBACK");
      } catch {
        /* Connection may already be closed; preserve original error. */
      }
      throw error;
    } finally {
      await connection.close();
    }
  });
}

/**
 * Deletes an unclaimed or retired guest-pool PGCF database and revokes its runtime registration.
 * Strictly fenced to GUEST_POOL_ORGANIZATION_ID; never touches any customer organization.
 */
export async function deleteGuestPgcfDatabase(
  deps: {
    readonly provider: Pick<
      PgcfProjectProvider,
      | "projectId"
      | "changeDatabase"
      | "readOperation"
      | "readDatabase"
      | "listWebhooks"
      | "deleteWebhook"
    >;
    readonly admin: (region: "us" | "eu") => PgcfDatabaseAdminBinding;
    readonly sleep?: (ms: number) => Promise<void>;
  },
  raw: unknown,
): Promise<{ readonly deleted: boolean }> {
  const value = parseRecord(raw);
  const organizationId = parseUlid(String(value["organizationId"]));
  const projectId = parseUlid(String(value["projectId"]));
  const physicalEnvironmentId = parseUlid(String(value["physicalEnvironmentId"]));
  const providerProjectId = String(value["providerProjectId"] ?? "");
  const databaseId = String(value["databaseId"] ?? "");
  const region = value["region"] === "eu" ? "eu" : "us";
  if (
    organizationId !== GUEST_POOL_ORGANIZATION_ID ||
    providerProjectId !== deps.provider.projectId ||
    !databaseId
  ) {
    throw new TypeError("Invalid guest database deletion scope");
  }
  const sleep = deps.sleep ?? pause;

  // Best-effort revoke of the preview/runtime database registry entry before deleting the PGCF instance.
  try {
    const admin = deps.admin(region);
    const existing = await admin.inspect({
      organizationId,
      projectId,
      physicalEnvironmentId,
      region,
    });
    if (existing && existing.status === "active") {
      await admin.revoke({
        organizationId,
        projectId,
        physicalEnvironmentId,
        operationId: physicalEnvironmentId,
        region,
        registrationVersion: existing.registrationVersion + 1,
        expectedRegistration: existing,
      });
    }
  } catch {
    /* Registration may already be absent or revoked; continue deleting the provider database. */
  }

  let deleted = false;
  try {
    let op = (
      await deps.provider.changeDatabase(
        databaseId,
        "delete",
        `guest-db-delete:${projectId}:${databaseId}`,
      )
    ).operation;
    for (
      let attempt = 0;
      attempt < PGCF_DELETE_WAIT_ATTEMPTS && (op.status === "pending" || op.status === "running");
      attempt++
    ) {
      await sleep(PGCF_DELETE_WAIT_INTERVAL_MS);
      op = await deps.provider.readOperation(op.id);
    }
    if (op.status === "succeeded") deleted = true;
  } catch (error) {
    if (error instanceof PgcfProviderError && error.status === 404) {
      deleted = true;
    } else {
      throw error;
    }
  }

  if (deleted) {
    try {
      const { webhooks } = await databaseWebhooks(
        deps.provider as PgcfProjectProvider,
        databaseId,
        true,
      );
      for (const webhook of webhooks) {
        try {
          await deps.provider.deleteWebhook(webhook.id, { key: webhookCleanupKey(webhook.id) });
        } catch {
          /* Best-effort webhook cleanup; orphan sweep handles remainders. */
        }
      }
    } catch {
      /* Webhook cleanup is best-effort for guest databases; orphan sweep catches any remainder. */
    }
  }
  return { deleted };
}

/** Rejects guest-pool migrations that exceed 5 user tables or 5 MiB total table/index storage. */
export async function assertGuestMigrationLimits(
  client: DatabaseMigrationClient,
  filePath: string | null = null,
): Promise<void> {
  const usage = await client.query<{
    table_count: number | string;
    total_bytes: number | string;
  }>(
    `SELECT count(*)::int AS table_count,
       COALESCE(sum(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))), 0)::bigint AS total_bytes
     FROM pg_tables
     WHERE schemaname = 'public' AND tablename <> '_ohmyhost_migrations'`,
  );
  const row = usage.rows[0];
  if (
    Number(row?.table_count ?? 0) > GUEST_DATABASE_MAX_TABLES ||
    Number(row?.total_bytes ?? 0) > GUEST_DATABASE_MAX_BYTES
  ) {
    throw new DatabaseMigrationExecutionError("execution_failed", filePath, {
      statementIndex: 1,
      sqlstate: GUEST_DATABASE_LIMIT_SQLSTATE,
    });
  }
}
