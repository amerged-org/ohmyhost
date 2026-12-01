import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { recordProductDatabaseEventAudit } from "../../src/catalog/database/product-access.js";
import type { D1PreparedStatement } from "../../src/d1-types.js";
import {
  coreRouter,
  createTestControl,
  shardBinding,
  type TestControl,
} from "../support/control-d1.js";
import { beforeFirstWrite, NOW } from "../support/platform-fixtures.js";
import { seedProductRuntimeFixture } from "../support/product-runtime-fixture.js";

let control: TestControl;
beforeAll(async () => {
  control = await createTestControl();
}, 120_000);
afterAll(async () => {
  await control?.dispose();
});

it("records one principal audit event per database event change in the project's billing epoch", async () => {
  const f = await seedProductRuntimeFixture(control);
  const recorded = await recordProductDatabaseEventAudit(f.context, {
    organizationId: f.organizationId,
    projectId: f.projectId,
    environment: "dev",
    principalId: "user:fixture",
    eventType: "ProjectDatabaseEventChangedV1",
    payload: { operation: "webhook.delete", resource_id: "whk_abcdefghij0123456789" },
    occurredAt: NOW,
  });
  expect(recorded).toEqual({ recorded: true });
  const row = await control.core
    .prepare(
      "SELECT actor_type,actor_id,event_type,payload,occurred_at,billing_epoch_id FROM audit_events WHERE organization_id=?1 AND project_id=?2 AND event_type='ProjectDatabaseEventChangedV1'",
    )
    .bind(f.organizationId, f.projectId)
    .all();
  expect(row.results).toEqual([
    {
      actor_type: "principal",
      actor_id: "user:fixture",
      event_type: "ProjectDatabaseEventChangedV1",
      payload: JSON.stringify({
        operation: "webhook.delete",
        resource_id: "whk_abcdefghij0123456789",
      }),
      occurred_at: "2026-10-28T10:00:00.000000Z",
      billing_epoch_id: expect.any(String),
    },
  ]);
});

it("refuses an audit event for a project the Core does not know", async () => {
  const f = await seedProductRuntimeFixture(control);
  await expect(
    recordProductDatabaseEventAudit(f.context, {
      organizationId: f.organizationId,
      projectId: "01ARZ3NDEKTSV4RRFFQ69G5FZZ",
      environment: "dev",
      principalId: "user:fixture",
      eventType: "ProjectDatabaseEventChangedV1",
      payload: {},
      occurredAt: NOW,
    }),
  ).rejects.toThrow();
});

function exportLink(
  { organizationId, projectId }: { organizationId: string; projectId: string },
  index: number,
  occurredAt = NOW,
) {
  return {
    organizationId,
    projectId,
    environment: null,
    principalId: "user:fixture",
    eventType: "ProjectExportDownloadLinkIssuedV1" as const,
    payload: { operation_id: `01ARZ3NDEKTSV4RRFFQ69G5FA${index}` },
    occurredAt,
  };
}

it("records each export download link as an audit event and refuses the seventh one of an organization within a minute", async () => {
  const f = await seedProductRuntimeFixture(control);
  for (let index = 0; index < 6; index += 1)
    expect(await recordProductDatabaseEventAudit(f.context, exportLink(f, index))).toEqual({
      recorded: true,
    });
  expect(await recordProductDatabaseEventAudit(f.context, exportLink(f, 6))).toEqual({
    recorded: false,
  });
  expect(
    await recordProductDatabaseEventAudit(f.context, exportLink(f, 7, "2026-10-28T10:02:00.000Z")),
  ).toEqual({ recorded: true });
  expect(
    await control.core
      .prepare(
        "SELECT count(*) n FROM audit_events WHERE organization_id=?1 AND event_type='ProjectExportDownloadLinkIssuedV1'",
      )
      .bind(f.organizationId)
      .first(),
  ).toEqual({ n: 7 });
});

it("retries an export-link reservation when a concurrent write takes the last slot", async () => {
  const f = await seedProductRuntimeFixture(control);
  for (let index = 0; index < 5; index += 1) {
    await expect(recordProductDatabaseEventAudit(f.context, exportLink(f, index))).resolves.toEqual(
      {
        recorded: true,
      },
    );
  }
  const db = control.core;
  const batch = vi.fn((statements: D1PreparedStatement[]) => db.batch(statements));
  const racing = beforeFirstWrite({ prepare: (sql) => db.prepare(sql), batch }, async () => {
    await expect(recordProductDatabaseEventAudit(f.context, exportLink(f, 5))).resolves.toEqual({
      recorded: true,
    });
  });
  const context = { ...f.context, router: coreRouter(control, { [shardBinding(0)]: racing }) };

  await expect(recordProductDatabaseEventAudit(context, exportLink(f, 6))).resolves.toEqual({
    recorded: false,
  });
  expect(batch.mock.settledResults.filter(({ type }) => type === "rejected")).toEqual([
    {
      type: "rejected",
      value: expect.objectContaining({
        message: expect.stringContaining("guard_precondition_changed"),
      }),
    },
  ]);
  await expect(
    db
      .prepare("SELECT count(*) AS n FROM audit_events WHERE organization_id=?1 AND event_type=?2")
      .bind(f.organizationId, "ProjectExportDownloadLinkIssuedV1")
      .first(),
  ).resolves.toEqual({ n: 6 });
});
