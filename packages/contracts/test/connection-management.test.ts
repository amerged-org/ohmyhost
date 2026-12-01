import { expect, it } from "vitest";
import {
  parseConnectionResponse,
  parseMakeCredentialSelections,
} from "../src/connection-management.js";

it("accepts only bounded safe connection metadata and an origin-bound handoff", () => {
  const origin = "https://dev.app.ohmyho.st",
    timestamp = "2030-01-01T00:00:00Z";
  const handoff = {
    request_id: "a".repeat(64),
    url: `${origin}/connections/authorize?request=${"b".repeat(43)}`,
    expires_at: timestamp,
  };
  expect(parseConnectionResponse("connection-begin", handoff, origin)).toEqual(handoff);
  expect(() =>
    parseConnectionResponse("connection-begin", handoff, "https://app.ohmyho.st"),
  ).toThrow();
  expect(
    parseConnectionResponse("connection-status", { state: "pending", expires_at: timestamp }),
  ).toEqual({ state: "pending", expires_at: timestamp });
  expect(parseConnectionResponse("connection-disconnect", { state: "revocation_pending" })).toEqual(
    { state: "revocation_pending" },
  );
  const grants = {
    connections: [
      {
        id: "01K00000000000000000000001",
        provider: "make",
        state: "active",
        created_at: timestamp,
      },
    ],
  };
  expect(parseConnectionResponse("connection-list", grants)).toEqual(grants);
  const result = {
    organizations: [{ id: 1, name: "Org" }],
    teams: [],
    connections: [{ id: 2, name: "CRM" }],
  };
  expect(parseConnectionResponse("connection-discover", result)).toEqual(result);
  expect(() =>
    parseConnectionResponse("connection-discover", {
      ...result,
      connections: [{ id: 2, name: "CRM", token: "private" }],
    }),
  ).toThrow();
  const selections = [
    { app_name: "google-sheets", app_version: 2, endpoint_names: ["updateValues"] },
    { app_name: "slack", app_version: 4, module_ids: ["createMessage"] },
  ];
  expect(parseMakeCredentialSelections(selections)).toEqual(selections);
  for (const selection of [
    { ...selections[0], app_name: "app#custom" },
    { ...selections[0], endpoint_names: ["arbitrary-call"] },
    { ...selections[1], module_ids: ["*"] },
    { ...selections[1], module_ids: ["createMessage", "createMessage"] },
  ])
    expect(() => parseMakeCredentialSelections([selection])).toThrow();
  const request = {
    state: "created",
    request_id: "c".repeat(64),
    provider_status: "pending",
    expires_at: null,
  };
  const created = {
    ...request,
    authorization_url:
      "https://we.make.com/1219/credentials-requests/inbox?requestId=3c15de53-1e8d-41d4-8cb4-a92ca80537ed",
  };
  expect(parseConnectionResponse("connection-credential-request-create", created)).toEqual(created);
  expect(parseConnectionResponse("connection-credential-request-status", request)).toEqual(request);
  expect(() => parseConnectionResponse("connection-credential-request-status", created)).toThrow();
  expect(() =>
    parseConnectionResponse("connection-credential-request-create", {
      ...created,
      authorization_url:
        "https://we.make.com.attacker.invalid/1219/credentials-requests/inbox?requestId=3c15de53-1e8d-41d4-8cb4-a92ca80537ed",
    }),
  ).toThrow();
});
