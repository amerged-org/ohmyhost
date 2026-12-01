import { afterAll, beforeAll, expect, it } from "vitest";

import { newUlid } from "../../src/catalog/common.js";
import { createTestControl, type TestControl } from "../support/control-d1.js";
import { acceptance, productRig } from "../support/product-api-fixture.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl(2);
});
afterAll(async () => control.dispose());

it("names a managed source binding only to a caller whose scope and grant still hold", async () => {
  const rig = await productRig(control),
    sourceConnectionId = newUlid(),
    at = "2026-10-28T10:00:00.000000Z";
  await control.core.batch([
    control.core
      .prepare(
        "INSERT INTO source_connections(organization_id,source_connection_id,project_id,billing_epoch_id,provider,external_repository_id,created_at) VALUES(?1,?2,?3,?4,'managed','omh/fixture',?5)",
      )
      .bind(rig.organizationId, sourceConnectionId, rig.projectId, rig.billingEpochId, at),
    control.core
      .prepare(
        "INSERT INTO project_source_bindings(organization_id,project_id,source_connection_id,provider,generation,commit_sha,updated_at) VALUES(?1,?2,?3,'managed',1,?4,?5)",
      )
      .bind(rig.organizationId, rig.projectId, sourceConnectionId, "a".repeat(40), at),
  ]);
  const link = (overrides: Record<string, unknown> = {}) =>
    acceptance(rig, rig.devEnvironmentId, {
      eventType: "SourceLinkRequestedV1",
      routeTemplate: "/v1/projects/{project_id}/source",
      installationId: "7",
      repositoryOwner: "o",
      repositoryName: "r",
      ...overrides,
    });
  const accept = (request: ReturnType<typeof link>) =>
    rig.store.productApi.acceptApiProductOperation(request);
  // A caller in scope is told the project cannot switch.
  await expect(accept(link())).rejects.toThrow("source_switch_unsupported");
  // A stale epoch and a grant that is revoked or unknown learn nothing about the binding.
  await expect(accept(link({ billingEpochId: newUlid() }))).rejects.toThrow(
    "deployment_persistence_conflict",
  );
  await expect(
    accept(
      link({
        delegation: {
          grantId: crypto.randomUUID(),
          clientId: "link-client",
          consentHash: "ab".repeat(32),
          action: "sources:link",
        },
      }),
    ),
  ).rejects.toThrow("operation_authorization_changed");
});
