// FR-WHK-01 / NFR-08: allowedAttachmentHosts is `uniqueItems` in ingestion.internal.yaml; an exact duplicate is
// refused (422), as the contract states (fuzz run 7 on dev: a duplicate was accepted and folded). Hosts that differ
// only in case are distinct items and still reach the domain, which lower-cases and folds them.
import { describe, expect, it } from "vitest";
import { schemas } from "./webhook-sources.routes.js";

describe("webhook-source inputs: allowedAttachmentHosts uniqueItems (FR-WHK-01)", () => {
  const create = { sourceKey: "acme-relay", displayName: "Acme" };
  const update = { sourceId: "8f9c2a4e-5b1d-4c3e-9a7f-1e2d3c4b5a69" };

  it("FR-WHK-01 refuses an exact duplicate on create and update", () => {
    const dup = ["files.example.com", "files.example.com"];
    expect(schemas.createWebhookSource.safeParse({ ...create, allowedAttachmentHosts: dup }).success).toBe(false);
    expect(schemas.updateWebhookSource.safeParse({ ...update, allowedAttachmentHosts: dup }).success).toBe(false);
  });

  it("FR-WHK-01 accepts distinct items, including ones that differ only in case", () => {
    const hosts = ["Files.Example.com", "files.example.com", "cdn.example.org"];
    expect(schemas.createWebhookSource.safeParse({ ...create, allowedAttachmentHosts: hosts }).success).toBe(true);
    expect(schemas.updateWebhookSource.safeParse({ ...update, allowedAttachmentHosts: [] }).success).toBe(true);
  });
});
