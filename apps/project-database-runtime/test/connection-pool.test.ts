import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";

import type { PoolClient } from "pg";
import { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";

import {
  DatabaseLanePool,
  pooledClientDependencies,
  WAKE_REFUSAL_BUDGET_MS,
  WAKE_REFUSAL_STATES,
  WAKE_RETRY_CAP_MS,
  wakeRetryDelayMs,
} from "../src/connection-pool.js";

const target = {
  provider: "pgcf" as const,
  host: "sql.pgcf.example",
  databaseId: "d1234567890123456789",
  role: "omh_pgcf_fixture",
};
const connectionString = `postgres://${target.role}:fixture-password@${target.host}/${target.databaseId}`;

function sqlstateError(code: string): Error {
  return Object.assign(new Error("the database is not accepting connections"), { code });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("waits for DISCARD ALL before returning a lease and destroys it on cleanup failure", async () => {
  for (const outcome of ["reuse", "cleanup failure", "abort", "invalidation"] as const) {
    const pool = new DatabaseLanePool(connectionString, 1, target);
    const discard = Promise.withResolvers<undefined>();
    const release = vi.fn();
    const backend = Object.assign(new EventEmitter(), {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockImplementationOnce(() => discard.promise),
      release,
      end: vi.fn(async () => {
        backend.emit("error", new Error("backend terminated"));
        pool.emit("remove", backend);
      }),
    });
    const connect = vi.spyOn(Pool.prototype, "connect").mockImplementationOnce(() => {
      pool.emit("connect", backend);
      return Promise.resolve(backend as unknown as PoolClient);
    });
    const client = pooledClientDependencies(pool).createClient({});
    const applicationError = vi.fn();
    client.on?.("error", applicationError);
    await client.connect();
    await expect(client.query({ text: "SELECT 1", values: [] })).resolves.toEqual({ rows: [] });
    if (outcome === "abort") {
      await client.terminate?.();
      expect(backend.query).toHaveBeenCalledTimes(1);
      expect(backend.end).toHaveBeenCalledOnce();
      expect(applicationError).not.toHaveBeenCalled();
    } else if (outcome === "invalidation") {
      await pool.invalidate();
      expect(backend.query).toHaveBeenCalledTimes(1);
      expect(backend.end).toHaveBeenCalledOnce();
    } else {
      const ending = client.end();
      expect(backend.query).toHaveBeenLastCalledWith("DISCARD ALL");
      expect(release).not.toHaveBeenCalled();
      if (outcome === "cleanup failure") discard.reject(new Error("cleanup failed"));
      else discard.resolve(undefined);
      await ending;
      if (outcome === "cleanup failure")
        expect(() => backend.emit("error", new Error("late cleanup failure"))).not.toThrow();
    }
    expect(release).toHaveBeenCalledExactlyOnceWith(outcome !== "reuse");
    if (outcome !== "invalidation") await pool.end();
    connect.mockRestore();
  }
});

it("retries a connection refused with 53300 once after one second and then connects", async () => {
  vi.useFakeTimers();
  const release = vi.fn();
  const client = { release } as unknown as PoolClient;
  const connect = vi
    .spyOn(Pool.prototype, "connect")
    .mockRejectedValueOnce(sqlstateError("53300"))
    .mockImplementationOnce(() => Promise.resolve(client));
  const pool = new DatabaseLanePool(connectionString, 1, target);

  const acquired = new Promise<PoolClient>((resolve, reject) => {
    pool.connect((error, leased, done) => {
      if (leased === undefined) reject(error);
      else {
        done();
        resolve(leased);
      }
    });
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);

  expect(await acquired).toBe(client);
  expect(release).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(connect).toHaveBeenCalledTimes(2);
});

it("never retries a rejected password (28P01) and fails at once", async () => {
  const connect = vi.spyOn(Pool.prototype, "connect").mockRejectedValue(sqlstateError("28P01"));
  const pool = new DatabaseLanePool(connectionString, 1, target);

  const rejected = new Promise((resolve) => {
    pool.connect((error, leased, done) => {
      done();
      resolve({ error, leased });
    });
  });
  await expect(rejected).resolves.toEqual({
    error: expect.objectContaining({ code: "28P01" }),
    leased: undefined,
  });
  expect(connect).toHaveBeenCalledTimes(1);
});

it("waits 1, 2, 4 and then 8 seconds between wake retries and stops within the 90 second budget", async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const attempts: number[] = [];
  vi.spyOn(Pool.prototype, "connect").mockImplementation(() => {
    attempts.push(Date.now() - started);
    return Promise.reject(sqlstateError("57P03"));
  });
  const pool = new DatabaseLanePool(connectionString, 1, target);

  const settled = pool.connect().then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.runAllTimersAsync();

  expect(await settled).toMatchObject({ code: "57P03" });
  expect([0, 1, 2, 3, 4, 5].map(wakeRetryDelayMs)).toEqual([
    1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
  ]);
  expect(WAKE_RETRY_CAP_MS).toBe(8_000);
  expect(WAKE_REFUSAL_BUDGET_MS).toBe(90_000);
  expect(WAKE_REFUSAL_STATES).toEqual(new Set(["57P03", "08006", "53300"]));
  expect(attempts.slice(0, 6)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 23_000]);
  // The last attempt is the final one whose retry delay still fits the budget: 87 s.
  expect(attempts.at(-1)).toBe(87_000);
  expect(attempts).toHaveLength(14);
});

it("documents every wake-refusal state and the 90 second budget of the lane pool in the database chapter", async () => {
  const chapter = await readFile(
    new URL("../../../docs/architecture/database.md", import.meta.url),
    "utf8",
  );
  const lanes = chapter
    .split("\n")
    .find((line) => line.includes("a connection that the gateway refuses"));
  expect(lanes).toBeDefined();
  for (const state of WAKE_REFUSAL_STATES) expect(lanes).toContain(`\`${state}\``);
  expect(lanes).toContain("WebSocket send() after close");
  expect(lanes).toContain(`${WAKE_REFUSAL_BUDGET_MS / 1_000} seconds`);
  expect(lanes).not.toContain("twenty seconds");
});
