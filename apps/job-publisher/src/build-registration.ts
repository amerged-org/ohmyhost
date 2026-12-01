import { executorTemplate } from "./executor-template.js";

export interface VersionBuild {
  readonly scope: { organizationId: string; projectId: string; environmentId: string };
  readonly versionId: string;
  readonly sourceRevision: string;
  readonly contextPath: string;
  readonly dockerfile?: string;
  readonly dockerfilePath?: string;
  readonly region: "eu" | "us";
  readonly sourceSha256?: string;
  readonly maxBuildSeconds?: number;
}
export type BuildReceipt =
  | { outcome: "succeeded"; imageName: string; imageDigest: string; elapsedMs: number }
  | { outcome: "failed" | "infrastructure_failed"; elapsedMs: number | null };
export interface RegistryEnv {
  readonly CLOUDFLARE_ACCOUNT_ID: string;
  readonly CLOUDFLARE_JOB_PUBLISH_TOKEN: string;
  readonly JOB_STAGE: "development" | "production";
  readonly JOB_EXECUTOR_CORE_SERVICE?: string;
  readonly JOB_EXECUTOR_FILES_SERVICE?: string;
}

export function jobWorkflowName(env: Pick<RegistryEnv, "JOB_STAGE">, versionId: string): string {
  if (
    !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(versionId) ||
    !["development", "production"].includes(env.JOB_STAGE)
  )
    throw Error("invalid_job_version");
  return "omh-job-" + (env.JOB_STAGE === "production" ? "p" : "d") + "-" + versionId.toLowerCase();
}
type Json = Record<string, unknown>;
function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("job_provider_result_invalid");
  return value as Json;
}
export async function cloud(
  env: RegistryEnv,
  path: string,
  method = "GET",
  body?: FormData | Json,
  absent = false,
): Promise<unknown> {
  if (!/^[a-f0-9]{32}$/u.test(env.CLOUDFLARE_ACCOUNT_ID) || !env.CLOUDFLARE_JOB_PUBLISH_TOKEN)
    throw Error("job_publisher_unavailable");
  const form = body instanceof FormData;
  const resp = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID + path,
    {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: "Bearer " + env.CLOUDFLARE_JOB_PUBLISH_TOKEN,
        ...(!form && body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
    },
  );
  if (absent && resp.status === 404) return null;
  if (!resp.ok) {
    const reply = (await resp.json().catch(() => null)) as { errors?: { code?: number }[] } | null;
    const code = reply?.errors?.find((err) => Number.isSafeInteger(err.code))?.code;
    throw Error("job_provider_http_" + resp.status + (code === undefined ? "" : "_" + code));
  }
  const payload = object(await resp.json());
  if (payload["success"] !== true || !("result" in payload))
    throw Error("job_provider_result_invalid");
  return payload["result"];
}
export async function registryCredentials(
  env: RegistryEnv,
  access: "pull" | "push" = "push",
): Promise<{ username: string; password: string }> {
  const reply = object(
    await cloud(env, "/containers/registries/registry.cloudflare.com/credentials", "POST", {
      permissions: access === "pull" ? ["pull"] : ["pull", "push"],
      expiration_minutes: 5,
    }),
  );
  if (
    reply["account_id"] !== env.CLOUDFLARE_ACCOUNT_ID ||
    reply["registry_host"] !== "registry.cloudflare.com" ||
    typeof reply["username"] !== "string" ||
    typeof reply["password"] !== "string"
  )
    throw Error("job_registry_credentials_invalid");
  return { username: reply["username"], password: reply["password"] };
}
function bound(settings: unknown, name: string): Json | null {
  const items = object(settings)["bindings"];
  if (!Array.isArray(items)) return null;
  return items.find((x) => x && typeof x === "object" && x.name === name) ?? null;
}

