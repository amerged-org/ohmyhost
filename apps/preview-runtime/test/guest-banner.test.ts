import { expect, it } from "vitest";
import {
  GUEST_POOL_ORGANIZATION_ID,
  previewCapabilitiesForOrganization,
} from "@ohmyhost/contracts/previews";
import {
  guestBannerFor,
  guestBannerScript,
  invalidLinkPage,
  statusPage,
} from "../src/status-page.js";

it("builds guest banner metadata, Shadow-DOM script, status pages, and invalid link pages", async () => {
  expect(guestBannerFor(null, "preview.omh.st")).toBeNull();
  const prodBanner = guestBannerFor(
    { expiresAt: "2026-11-26T10:00:00.000Z", claimToken: "abc123" },
    "preview.omh.st",
  );
  expect(prodBanner).toEqual({
    expiresAt: "2026-11-26T10:00:00.000Z",
    claimUrl: "https://app.ohmyho.st/claim/abc123",
  });
  expect(
    guestBannerFor(
      { expiresAt: "2026-11-26T10:00:00.000Z", claimToken: "dev123" },
      "preview.dev.omh.st",
    )?.claimUrl,
  ).toBe("https://dev.app.ohmyho.st/claim/dev123");

  if (!prodBanner) throw new Error("expected prodBanner");
  const script = guestBannerScript(prodBanner);
  expect(script).toContain("attachShadow");
  expect(script).toContain("createElement");
  expect(script).not.toContain("innerHTML");
  expect(script).toContain("https://app.ohmyho.st/claim/abc123");
  expect(script).toContain("Save project");

  const unsafeScript = guestBannerScript({
    expiresAt: "2026-11-26T10:00:00.000Z",
    claimUrl: "https://app.ohmyho.st/claim/</script><img src=x>&'\"",
  });
  expect(unsafeScript).not.toContain("</script><img");
  expect(unsafeScript).toContain("\\u003c/script\\u003e");

  const guestResponse = statusPage("starting", {
    expiresAt: "2026-11-26T10:00:00.000Z",
    claimUrl: 'https://app.ohmyho.st/claim/abc123?a=1&b="x"',
  });
  const guestHtml = await guestResponse.text();
  expect(guestHtml).toContain("Temporary preview");
  expect(guestHtml).toContain("https://app.ohmyho.st/claim/abc123?a=1&amp;b=&quot;x&quot;");
  expect(guestHtml).toContain("Save project to ohmyho.st");

  const ownedResponse = statusPage("starting");
  const ownedHtml = await ownedResponse.text();
  expect(ownedHtml).not.toContain("Save project to ohmyho.st");
  expect((await invalidLinkPage().text()).includes("expired")).toBe(true);

  expect(
    previewCapabilitiesForOrganization({
      organizationId: GUEST_POOL_ORGANIZATION_ID,
      paid: true,
    }),
  ).toEqual({
    tier: "guest",
    preview: true,
    devPreview: false,
    managedSource: true,
    runtimeEgress: false,
    database: true,
    nativeAuth: false,
    ai: false,
    mail: false,
    storage: false,
  });
  expect(
    previewCapabilitiesForOrganization({
      organizationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      paid: false,
    }),
  ).toMatchObject({ tier: "free", devPreview: false, runtimeEgress: true });
  expect(
    previewCapabilitiesForOrganization({
      organizationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      paid: true,
    }),
  ).toMatchObject({ tier: "paid", devPreview: true, runtimeEgress: true });
});
