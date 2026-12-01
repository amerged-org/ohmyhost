import { parseProjectProvisioningMessageV1 } from "@ohmyhost/orchestrator";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => {
  class Entrypoint {
    protected readonly env: unknown;
    constructor(_context: unknown, env: unknown) {
      this.env = env;
    }
  }
  return { WorkerEntrypoint: Entrypoint, WorkflowEntrypoint: Entrypoint };
});

import { createControlStore } from "../../control-store/src/store.js";
import { newUlid } from "../../control-store/src/catalog/common.js";
import {
  ProjectDispatchRuntime,
  ProjectWorkflowRuntime,
} from "../../control-store/src/worker-main.js";
import {
  createTestControl,
  type TestControl,
} from "../../control-store/test/support/control-d1.js";
import { projectInput, seedOrganization } from "../../control-store/test/support/seed.js";
import type { CorePublisherBindings } from "../src/core-bindings.js";
import { createCoreQueueConsumer, createCoreScheduledPublisher } from "../src/core-composition.js";
import { runWorkflowEntrypoint } from "../src/worker-runtime.js";
import type { ProjectDispatchRuntimeBinding } from "../src/core-persistence.js";
import { inProcessWorkflow, recordingWorkflow } from "./support/chain-workflows.js";
import { recordingStep } from "./support/deployment-chain-providers.js";

let c: TestControl;
beforeEach(async () => {
  c = await createTestControl();
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await c.dispose();
});

/**
 * The Core's dispatch capability as the publisher and consumer call it. Its delegated type widens failProductDispatch
 * with the provisioning-only reconciliation shape; product failures always return the delivery failure outcome.
 */
function projectDispatch(control: TestControl) {
  return new ProjectDispatchRuntime(
    {} as never,
    control.bindings,
  ) as unknown as ProjectDispatchRuntimeBinding;
}

const first = async <T>(sql: string, ...values: unknown[]) =>
  (await c.core
    .prepare(sql)
    .bind(...values)
    .first<T>()) as T;

