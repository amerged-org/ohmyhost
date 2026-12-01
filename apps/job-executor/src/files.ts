import { CustomerJobError, type Attempt, type FilePort } from "./wire.js";

export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;

/** Enforce the byte limit while reading, even if a guest provides an incorrect length or no length. */
export function countBytes(
  stream: ReadableStream<Uint8Array>,
  count: (length: number) => void,
): ReadableStream<Uint8Array> {
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        count(chunk.byteLength);
        controller.enqueue(chunk);
      },
    }),
  );
}

export async function readJson(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<unknown> {
  let size = 0;
  const bounded = countBytes(stream, (length) => {
    size += length;
    if (size > limit) throw new CustomerJobError("job_manifest_too_large");
  });
  const text = await new Response(bounded).text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CustomerJobError("job_manifest_invalid");
  }
}

function outputList(value: unknown): { path: string; mediaType: string; size: number }[] {
  if (
    !value ||
    typeof value !== "object" ||
    !("outputs" in value) ||
    !Array.isArray(value.outputs) ||
    value.outputs.length === 0 ||
    value.outputs.length > 16
  )
    throw new CustomerJobError("job_manifest_invalid");
  const names = new Set<string>();
  let total = 0;
  return value.outputs.map((raw: unknown) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("path" in raw) ||
      !("media_type" in raw) ||
      !("size_bytes" in raw)
    )
      throw new CustomerJobError("job_output_invalid");
    const path = raw.path,
      mediaType = raw.media_type,
      size = raw.size_bytes;
    if (
      typeof path !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(path) ||
      path === "outputs.json" ||
      names.has(path) ||
      typeof mediaType !== "string" ||
      !/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/u.test(mediaType) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw new CustomerJobError("job_output_invalid");
    names.add(path);
    total += size;
    if (total > MAX_TRANSFER_BYTES) throw new CustomerJobError("job_outputs_too_large");
    return { path, mediaType, size };
  });
}

export async function collectOutputs(
  attempt: Attempt,
  manifest: unknown,
  read: (path: string) => Promise<{ body: ReadableStream<Uint8Array>; exit: Promise<number> }>,
  files: FilePort,
): Promise<string[]> {
  const refs: string[] = [];
  for (const entry of outputList(manifest)) {
    const { body, exit } = await read(entry.path);
    let count = 0;
    const bounded = countBytes(body, (length) => {
      count += length;
      if (count > entry.size) throw new CustomerJobError("job_output_length_changed");
    });
    const [staged, code] = await Promise.all([
      files.stageOutput(
        { ...attempt, ordinal: refs.length, mediaType: entry.mediaType, sizeBytes: entry.size },
        bounded,
      ),
      exit,
    ]);
    if (code !== 0 || count !== entry.size) throw new CustomerJobError("job_output_incomplete");
    if (typeof staged.fileRef !== "string" || !staged.fileRef)
      throw new Error("job_stage_unconfirmed");
    refs.push(staged.fileRef);
  }
  return refs;
}
