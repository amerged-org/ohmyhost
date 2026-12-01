import { expect, it } from "vitest";
import { parseProductCliCommand } from "../src/command.js";

it("selects exact fixed RAM and migrates the chosen environment through the CLI, and rejects ambiguous or inexact input", () => {
  const command = [
    "database",
    "compute",
    "set",
    "--project",
    "01J00000000000000000000002",
    "--environment",
    "dev",
    "--idempotency-key",
    "size-choice",
    "--yes",
  ];
  expect(parseProductCliCommand([...command, "--memory-mib", "512"])).toMatchObject({
    kind: "database-compute-set",
    memoryMiB: 512,
    environment: "dev",
  });
  expect(parseProductCliCommand([...command, "--profile", "standard"])).toMatchObject({
    profile: "standard",
  });
  for (const options of [
    [],
    ["--memory-mib", "768"],
    ["--memory-mib", "0512"],
    ["--memory-mib", "512", "--profile", "standard"],
  ])
    expect(() => parseProductCliCommand([...command, ...options])).toThrow();
  const migration = [
    "database",
    "migrate",
    "--project",
    "01J00000000000000000000002",
    "--environment",
    "prod",
    "--commit",
    "a".repeat(40),
    "--idempotency-key",
    "migrate-choice",
    "--yes",
  ];
  expect(parseProductCliCommand(migration)).toMatchObject({
    kind: "database-migrate",
    environment: "prod",
    commitSha: "a".repeat(40),
  });
  for (const refused of [
    migration.filter((value) => value !== "--yes"),
    migration.map((value) => (value === "prod" ? "preview" : value)),
    migration.map((value) => (value === "a".repeat(40) ? "main" : value)),
  ])
    expect(() => parseProductCliCommand(refused)).toThrow();
});
