/* global process */
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultMigrationsDir = path.join(repositoryRoot, "packages/database/migrations");
/** @type {Map<string, Promise<string>>} */
const inflightTemplates = new Map();
/** @type {Set<string>} */
const sweptRoots = new Set();
/** @type {string | undefined} */
let cachedPostgresVersion;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function fastPostgresTempRoot(env = process.env) {
  const override = env["OHMYHOST_TEST_PG_TMPDIR"];
  if (typeof override === "string" && override.trim() !== "") return override.trim();
  if (process.platform === "linux") {
    try {
      accessSync("/dev/shm", fsConstants.W_OK);
      return "/dev/shm/ohmyho-pg-fixtures";
    } catch {
      // Fall back to os.tmpdir() when /dev/shm is unavailable.
    }
  }
  return path.join(tmpdir(), "ohmyho-pg-fixtures");
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function postgresMajorVersion(env) {
  if (cachedPostgresVersion !== undefined) return cachedPostgresVersion;
  cachedPostgresVersion = execFileSync("initdb", ["--version"], {
    env,
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  return cachedPostgresVersion;
}

/**
 * @param {string} migrationsDir
 * @param {string} schema
 * @param {readonly string[]} initdbArgs
 * @param {string} pgVersion
 * @returns {string}
 */
function migrationsDigest(migrationsDir, schema, initdbArgs, pgVersion) {
  const hash = createHash("sha256");
  hash.update(`pg-template:v1:${pgVersion}:schema=${schema}:args=${initdbArgs.join(" ")}\n`);
  const entries = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith(".mjs") || entry.endsWith(".sql"))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const name of entries) {
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(path.join(migrationsDir, name)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 24);
}

/** @returns {Promise<number>} */
export async function reserveLocalPort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Failed to reserve a PostgreSQL test port"));
        return;
      }
      server.close((error) => (error === undefined ? resolvePort(address.port) : reject(error)));
    });
  });
}

/**
 * @param {number} port
 * @returns {string}
 */
export function fastPostgresStartOptions(port) {
  return `-F -c synchronous_commit=off -c full_page_writes=off -c max_connections=100 -p ${String(port)} -h 127.0.0.1 -k ''`;
}

/**
 * Ensures a cleanly stopped, pre-migrated PostgreSQL 18 PGDATA template directory exists on
 * fast ephemeral storage (/dev/shm on Linux, os.tmpdir() elsewhere). Concurrency across parallel
 * workers is lock-free via atomic rename; callers clone the template into their own isolated cluster.
 *
 * @param {{
 *   schema: string;
 *   migrationsDir?: string;
 *   initdbArgs?: readonly string[];
 *   migrateSchema: (connectionString: string, schema: string) => Promise<void>;
 *   env?: NodeJS.ProcessEnv;
 * }} options
 * @returns {Promise<string>}
 */
