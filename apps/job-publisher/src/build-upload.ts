import { jobWorkflowName, registryCredentials, type RegistryEnv } from "./build-registration.js";
interface BlobDescriptor {
  digest: string;
  size: number;
}
const maxBytes = 1024 * 1024 * 1024;
const mediaType = "application/vnd.docker.distribution.manifest.v2+json";
function digestPattern(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}
function layer(value: unknown): BlobDescriptor {
  if (
    !value ||
    typeof value !== "object" ||
    !("digest" in value) ||
    !("size" in value) ||
    !digestPattern(value.digest) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    value.size > maxBytes
  )
    throw Error("job_registry_layer_invalid");
  return { digest: value.digest, size: value.size };
}
async function digest(v: Uint8Array<ArrayBuffer>): Promise<string> {
  return (
    "sha256:" +
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", v)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")
  );
}
function uploadLocation(response: Response, repo: URL): URL {
  const location = response.headers.get("location");
  if (!location) throw Error("job_registry_location_missing");
  const u = new URL(location, repo);
  if (
    u.origin !== repo.origin ||
    !u.pathname.startsWith(repo.pathname + "/blobs/uploads/") ||
    u.username ||
    u.password ||
    u.hash
  )
    throw Error("job_registry_location_invalid");
  return u;
}

/** A monolithic POST/PUT per blob is streamed with an exact length. The managed registry
 * rejected a PATCH/PUT tail as DIGEST_INVALID for an otherwise valid multi-part layer. */
export async function uploadImage(
  env: RegistryEnv,
  versionId: string,
  manifest: Uint8Array<ArrayBuffer>,
  expected: string,
  read: (d: BlobDescriptor) => Promise<ReadableStream<Uint8Array>>,
  beforeManifest?: () => Promise<void>,
): Promise<string> {
  if (manifest.length > 128 * 1024 || (await digest(manifest)) !== expected)
    throw Error("job_image_manifest_changed");
  const json = JSON.parse(new TextDecoder().decode(manifest));
  if (
    json.schemaVersion !== 2 ||
    json.mediaType !== mediaType ||
    !Array.isArray(json.layers) ||
    json.layers.length > 128
  )
    throw Error("job_image_manifest_invalid");
  const blobs = [layer(json.config), ...json.layers.map(layer)] as BlobDescriptor[];
  if (blobs.reduce((s, b) => s + b.size, 0) > maxBytes) throw Error("job_registry_image_too_large");
  const repo = new URL(
    "https://registry.cloudflare.com/v2/" +
      env.CLOUDFLARE_ACCOUNT_ID +
      "/" +
      jobWorkflowName(env, versionId),
  );
  let authorization = "",
    refreshAt = 0;
  async function request(
    url: string | URL,
    method: string,
    body?: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
    headers?: Record<string, string>,
  ): Promise<Response> {
    if (Date.now() >= refreshAt) {
      const creds = await registryCredentials(env);
      authorization = "Basic " + btoa(creds.username + ":" + creds.password);
      refreshAt = Date.now() + 210000;
    }
    return fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(method === "PUT" ? 240000 : 30000),
      headers: { authorization, ...headers },
      ...(body ? { body } : {}),
    });
  }
  for (const b of blobs) {
    const base = repo.href + "/blobs/" + b.digest;
    const head = await request(base, "HEAD");
    if (head.status === 200 && head.headers.get("docker-content-digest") === b.digest) continue;
    if (head.status !== 404 && head.status !== 200)
      throw Error("job_registry_probe_http_" + head.status);
    const start = await request(repo.href + "/blobs/uploads/", "POST");
    if (start.status !== 202) throw Error("job_registry_start_http_" + start.status);
    const target = uploadLocation(start, repo);
    // Preserve the opaque query spelling in the server-issued upload location.
    const commitUrl =
      target.href + (target.search ? "&" : "?") + "digest=" + encodeURIComponent(b.digest);
    const fixed = new (
      globalThis as unknown as {
        FixedLengthStream: new (length: number) => {
          readable: ReadableStream<Uint8Array>;
          writable: WritableStream<Uint8Array>;
        };
      }
    ).FixedLengthStream(b.size);
    const control = new AbortController();
    try {
      const blob = await read(b);
      await Promise.all([
        blob.pipeTo(fixed.writable, { signal: control.signal }),
        request(commitUrl, "PUT", fixed.readable, {
          "content-type": "application/octet-stream",
        }).then(async (finish) => {
          if (finish.status === 201) return;
          const fault = (await finish.json().catch(() => null)) as {
            errors?: { code?: string }[];
          } | null;
          const observed = fault?.errors?.[0]?.code;
          const code = observed && /^[A-Z_]{1,40}$/u.test(observed) ? observed : "unspecified";
          throw Error(
            "job_registry_commit_http_" + finish.status + "_" + code + "_bytes_" + b.size,
          );
        }),
      ]);
    } finally {
      control.abort();
    }
  }
  await beforeManifest?.();
  const tag = repo.href + "/manifests/version";
  const manifestResult = await request(tag, "PUT", manifest, { "content-type": mediaType });
  if (manifestResult.status !== 201 && manifestResult.status !== 202)
    throw Error("job_registry_manifest_http_" + manifestResult.status);
  const confirm = await request(tag, "HEAD", undefined, { accept: mediaType });
  if (confirm.status !== 200 || confirm.headers.get("docker-content-digest") !== expected)
    throw Error("job_registry_outcome_unknown");
  return expected;
}
