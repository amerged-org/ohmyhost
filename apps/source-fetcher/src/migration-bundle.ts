import type { FrameworkPlan } from "@ohmyhost/platform";
import { inspectFrameworkArchive, readPreviewArchive } from "./vite-archive-inspector.js";

/** The limits of the build runtime's `readDatabaseMigrations`; a saved version is held to the same rules as a build. */
const MAXIMUM_FILES = 128;
const MAXIMUM_FILE_BYTES = 256 * 1024;
const MAXIMUM_TOTAL_BYTES = 2 * 1024 * 1024;
const MIGRATION_PATH = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*\d{14}_[a-z0-9][a-z0-9_-]*\.sql$/u;

/** A migration file as the executor takes it, with its digest in the form the ledger stores. */
export interface MigrationBundleFile {
  readonly path: string;
  readonly digest: `sha256:${string}`;
  readonly size: number;
  readonly body: Uint8Array;
}

/**
 * What a saved version declares for its database: whether it needs one, which sign-in it uses and every migration file
 * in order. A version that declares no database, or an empty migrations folder, returns no files.
 */
export interface MigrationBundle {
  readonly databaseEnabled: boolean;
  readonly auth: FrameworkPlan["auth"];
  readonly migrations: readonly MigrationBundleFile[];
}

/** A migration file the build runtime would refuse: oversize, empty, not UTF-8 text, a BOM, CR, or too many files. */
export class MigrationBundleInvalidError extends Error {
  public readonly code = "migration_sql_not_admitted" as const;
  public readonly path: string | null;
  public constructor(path: string | null) {
    super("A database migration file is not valid");
    this.name = "MigrationBundleInvalidError";
    this.path = path;
  }
}

async function digest(bytes: Uint8Array): Promise<`sha256:${string}`> {
  const owned = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  owned.set(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", owned.buffer));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Reads the migration files of the application in one verified archive; the inspector has already refused bad names. */
export async function readMigrationBundle(archive: Uint8Array): Promise<MigrationBundle> {
  const inspection = await inspectFrameworkArchive(archive);
  const plan = inspection.frameworkPlan;
  if (!plan.database.enabled) return { databaseEnabled: false, auth: plan.auth, migrations: [] };
  const root = plan.applicationRoot === "." ? "" : `${plan.applicationRoot}/`;
  const folder = `${root}${plan.database.migrations}/`;
  const files = await readPreviewArchive(archive);
  const selected = [...files]
    .filter(([path]) => path.startsWith(folder))
    .map(([path, file]) => ({ path: path.slice(folder.length), bytes: file.bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (selected.length > MAXIMUM_FILES) throw new MigrationBundleInvalidError(null);
  let total = 0;
  const migrations: MigrationBundleFile[] = [];
  for (const { path, bytes } of selected) {
    total += bytes.byteLength;
    if (
      !MIGRATION_PATH.test(path) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAXIMUM_FILE_BYTES ||
      total > MAXIMUM_TOTAL_BYTES ||
      (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
      bytes.includes(0)
    )
      throw new MigrationBundleInvalidError(MIGRATION_PATH.test(path) ? path : null);
    let sql: string;
    try {
      sql = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new MigrationBundleInvalidError(path);
    }
    if (sql.includes("\r")) throw new MigrationBundleInvalidError(path);
    migrations.push({ path, digest: await digest(bytes), size: bytes.byteLength, body: bytes });
  }
  return { databaseEnabled: true, auth: plan.auth, migrations };
}
