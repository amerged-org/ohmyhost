import { describe, expect, it } from "vitest";
import { AUTHORIZATION_ACTIONS } from "@ohmyhost/platform";
import { restrictionAllows } from "../src/catalog/identity/operation-delegations.js";

const organizationId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const projectId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const mailDomainId = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
describe("durable authorization restrictions", () => {
  it("applies project and mail domain bounds to their corresponding resources", () => {
    const cap = { projectIds: [projectId], mailDomainIds: [mailDomainId] };
    expect(restrictionAllows(cap, { organizationId, projectId, action: "projects:write" })).toBe(
      true,
    );
    expect(
      restrictionAllows(
        { mailDomainIds: [mailDomainId] },
        {
          organizationId,
          mailDomainId,
          action: "mail-domains:use",
        },
      ),
    ).toBe(true);
    expect(restrictionAllows(cap, { organizationId, action: "projects:create" })).toBe(false);
    expect(restrictionAllows(cap, { organizationId, action: "mail-domains:admin" })).toBe(false);
    expect(restrictionAllows(cap, { organizationId, action: "projects:read" })).toBe(true);
    expect(
      restrictionAllows({ actions: [] }, { organizationId, projectId, action: "projects:write" }),
    ).toBe(false);
  });

  it("limits project-capped durable authority to filtered workspace collections", () => {
    const allowed = AUTHORIZATION_ACTIONS.filter((action) =>
      restrictionAllows({ projectIds: [projectId] }, { organizationId, action }),
    );
    expect(allowed.toSorted()).toEqual(["audit:read", "projects:read"]);
  });
});
