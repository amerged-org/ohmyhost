import { expect, it, vi } from "vitest";
import { handlePublicEntry } from "../src/public-entry.js";

it("checks the feature-interest GET origin before reading votes", async () => {
  const votes = vi.fn(async () => ({ votes: [] }));
  const port = {
    votes,
    contact: async () => false,
    vote: async () => false,
    stats: async () => ({ deploys_7d: 0, observed_at: "2026-11-24T00:00:00.000Z" }),
  };
  const get = (origin?: string) =>
    handlePublicEntry(
      new Request("https://app.ohmyho.st/v1/site/feature-interests", {
        headers: {
          "x-ohmyho-voter": "11111111-1111-4111-8111-111111111111",
          ...(origin === undefined ? {} : { origin }),
        },
      }),
      port,
    );
  const refused = await get("https://other.example");
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "forbidden" });
  expect(votes).not.toHaveBeenCalled();
  expect((await get("https://ohmyho.st")).status).toBe(200);
  expect((await get()).status).toBe(200);
  expect(votes).toHaveBeenCalledTimes(2);
});
