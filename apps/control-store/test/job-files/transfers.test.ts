import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestControl, type TestControl } from "../support/control-d1.js";
import { admitConsentingUser } from "../support/platform-fixtures.js";
import { newUlid } from "../../src/catalog/common.js";
import { makePaid } from "../ai/support.js";
import { productRig } from "../support/product-api-fixture.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
});
afterAll(async () => {
  await control.dispose();
});

it("redeems an upload only under its original actor, data scope, method and byte ceiling", async () => {
  const rig = await productRig(control);
  await admitConsentingUser(control, rig.organizationId, "user_seed");
  await makePaid(control.core, rig.organizationId, 1000000);
  const scope = {
    organizationId: rig.organizationId,
    projectId: rig.projectId,
    environmentId: rig.devEnvironmentId,
  };
  const actor = { principalId: rig.principalId };
  const tokenHash = "a".repeat(64);
  const input = { scope, actor, kind: "input", sizeBytes: 1024, mediaType: "image/png", tokenHash };
  const store = rig.store.jobFiles;
  await expect(
    store.requestUpload({ ...input, actor: { principalId: "user:foreign" } }),
  ).rejects.toThrow();
  await expect(
    store.requestUpload({
      ...input,
      kind: "parameters",
      sizeBytes: 65537,
      mediaType: "application/json",
    }),
  ).rejects.toThrow("job_invalid_inputs");
  const grant = await store.requestUpload(input);
  expect(grant.fileId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  const redemption = { organizationId: scope.organizationId, tokenHash, method: "PUT" };
  await expect(store.redeemGrant({ ...redemption, method: "GET" })).rejects.toThrow();
  await expect(store.redeemGrant(redemption)).resolves.toMatchObject({
    fileId: grant.fileId,
    sizeBytes: 1024,
    state: "reserved",
  });
  const etag = "b".repeat(32);
  await expect(
    store.completeUpload({ ...redemption, fileId: grant.fileId, sizeBytes: 1023, etag }),
  ).rejects.toThrow();
  await store.completeUpload({ ...redemption, fileId: grant.fileId, sizeBytes: 1024, etag });
  await expect(store.redeemGrant(redemption)).resolves.toMatchObject({ state: "ready", etag });
});

it("serves pinned project inputs only to the current attempt and publishes staged outputs only after successful settlement", async () => {
  const rig = await productRig(control);
  await admitConsentingUser(control, rig.organizationId, "user_seed");
  await makePaid(control.core, rig.organizationId);
  const db = control.core,
    scope = {
      organizationId: rig.organizationId,
      projectId: rig.projectId,
      environmentId: rig.devEnvironmentId,
    },
    ids = [scope.organizationId, scope.projectId, scope.environmentId],
    actor = { principalId: rig.principalId };
  const dataId = rig.input.developmentDataEnvironmentId,
    bucket = "ohmyho-" + scope.projectId.toLowerCase() + "-" + scope.environmentId.toLowerCase();
  const versionId = newUlid(),
    ref = newUlid(),
    physicalKey = "d/" + dataId + "/object.bin",
    etag = "d".repeat(32);
  const now = "2026-10-29T06:00:00.000000Z";
  const rate = [
      {
        meter: "container-job.basic.duration",
        unit: "millisecond",
        units_per_charge: "350000",
        provider_cost_micros: "2723",
        credit_micros: "894700",
      },
    ],
    card = "job-file-runtime-v1";
  await db.batch([
    db
      .prepare(
        "INSERT INTO published_credit_rate_cards(rate_card_id,published_at,effective_from,rates) VALUES(?,?,?,?)",
      )
      .bind(card, now, now, JSON.stringify(rate)),
    db
      .prepare(
        "INSERT INTO usage_meter_activations(meter,rate_card_id,starts_at,activated_at) VALUES(?,?,?,?)",
      )
      .bind("container-job.basic.duration", card, now, now),
    db
      .prepare(
        "INSERT INTO container_job_versions(version_id,organization_id,project_id,environment_id,billing_epoch_id,name,source_revision,source_connection_id,context_path,dockerfile,entrypoint,region,max_runtime_seconds,state,image_digest,image_name,created_at,publisher) VALUES(?,?,?,?,?,'inspect',?,'fixture','.','Dockerfile','[\"/inspect\"]','eu',60,'ready',?,'image',?,?)",
      )
      .bind(
        versionId,
        ...ids,
        rig.billingEpochId,
        "a".repeat(40),
        "sha256:" + "c".repeat(64),
        now,
        JSON.stringify(actor),
      ),
    db
      .prepare(
        "INSERT INTO project_r2_bucket_receipts(organization_id,project_id,environment_id,operation_id,claim_id,bucket_name,provider_bucket_id,jurisdiction,storage_class,public_access,observed_at,created_at) VALUES(?,?,?,?,?,?,?,'eu','Standard',0,?,?)",
      )
      .bind(...ids, newUlid(), newUlid(), bucket, "c".repeat(32), now, now),
    db
      .prepare(
        "INSERT INTO project_r2_upload_reservations(transfer_id,organization_id,project_id,environment_id,idempotency_key,request_sha256,object_key,content_type,expected_bytes,requested_at,expires_at,data_environment_id,physical_object_key,logical_namespace_version) VALUES(?,?,?,?,'pinned',zeroblob(32),'object.bin','application/octet-stream',3,'2026-10-29T05:59:00.000000Z','2026-10-29T06:01:00.000000Z',?,?,2)",
      )
      .bind(ref, ...ids, dataId, physicalKey),
    db
      .prepare(
        "INSERT INTO project_r2_objects(organization_id,project_id,environment_id,transfer_id,object_key,content_type,size,etag,uploaded_at,created_at,data_environment_id,physical_object_key) VALUES(?,?,?,?,'object.bin','application/octet-stream',3,?,?,?,?,?)",
      )
      .bind(...ids, ref, etag, now, now, dataId, physicalKey),
  ]);
  const { jobFiles: files, containerJobs: jobs, containerJobsExecutor: executor } = rig.store;
  const mutableToken = "e".repeat(64);
  const mutable = await files.requestUpload({
    scope,
    actor,
    kind: "input",
    sizeBytes: 3,
    mediaType: "image/png",
    tokenHash: mutableToken,
  });
  await files.completeUpload({
    organizationId: scope.organizationId,
    tokenHash: mutableToken,
    method: "PUT",
    fileId: mutable.fileId,
    sizeBytes: 3,
    etag,
  });
  const request = {
    scope,
    ...actor,
    versionId,
    inputRefs: [ref, mutable.fileId],
    maxRuntimeSeconds: 60,
  };
  const start = async (key: string) => {
    const quote = await jobs.quoteRun(request);
    const run = await jobs.startRun({
      scope,
      ...actor,
      quoteId: quote.quoteId,
      idempotencyKey: key,
      maxCreditMicros: quote.maxCreditMicros,
    });
    const a = { scope, runId: run.runId, generation: run.generation };
    await executor.claimAttempt(a);
    await executor.markRunning(a);
    return a;
  };
  const running = await start("accept");
  const loader = { ...running, kind: "input", fileRef: ref };
  await expect(files.resolveAttemptFile(loader)).resolves.toMatchObject({
    kind: "project",
    physicalKey,
    region: "eu",
    etag,
    sizeBytes: 3,
    bucketEnvironmentId: scope.environmentId,
  });
  await expect(
    files.resolveAttemptFile({
      ...loader,
      scope: { ...scope, environmentId: rig.prodEnvironmentId },
    }),
  ).rejects.toThrow("job_not_found");
  expect(await files.resolveAttemptFile({ ...loader, fileRef: mutable.fileId })).toMatchObject({
    kind: "temporary",
    etag,
    sizeBytes: 3,
  });
  await db
    .prepare("UPDATE container_job_files SET etag=? WHERE file_id=?")
    .bind("a".repeat(32), mutable.fileId)
    .run();
  await expect(files.resolveAttemptFile({ ...loader, fileRef: mutable.fileId })).rejects.toThrow(
    "job_file_changed",
  );
  await db
    .prepare("UPDATE container_job_files SET etag=? WHERE file_id=?")
    .bind(etag, mutable.fileId)
    .run();
  const p = { ...running, ordinal: 0, sizeBytes: 3, mediaType: "image/png" };
  const staged = z.object({ fileId: z.ulid() }).parse(await files.reserveOutput(p));
  expect(await files.reserveOutput(p)).toMatchObject({ fileId: staged.fileId });
  await expect(files.reserveOutput({ ...p, sizeBytes: 4 })).rejects.toThrow("job_file_changed");
  const tokenHash = "f".repeat(64),
    grant = { scope, actor, fileId: staged.fileId, runId: running.runId, tokenHash };
  await files.completeOutput({ ...p, fileId: staged.fileId, etag });
  await expect(
    files.completeOutput({ ...p, fileId: staged.fileId, etag: "a".repeat(32) }),
  ).rejects.toThrow("job_file_changed");
  await expect(files.requestDownload(grant)).rejects.toThrow("job_not_found");
  await executor.finishAttempt({
    ...running,
    outcome: "succeeded",
    elapsedMs: 1,
    stopObserved: true,
    outputRefs: [staged.fileId],
  });
  await files.requestDownload(grant);
  const get = { organizationId: scope.organizationId, tokenHash, method: "GET" };
  expect(await files.redeemGrant(get)).toMatchObject({ state: "ready", etag, sizeBytes: 3 });
  const cancelled = await start("abort");
  await jobs.cancelRun({ scope, ...actor, runId: cancelled.runId });
  await expect(files.resolveAttemptFile({ ...loader, ...cancelled })).rejects.toThrow(
    "job_not_found",
  );
  await expect(files.reserveOutput({ ...p, ...cancelled })).rejects.toThrow("job_not_found");
  await executor.finishAttempt({
    ...cancelled,
    outcome: "cancelled",
    elapsedMs: 0,
    stopObserved: true,
    outputRefs: [],
  });
  await db
    .prepare(
      "UPDATE local_authorization_grants SET revoked_at=? WHERE organization_id=? AND principal_id=?",
    )
    .bind(now, scope.organizationId, actor.principalId)
    .run();
  await expect(files.redeemGrant(get)).rejects.toThrow("job_scope_denied");
  await db
    .prepare("UPDATE container_job_files SET expires_at=? WHERE file_id=?")
    .bind(now, staged.fileId)
    .run();
  expect(await files.expiredFiles({})).toEqual(
    expect.arrayContaining([expect.objectContaining({ fileId: staged.fileId })]),
  );
  await files.retireFile({ organizationId: scope.organizationId, fileId: staged.fileId });
  expect(
    await db
      .prepare("SELECT 1 FROM container_job_files WHERE file_id=?")
      .bind(staged.fileId)
      .first(),
  ).toBeNull();
  expect(
    await db
      .prepare("SELECT 1 FROM container_job_transfer_grants WHERE token_hash=?")
      .bind(tokenHash)
      .first(),
  ).toBeNull();
});
