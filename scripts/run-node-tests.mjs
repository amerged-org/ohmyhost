#!/usr/bin/env node
/* global process */
/**
 * Manifest-verified parallel runner for every repository node:test suite.
 *
 * Guarantees exact 100% file-union coverage across all four suites:
 *   - tests/*.node-test.mjs
 *   - apps/build-runner/sandbox/tests/*.test.mjs
 *   - packages/build-broker/src/*.node-test.mjs
 *   - scripts/preview-spike/**\/*.test.mjs
 *
 * Runs SysV shared-memory inspection tests (tests/vitest-shards.node-test.mjs) in an isolated
 * serial pre-phase so concurrent PostgreSQL startups never skew `ipcs -m` observations, then runs
 * three balanced lanes concurrently (deferring `sandbox` behind `packaging` to avoid peak typecheck
 * contention, or serially when --serial is passed).
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listMatchingFiles(root, relativeDir, predicate, recursive = false) {
  const dir = path.join(root, relativeDir);
  const results = [];
  function walk(current, prefix) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (recursive) walk(path.join(current, entry.name), rel);
      } else if (entry.isFile() && predicate(entry.name, rel)) {
        results.push(`${relativeDir}/${rel}`);
      }
    }
  }
  walk(dir, "");
  return results.sort((left, right) => left.localeCompare(right, "en"));
}

export function discoverNodeTestFiles(root = repositoryRoot) {
  const rootTests = listMatchingFiles(root, "tests", (name) => name.endsWith(".node-test.mjs"));
  const sandboxTests = listMatchingFiles(root, "apps/build-runner/sandbox/tests", (name) =>
    name.endsWith(".test.mjs"),
  );
  const brokerTests = listMatchingFiles(root, "packages/build-broker/src", (name) =>
    name.endsWith(".node-test.mjs"),
  );
  const previewSpikeTests = listMatchingFiles(
    root,
    "scripts/preview-spike",
    (name) => name.endsWith(".test.mjs"),
    true,
  );
  return {
    rootTests,
    sandboxTests,
    brokerTests,
    previewSpikeTests,
    all: [...rootTests, ...sandboxTests, ...brokerTests, ...previewSpikeTests].sort((a, b) =>
      a.localeCompare(b, "en"),
    ),
  };
}

const ISOLATED_SYSV_TESTS = new Set(["tests/vitest-shards.node-test.mjs"]);

export function planNodeTestExecution(root = repositoryRoot) {
  const discovered = discoverNodeTestFiles(root);
  const isolated = discovered.rootTests.filter((file) => ISOLATED_SYSV_TESTS.has(file));
  const remainingRoot = discovered.rootTests.filter((file) => !ISOLATED_SYSV_TESTS.has(file));
  const controlD1 = remainingRoot.filter((file) => file.startsWith("tests/control-d1-"));
  const packaging = remainingRoot.filter(
    (file) => file === "tests/customer-clients-package.node-test.mjs",
  );
  const otherRoot = remainingRoot.filter(
    (file) =>
      !file.startsWith("tests/control-d1-") &&
      file !== "tests/customer-clients-package.node-test.mjs",
  );

  // Balance heavy suites across 3 parallel lanes (at most 5 concurrent test processes) so
  // Next/OpenNext builds and Miniflare workers never starve on the 16-vCPU VM alongside the 6
  // serial Vitest shards and `boundaries` typecheck. `sandbox` runs as the serial tail of
  // `packaging` (starting after `boundaries` and `packaging` finish, giving the 180s Next+OpenNext
  // test ample CPU headroom), and `preview-spike` stays serial internally (fixed port 3001).
  const lanes = [
    { name: "control-d1", files: controlD1, concurrency: 2 },
    {
      name: "packaging-and-sandbox",
      files: [...packaging, ...discovered.brokerTests],
      concurrency: 1,
      serialTail: { label: "sandbox", files: discovered.sandboxTests },
    },
    {
      name: "ops-and-preview",
      files: [...otherRoot],
      concurrency: 2,
      serialTail: { label: "preview-spike", files: discovered.previewSpikeTests },
    },
  ].filter((lane) => lane.files.length > 0 || (lane.serialTail?.files.length ?? 0) > 0);

  const planned = [
    ...isolated,
    ...lanes.flatMap((lane) => [...lane.files, ...(lane.serialTail?.files ?? [])]),
  ].sort((a, b) => a.localeCompare(b, "en"));

  assert.equal(new Set(planned).size, planned.length, "Duplicate node:test file in execution plan");
  assert.deepEqual(planned, discovered.all, "Node test plan must equal discovered file union");
  return { isolated, lanes, totalFiles: discovered.all.length };
}

function runNodeTestProcess(label, files, concurrency, root, state) {
  if (files.length === 0 || state.aborted) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const started = performance.now();
    const args = ["--test", `--test-concurrency=${String(concurrency)}`, ...files];
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.children.add(child);
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.once("error", (error) => {
      state.children.delete(child);
      rejectPromise(error);
    });
    child.once("close", (code, signal) => {
      state.children.delete(child);
      const elapsedSec = ((performance.now() - started) / 1000).toFixed(1);
      const text = Buffer.concat(output).toString("utf8");
      process.stdout.write(
        `\n=== node:test [${label}] (${String(files.length)} files, concurrency=${String(concurrency)}, ${elapsedSec}s) ===\n${text}`,
      );
      if (code === 0 && signal === null) {
        resolvePromise();
      } else {
        rejectPromise(
          new Error(`node:test [${label}] failed (code=${String(code)}, signal=${String(signal)})`),
        );
      }
    });
  });
}

async function runLane(lane, root, serial, state) {
  const concurrency = serial ? 1 : lane.concurrency;
  if (lane.files.length > 0 && !state.aborted) {
    await runNodeTestProcess(lane.name, lane.files, concurrency, root, state);
  }
  if (lane.serialTail && lane.serialTail.files.length > 0 && !state.aborted && !state.failed) {
    await runNodeTestProcess(
      `${lane.name}:${lane.serialTail.label}`,
      lane.serialTail.files,
      1,
      root,
      state,
    );
  }
}

export async function runAllNodeTests({ root = repositoryRoot, serial = false } = {}) {
  const plan = planNodeTestExecution(root);
  const started = performance.now();
  const state = { children: new Set(), aborted: false, failed: false };
  const handleSignal = (sig) => {
    state.aborted = true;
    for (const child of state.children) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore children that already exited.
      }
    }
    process.stderr.write(`Received ${sig}; forwarded SIGTERM to active node:test lanes.\n`);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  try {
    if (plan.isolated.length > 0) {
      await runNodeTestProcess("isolated-sysv", plan.isolated, 1, root, state);
    }
    if (serial) {
      for (const lane of plan.lanes) {
        if (state.aborted) break;
        await runLane(lane, root, true, state);
      }
    } else {
      const results = await Promise.allSettled(
        plan.lanes.map(async (lane) => {
          try {
            await runLane(lane, root, false, state);
          } catch (error) {
            state.failed = true;
            throw error;
          }
        }),
      );
      const failures = results
        .filter((result) => result.status === "rejected")
        .map((result) =>
          result.reason instanceof Error ? result.reason.message : String(result.reason),
        );
      if (failures.length > 0) {
        throw new Error(failures.join("; "));
      }
    }
    if (state.aborted) {
      throw new Error("Node test runner aborted by signal");
    }
    const totalSec = ((performance.now() - started) / 1000).toFixed(1);
    process.stdout.write(
      `\nAll ${String(plan.totalFiles)} Node test files passed in ${totalSec}s (mode=${serial ? "serial" : "parallel"}).\n`,
    );
    return { totalFiles: plan.totalFiles, lanes: plan.lanes.length };
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--check")) {
    const plan = planNodeTestExecution(repositoryRoot);
    process.stdout.write(
      `${JSON.stringify({ status: "ok", totalFiles: plan.totalFiles, isolated: plan.isolated.length, lanes: plan.lanes.map((l) => ({ name: l.name, files: l.files.length + (l.serialTail?.files.length ?? 0), concurrency: l.concurrency })) }, null, 2)}\n`,
    );
  } else {
    runAllNodeTests({ serial: args.has("--serial") }).catch((error) => {
      process.stderr.write(`Node test runner failed: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
