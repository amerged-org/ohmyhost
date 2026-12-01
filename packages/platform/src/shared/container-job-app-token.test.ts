import { describe, expect, it } from "vitest";

import {
  JOB_GATEWAY_ORIGIN_DEVELOPMENT,
  JOB_GATEWAY_ORIGIN_PRODUCTION,
  JOB_TRANSFER_ORIGIN_DEVELOPMENT,
  JOB_TRANSFER_ORIGIN_PRODUCTION,
  jobGatewayOriginForProduction,
  jobTransferOriginForGateway,
  signJobAppToken,
  verifyJobAppToken,
} from "./container-job-app-token.js";

const SECRET = "s".repeat(48);
const SCOPE = {
  organizationId: "01J80000000000000000000001",
  projectId: "01J80000000000000000000002",
  environmentId: "01J80000000000000000000003",
  deploymentId: "01J80000000000000000000004",
  origin: JOB_GATEWAY_ORIGIN_PRODUCTION,
} as const;

describe("container job app token", () => {
  it("signs and verifies a deployment-scoped token bound to its gateway origin", async () => {
    expect(jobGatewayOriginForProduction(true)).toBe(JOB_GATEWAY_ORIGIN_PRODUCTION);
    expect(jobGatewayOriginForProduction(false)).toBe(JOB_GATEWAY_ORIGIN_DEVELOPMENT);
    expect(jobTransferOriginForGateway(JOB_GATEWAY_ORIGIN_PRODUCTION)).toBe(
      JOB_TRANSFER_ORIGIN_PRODUCTION,
    );
    expect(jobTransferOriginForGateway(JOB_GATEWAY_ORIGIN_DEVELOPMENT)).toBe(
      JOB_TRANSFER_ORIGIN_DEVELOPMENT,
    );
    expect(jobTransferOriginForGateway("https://other.example")).toBeNull();

    const token = await signJobAppToken(SCOPE, SECRET);
    expect(token.startsWith("omh_jobs_v1.")).toBe(true);
    expect(await verifyJobAppToken(token, JOB_GATEWAY_ORIGIN_PRODUCTION, SECRET)).toEqual({
      organizationId: SCOPE.organizationId,
      projectId: SCOPE.projectId,
      environmentId: SCOPE.environmentId,
      deploymentId: SCOPE.deploymentId,
    });
  });

  it("rejects wrong origins, wrong secrets, tampered signatures and malformed tokens", async () => {
    const token = await signJobAppToken(SCOPE, SECRET);
    const [prefix, payload, sig = ""] = token.split(".");
    const tamperedSig = `${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`;
    // Flip a non-zero unused trailing padding bit on the 43-char base64url HMAC-SHA256 digest.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = alphabet.indexOf(sig.slice(-1));
    const nonCanonicalSig = `${sig.slice(0, -1)}${alphabet[lastIdx ^ 1]}`;

    expect(await verifyJobAppToken(token, JOB_GATEWAY_ORIGIN_DEVELOPMENT, SECRET)).toBeNull();
    expect(await verifyJobAppToken(token, "https://other.example", SECRET)).toBeNull();
    expect(
      await verifyJobAppToken(token, JOB_GATEWAY_ORIGIN_PRODUCTION, "x".repeat(48)),
    ).toBeNull();
    expect(await verifyJobAppToken(token, JOB_GATEWAY_ORIGIN_PRODUCTION, "short")).toBeNull();
    expect(
      await verifyJobAppToken(
        `${prefix}.${payload}.${tamperedSig}`,
        JOB_GATEWAY_ORIGIN_PRODUCTION,
        SECRET,
      ),
    ).toBeNull();
    expect(
      await verifyJobAppToken(
        `${prefix}.${payload}.${nonCanonicalSig}`,
        JOB_GATEWAY_ORIGIN_PRODUCTION,
        SECRET,
      ),
    ).toBeNull();
    expect(await verifyJobAppToken("invalid", JOB_GATEWAY_ORIGIN_PRODUCTION, SECRET)).toBeNull();
    expect(
      await verifyJobAppToken("omh_jobs_v1.bad.!!!", JOB_GATEWAY_ORIGIN_PRODUCTION, SECRET),
    ).toBeNull();
    expect(
      await verifyJobAppToken("omh_jobs_v1.bad.AAAA", JOB_GATEWAY_ORIGIN_PRODUCTION, SECRET),
    ).toBeNull();
  });

  it("refuses to sign tokens with short secrets or non-ULID scopes", async () => {
    await expect(signJobAppToken(SCOPE, "too-short")).rejects.toThrow(TypeError);
    await expect(signJobAppToken({ ...SCOPE, projectId: "not-a-ulid" }, SECRET)).rejects.toThrow(
      TypeError,
    );
  });
});