/** Registry availability precedes runtime availability. Preparation is durable for this exact digest. */
async function prepareImage(env: RegistryEnv, image: string): Promise<void> {
  const until = Date.now() + 180_000;
  do {
    const receipt = object(await cloud(env, "/containers/image-preparations", "POST", { image }));
    if (receipt["image"] !== image) throw Error("job_image_preparation_mismatch");
    if (receipt["status"] === "ready") return;
    if (receipt["status"] !== "pending") throw Error("job_image_preparation_failed");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  } while (Date.now() < until);
  throw Error("job_image_preparation_pending");
}
/** Names derive solely from the platform version ULID. Never retarget another Worker or Workflow. */
export async function registerVersion(
  env: RegistryEnv,
  c: VersionBuild,
  digest: string,
): Promise<string> {
  if (!/^sha256:[a-f0-9]{64}$/u.test(digest)) throw Error("job_registry_digest_invalid");
  const name = jobWorkflowName(env, c.versionId),
    service = "/workers/scripts/" + name,
    wf = "/workflows/" + name;
  const imageName = "registry.cloudflare.com/" + env.CLOUDFLARE_ACCOUNT_ID + "/" + name;
  const image = imageName + "@" + digest;
  const scope = { ...c.scope, versionId: c.versionId, region: c.region, imageDigest: digest };
  const core =
    env.JOB_EXECUTOR_CORE_SERVICE ??
    "ohmyho-control-store-" +
      (env.JOB_STAGE === "production" ? "production" : "poc-private-fullstack");
  const fileService =
    env.JOB_EXECUTOR_FILES_SERVICE ??
    "ohmyho-job-publisher-" +
      (env.JOB_STAGE === "development" ? "poc-private-fullstack" : "production");
  if (![core, fileService].every((id) => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(id)))
    throw Error("job_service_target_invalid");
  await prepareImage(env, image);
  let settings = await cloud(env, service + "/settings", "GET", undefined, true);
  if (settings === null) {
    const metadata = {
      main_module: "worker.js",
      compatibility_date: "2026-11-24",
      observability: { enabled: false },
      bindings: [
        { type: "json", name: "JOB_SCOPE", json: scope },
        {
          type: "service",
          name: "JOB_AUTHORITY",
          service: core,
          entrypoint: "ContainerJobsExecutorRuntime",
        },
        { type: "service", name: "JOB_FILES", service: fileService, entrypoint: "JobFilesRuntime" },
        { type: "durable_object_namespace", name: "JOB_ATTEMPTS", class_name: "JobAttempt" },
        {
          type: "workflow",
          name: "JOB_INVOCATION",
          workflow_name: name,
          class_name: "JobInvocation",
        },
      ],
      migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["JobAttempt"] }] },
      containers: [{ name, class_name: "JobAttempt", images: { job: image } }],
    };
    const form = new FormData();
    form.set("metadata", JSON.stringify(metadata));
    form.set(
      "worker.js",
      new Blob([executorTemplate], { type: "application/javascript+module" }),
      "worker.js",
    );
    await cloud(env, service, "PUT", form);
    settings = await cloud(env, service + "/settings");
  }
  const scopeBinding = bound(settings, "JOB_SCOPE");
  let observed = scopeBinding?.["json"];
  if (typeof observed === "string") observed = JSON.parse(observed);
  if (
    !observed ||
    Object.entries(scope).some(([k, v]) => object(observed)[k] !== v) ||
    bound(settings, "JOB_AUTHORITY")?.["service"] !== core ||
    bound(settings, "JOB_FILES")?.["service"] !== fileService
  )
    throw Error("job_provider_identity_mismatch");
  const namespace = bound(settings, "JOB_ATTEMPTS")?.["namespace_id"];
  if (typeof namespace !== "string" || !/^[a-f0-9]{32}$/u.test(namespace))
    throw Error("job_namespace_unavailable");
  const apps = await cloud(env, "/containers/applications?name=" + name);
  if (!Array.isArray(apps)) throw Error("job_application_unavailable");
  const exact = apps.filter((a) => a.name === name);
  if (!exact.length)
    await cloud(env, "/containers/applications", "POST", {
      name,
      scheduling_policy: "durable_object",
      durable_objects: { namespace_id: namespace },
      observability: { logs: { enabled: false } },
    });
  const verified = await cloud(env, "/containers/applications?name=" + name);
  if (
    !Array.isArray(verified) ||
    verified.filter(
      (a) =>
        a.name === name &&
        a.durable_objects?.namespace_id === namespace &&
        a.scheduling_policy === "durable_object",
    ).length !== 1
  )
    throw Error("job_application_mismatch");
  let workflow = await cloud(env, wf, "GET", undefined, true);
  if (workflow === null) {
    await cloud(env, wf, "PUT", { script_name: name, class_name: "JobInvocation" });
    workflow = await cloud(env, wf);
  }
  if (
    object(workflow)["script_name"] !== name ||
    object(workflow)["class_name"] !== "JobInvocation"
  )
    throw Error("job_workflow_mismatch");
  const sub = object(await cloud(env, service + "/subdomain"));
  if (sub["enabled"] !== false || sub["previews_enabled"] !== false) {
    await cloud(env, service + "/subdomain", "POST", { enabled: false, previews_enabled: false });
    const check = object(await cloud(env, service + "/subdomain"));
    if (check["enabled"] !== false || check["previews_enabled"] !== false)
      throw Error("job_not_private");
  }
  // The version's runtime readback pins the actual provider-resolved named image.
  const deployments = await cloud(env, service + "/deployments");
  const list = Array.isArray(deployments) ? deployments : object(deployments)["deployments"];
  const version = Array.isArray(list)
    ? list[0]?.versions?.find((v: { percentage: number }) => v.percentage === 100)?.version_id
    : null;
  if (typeof version !== "string" || !/^[a-f0-9-]{36}$/u.test(version))
    throw Error("job_worker_version_unavailable");
  const runtime = object(await cloud(env, service + "/versions/" + version));
  const containers = object(object(runtime["resources"])["script_runtime"])["containers"];
  if (
    !Array.isArray(containers) ||
    !containers.some(
      (it) => it.name === name && it.class_name === "JobAttempt" && it.images?.job === image,
    )
  )
    throw Error("job_worker_image_mismatch");
  return imageName;
}

/** Observe the producer's predetermined immutable tag after an uncertain registry reply. */
export async function publishedDigest(env: RegistryEnv, versionId: string): Promise<string | null> {
  const { username, password } = await registryCredentials(env, "pull");
  const response = await fetch(
    "https://registry.cloudflare.com/v2/" +
      env.CLOUDFLARE_ACCOUNT_ID +
      "/" +
      jobWorkflowName(env, versionId) +
      "/manifests/version",
    {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        accept:
          "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json",
        authorization: "Basic " + btoa(username + ":" + password),
      },
    },
  );
  if (response.status === 404) return null;
  const digest = response.headers.get("docker-content-digest");
  if (!response.ok || !digest || !/^sha256:[0-9a-f]{64}$/u.test(digest))
    throw Error("job_registry_observation_unknown");
  return digest;
}
