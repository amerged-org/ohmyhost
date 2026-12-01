import { afterAll, beforeAll, expect, it } from "vitest";
import { createControlStore } from "../src/store.js";
import { createTestControl, type TestControl } from "./support/control-d1.js";
import { bytes, seedProject, STORED_NOW } from "./support/platform-fixtures.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
});
afterAll(async () => control.dispose());

const ULID = (suffix: string) => `01ARZ3NDEKTSV4RRFFQ69G5${suffix}`;

it("spends a secret form once for its names and ends it with the caller's authority", async () => {
  const p = await seedProject(control);
  const store = createControlStore(control.bindings);
  const session = (sessionId: string) => ({
    kind: "session" as const,
    sessionId,
    userId: "user_consent",
    workosOrganizationId: null,
    tokenExpiresAt: 4_000_000_000,
  });
  const request = (n: number, overrides: Record<string, unknown> = {}) => ({
    requestHash: String(n).padStart(2, "0").repeat(32),
    organizationId: p.organizationId,
    projectId: p.projectId,
    environmentId: p.devEnvironmentId,
    principalId: "user:user_consent",
    credentialId: `session_${n}`,
    origin: session(`session_${n}`),
    names: ["API_KEY", "OTHER_KEY"],
    ...overrides,
  });
  const write = (hash: string, id: string, name: string, key: string) =>
    store.secrets.mutateApiEnvironmentSecret({
      organizationId: p.organizationId,
      projectId: p.projectId,
      environmentId: p.devEnvironmentId,
      action: "set",
      name,
      ciphertext: bytes(24, 1),
      nonce: bytes(12, 2),
      valueSha256: bytes(32, 3),
      keyVersion: 1,
      writtenAt: STORED_NOW,
      requestedAt: STORED_NOW,
      idempotencyKey: key,
      requestSha256: bytes(32, 4),
      principalId: "user:user_consent",
      secretRequest: { requestHash: hash, id },
    });
  const forms = store.secretInputRequests;

  // Another user, another project's environment and a credential that is not the origin cannot create a request.
  expect(
    await forms.createSecretInputRequest(request(1, { principalId: "user:user_other" })),
  ).toBeNull();
  expect(
    await forms.createSecretInputRequest(request(1, { origin: session("session_other") })),
  ).toBeNull();
  const created = await forms.createSecretInputRequest(request(1));
  expect(created).toMatchObject({ environmentName: "dev" });
  const lifetimeMs = Date.parse(created?.expiresAt ?? "") - Date.now();
  expect(lifetimeMs).toBeGreaterThan(23 * 3_600_000);
  expect(lifetimeMs).toBeLessThanOrEqual(24 * 3_600_000 + 60_000);

  // The state is read by its creator for exactly its target, and shows nothing before the form is spent.
  const target = {
    requestHash: request(1).requestHash,
    organizationId: p.organizationId,
    projectId: p.projectId,
    environmentId: p.devEnvironmentId,
  };
  expect(
    await forms.readSecretInputRequestStatus({ ...target, principalId: "user:user_other" }),
  ).toBeNull();
  expect(
    await forms.readSecretInputRequestStatus({
      ...target,
      environmentId: p.prodEnvironmentId,
      principalId: "user:user_consent",
    }),
  ).toBeNull();
  expect(
    await forms.readSecretInputRequestStatus({ ...target, principalId: "user:user_consent" }),
  ).toMatchObject({ names: ["API_KEY", "OTHER_KEY"], consumedAt: null, results: null });

  // One submission spends the link; a second is refused, and only its names can be written, once.
  const submission = ULID("FAA");
  expect(
    await forms.consumeSecretInputRequest({
      requestHash: target.requestHash,
      submissionId: submission,
    }),
  ).toMatchObject({ submissionId: submission });
  expect(
    await forms.consumeSecretInputRequest({
      requestHash: target.requestHash,
      submissionId: ULID("FAB"),
    }),
  ).toBeNull();
  expect((await write(target.requestHash, submission, "API_KEY", "one"))?.response.status).toBe(
    "stored",
  );
  await expect(write(target.requestHash, submission, "NOT_LISTED", "two")).rejects.toBeDefined();
  await expect(write(target.requestHash, ULID("FAC"), "OTHER_KEY", "three")).rejects.toBeDefined();
  expect(
    await forms.completeSecretInputRequest({
      requestHash: target.requestHash,
      submissionId: submission,
      results: ["saved", "failed"],
    }),
  ).toBe(true);
  expect(
    await forms.completeSecretInputRequest({
      requestHash: target.requestHash,
      submissionId: submission,
      results: ["saved", "saved"],
    }),
  ).toBe(false);
  await expect(write(target.requestHash, submission, "OTHER_KEY", "four")).rejects.toBeDefined();

  // A revoked session, and a user who lost the permission, cannot spend a pending form.
  expect(await forms.createSecretInputRequest(request(2))).not.toBeNull();
  await control.core
    .prepare(
      "INSERT INTO revocations(kind,resource_id,workos_user_id,source_event_id,effective_at) VALUES('session','session_2','user_consent','evt-secret-form',?1)",
    )
    .bind(STORED_NOW)
    .run();
  expect(
    await forms.consumeSecretInputRequest({
      requestHash: request(2).requestHash,
      submissionId: ULID("FAD"),
    }),
  ).toBeNull();
  expect(await forms.createSecretInputRequest(request(3))).not.toBeNull();
  await control.core
    .prepare(
      "UPDATE organization_memberships SET role='member' WHERE organization_id=?1 AND workos_user_id='user_consent'",
    )
    .bind(p.organizationId)
    .run();
  expect(
    await forms.consumeSecretInputRequest({
      requestHash: request(3).requestHash,
      submissionId: ULID("FAE"),
    }),
  ).toBeNull();
});
