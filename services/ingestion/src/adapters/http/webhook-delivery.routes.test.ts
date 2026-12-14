// FR-WHK-03 / FR-EVAL-04: the transport schema never judges the signature headers' form. A malformed or overlong
// header reaches the use case, which answers 401 WEBHOOK_SIGNATURE_INVALID; only the HTTP server's 16 KiB header
// limit bounds them here (golden case adv-026: a 129-character delivery id was a 422 VALIDATION_ERROR).
import { describe, expect, it } from "vitest";
import { ingestWebhookInput } from "./webhook-delivery.routes.js";

const base = {
  sourceKey: "acme-relay",
  rawBodyBase64: "e30=",
  receivedAt: "2026-12-14T08:00:00Z",
  clientIp: "203.0.113.7",
};

describe("ingestWebhookDelivery input (FR-WHK-03)", () => {
  it("passes malformed and overlong signature headers through to the use case", () => {
    const headers = {
      "X-Aegis-Signature": `v1=${"a".repeat(64)},`.repeat(20),
      "X-Aegis-Timestamp": "9".repeat(40),
      "X-Aegis-Delivery-Id": "d".repeat(129),
    };
    expect(ingestWebhookInput.safeParse({ ...base, headers }).success).toBe(true);
    expect(ingestWebhookInput.safeParse({ ...base, headers: {} }).success).toBe(true);
  });

  it("still bounds each header at the server's header limit and refuses unknown headers", () => {
    const tooLong = { "X-Aegis-Delivery-Id": "d".repeat(16_385) };
    expect(ingestWebhookInput.safeParse({ ...base, headers: tooLong }).success).toBe(false);
    expect(ingestWebhookInput.safeParse({ ...base, headers: { "X-Other": "1" } }).success).toBe(false);
  });
});
