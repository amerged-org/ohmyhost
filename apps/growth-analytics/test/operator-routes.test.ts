import { expect, it, vi } from "vitest";
import { handleGrowthOperatorRequest } from "../src/operator-routes.js";

const base = {
  environment: "development" as const,
  authorize: async () => ({
    subject: "operator",
    permissions: ["growth.read_aggregate", "growth.read_identity", "growth.manage_segments"],
  }),
  readDashboard: async () => ({ cohorts: [], sources: [] }),
};

it("routes each page cursor to the corresponding projection", async () => {
  const deps = {
    ...base,
    readDashboard: vi.fn(base.readDashboard),
    readAccounts: vi.fn(async () => ({ accounts: [], nextCursor: null })),
    readTimeline: vi.fn(async () => ({
      items: [],
      nextCursor: null,
      nextMissingStage: null,
      lastActivity: null,
      elapsed: null,
    })),
  };
  for (const page of [
    "/growth?accounts=1&cursor=50",
    "/growth/timeline?subject=a&scope=account&cursor=100",
    "/growth/cohorts?cursor=150",
  ]) {
    const response = await handleGrowthOperatorRequest(
      new Request(`https://ops.example${page}`),
      deps,
    );
    expect(response.status).toBe(200);
  }
  expect(deps.readAccounts).toHaveBeenCalledWith({ limit: 50, cursor: "50" });
  expect(deps.readTimeline).toHaveBeenCalledWith({
    limit: 50,
    cursor: "100",
    subject: "a",
    scope: "account",
  });
  expect(deps.readDashboard.mock.calls).toEqual([
    [{ limit: 50, cursor: null, segment: "all" }],
    [{ limit: 50, cursor: null, segment: "all" }],
    [{ limit: 50, cursor: "150", segment: "all" }],
  ]);
});

it("compares all CSRF token bytes for matching and mismatching valid-length tokens", async () => {
  const token = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const different = `b${token.slice(1)}`;
  const deps = { ...base, setSegment: vi.fn(async () => undefined) };
  const form = (csrf: string) =>
    new Request("https://ops.example/growth", {
      method: "POST",
      headers: {
        origin: "https://ops.example",
        "sec-fetch-site": "same-origin",
        cookie: `__Host-growth-csrf=${token}`,
      },
      body: new URLSearchParams({
        csrf,
        action: "segment",
        entity_type: "account",
        entity_id: "account",
        segment: "test",
      }),
    });
  for (const [csrf, expected] of [
    [different, 403],
    [token, 303],
  ] as const) {
    const request = form(csrf);
    const indices: number[] = [];
    const charCodeAt = String.prototype.charCodeAt;
    const spy = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (
      this: string,
      index,
    ) {
      if (this === csrf) indices.push(index);
      return charCodeAt.call(this, index);
    });
    try {
      expect((await handleGrowthOperatorRequest(request, deps)).status).toBe(expected);
    } finally {
      spy.mockRestore();
    }
    expect([...new Set(indices)]).toEqual(Array.from({ length: token.length }, (_, i) => i));
  }
  expect(deps.setSegment).toHaveBeenCalledTimes(1);
});
