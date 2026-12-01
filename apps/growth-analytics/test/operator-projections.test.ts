import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import type { GrowthD1, GrowthD1Statement } from "../src/event-store.js";
import { observeDeliveredExperiment } from "../src/experiments.js";
import { createOperatorData } from "../src/operator-data.js";
import { expireGrowthData } from "../src/retention.js";

function setup(...migrations: string[]) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  const db: GrowthD1 = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let args: SQLInputValue[] = [];
      const bound: GrowthD1Statement = {
        bind(...values) {
          args = values as SQLInputValue[];
          return bound;
        },
        async all<T>() {
          return { results: statement.all(...args) as T[] };
        },
        async first<T>() {
          return (statement.get(...args) ?? null) as T | null;
        },
        async run() {
          return { meta: { changes: Number(statement.run(...args).changes) } };
        },
      };
      return bound;
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
  return { db, sqlite };
}

it("bounds active experiment observation and expires experiments beyond the reporting window", async () => {
  const { sqlite, db } = setup("0001_growth");
  try {
    const input = {
      hypothesis: "Improve setup",
      evidence_basis: "hypothesis",
      evidence_reference: null,
      segment: "all",
      primary_metric: "workspace_ready_7d",
      guardrails: ["errors"],
      horizon_start: "2026-01-01T00:00:00.000Z",
      horizon_end: "2026-12-01T00:00:00.000Z",
      baseline_version: "old",
      variant_version: "current",
      surface: "authorized_product_response",
      exposure_mode: "before_after",
    };
    const at = "2026-11-15T00:00:00.000Z";
    await db
      .prepare(
        `WITH RECURSIVE ids(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<101
    ) INSERT INTO growth_experiments(experiment_id,body,created_at)
      SELECT printf('active_%03d',n),?,? FROM ids`,
      )
      .bind(JSON.stringify(input), "2026-01-01T00:00:00.000Z")
      .run();
    for (const [id, horizon_end] of [
      ["old", "2026-03-01T00:00:00.000Z"],
      ["recent", at],
    ] as const) {
      await db
        .prepare("INSERT INTO growth_experiments(experiment_id,body,created_at) VALUES(?,?,?)")
        .bind(id, JSON.stringify({ ...input, horizon_end }), "2026-02-01T00:00:00.000Z")
        .run();
    }
    await db
      .prepare("INSERT INTO growth_exposures VALUES(?,?,?,?,?)")
      .bind("old", "user_old", "baseline", "old", "2026-02-01T00:00:00.000Z")
      .run();
    await observeDeliveredExperiment(db, {
      schema_version: 1,
      event_id: "delivery",
      event_name: "product_call_succeeded",
      outcome: "succeeded",
      occurred_at: at,
      received_at: at,
      platform_environment: "development",
      producer: "control_api",
      evidence_kind: "event",
      flow_id: null,
      account_id: "user_delivery",
      organization_id: null,
      project_id: null,
      operation_id: null,
      deployment_id: null,
      transport: "rest",
      client_class: "unknown",
      client_class_trust: "unknown",
      error_class: null,
      campaign_key: null,
      request_country: null,
      platform_version: "current",
    });
    const observed = await db
      .prepare(
        "SELECT experiment_id FROM growth_exposures WHERE subject_id='user_delivery' ORDER BY experiment_id",
      )
      .all<{ experiment_id: string }>();
    expect.soft(observed.results).toHaveLength(100);
    expect
      .soft(observed.results.every((row) => row.experiment_id.startsWith("active_")))
      .toBe(true);
    await expireGrowthData(db, new Date(at));
    expect(
      await db
        .prepare(
          "SELECT experiment_id FROM growth_experiments WHERE experiment_id IN ('old','recent')",
        )
        .all(),
    ).toMatchObject({ results: [{ experiment_id: "recent" }] });
    expect(
      await db
        .prepare("SELECT experiment_id FROM growth_exposures WHERE experiment_id='old'")
        .first(),
    ).toBeNull();
  } finally {
    sqlite.close();
  }
});

it("excludes the projection sentinel before filtering and counting cohorts", async () => {
  const { db, sqlite } = setup(
    "0001_growth",
    "0002_deployment_health",
    "0003_source_status",
    "0005_account_rollups",
  );
  try {
    const segmentData = createOperatorData(db, () => new Date("2026-11-15T00:05:00Z"));
    sqlite.exec(`
      INSERT INTO growth_source_status(source,generation,last_attempt_at,last_success_at,quality_flags)
      VALUES ('identity','g','2026-11-15T00:00:00Z','2026-11-15T00:00:00Z','[]'),
             ('memberships','g','2026-11-15T00:00:00Z','2026-11-15T00:00:00Z','[]');
      INSERT INTO growth_account_projection(account_id,created_at,observed_at,source_kind)
      VALUES ('user_one','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','identity');
      INSERT INTO growth_segment_tags(entity_type,entity_id,segment,updated_at)
      VALUES ('account','user_one','test','2026-11-15T00:00:00Z');
    `);
    await db
      .prepare(
        `WITH RECURSIVE ids(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10000
    ) INSERT INTO growth_account_projection(account_id,created_at,observed_at,source_kind)
      SELECT 'bounded_' || n,'2026-11-02T00:00:00.000Z','2026-11-02T00:00:00.000Z','identity' FROM ids`,
      )
      .run();
    const bounded = await segmentData.readDashboard({ limit: 50, cursor: null });
    expect(bounded.cohorts[0]?.denominator).toBe(10_000);
    expect(bounded.limitations).toContain(
      "Account projection read limit reached; cohort counts are partial.",
    );
    expect(
      (await segmentData.readDashboard({ limit: 50, cursor: null, segment: "test" })).cohorts[0]
        ?.denominator,
    ).toBe(0);
  } finally {
    sqlite.close();
  }
});
