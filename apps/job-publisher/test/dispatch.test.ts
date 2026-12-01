import { describe, expect, it, vi } from "vitest";
import { invokeVersionWorkflow } from "../src/dispatch.js";

describe("per-version dispatch", () => {
  it("observes the same workflow instance after a lost create acknowledgement", async () => {
    const runId = "01M89JSNBZH0Y3RV4VTA85R700",
      versionId = "01M89JSNBZH0Y3RV4VTA85R711";
    const scope = { organizationId: runId, projectId: versionId, environmentId: runId };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValueOnce(Response.json({ success: true, result: { status: "running" } }));
    await invokeVersionWorkflow(
      {
        JOB_STAGE: "development",
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_JOB_PUBLISH_TOKEN: "test-placeholder",
      },
      { scope, action: "start", runId, versionId, generation: 1 },
      fetcher,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    const command = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(command.instance_id).toBe(runId + "-1-start");
    expect(String(fetcher.mock.calls[1]?.[0])).toBe(
      String(fetcher.mock.calls[0]?.[0]) + "/" + command.instance_id,
    );
  });
});
