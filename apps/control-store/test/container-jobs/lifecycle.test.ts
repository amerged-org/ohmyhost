import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createControlStore } from "../../src/store.js";
import { createTestControl, type TestControl } from "../support/control-d1.js";
import { newOrganization, accountOf } from "../credit/support.js";
import { makePaid } from "../ai/support.js";
import { newUlid } from "../../src/catalog/common.js";
import { seedDeploymentPlan } from "../support/provider-fixtures.js";
import { setProjectBudget } from "../../src/catalog/credit/index.js";

let control: TestControl;
const activeAt = "2026-01-01T00:00:00.000000Z";
const future = "2099-01-01T00:00:00.000000Z";
const api = () => createControlStore(control.bindings);
const imageDigest = "sha256:" + "2".repeat(64);
beforeAll(async () => {
  control = await createTestControl();
  const { id: card, rates } = JSON.parse(
    readFileSync(
      new URL("../../../../content/pricing/container-jobs-v1.json", import.meta.url),
      "utf8",
    ),
  ) as { id: string; rates: { meter: string }[] };
  const meters = rates.map((r) => r.meter);
  await control.core.batch([
    control.core
      .prepare(
        "INSERT INTO published_credit_rate_cards(rate_card_id,published_at,effective_from,rates) VALUES(?,?,?,?)",
      )
      .bind(card, activeAt, activeAt, JSON.stringify(rates)),
    ...meters.map((meter) =>
      control.core
        .prepare(
          "INSERT INTO usage_meter_activations(meter,rate_card_id,starts_at,activated_at) VALUES(?,?,?,?)",
        )
        .bind(meter, card, activeAt, activeAt),
    ),
  ]);
}, 120000);
afterAll(async () => {
  await control?.dispose();
});
async function project(ready = true) {
  const p = await newOrganization(control),
    db = control.core,
    area = newUlid(),
    versionId = newUlid();
  const scope = {
    organizationId: p.organizationId,
    projectId: p.projectId,
    environmentId: p.devEnvironmentId,
  };
  await makePaid(db, scope.organizationId);
  await db.batch([
    db
      .prepare(
        "INSERT INTO project_data_environments(organization_id,project_id,data_environment_id,created_at) VALUES(?,?,?,?)",
      )
      .bind(scope.organizationId, scope.projectId, area, activeAt),
    db
      .prepare(
        "INSERT INTO environment_data_assignments(organization_id,project_id,environment_id,assignment_version,data_environment_id,assigned_at) VALUES(?,?,?,1,?,?)",
      )
      .bind(scope.organizationId, scope.projectId, scope.environmentId, area, activeAt),
    ...(ready
      ? [
          db
            .prepare(
              "INSERT INTO container_job_versions(version_id,organization_id,project_id,environment_id,billing_epoch_id,name,source_revision,source_connection_id,context_path,dockerfile,entrypoint,region,max_runtime_seconds,state,image_digest,image_name,created_at,publisher) VALUES(?,?,?,?,?,'convert',?,'fixture-source','jobs','Dockerfile','[\"python\",\"main.py\"]','eu',60,'ready',?,'customer-image',?,?)",
            )
            .bind(
              versionId,
              scope.organizationId,
              scope.projectId,
              scope.environmentId,
              p.billingEpochId,
              "1".repeat(40),
              imageDigest,
              activeAt,
              JSON.stringify({ principalId: "user:user_consent" }),
            ),
        ]
      : []),
  ]);
  const auth = { scope, principalId: "user:user_consent" };
  return {
    p,
    scope,
    auth,
    area,
    versionId,
    customer: api().containerJobs,
    executor: api().containerJobsExecutor,
    quote: { ...auth, versionId, inputRefs: [], maxRuntimeSeconds: 60 },
  };
}
it("reserves the hard ceiling exactly once, enforces Stop budgets, and withdraws a queued run before stale dispatch", async () => {
  const f = await project(),
    db = control.core;
  const quote = await f.customer.quoteRun(f.quote);
  expect(quote.maxCreditMicros).toBe("153378");
  const request = {
    ...f.auth,
    quoteId: quote.quoteId,
    idempotencyKey: "job-1",
    maxCreditMicros: "153378",
  };
  const budget = (limit: number) =>
    setProjectBudget(db, {
      ...f.scope,
      budgetMicros: limit,
      mode: "stop",
      now: new Date().toISOString(),
    }).statements;
  await db.batch(budget(150000));
  await expect(f.customer.startRun(request)).rejects.toThrow("project_budget_exceeded");
  await db.batch(budget(153378));
  const run = await f.customer.startRun(request);
  expect(await f.customer.startRun(request)).toEqual(run);
  expect(await f.executor.listDispatches({ region: "eu" })).toContainEqual({
    scope: f.scope,
    region: "eu",
    kind: "run",
    resourceId: run.runId,
    generation: 1,
  });
  expect(await f.executor.listDispatches({ region: "eu", limit: 2 })).toEqual([]);
  await expect(f.customer.startRun({ ...request, maxCreditMicros: "200000" })).rejects.toThrow(
    "job_idempotency_conflict",
  );
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(153378);
  expect((await f.customer.cancelRun({ ...f.auth, runId: run.runId })).state).toBe("cancelled");
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(0);
  expect(
    (await f.executor.claimAttempt({ scope: f.scope, runId: run.runId, generation: 1 })).state,
  ).toBe("cancelled");
  expect(
    (await f.executor.listDispatches({ region: "eu" })).some((d) => d.resourceId === run.runId),
  ).toBe(false);
  const backlog = Array.from({ length: 6 }, () => newUlid());
  await db.batch(
    backlog.map((id, index) =>
      db
        .prepare(
          "INSERT INTO container_job_outbox(resource_id,kind,organization_id,project_id,environment_id,region,generation,created_at,next_observation_at) VALUES(?,?,?,?,?,'eu',1,?,?)",
        )
        .bind(
          id,
          index < 3 ? "build" : "stop",
          f.scope.organizationId,
          f.scope.projectId,
          f.scope.environmentId,
          activeAt,
          activeAt,
        ),
    ),
  );
  const expiredQuote = await f.customer.quoteRun(f.quote);
  const expired = await f.customer.startRun({
    ...request,
    quoteId: expiredQuote.quoteId,
    idempotencyKey: "expired-in-backlog",
  });
  await db.batch([
    db
      .prepare("UPDATE container_job_runs SET created_at=? WHERE run_id=?")
      .bind(activeAt, expired.runId),
    db
      .prepare(
        "UPDATE container_job_outbox SET queue_deadline=?,next_observation_at=? WHERE resource_id=?",
      )
      .bind(activeAt, activeAt, expired.runId),
  ]);
  const drain = () => f.executor.listDispatches({ region: "eu", limit: 2 });
  const firstPage = await drain();
  expect(firstPage.map((row) => row.kind).sort()).toEqual(["build", "stop"]);
  expect(await f.customer.getRun({ ...f.auth, runId: expired.runId })).toMatchObject({
    state: "timed_out",
    chargedMicros: "0",
  });
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(0);
  const leases = await db
    .prepare(
      "SELECT kind,next_observation_at FROM container_job_outbox WHERE resource_id IN (?,?) ORDER BY kind",
    )
    .bind(...firstPage.map((row) => row.resourceId))
    .all<{ kind: string; next_observation_at: string }>();
  expect(leases.results.map((r) => r.kind)).toEqual(["build", "stop"]);
  const [buildLease, stopLease] = leases.results;
  expect(
    Date.parse(buildLease?.next_observation_at ?? "") -
      Date.parse(stopLease?.next_observation_at ?? ""),
  ).toBe(50_000);
  const [secondPage, thirdPage] = await Promise.all([drain(), drain()]);
  expect([...firstPage, ...secondPage, ...thirdPage].map((row) => row.resourceId).sort()).toEqual(
    [...backlog].sort(),
  );
  expect(await drain()).toEqual([]);
  await db
    .prepare("UPDATE container_job_outbox SET next_observation_at=? WHERE resource_id=?")
    .bind(activeAt, backlog[0])
    .run();
  expect((await drain()).map((row) => row.resourceId)).toEqual([backlog[0]]);
  await db
    .prepare("DELETE FROM container_job_outbox WHERE organization_id=?")
    .bind(f.scope.organizationId)
    .run();
  const another = await f.customer.quoteRun(f.quote);
  const pending = await f.customer.startRun({
    ...request,
    quoteId: another.quoteId,
    idempotencyKey: "lose-authority-during-start",
  });
  const starting = { scope: f.scope, runId: pending.runId, generation: pending.generation };
  expect(await drain()).toContainEqual({
    scope: f.scope,
    generation: pending.generation,
    kind: "run",
    resourceId: pending.runId,
    region: "eu",
  });
  expect((await f.executor.claimAttempt(starting)).state).toBe("starting");
  await db
    .prepare(
      "UPDATE local_authorization_grants SET revoked_at=(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z') WHERE organization_id=? AND principal_id=?",
    )
    .bind(f.scope.organizationId, f.auth.principalId)
    .run();
  expect((await f.executor.markRunning(starting)).state).toBe("cancelling");
  expect(await drain()).toContainEqual({
    scope: f.scope,
    generation: pending.generation,
    kind: "stop",
    resourceId: pending.runId,
    region: "eu",
  });
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(153378);
  // A new grant can make the actor valid again while the provider is stopping the refused attempt.
  await db
    .prepare(
      "INSERT INTO local_authorization_grants(organization_id,grant_id,principal_kind,principal_id,role,created_at) VALUES(?,?,'user',?,'owner',(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z'))",
    )
    .bind(f.scope.organizationId, newUlid(), f.auth.principalId)
    .run();
  expect(
    await f.executor.finishAttempt({
      ...starting,
      outcome: "succeeded",
      elapsedMs: 900,
      stopObserved: true,
      outputRefs: [newUlid()],
    }),
  ).toMatchObject({ state: "cancelled", chargedMicros: "0", outputRefs: [] });
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(0);
});
it("pins one build SHA and immutable image and bills one measured build even after a lost acknowledgment", async () => {
  const f = await project(false);
  const { sourceConnectionId } = await seedDeploymentPlan(
    f.p,
    newUlid(),
    null,
    f.scope.environmentId,
  );

  const req = {
    ...f.auth,
    idempotencyKey: "publish",
    name: "convert",
    sourceRevision: "a".repeat(40),
    contextPath: ".",
    dockerfile: "Dockerfile",
    entrypoint: ["node", "convert.js"],
    maxRuntimeSeconds: 60,
    maxBuildCreditMicros: "10000000",
  };
  await expect(
    f.customer.publishVersion({ ...req, sourceRevision: "b".repeat(40) }),
  ).rejects.toThrow("job_source_unavailable");
  const version = await f.customer.publishVersion(req);
  expect(await f.customer.publishVersion(req)).toEqual(version);
  await expect(f.customer.publishVersion({ ...req, name: "changed" })).rejects.toThrow(
    "job_idempotency_conflict",
  );
  const key = { scope: f.scope, versionId: version.versionId };
  expect((await f.executor.claimBuild(key)).entrypoint).toEqual(req.entrypoint);
  expect(await f.executor.readBuildSource(key)).toMatchObject({
    provider: "github",
    commitSha: req.sourceRevision,
    sourceConnectionId,
  });
  const retire = api().containerJobRetirement;
  await expect(retire.pendingVersions({ region: "eu" })).resolves.not.toContainEqual({
    ...key,
    region: "eu",
  });
  expect(
    await control.core
      .prepare(
        "SELECT retirement_state, retirement_checked_at FROM container_job_versions WHERE version_id=?",
      )
      .bind(key.versionId)
      .first(),
  ).toMatchObject({ retirement_state: "live", retirement_checked_at: expect.any(String) });
  const done = {
    ...key,
    outcome: "succeeded",
    elapsedMs: 12_000,
    imageDigest,
    imageName: "worker-image",
  };
  expect(await f.executor.finishBuild(done)).toEqual({
    versionId: version.versionId,
    state: "ready",
    chargedMicros: "240988",
  });
  expect((await f.executor.finishBuild({ ...done, elapsedMs: 450_000 })).chargedMicros).toBe(
    "240988",
  );
  expect(
    (await f.customer.getVersion({ ...f.auth, name: req.name, versionId: version.versionId }))
      .state,
  ).toBe("ready");
  const second = await f.customer.publishVersion({
    ...req,
    idempotencyKey: "source-grant-revoked",
    name: "inspect",
  });
  const secondKey = { scope: f.scope, versionId: second.versionId };
  await f.executor.claimBuild(secondKey);
  await control.core
    .prepare(
      "INSERT INTO repository_grant_revocations(organization_id,revocation_id,grant_id,project_id,reason,revoked_at) SELECT organization_id,?1,grant_id,project_id,'permission_revoked',(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z') FROM repository_grants WHERE organization_id=?2 AND project_id=?3 AND source_connection_id=?4",
    )
    .bind(newUlid(), f.scope.organizationId, f.scope.projectId, sourceConnectionId)
    .run();
  await expect(f.executor.readBuildSource(secondKey)).rejects.toThrow("job_source_unavailable");
  await expect(retire.pendingVersions({ region: "eu" })).resolves.toContainEqual({
    ...secondKey,
    region: "eu",
  });
  expect(await retire.claimVersion(secondKey)).toMatchObject({ state: "retiring" });
});
it("fences charged output publication, excludes cancellation teardown, and preserves the final receipt on replay", async () => {
  const f = await project(),
    db = control.core;
  const fileId = newUlid();
  await db
    .prepare(
      "INSERT INTO container_job_files(file_id,organization_id,project_id,environment_id,data_environment_id,kind,state,size_bytes,media_type,region,etag,expires_at) VALUES(?,?,?,?,?,'input','ready',123,'image/png','eu','digest',?)",
    )
    .bind(fileId, f.scope.organizationId, f.scope.projectId, f.scope.environmentId, f.area, future)
    .run();
  const start = async (key: string) => {
    const q = await f.customer.quoteRun({ ...f.quote, inputRefs: [fileId] });
    const r = await f.customer.startRun({
      ...f.auth,
      quoteId: q.quoteId,
      idempotencyKey: key,
      maxCreditMicros: q.maxCreditMicros,
    });
    const attempt = { scope: f.scope, runId: r.runId, generation: r.generation };
    expect((await f.executor.claimAttempt(attempt)).inputPins[0]).toMatchObject({
      ref: fileId,
      bytes: 123,
      etag: "digest",
    });
    await f.executor.markRunning(attempt);
    await db
      .prepare(
        "UPDATE container_job_runs SET started_at=(strftime('%Y-%m-%dT%H:%M:%f','now','-13 seconds')||'000Z') WHERE run_id=?",
      )
      .bind(r.runId)
      .run();
    return attempt;
  };
  const one = await start("one");
  const outputRef = newUlid();
  const finish = {
    ...one,
    outcome: "succeeded",
    elapsedMs: 12000,
    stopObserved: true,
    outputRefs: [outputRef],
  };
  const stalePin = await start("invalid-output");
  const discarded = await f.executor.finishAttempt({ ...finish, ...stalePin });
  expect(discarded).toMatchObject({ state: "failed", chargedMicros: "0", outputRefs: [] });
  expect((await f.executor.finishAttempt({ ...finish, ...stalePin })).chargedMicros).toBe("0");
  await db
    .prepare(
      "INSERT INTO container_job_files(file_id,organization_id,project_id,environment_id,data_environment_id,kind,state,size_bytes,media_type,region,etag,run_id,generation,ordinal,expires_at) VALUES(?,?,?,?,?,'output','ready',20,'application/pdf','eu','digest',?,1,0,?)",
    )
    .bind(
      outputRef,
      f.scope.organizationId,
      f.scope.projectId,
      f.scope.environmentId,
      f.area,
      one.runId,
      future,
    )
    .run();
  // Inject a storage outage after the credit statements inside the same transaction.
  await db
    .prepare(
      "CREATE TRIGGER w56_finalizer_outage BEFORE UPDATE OF state ON container_job_runs WHEN NEW.state='succeeded' BEGIN SELECT RAISE(ABORT,'Network connection lost'); END",
    )
    .run();
  try {
    await expect(f.executor.finishAttempt(finish)).rejects.toThrow("Network connection lost");
    expect((await f.executor.getAttempt(one)).state).toBe("running");
    expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(153378);
  } finally {
    await db.prepare("DROP TRIGGER w56_finalizer_outage").run();
  }
  expect(await f.executor.finishAttempt(finish)).toMatchObject({
    state: "succeeded",
    chargedMicros: "30676",
    outputRefs: [outputRef],
  });
  expect(await f.customer.cancelRun({ ...f.auth, runId: one.runId })).toMatchObject({
    state: "succeeded",
    chargedMicros: "30676",
    outputRefs: [outputRef],
  });
  const two = await start("two");
  expect((await f.customer.cancelRun({ ...f.auth, runId: two.runId })).state).toBe("cancelling");
  expect(
    (
      await f.executor.finishAttempt({
        ...two,
        outcome: "succeeded",
        elapsedMs: 20_000,
        stopObserved: false,
        outputRefs: [outputRef],
      })
    ).state,
  ).toBe("cancelling");
  expect((await f.executor.getAttempt(two)).state).toBe("cancelling");
  expect((await f.customer.getRun({ ...f.auth, runId: two.runId })).outputRefs).toEqual([]);
  const stopped = await f.executor.finishAttempt({
    ...two,
    outcome: "cancelled",
    elapsedMs: 20_000,
    stopObserved: true,
    outputRefs: [],
  });
  expect(stopped.state).toBe("cancelled");
  expect(stopped.outputRefs).toEqual([]);
  expect(Number(stopped.chargedMicros)).toBeLessThan(46_000);
  expect(
    (
      await f.executor.finishAttempt({
        ...two,
        outcome: "infrastructure_failed",
        elapsedMs: null,
        stopObserved: true,
        outputRefs: [],
      })
    ).chargedMicros,
  ).toBe(stopped.chargedMicros);
  const revoked = await start("revoked-at-publication");
  const held = await f.customer.quoteRun({ ...f.quote, inputRefs: [fileId] });
  const heldRun = await f.customer.startRun({
    ...f.auth,
    quoteId: held.quoteId,
    idempotencyKey: "revoked-before-start",
    maxCreditMicros: held.maxCreditMicros,
  });
  const beforeLaunch = { scope: f.scope, runId: heldRun.runId, generation: heldRun.generation };
  const staged = newUlid();
  await db
    .prepare(
      "INSERT INTO container_job_files(file_id,organization_id,project_id,environment_id,data_environment_id,kind,state,size_bytes,media_type,region,etag,run_id,generation,ordinal,expires_at) VALUES(?,?,?,?,?,'output','ready',20,'application/pdf','eu','digest',?,1,0,?)",
    )
    .bind(
      staged,
      f.scope.organizationId,
      f.scope.projectId,
      f.scope.environmentId,
      f.area,
      revoked.runId,
      future,
    )
    .run();
  await db
    .prepare(
      "UPDATE local_authorization_grants SET revoked_at=? WHERE organization_id=? AND principal_id=?",
    )
    .bind(new Date().toISOString().replace("Z", "000Z"), f.scope.organizationId, f.auth.principalId)
    .run();
  const receipt = {
    ...revoked,
    outcome: "succeeded",
    elapsedMs: 12_000,
    stopObserved: true,
    outputRefs: [staged],
  };
  expect(await f.executor.finishAttempt(receipt)).toMatchObject({
    state: "failed",
    chargedMicros: "0",
    outputRefs: [],
  });
  expect(await f.executor.finishAttempt(receipt)).toMatchObject({
    state: "failed",
    chargedMicros: "0",
    outputRefs: [],
  });
  expect(await f.executor.claimAttempt(beforeLaunch)).toMatchObject({
    state: "cancelled",
    chargedMicros: "0",
  });
  expect((await accountOf(db, f.scope.organizationId)).reserved_micros).toBe(0);
});