it("provisions a project through direct Workflow dispatch on the real D1 Core", async () => {
  // The project's creation is accepted with its provisioning outbox event, as the control API accepts it.
  const store = createControlStore(c.bindings),
    org = await seedOrganization(store, 2, 0),
    p = projectInput(org, "chain-project-creation");
  p.outbox.eventType = "ProjectProvisioningRequested";
  p.outbox.payload = { projectId: p.projectId, operationId: p.operation.operationId };
  await store.projects.createInitialProject({
    ...p,
    includeDevelopmentEnvironment: false,
    productionDataEnvironmentId: p.productionEnvironmentId,
  });

  const dispatch = projectDispatch(c);
  const provisioning = recordingWorkflow();
  const deployment = recordingWorkflow();
  const publisher = createCoreScheduledPublisher(
    {
      RUNTIME_CONFIGURATION_STATE: "configured",
      PROJECT_DISPATCH_RUNTIME: dispatch,
      PROJECT_PROVISIONING_WORKFLOW:
        provisioning.binding as CorePublisherBindings["PROJECT_PROVISIONING_WORKFLOW"],
      DEPLOYMENT_WORKFLOW: deployment.binding as CorePublisherBindings["DEPLOYMENT_WORKFLOW"],
      MANAGED_SOURCE_PROCESSOR: { initialize: vi.fn(), process: vi.fn() },
    },
    1,
  );
  const published = await publisher.publishOne();
  expect(published.provisioning).toMatchObject({ status: "published" });
  expect(provisioning.created).toHaveLength(1);
  expect(deployment.created).toEqual([]);
  const [initial] = provisioning.created;
  if (initial === undefined) throw new Error("Expected the initial provisioning Workflow");
  expect(initial.id).toBe(`project-provisioning-v1-${p.outbox.eventId}-${p.operation.operationId}`);

  const core = new ProjectWorkflowRuntime({} as never, c.bindings);
  const runProvisioning = (event: { readonly instanceId: string; readonly payload: unknown }) =>
    runWorkflowEntrypoint(
      { instanceId: event.instanceId, payload: parseProjectProvisioningMessageV1(event.payload) },
      recordingStep().step as never,
      {
        RUNTIME_CONFIGURATION_STATE: "configured",
        PROJECT_WORKFLOW_RUNTIME: core,
      },
    );
  await expect(
    runProvisioning({ instanceId: initial.id, payload: initial.params }),
  ).resolves.toEqual({ status: "completed", persistence: "applied" });

  // A message already accepted by the old Queue consumer remains safe to replay.
  const consumer = createCoreQueueConsumer({
    RUNTIME_CONFIGURATION_STATE: "configured",
    PROJECT_WORKFLOW_RUNTIME: core,
    PROJECT_DISPATCH_RUNTIME: dispatch,
    PROJECT_PROVISIONING_WORKFLOW: inProcessWorkflow(runProvisioning),
    DEPLOYMENT_WORKFLOW: deployment.binding,
  } as never);

  expect(
    await first<{ state: string }>(
      "SELECT state FROM operations WHERE operation_id=?1",
      p.operation.operationId,
    ),
  ).toEqual({ state: "succeeded" });
  expect(
    await first<{ status: string }>(
      "SELECT status FROM delivery_attempts WHERE event_id=?1",
      p.outbox.eventId,
    ),
  ).toEqual({ status: "acknowledged" });
  expect(await consumer.consume(JSON.stringify(initial.params))).toMatchObject({
    status: "completed",
    completion: "duplicate",
  });
  // Adding Dev later uses the same publisher and Workflow path; Dev is Paid only (D655).
  await c.core
    .prepare(
      "INSERT INTO credit_account(organization_id,monthly_micros,monthly_ends_at,paid_until,paid_source,updated_at) VALUES(?1,0,'2999-01-01T00:00:00.000000Z','2999-01-01T00:00:00.000000Z','manual','2026-11-30T00:00:00.000000Z') ON CONFLICT(organization_id) DO UPDATE SET paid_until='2999-01-01T00:00:00.000000Z',paid_source='manual'",
    )
    .bind(org)
    .run();
  const addOperation = newUlid();
  const addEvent = newUlid();
  const added = await store.projects.addDevelopmentEnvironment({
    organizationId: org,
    projectId: p.projectId,
    environmentId: newUlid(),
    operationId: addOperation,
    operationEventId: newUlid(),
    auditEventId: newUlid(),
    outboxEventId: addEvent,
    principalId: "service:fixture",
    requestId: "add-dev-chain",
    idempotencyKey: "add-dev-chain",
    canonicalRequestDigest: "b".repeat(64),
    occurredAt: "2026-10-28T10:02:00.000Z",
  });
  expect(added.body.id).toBe(addOperation);
  expect(await publisher.publishOne()).toMatchObject({ provisioning: { status: "published" } });
  expect(provisioning.created).toHaveLength(2);
  const [, addition] = provisioning.created;
  if (addition === undefined) throw new Error("Expected the add-Dev provisioning Workflow");
  expect(addition.id).toBe(`project-provisioning-v1-${addEvent}-${addOperation}`);
  await expect(
    runProvisioning({ instanceId: addition.id, payload: addition.params }),
  ).resolves.toEqual({ status: "completed", persistence: "applied" });
  expect(
    await first<{ state: string }>(
      "SELECT state FROM operations WHERE operation_id=?1",
      addOperation,
    ),
  ).toEqual({ state: "succeeded" });
  expect(await consumer.consume(JSON.stringify(addition.params))).toMatchObject({
    status: "completed",
    completion: "duplicate",
  });
  expect(
    await first<{ n: number }>(
      "SELECT count(*) AS n FROM environments WHERE project_id=?1",
      p.projectId,
    ),
  ).toEqual({ n: 2 });
  expect((await c.core.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
}, 60_000);
