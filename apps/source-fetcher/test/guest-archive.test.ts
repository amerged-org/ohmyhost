import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createManagedGitRpc, type ManagedSourceStagingBucket } from "../src/managed-git-rpc.js";

it("stores, verifies, reads, and deletes 30-day R2 guest claim archives under guest-archives/", async () => {
  const objects = new Map<string, { bytes: Uint8Array; customMetadata: Record<string, string> }>();
  const bucket: ManagedSourceStagingBucket = {
    async put(key, bytes, options) {
      if (options.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, { bytes: new Uint8Array(bytes), customMetadata: options.customMetadata });
      return {
        key,
        version: "a".repeat(32),
        httpEtag: `"${"b".repeat(32)}"`,
        size: bytes.byteLength,
        customMetadata: options.customMetadata,
      };
    },
    async head(key) {
      const found = objects.get(key);
      if (!found) return null;
      return {
        key,
        version: "a".repeat(32),
        httpEtag: `"${"b".repeat(32)}"`,
        size: found.bytes.byteLength,
        customMetadata: found.customMetadata,
      };
    },
    async get(key) {
      const found = objects.get(key);
      if (!found) return null;
      return {
        key,
        version: "a".repeat(32),
        httpEtag: `"${"b".repeat(32)}"`,
        size: found.bytes.byteLength,
        customMetadata: found.customMetadata,
        async arrayBuffer() {
          return found.bytes.slice().buffer;
        },
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };

  const rpc = createManagedGitRpc({
    MANAGED_SOURCE_STAGING_US: bucket,
    BUILD_OBJECTS_BUCKET_US: "ohmyho-builds-development",
    BUILD_OBJECTS_BUCKET_EU: "ohmyho-builds-development-eu",
    SOURCE_FETCH_TIMEOUT_MS: "10000",
  });

  const draftId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const payload = Buffer.from("fake-gzipped-archive-payload", "utf8");
  const sha256 = createHash("sha256").update(payload).digest("hex");

  const receipt = await rpc.managedBlob("putGuestArchive", {
    draftId,
    sha256,
    bytesBase64: payload.toString("base64"),
  });
  expect(receipt).toEqual({
    bucket: "ohmyho-builds-development",
    key: `guest-archives/${draftId}.json.gz`,
    sha256,
    byteLength: payload.byteLength,
  });
  // Idempotent re-upload falls back to head() when the archive object already exists.
  expect(
    await rpc.managedBlob("putGuestArchive", {
      draftId,
      sha256,
      bytesBase64: payload.toString("base64"),
    }),
  ).toEqual(receipt);

  const loaded = await rpc.managedBlob("getGuestArchive", {
    draftId,
    expectedSha256: sha256,
  });
  expect(loaded).toEqual({ bytesBase64: payload.toString("base64") });

  await expect(
    rpc.managedBlob("getGuestArchive", { draftId, expectedSha256: "0".repeat(64) }),
  ).rejects.toThrow("managed_source_result_uncertain");

  expect(await rpc.managedBlob("deleteGuestArchive", { draftId })).toEqual({ deleted: true });
  expect(await rpc.managedBlob("getGuestArchive", { draftId, expectedSha256: sha256 })).toBeNull();
  // Deleting again is idempotent.
  expect(await rpc.managedBlob("deleteGuestArchive", { draftId })).toEqual({ deleted: true });
});
