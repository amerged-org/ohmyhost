import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { packageBuildArtifact, writePackageManagerReceipt } from "../sandbox/build-runtime.mjs";

it("rejects raw socket references in compiled Worker modules", () => {
  const applicationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyhost-worker-modules-"));
  const serverRoot = path.join(applicationRoot, ".ohmyhost", "functions");
  const bundleRoot = path.join(applicationRoot, "bundle");
  const packageManagerReceiptPath = path.join(applicationRoot, "package-manager.json");
  const environment = {
    APPLICATION_ROOT: ".",
    FRAMEWORK_ADAPTER: "functions",
    FRAMEWORK_RUNTIME: "functions",
    SERVER_OUTPUT_DIRECTORY: ".ohmyhost/functions",
    SERVER_ENTRYPOINT: ".ohmyhost/functions/worker.js",
    SERVER_CONFIG_PATH: ".ohmyhost/functions/wrangler.jsonc",
    COMPATIBILITY_DATE: "2025-01-01",
    COMPATIBILITY_FLAGS: "nodejs_compat",
    DATABASE_REQUIREMENT_JSON: '{"enabled":false}',
    AUTH_REQUIREMENT_JSON: '{"provider":"none"}',
    MAIL_REQUIREMENT_JSON: '{"enabled":false}',
    STORAGE_REQUIREMENT_JSON: '{"enabled":false}',
    RUNTIME_POLICY_JSON: '{"healthCheckPath":"/","egressAllowedOrigins":[]}',
    INSTALL_COMMAND: "pnpm install --frozen-lockfile --ignore-scripts",
    BUILD_COMMAND: "",
    PROJECT_ID: "01J00000000000000000000001",
    ENVIRONMENT_ID: "01J00000000000000000000002",
    OPERATION_ID: "01J00000000000000000000003",
    DEPLOYMENT_ID: "01J00000000000000000000004",
    BUILD_ID: "ohmyho-sandbox-vite:12345678-1234-1234-1234-123456789abc",
    BUILD_INPUT_FINGERPRINT: `sha256:${"d".repeat(64)}`,
    SOURCE_COMMIT_SHA: "c".repeat(40),
    EXPECTED_SOURCE_SHA256: "a".repeat(64),
    BUILD_PLAN_SHA256: "b".repeat(64),
  };
  try {
    fs.writeFileSync(
      path.join(applicationRoot, "package.json"),
      '{"packageManager":"pnpm@10.28.2"}',
    );
    fs.writeFileSync(path.join(applicationRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(path.join(applicationRoot, "ohmyhost.yaml"), "applicationRoot: .\n");
    writePackageManagerReceipt({
      applicationRoot,
      installCommand: environment.INSTALL_COMMAND,
      buildCommand: environment.BUILD_COMMAND,
      outputPath: packageManagerReceiptPath,
    });
    fs.mkdirSync(serverRoot, { recursive: true });
    fs.writeFileSync(
      path.join(serverRoot, "wrangler.jsonc"),
      JSON.stringify({
        main: "worker.js",
        compatibility_date: environment.COMPATIBILITY_DATE,
        compatibility_flags: [environment.COMPATIBILITY_FLAGS],
      }),
    );
    fs.writeFileSync(
      path.join(serverRoot, "worker.js"),
      'import "./chunk.mjs"; export default {};',
    );
    for (const source of [
      'import "cloudflare:sockets";',
      'export const load = () => import("cloudflare\\x3asockets");',
      'export default "cloudflare:sockets";',
    ]) {
      fs.mkdirSync(path.join(bundleRoot, "worker"), { recursive: true });
      const dependencyEvidencePath = ".ohmyhost-resolved-dependencies.json";
      fs.writeFileSync(path.join(applicationRoot, dependencyEvidencePath), "[]\n");
      fs.writeFileSync(path.join(serverRoot, "chunk.mjs"), source);
      expect(() =>
        packageBuildArtifact({
          applicationRoot,
          bundleRoot,
          dependencyEvidencePath,
          packageManagerReceiptPath,
          environment,
        }),
      ).toThrow(/cloudflare:sockets/u);
    }
  } finally {
    fs.rmSync(applicationRoot, { recursive: true, force: true });
  }
});