it("protects a quoted or executing superseded version until the last reference drains and bounds future quotations", async () => {
  const f = await project(),
    db = control.core,
    retire = api().containerJobRetirement;
  const q = await f.customer.quoteRun(f.quote);
  const successor = newUlid();
  await db
    .prepare(
      `INSERT INTO container_job_versions(version_id,organization_id,project_id,environment_id,billing_epoch_id,name,source_revision,source_connection_id,context_path,dockerfile,entrypoint,region,max_runtime_seconds,state,image_digest,image_name,created_at,publisher)
 SELECT ?,organization_id,project_id,environment_id,billing_epoch_id,name,source_revision,source_connection_id,context_path,dockerfile,entrypoint,region,max_runtime_seconds,state,image_digest,image_name,'2026-01-02T00:00:00.000000Z',publisher FROM container_job_versions WHERE version_id=?`,
    )
    .bind(successor, f.versionId)
    .run();
  await expect(f.customer.quoteRun(f.quote)).rejects.toThrow("job_version_unavailable");
  expect(
    (await retire.pendingVersions({ region: "eu" })).some((r) => r.versionId === f.versionId),
  ).toBe(false);
  const run = await f.customer.startRun({
    ...f.auth,
    quoteId: q.quoteId,
    idempotencyKey: "old-quote",
    maxCreditMicros: q.maxCreditMicros,
  });
  expect(
    (await retire.pendingVersions({ region: "eu" })).some((r) => r.versionId === f.versionId),
  ).toBe(false);
  await f.customer.cancelRun({ ...f.auth, runId: run.runId });
  expect(
    (await retire.pendingVersions({ region: "eu" })).some((r) => r.versionId === f.versionId),
  ).toBe(true);
  const cmd = { scope: f.scope, versionId: f.versionId };
  const claim = await retire.claimVersion(cmd);
  expect(claim).toMatchObject({ state: "retiring", imageDigest });
  await expect(
    f.customer.getVersion({ ...f.auth, name: "convert", versionId: f.versionId }),
  ).rejects.toThrow("job_not_found");
  await expect(
    retire.recordIdentity({
      ...cmd,
      namespaceId: "b".repeat(32),
      applicationId: "8e4bd4a0-42aa-43ff-8464-3720f3d7d791",
      imageDigest,
    }),
  ).resolves.toBeUndefined();
  await expect(
    retire.recordIdentity({
      ...cmd,
      namespaceId: "c".repeat(32),
      applicationId: null,
      imageDigest,
    }),
  ).rejects.toThrow();
  await retire.completeVersion(cmd);
  expect(
    (await retire.pendingVersions({ region: "eu" })).some((r) => r.versionId === f.versionId),
  ).toBe(false);
  expect(
    (await f.customer.getVersion({ ...f.auth, name: "convert", versionId: successor })).state,
  ).toBe("ready");

  const owner = await project(false);
  await seedDeploymentPlan(owner.p, newUlid(), null, owner.scope.environmentId);
  const building = await owner.customer.publishVersion({
    ...owner.auth,
    idempotencyKey: "retire-build",
    name: "receipt",
    sourceRevision: "a".repeat(40),
    contextPath: ".",
    dockerfile: "Dockerfile",
    entrypoint: ["node", "convert.js"],
    maxRuntimeSeconds: 60,
    maxBuildCreditMicros: "10000000",
  });
  const buildKey = { scope: owner.scope, versionId: building.versionId };
  expect((await owner.executor.claimBuild(buildKey)).state).toBe("building");
  const released = () => accountOf(db, owner.scope.organizationId);
  expect((await released()).reserved_micros).toBeGreaterThan(0);
  await db
    .prepare(
      "UPDATE local_authorization_grants SET revoked_at=(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z') WHERE organization_id=? AND principal_id=?",
    )
    .bind(owner.scope.organizationId, owner.auth.principalId)
    .run();
  expect(await retire.pendingVersions({ region: "eu" })).toContainEqual({
    ...buildKey,
    region: "eu",
  });
  expect(await retire.claimVersion(buildKey)).toMatchObject({ state: "retiring" });
  await retire.settleFencedBuild(buildKey);
  await retire.settleFencedBuild(buildKey);
  expect((await released()).reserved_micros).toBe(0);
  expect(
    await db
      .prepare("SELECT state,build_charge_micros FROM container_job_versions WHERE version_id=?")
      .bind(building.versionId)
      .first(),
  ).toMatchObject({ state: "failed", build_charge_micros: 0 });
});
