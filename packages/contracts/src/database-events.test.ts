import { expect, it } from "vitest";
import { assertDatabaseWebhook, parseDatabaseWebhookCreateRequest } from "./database-events.js";

it("admits only public HTTPS hostname destinations for database webhooks", () => {
  const parse = (url: string) =>
    parseDatabaseWebhookCreateRequest({ url, event_types: ["data.orders"] });
  for (const host of [
    "localhost",
    "printer",
    "receiver.local",
    "receiver.internal.",
    "receiver.localhost",
    "127.0.0.1",
    "127.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "8.8.8.8",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[fe80::1]",
    "[fc00::1]",
    "internal.workers.dev",
    "gateway.ohmyho.st",
    "hooks.example.com:8443",
    "user:secret@hooks.example.com",
  ]) {
    expect(() => parse(`https://${host}/events`), host).toThrow(TypeError);
  }
  const url = "https://hooks.example.com:443/events";
  expect(parse(url).url).toBe(url);
  expect(() =>
    assertDatabaseWebhook({
      id: "whk_abcdefghijklmnopqrst",
      environment: "dev",
      url: "https://receiver.internal/events",
      event_types: ["data.orders"],
      header_names: [],
      created_at: "2026-10-30T10:00:00.000Z",
    }),
  ).not.toThrow();
});
