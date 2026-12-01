import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runBuildPhases } from "../sandbox/agent.mjs";

it("takes root custody of installed dependencies before launching the customer build", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyhost-build-phases-"));
  const applicationRoot = path.join(workRoot, "source", "repository");
  const archive = "fixture archive";
  const phases = [];
  try {
    fs.writeFileSync(path.join(workRoot, "source.tar.gz"), archive);
    await runBuildPhases({
      workRoot,
      toolPath: "/usr/bin",
      environment: { EXPECTED_SOURCE_SHA256: createHash("sha256").update(archive).digest("hex") },
      async execute({ file, args, cwd, stdoutPath }) {
        if (file === "tar") fs.mkdirSync(applicationRoot);
        if (file === "node" && args[1] === "resolve-root") {
          fs.writeFileSync(stdoutPath, applicationRoot);
        }
        if (file === "setpriv") phases.push({ uid: args[1], phase: args.at(-1) });
        if (file === "node" && args[1] === "dependency-inventory") {
          phases.push({ phase: args[1], cwd, evidence: args[2] });
        }
        if (file === path.join(workRoot, "root-package.sh")) phases.push({ phase: "package" });
        return file === "pgrep" ? 1 : 0;
      },
    });
    expect(phases).toEqual([
      { uid: "--reuid=10001", phase: "install" },
      {
        phase: "dependency-inventory",
        cwd: applicationRoot,
        evidence: path.join(workRoot, "resolved-dependencies.json"),
      },
      { uid: "--reuid=10001", phase: "build" },
      { phase: "package" },
    ]);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
