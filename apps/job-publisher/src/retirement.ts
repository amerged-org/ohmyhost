import { z } from "zod";
import {
  cloud,
  jobWorkflowName,
  registryCredentials,
  type RegistryEnv,
} from "./build-registration.js";
import { fenceBuild, type BuildEnv } from "./build.js";

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
const scope = z.strictObject({ organizationId: id, projectId: id, environmentId: id });
const targetSchema = z.strictObject({ scope, versionId: id, region: z.enum(["eu", "us"]) });
type Target = z.infer<typeof targetSchema>;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const namespace = z.string().regex(/^[a-f0-9]{32}$/u);
const identity = z.strictObject({
  imageDigest: digest.nullable(),
  namespaceId: namespace.nullable(),
  applicationId: z.uuid().nullable(),
});
const claimSchema = identity.extend({ state: z.literal("retiring"), region: z.enum(["eu", "us"]) });
type Identity = z.infer<typeof identity>;
type Core = {
  pendingVersions(input: { region: "eu" | "us" }): Promise<unknown>;
  claimVersion(input: { scope: Target["scope"]; versionId: string }): Promise<unknown>;
  recordIdentity(input: { scope: Target["scope"]; versionId: string } & Identity): Promise<unknown>;
  settleFencedBuild(input: { scope: Target["scope"]; versionId: string }): Promise<unknown>;
  completeVersion(input: { scope: Target["scope"]; versionId: string }): Promise<unknown>;
};
export type RetirementEnv = BuildEnv & { JOB_RETIREMENT: Core };
const mismatch = (): never => {
  throw new Error("job_retirement_identity_mismatch");
};
function bound(settings: Record<string, unknown>, key: string) {
  const rows = z
    .array(z.record(z.string(), z.unknown()))
    .parse(settings["bindings"])
    .filter((item) => item["name"] === key);
  const [first] = rows;
  return rows.length === 1 && first ? first : mismatch();
}
/** Refuse to touch a namesake on any foreign owner, region, digest or private service binding. */
function ownedNamespace(
  env: RegistryEnv,
  raw: unknown,
  target: Target,
  imageDigest: string | null,
) {
  const settings = z.record(z.string(), z.unknown()).parse(raw),
    row = bound(settings, "JOB_SCOPE");
  if (!imageDigest || row["type"] !== "json") return mismatch();
  const observed = z
    .strictObject({
      ...scope.shape,
      versionId: id,
      region: z.enum(["eu", "us"]),
      imageDigest: digest,
    })
    .parse(typeof row["json"] === "string" ? JSON.parse(row["json"]) : row["json"]);
  if (
    observed.organizationId !== target.scope.organizationId ||
    observed.projectId !== target.scope.projectId ||
    observed.environmentId !== target.scope.environmentId ||
    observed.versionId !== target.versionId ||
    observed.region !== target.region ||
    observed.imageDigest !== imageDigest
  )
    return mismatch();
  const stage = env.JOB_STAGE === "production" ? "production" : "poc-private-fullstack";
  for (const [binding, service, entrypoint] of [
    [
      "JOB_AUTHORITY",
      env.JOB_EXECUTOR_CORE_SERVICE ?? "ohmyho-control-store-" + stage,
      "ContainerJobsExecutorRuntime",
    ],
    [
      "JOB_FILES",
      env.JOB_EXECUTOR_FILES_SERVICE ?? "ohmyho-job-publisher-" + stage,
      "JobFilesRuntime",
    ],
  ] as const) {
    const b = bound(settings, binding);
    if (b["type"] !== "service" || b["service"] !== service || b["entrypoint"] !== entrypoint)
      return mismatch();
  }
  const attempt = bound(settings, "JOB_ATTEMPTS");
  if (attempt["type"] !== "durable_object_namespace" || attempt["class_name"] !== "JobAttempt")
    return mismatch();
  return namespace.parse(attempt["namespace_id"]);
}
const application = z.object({
  id: z.uuid(),
  name: z.string(),
  scheduling_policy: z.string(),
  durable_objects: z.object({ namespace_id: namespace }),
});
async function getApplication(
  env: RegistryEnv,
  name: string,
  namespaceId: string | null,
  applicationId: string | null,
) {
  const rows = z
    .array(z.record(z.string(), z.unknown()))
    .parse(await cloud(env, "/containers/applications?name=" + name));
  const exact = rows.filter((row) => row["name"] === name);
  if (!exact.length) return null;
  if (exact.length !== 1 || !namespaceId) return mismatch();
  const app = application.parse(exact[0]);
  if (
    app.scheduling_policy !== "durable_object" ||
    app.durable_objects.namespace_id !== namespaceId ||
    (applicationId !== null && app.id !== applicationId)
  )
    return mismatch();
  return app.id;
}
async function ensureNamespaceAbsent(env: RegistryEnv, id: string) {
  // Account inventory is paginated. Prove the specific namespace disappeared with its owning script.
  for (let page = 1; page <= 100; page++) {
    const rows = z
      .array(z.object({ id: namespace }))
      .parse(await cloud(env, "/workers/durable_objects/namespaces?per_page=100&page=" + page));
    if (rows.some((row) => row.id === id)) throw new Error("job_namespace_retirement_pending");
    if (rows.length < 100) return;
  }
  throw new Error("job_namespace_retirement_unobserved");
}
async function removeImage(env: RegistryEnv, name: string, imageDigest: string | null) {
  const { username, password } = await registryCredentials(env);
  const headers = {
    authorization: "Basic " + btoa(username + ":" + password),
    accept:
      "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
  };
  const repository = "https://registry.cloudflare.com/v2/" + env.CLOUDFLARE_ACCOUNT_ID + "/" + name;
  const call = (path: string, method: string) =>
    fetch(repository + path, {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
  const read = async (ref: string) => {
    const response = await call("/manifests/" + ref, "HEAD");
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("job_image_retirement_unavailable");
    return digest.parse(response.headers.get("docker-content-digest"));
  };
  const remove = async (ref: string) => {
    const deleted = await call("/manifests/" + ref, "DELETE");
    await deleted.body?.cancel();
    if ((!deleted.ok && deleted.status !== 404) || (await read(ref)) !== null)
      throw new Error("job_image_retirement_pending");
  };
  const actual = await read("version");
  if (actual !== null) {
    if (actual !== imageDigest) return mismatch();
    await remove("version");
  }
  if (imageDigest !== null) {
    const remaining = await read(imageDigest);
    if (remaining === null) return;
    if (remaining !== imageDigest) return mismatch();
    // A digest may remain addressable after tag deletion. A foreign alias must never be removed.
    const tags = await call("/tags/list?n=1", "GET");
    if (!tags.ok || tags.headers.get("link")) throw new Error("job_image_retirement_pending");
    const result = z
      .object({ name: z.string(), tags: z.array(z.string()).nullable() })
      .parse(await tags.json());
    if (result.name !== env.CLOUDFLARE_ACCOUNT_ID + "/" + name || (result.tags ?? []).length)
      return mismatch();
    await remove(imageDigest);
  }
}
async function retire(env: RetirementEnv, target: Target) {
  const cmd = { scope: target.scope, versionId: target.versionId };
  const raw = await env.JOB_RETIREMENT.claimVersion(cmd);
  if (raw === null) return;
  const claim = claimSchema.parse(raw);
  if (claim.region !== target.region) return mismatch();
  const fenced = await fenceBuild(env, target);
  await env.JOB_RETIREMENT.settleFencedBuild(cmd);
  const imageDigest = claim.imageDigest ?? fenced.imageDigest;
  if (claim.imageDigest && fenced.imageDigest && claim.imageDigest !== fenced.imageDigest)
    return mismatch();
  const name = jobWorkflowName(env, target.versionId),
    wf = "/workflows/" + name,
    script = "/workers/scripts/" + name;
  const settings = await cloud(env, script + "/settings", "GET", undefined, true);
  const namespaceId =
    settings === null ? claim.namespaceId : ownedNamespace(env, settings, target, imageDigest);
  if (claim.namespaceId !== null && namespaceId !== claim.namespaceId) return mismatch();
  const appId = await getApplication(env, name, namespaceId, claim.applicationId);
  const workflow = await cloud(env, wf, "GET", undefined, true);
  if (workflow !== null) {
    const w = z.object({ script_name: z.string(), class_name: z.string() }).parse(workflow);
    if (!namespaceId || w.script_name !== name || w.class_name !== "JobInvocation")
      return mismatch();
  }
  // Persist provider IDs before deleting the script whose bindings are needed to establish ownership.
  await env.JOB_RETIREMENT.recordIdentity({
    ...cmd,
    namespaceId,
    applicationId: appId ?? claim.applicationId,
    imageDigest,
  });
  if (workflow !== null) await cloud(env, wf, "DELETE", undefined, true);
  if (settings !== null) await cloud(env, script, "DELETE", undefined, true);
  if (appId !== null) {
    const app = await getApplication(env, name, namespaceId, appId);
    if (app !== null)
      await cloud(env, "/containers/applications/" + app, "DELETE", undefined, true);
  }
  if (
    (await cloud(env, wf, "GET", undefined, true)) !== null ||
    (await cloud(env, script + "/settings", "GET", undefined, true)) !== null ||
    (await getApplication(env, name, namespaceId, appId ?? claim.applicationId)) !== null
  )
    throw new Error("job_version_retirement_pending");
  if (namespaceId !== null) await ensureNamespaceAbsent(env, namespaceId);
  await removeImage(env, name, imageDigest);
  await env.JOB_RETIREMENT.completeVersion(cmd);
}
export async function maintainRetiredJobs(env: RetirementEnv) {
  let pending = false;
  for (const region of ["eu", "us"] as const) {
    const rows = z
      .array(targetSchema)
      .max(8)
      .parse(await env.JOB_RETIREMENT.pendingVersions({ region }));
    for (const row of rows) {
      if (row.region !== region) return mismatch();
      try {
        await retire(env, row);
      } catch {
        pending = true;
      }
    }
  }
  if (pending) throw new Error("job_version_retirement_pending");
}
