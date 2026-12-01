export interface Scope {
  organizationId: string;
  projectId: string;
  environmentId: string;
}
export interface FileLocation {
  fileId: string;
  scope: Scope;
  region: "us" | "eu";
  sizeBytes: number;
  mediaType: string;
  etag: string | null;
  state: "reserved" | "ready";
}
type Attempt = { scope: Scope; runId: string; generation: number };
type StagedOutput = Attempt & { ordinal: number; mediaType: string; sizeBytes: number };
interface StoredObject {
  size: number;
  etag: string;
  customMetadata?: Record<string, string>;
}
interface Bucket {
  head(key: string): Promise<StoredObject | null>;
  get(
    key: string,
    options: { onlyIf: { etagMatches: string } },
  ): Promise<(StoredObject & { body?: ReadableStream<Uint8Array> }) | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options: { onlyIf?: { etagDoesNotMatch: string }; customMetadata?: Record<string, string> },
  ): Promise<StoredObject | null>;
}
export interface TransferEnv {
  FILE_CORE: {
    requestUpload(cmd: unknown): Promise<{ fileId: string; expiresAt: string }>;
    requestDownload(cmd: unknown): Promise<{ fileId: string; expiresAt: string }>;
    redeemGrant(cmd: unknown): Promise<FileLocation>;
    completeUpload(cmd: unknown): Promise<{ fileId: string }>;
    resolveAttemptFile(
      cmd: unknown,
    ): Promise<(FileLocation & { kind: "temporary" }) | { kind: "project" }>;
    reserveOutput(cmd: unknown): Promise<FileLocation>;
    completeOutput(cmd: unknown): Promise<{ fileRef: string }>;
    expiredFiles(cmd: unknown): Promise<(Scope & { fileId: string; region: "eu" | "us" })[]>;
    retireFile(cmd: unknown): Promise<void>;
  };
  JOB_FILES_EU: Bucket;
  JOB_FILES_US: Bucket;
  JOB_PROJECT_STORAGE: { readInput(cmd: Attempt & { fileRef: string }): Promise<Response> };
  JOB_TRANSFER_ORIGIN: string;
}
function bucket(env: TransferEnv, region: "eu" | "us") {
  if (region !== "eu" && region !== "us") throw new Error("job_file_location_invalid");
  return region === "eu" ? env.JOB_FILES_EU : env.JOB_FILES_US;
}
function key(scope: Scope, fileId: string) {
  const ids = [scope.organizationId, scope.projectId, scope.environmentId, fileId];
  if (!ids.every((id) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(id)))
    throw new Error("job_file_location_invalid");
  return ids.join("/");
}
const cacheHeaders = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "access-control-allow-origin": "*",
};
function asHex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function hash(token: string) {
  return asHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  );
}
export interface GrantRequest {
  scope: Scope;
  actor: unknown;
}
export async function issueTransfer(
  env: TransferEnv,
  request: GrantRequest,
  method: "PUT" | "GET",
) {
  const origin = env.JOB_TRANSFER_ORIGIN;
  if (!["https://job-files.dev.ohmyho.st", "https://job-files.ohmyho.st"].includes(origin))
    throw new Error("job_file_location_invalid");
  const token = asHex(crypto.getRandomValues(new Uint8Array(32)));
  const command = { ...request, tokenHash: await hash(token) };
  const grant =
    method === "PUT"
      ? await env.FILE_CORE.requestUpload(command)
      : await env.FILE_CORE.requestDownload(command);
  return {
    ...grant,
    method,
    url: `${origin}/v1/transfers/${request.scope.organizationId}/${token}`,
  };
}
export async function readPrivate(env: TransferEnv, file: FileLocation) {
  if (file.etag === null) throw new Error("job_file_changed");
  const object = await bucket(env, file.region).get(key(file.scope, file.fileId), {
    onlyIf: { etagMatches: file.etag },
  });
  if (!object?.body || object.etag !== file.etag || object.size !== file.sizeBytes)
    throw new Error("job_file_changed");
  return new Response(object.body, {
    headers: {
      ...cacheHeaders,
      "content-type": file.mediaType,
      "content-length": String(file.sizeBytes),
      "content-disposition": "attachment",
    },
  });
}
declare const FixedLengthStream: new (
  expectedLength: number,
) => ReadableWritablePair<Uint8Array, Uint8Array>;
async function putPrivate(
  env: TransferEnv,
  file: FileLocation,
  body: ReadableStream<Uint8Array> | null,
) {
  const storage = bucket(env, file.region),
    path = key(file.scope, file.fileId);
  if (!body && file.sizeBytes !== 0) throw new Error("job_input_size_mismatch");
  const current = await storage.head(path);
  if (current) {
    await body?.cancel();
    if (current.customMetadata?.["retired"] === "1" || current.size !== file.sizeBytes)
      throw new Error("job_file_changed");
    return current.etag;
  }
  if (body === null) {
    const object = await storage.put(path, new Uint8Array(), { onlyIf: { etagDoesNotMatch: "*" } });
    if (!object) throw new Error("job_concurrent_transfer");
    return object.etag;
  }
  const stream = new FixedLengthStream(file.sizeBytes);
  const timer = AbortSignal.timeout(60_000);
  const write = storage.put(path, stream.readable, { onlyIf: { etagDoesNotMatch: "*" } });
  const [, object] = await Promise.all([body.pipeTo(stream.writable, { signal: timer }), write]);
  if (!object || object.size !== file.sizeBytes) throw new Error("job_file_changed");
  return object.etag;
}
export async function transferRequest(env: TransferEnv, request: Request) {
  const url = new URL(request.url);
  const match = /^\/v1\/transfers\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/([a-f0-9]{64})$/u.exec(
    url.pathname,
  );
  const reject = (status: number) => new Response(null, { status, headers: cacheHeaders });
  if (url.origin !== env.JOB_TRANSFER_ORIGIN || url.search || !match?.[2]) return reject(404);
  if (request.method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: {
        ...cacheHeaders,
        "access-control-allow-methods": "PUT, GET, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "300",
      },
    });
  if (request.method !== "PUT" && request.method !== "GET") return reject(405);
  const command = {
    organizationId: match[1],
    tokenHash: await hash(match[2]),
    method: request.method,
  };
  try {
    const file = await env.FILE_CORE.redeemGrant(command);
    if (request.method === "GET") return await readPrivate(env, file);
    const length = request.headers.get("content-length");
    if (length !== null && length !== String(file.sizeBytes)) return reject(400);
    if (request.headers.get("content-type")?.split(";")[0] !== file.mediaType) return reject(415);
    const etag = await putPrivate(env, file, request.body);
    await env.FILE_CORE.completeUpload({
      ...command,
      fileId: file.fileId,
      sizeBytes: file.sizeBytes,
      etag,
    });
    return new Response(null, { status: 204, headers: cacheHeaders });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    return reject(
      /job_not_found|job_scope_denied|scope_inactive/u.test(code)
        ? 404
        : /size_mismatch|fixed.length/iu.test(code)
          ? 400
          : /job_file_changed|concurrent_transfer/u.test(code)
            ? 409
            : 503,
    );
  }
}
export async function attemptInput(
  env: TransferEnv,
  cmd: Attempt & { fileRef: string },
  kind: "input" | "parameters",
) {
  const file = await env.FILE_CORE.resolveAttemptFile({ ...cmd, kind });
  return file.kind === "project" ? env.JOB_PROJECT_STORAGE.readInput(cmd) : readPrivate(env, file);
}
export async function stageOutput(
  env: TransferEnv,
  cmd: StagedOutput,
  body: ReadableStream<Uint8Array>,
) {
  const file = await env.FILE_CORE.reserveOutput(cmd);
  const etag = await putPrivate(env, file, body);
  return env.FILE_CORE.completeOutput({ ...cmd, fileId: file.fileId, etag });
}
export async function cleanExpired(env: TransferEnv) {
  const rows = await env.FILE_CORE.expiredFiles({});
  for (const row of rows) {
    // The marker also prevents a conditional PUT which was already streaming when the project closed.
    const marker = await bucket(env, row.region).put(key(row, row.fileId), new Uint8Array(), {
      customMetadata: { retired: "1" },
    });
    if (!marker || marker.size !== 0) throw new Error("job_file_purge_unconfirmed");
    await env.FILE_CORE.retireFile({ organizationId: row.organizationId, fileId: row.fileId });
  }
}
