import {
  classifyGithubResponse,
  GithubProviderAuthenticationError,
  GithubProviderContractError,
  GithubProviderInputError,
  GithubProviderRateLimitError,
} from "./errors.js";
import { isRecord } from "./validation.js";

export async function readBoundedProviderBytes(
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array> {
  const declared = response.headers.get("Content-Length");
  const contentEncoding = response.headers.get("Content-Encoding")?.trim().toLowerCase();
  const decodedLengthIsDeclared = contentEncoding === undefined || contentEncoding === "identity";
  let declaredLength: number | undefined;
  if (declared !== null) {
    if (!/^[1-9]\d*$/u.test(declared)) throw new GithubProviderContractError();
    declaredLength = Number(declared);
    if (
      !Number.isSafeInteger(declaredLength) ||
      (decodedLengthIsDeclared && declaredLength > maximumBytes)
    ) {
      throw new GithubProviderContractError();
    }
  }
  if (response.body === null) throw new GithubProviderContractError();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      byteLength += result.value.byteLength;
      if (byteLength > maximumBytes) {
        await reader.cancel();
        throw new GithubProviderContractError();
      }
      chunks.push(result.value);
    }
  } catch (error) {
    if (error instanceof GithubProviderContractError) throw error;
    throw new GithubProviderContractError();
  }
  if (
    byteLength === 0 ||
    (decodedLengthIsDeclared && declaredLength !== undefined && byteLength !== declaredLength)
  ) {
    throw new GithubProviderContractError();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedProviderText(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await readBoundedProviderBytes(response, maximumBytes),
    );
  } catch (error) {
    if (error instanceof GithubProviderContractError) throw error;
    throw new GithubProviderContractError();
  }
}

export async function readBoundedProviderJson(
  response: Response,
  maximumBytes: number,
): Promise<unknown> {
  try {
    return JSON.parse(await readBoundedProviderText(response, maximumBytes));
  } catch (error) {
    if (error instanceof GithubProviderContractError) throw error;
    throw new GithubProviderContractError();
  }
}

/** Use bounded evidence specific to the GitHub endpoint before refusing the source. */
export async function classifyGithubRepositoryResponse(
  response: Response,
  request: "installation_token" | "archive" | { readonly commitSha: string },
): Promise<never> {
  if (response.status === 301 || response.status === 404)
    throw new GithubProviderAuthenticationError("github_source_access_denied");
  if (
    (response.status === 403 || response.status === 422) &&
    !response.headers.has("Retry-After") &&
    response.headers.get("X-RateLimit-Remaining") !== "0"
  ) {
    const body = await readBoundedProviderJson(response, 8 * 1024).catch(() => null);
    const message = isRecord(body) ? body["message"] : null;
    if (typeof message === "string") {
      if (/secondary rate limit/iu.test(message)) throw new GithubProviderRateLimitError();
      if (
        (response.status === 403 &&
          /^(?:resource not accessible by integration|this installation has been suspended)[.]?$/iu.test(
            message,
          )) ||
        (response.status === 422 &&
          request === "installation_token" &&
          /^There is at least one repository that does not exist or is not accessible to the parent installation[.]?$/iu.test(
            message,
          ))
      )
        throw new GithubProviderAuthenticationError("github_source_access_denied");
      if (
        response.status === 422 &&
        typeof request === "object" &&
        message === `No commit found for SHA: ${request.commitSha}`
      )
        throw new GithubProviderInputError("requested_commit_not_found");
    }
  }
  return classifyGithubResponse(response, request === "installation_token");
}