export async function ensureMigratedPostgresTemplate({
  schema,
  migrationsDir = defaultMigrationsDir,
  initdbArgs = ["-A", "trust", "-U", "postgres"],
  migrateSchema,
  env = process.env,
}) {
  const root = fastPostgresTempRoot(env);
  const digest = migrationsDigest(migrationsDir, schema, initdbArgs, postgresMajorVersion(env));
  const templateDir = path.join(root, `tpl-${schema}-${digest}`);
  const readyMarker = path.join(templateDir, ".omh-ready");
  const dataDir = path.join(templateDir, "data");
  const sweepKey = `${root}:${schema}`;
  if (!sweptRoots.has(sweepKey)) {
    sweptRoots.add(sweepKey);
    evictStaleEntries(root, schema, path.basename(templateDir));
  }
  if (existsSync(readyMarker) && existsSync(dataDir)) {
    touchTemplateDir(templateDir);
    return dataDir;
  }

  const inflight = inflightTemplates.get(templateDir);
  if (inflight !== undefined) return inflight;

  const build = (async () => {
    mkdirSync(root, { recursive: true });
    if (existsSync(readyMarker) && existsSync(dataDir)) {
      touchTemplateDir(templateDir);
      return dataDir;
    }

    const stagingDir = path.join(
      root,
      `staging-${schema}-${digest}-${String(process.pid)}-${randomUUID()}`,
    );
    const stagingData = path.join(stagingDir, "data");
    const logFile = path.join(stagingDir, "postgres.log");
    mkdirSync(stagingDir, { recursive: true });
    chmodSync(stagingDir, 0o700);

    let started = false;
    try {
      await executeFile("initdb", ["-D", stagingData, ...initdbArgs], { env });
      const port = await reserveLocalPort();
      await executeFile(
        "pg_ctl",
        ["-D", stagingData, "-l", logFile, "-o", fastPostgresStartOptions(port), "-w", "start"],
        { env },
      );
      started = true;
      const connectionString = `postgresql://postgres@127.0.0.1:${String(port)}/postgres`;
      await migrateSchema(connectionString, schema);
      await executeFile("pg_ctl", ["-D", stagingData, "-m", "fast", "-w", "stop"], { env });
      started = false;
      rmSync(logFile, { force: true });
      writeFileSync(path.join(stagingDir, ".omh-ready"), "ok\n");
    } catch (error) {
      if (started || existsSync(path.join(stagingData, "postmaster.pid"))) {
        await executeFile("pg_ctl", ["-D", stagingData, "-m", "immediate", "-w", "stop"], {
          env,
        }).catch(() => {});
      }
      rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    }

    try {
      renameSync(stagingDir, templateDir);
      evictStaleEntries(root, schema, path.basename(templateDir));
    } catch {
      rmSync(stagingDir, { recursive: true, force: true });
      if (!existsSync(readyMarker) || !existsSync(dataDir)) {
        throw new Error(`PostgreSQL template publish failed for ${templateDir}`);
      }
    }
    touchTemplateDir(templateDir);
    return dataDir;
  })();

  inflightTemplates.set(templateDir, build);
  try {
    return await build;
  } finally {
    inflightTemplates.delete(templateDir);
  }
}

/**
 * @param {string} dir
 */
function touchTemplateDir(dir) {
  try {
    const now = new Date();
    utimesSync(dir, now, now);
  } catch {
    // Best-effort mtime refresh so active templates stay protected from eviction.
  }
}

/**
 * @param {string} root
 * @param {string} schema
 * @param {string} keepName
 */
function evictStaleEntries(root, schema, keepName) {
  const templateCutoffMs = Date.now() - 30 * 60 * 1000;
  const orphanCutoffMs = Date.now() - 60 * 60 * 1000;
  const schemaPrefix = `tpl-${schema}-`;
  try {
    const names = readdirSync(root);
    /** @type {{ full: string; mtimeMs: number }[]} */
    const templates = [];
    for (const name of names) {
      if (name === keepName) continue;
      const full = path.join(root, name);
      let mtimeMs;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      if (name.startsWith(schemaPrefix)) {
        templates.push({ full, mtimeMs });
      } else if (
        (name.startsWith("staging-") ||
          name.startsWith("ohmyhost-control-api-postgres-") ||
          name.startsWith("omh-control-")) &&
        mtimeMs < orphanCutoffMs
      ) {
        rmSync(full, { recursive: true, force: true });
      }
    }
    templates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of templates.slice(2)) {
      if (entry.mtimeMs < templateCutoffMs) rmSync(entry.full, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of old schema templates and abandoned run directories in /dev/shm or tmpdir.
  }
}

/**
 * @param {string} templateDataDir
 * @param {string} destinationDataDir
 */
export function clonePostgresTemplateData(templateDataDir, destinationDataDir) {
  cpSync(templateDataDir, destinationDataDir, { recursive: true });
  chmodSync(destinationDataDir, 0o700);
}
