// Phase 17 examples: nothing credential-shaped from a recorded exchange reaches the published contract.
import { describe, expect, it } from "vitest";
import { leftovers, operationFor, PLACEHOLDER, sanitize } from "../scripts/openapi-examples.js";

const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlLXZhbHVl";

describe("example sanitizer (Phase 17)", () => {
  it("replaces credentials by key, singular or plural, in objects and arrays", () => {
    const out = sanitize({
      accessToken: jwt,
      refreshTokens: ["opaque-refresh-1"],
      clientSecret: "s3cr3t-value",
      signingSecret: "whsec-value",
      initialPassword: "E2e-abc",
      apiKey: "ak-live-1",
      hmacKey: "hk-1",
      credentials: { anything: "x" },
      recoveryCodes: ["111-222"],
    }) as Record<string, unknown>;
    expect(out["accessToken"]).toBe(PLACEHOLDER.jwt);
    expect(out["refreshTokens"]).toEqual([PLACEHOLDER.opaque]);
    expect(out["clientSecret"]).toBe(PLACEHOLDER.opaque);
    expect(out["signingSecret"]).toBe(PLACEHOLDER.opaque);
    expect(out["initialPassword"]).toBe(PLACEHOLDER.password);
    expect(out["apiKey"]).toBe(PLACEHOLDER.opaque);
    expect(out["hmacKey"]).toBe(PLACEHOLDER.opaque);
    expect(out["recoveryCodes"]).toEqual([PLACEHOLDER.opaque]);
  });

  it("keeps the contract's non-secret key names", () => {
    const keep = {
      sourceKey: "vendor-1",
      idempotencyKey: "k-1",
      routingKey: "txn.submitted",
      errorCode: "NOT_FOUND",
      tokenType: "Bearer",
      mustChangePassword: true,
    };
    expect(sanitize(keep)).toEqual(keep);
  });

  it("replaces credential shapes whatever the key, and rewrites signed URLs to the example host and bucket", () => {
    const out = sanitize({
      note: jwt,
      url: "http://localhost:9000/aegispulse-local-raw/raw/t/f?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA%2F&X-Amz-Signature=abc",
    }) as Record<string, string>;
    expect(out["note"]).toBe(PLACEHOLDER.jwt);
    expect(out["url"]).toBe(
      "https://objects.example.test/example-bucket/raw/t/f?X-Amz-Expires=300&X-Amz-Signature=redacted",
    );
    expect(leftovers(out)).toEqual([]);
  });

  it("reports what still looks like a credential (fail closed)", () => {
    expect(leftovers({ a: { b: ["-----BEGIN PRIVATE KEY-----"] }, c: "Bearer x", d: "https://h/x?sig=1" })).toEqual([
      "$.a.b[0]",
      "$.c",
      "$.d",
    ]);
  });

  it("matches a request to its operation, concrete segments first", () => {
    const routes = {
      getEvent: { method: "GET", path: "/v1/events/{eventId}" },
      createReplayJob: { method: "POST", path: "/v1/events/replay" },
      getReplayJob: { method: "GET", path: "/v1/events/replay/{jobId}" },
    };
    expect(operationFor(routes, "POST", "/v1/events/replay")).toBe("createReplayJob");
    expect(operationFor(routes, "GET", "/v1/events/replay/j1?x=1")).toBe("getReplayJob");
    expect(operationFor(routes, "GET", "/v1/events/e1")).toBe("getEvent");
  });
});
