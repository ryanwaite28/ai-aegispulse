import { describe, expect, it } from "vitest";
import { attachmentHost, attachmentIdempotencyKey, planAttachments } from "./attachments.js";

const pdf = (url: string): { url: string; filename: string; contentType: string } => ({
  url,
  filename: "filing.pdf",
  contentType: "application/pdf",
});

describe("webhook attachments (FR-WHK-06)", () => {
  it("FR-WHK-06 only an attachment whose host is on the allowlist is fetched; the others are rejected, in order", () => {
    const plans = planAttachments(
      [
        pdf("https://Files.Example.org/a.pdf?sig=1"),
        pdf("https://evil.example.net/a.pdf"),
        pdf("https://sub.files.example.org/a.pdf"), // no wildcard
        pdf("https://files.example.org.evil.example.net/a.pdf"),
        pdf("https://cdn.example.org./a.pdf"),
        pdf("https://169.254.169.254/latest/meta-data/"),
      ],
      ["files.example.org", "CDN.example.org"],
    );
    expect(plans.map((p) => [p.index, p.fetch, p.host, p.fetch ? "" : p.reason])).toEqual([
      [0, true, "files.example.org", ""],
      [1, false, "evil.example.net", "HOST_NOT_ALLOWED"],
      [2, false, "sub.files.example.org", "HOST_NOT_ALLOWED"],
      [3, false, "files.example.org.evil.example.net", "HOST_NOT_ALLOWED"],
      [4, true, "cdn.example.org", ""],
      [5, false, "169.254.169.254", "HOST_NOT_ALLOWED"],
    ]);
  });

  it("FR-WHK-06 an empty allowlist fetches nothing, and a URL that is not https has no host to allow", () => {
    expect(planAttachments([pdf("https://files.example.org/a.pdf")], []).map((p) => p.fetch)).toEqual([false]);
    for (const url of ["http://files.example.org/a.pdf", "ftp://files.example.org/a", "not a url", ""]) {
      expect(attachmentHost(url)).toBeUndefined();
      expect(planAttachments([pdf(url)], ["files.example.org"])).toEqual([
        { index: 0, fetch: false, host: "", reason: "URL_INVALID" },
      ]);
    }
    expect(planAttachments([], ["files.example.org"])).toEqual([]);
  });

  it("FR-WHK-06 the idempotency key names the delivery and the attachment's position", () => {
    expect(attachmentIdempotencyKey("0193a5e2-7c1b-7a3e-9f00-2b5d8e4c1a10", 2)).toBe(
      "attachment:0193a5e2-7c1b-7a3e-9f00-2b5d8e4c1a10:2",
    );
  });
});
