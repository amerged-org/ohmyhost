import { expect, it, vi } from "vitest";
import { PgcfProjectProvider } from "../src/pgcf-provider.js";

it("refuses prohibited webhook destinations before making a provider request", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 500 }));
  const provider = new PgcfProjectProvider({
    baseUrl: "https://control.example.com",
    projectId: "prj_abcdefghijklmnopqrst",
    apiKey: "test-provider-key",
    fetch,
  });
  const create = (url: string) =>
    provider.createWebhook(
      { url, eventTypes: ["data.orders"], databaseIds: ["abcdefghijklmnopqrst"] },
      { key: "request-id" },
    );
  for (const host of [
    "localhost",
    "127.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "[::1]",
    "[fe80::1]",
    "[fc00::1]",
    "receiver.local",
    "receiver.internal.",
    "receiver.localhost",
    "internal.workers.dev",
    "gateway.ohmyho.st",
    "hooks.example.com:8443",
    "user:secret@hooks.example.com",
  ]) {
    await expect(create(`https://${host}/events`), host).rejects.toMatchObject({ code: "input" });
  }
  expect(fetch).not.toHaveBeenCalled();
  await expect(create("https://hooks.example.com:443/events")).rejects.toBeDefined();
  expect(fetch).toHaveBeenCalledOnce();
});
