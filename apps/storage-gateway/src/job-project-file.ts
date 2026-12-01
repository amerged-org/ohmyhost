import { WorkerEntrypoint } from "cloudflare:workers";
import {
  createCloudflareR2ObjectTransferProvider,
  projectR2BucketTarget,
} from "@ohmyhost/provider-cloudflare";
import { requireStorageGatewayBindings, type StorageGatewayBindings } from "./bindings.js";

interface Pin {
  kind: string;
  scope: { projectId: string };
  bucketEnvironmentId: string;
  region: "eu" | "us";
  physicalKey: string;
  sizeBytes: number;
  etag: string;
  mediaType: string;
}
/** Only the publisher's file mover receives this binding. The immutable quote supplies the physical locator. */
export class JobProjectFileReader extends WorkerEntrypoint<
  StorageGatewayBindings & {
    JOB_INPUT_AUTHORITY: { resolveAttemptFile(input: unknown): Promise<Pin> };
  }
> {
  async readInput(input: { scope: unknown; runId: string; generation: number; fileRef: string }) {
    const pin = await this.env.JOB_INPUT_AUTHORITY.resolveAttemptFile({ ...input, kind: "input" });
    if (pin.kind !== "project") throw new Error("job_not_found");
    const b = requireStorageGatewayBindings(this.env);
    const provider = createCloudflareR2ObjectTransferProvider({
      accountId: b.CLOUDFLARE_ACCOUNT_ID,
      apiToken: b.CLOUDFLARE_R2_API_TOKEN,
      parentAccessKeyId: b.CLOUDFLARE_R2_PARENT_ACCESS_KEY_ID,
      fetch: globalThis.fetch,
    });
    const object = await provider.readObject({
      target: projectR2BucketTarget(pin.scope.projectId, pin.bucketEnvironmentId, pin.region),
      objectKey: pin.physicalKey,
    });
    if (object.state !== "found") throw new Error("job_file_changed");
    if (object.etag !== pin.etag || object.contentLength !== pin.sizeBytes) {
      await object.body.cancel();
      throw new Error("job_file_changed");
    }
    return new Response(object.body, {
      headers: {
        "content-length": String(pin.sizeBytes),
        "content-type": pin.mediaType,
        "cache-control": "no-store",
      },
    });
  }
}
