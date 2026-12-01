import { afterEach, expect, it, vi } from "vitest";
vi.mock("../src/executor-template.js", () => ({ executorTemplate: "" }));
vi.mock("../src/build.js", () => ({
  fenceBuild: async () => ({ imageDigest: "sha256:" + "e".repeat(64) }),
}));
import { maintainRetiredJobs, type RetirementEnv } from "../src/retirement.js";
import { jobWorkflowName } from "../src/build-registration.js";

afterEach(() => vi.unstubAllGlobals());
it("rejects foreign provider bindings and resumes after script deletion only on its recorded namespace and application", async () => {
  const id = "01KB023456789ABCDEFGHJKMNP",
    scope = { organizationId: id, projectId: id, environmentId: id },
    target = { scope, versionId: id, region: "eu" as const };
  const account = "a".repeat(32),
    namespaceId = "b".repeat(32),
    applicationId = "8e4bd4a0-42aa-43ff-8464-3720f3d7d791",
    imageDigest = "sha256:" + "e".repeat(64);
  let foreign = true,
    workflow = true,
    script = true,
    app = true,
    tag = true,
    interrupt = true,
    namespacePending = true;
  let stored = {
    namespaceId: null as string | null,
    applicationId: null as string | null,
    imageDigest,
  };
  const complete = vi.fn(),
    deletes: string[] = [];
  const env = {
    JOB_STAGE: "development" as const,
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_JOB_PUBLISH_TOKEN: "test",
    JOB_RETIREMENT: {
      pendingVersions: async ({ region }: { region: string }) => (region === "eu" ? [target] : []),
      claimVersion: async () => ({ state: "retiring", region: "eu", ...stored }),
      recordIdentity: async (r: typeof stored) => {
        stored = {
          namespaceId: r.namespaceId,
          applicationId: r.applicationId,
          imageDigest: r.imageDigest,
        };
      },
      settleFencedBuild: async () => undefined,
      completeVersion: complete,
    },
  } as unknown as RetirementEnv;
  const name = jobWorkflowName(env, id),
    settings = {
      bindings: [
        {
          name: "JOB_SCOPE",
          type: "json",
          json: JSON.stringify({ ...scope, versionId: id, region: "eu", imageDigest }),
        },
        {
          name: "JOB_AUTHORITY",
          type: "service",
          service: "ohmyho-control-store-poc-private-fullstack",
          entrypoint: "ContainerJobsExecutorRuntime",
        },
        {
          name: "JOB_FILES",
          type: "service",
          service: "ohmyho-job-publisher-poc-private-fullstack",
          entrypoint: "JobFilesRuntime",
        },
        {
          name: "JOB_ATTEMPTS",
          type: "durable_object_namespace",
          class_name: "JobAttempt",
          namespace_id: namespaceId,
        },
      ],
    };
  vi.stubGlobal("fetch", async (raw: URL | string, init: RequestInit = {}) => {
    const u = new URL(raw),
      m = init.method ?? "GET",
      p = u.pathname.replace("/client/v4/accounts/" + account, "");
    const result = (x: unknown) =>
      x === null
        ? new Response(null, { status: 404 })
        : Response.json({ success: true, result: x });
    if (m === "DELETE") deletes.push(p);
    if (p === "/workers/scripts/" + name + "/settings") return result(script ? settings : null);
    if (p === "/workflows/" + name) {
      if (m === "DELETE") {
        workflow = false;
        return result({});
      }
      return result(
        workflow ? { script_name: foreign ? "foreign" : name, class_name: "JobInvocation" } : null,
      );
    }
    if (p === "/workers/scripts/" + name && m === "DELETE") {
      script = false;
      return result({});
    }
    if (p === "/containers/applications")
      return result(
        app
          ? [
              {
                id: applicationId,
                name,
                scheduling_policy: "durable_object",
                durable_objects: { namespace_id: namespaceId },
              },
            ]
          : [],
      );
    if (p === "/containers/applications/" + applicationId && m === "DELETE") {
      if (interrupt) {
        interrupt = false;
        return new Response(null, { status: 503 });
      }
      app = false;
      return result({});
    }
    if (p === "/workers/durable_objects/namespaces")
      return result([{ id: namespacePending ? namespaceId : "c".repeat(32) }]);
    if (p === "/containers/registries/registry.cloudflare.com/credentials")
      return result({
        account_id: account,
        registry_host: "registry.cloudflare.com",
        username: "u",
        password: "p",
      });
    if (
      u.host === "registry.cloudflare.com" &&
      p === "/v2/" + account + "/" + name + "/manifests/version"
    ) {
      if (m === "HEAD")
        return tag
          ? new Response(null, { headers: { "docker-content-digest": imageDigest } })
          : new Response(null, { status: 404 });
      if (m === "DELETE") {
        tag = false;
        return new Response(null, { status: 202 });
      }
    }
    if (
      u.host === "registry.cloudflare.com" &&
      p === "/v2/" + account + "/" + name + "/manifests/" + imageDigest &&
      m === "HEAD"
    )
      return new Response(null, { status: 404 });
    throw new Error("Unexpected request " + m + " " + p);
  });
  await expect(maintainRetiredJobs(env)).rejects.toThrow("retirement_pending");
  expect(deletes).toEqual([]);
  foreign = false;
  await expect(maintainRetiredJobs(env)).rejects.toThrow("retirement_pending");
  expect(script).toBe(false);
  expect(stored).toEqual({ namespaceId, applicationId, imageDigest });
  expect(complete).not.toHaveBeenCalled();
  await expect(maintainRetiredJobs(env)).rejects.toThrow("retirement_pending");
  expect(complete).not.toHaveBeenCalled();
  expect(tag).toBe(true);
  namespacePending = false;
  await maintainRetiredJobs(env);
  expect(tag).toBe(false);
  expect(app).toBe(false);
  expect(complete).toHaveBeenCalledOnce();
});
