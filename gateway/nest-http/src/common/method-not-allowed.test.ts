// §8.4 METHOD_NOT_ALLOWED: path templates from the contract's route table become exact matchers.
import { describe, expect, it } from "vitest";
import { allowedMethods, routeMatchers } from "./method-not-allowed.js";

describe("route matchers (Phase 17)", () => {
  const [cases, jwks] = routeMatchers([
    { method: "GET", path: "/v1/cases/{caseId}" },
    { method: "PATCH", path: "/v1/cases/{caseId}" },
    { method: "GET", path: "/.well-known/jwks.json" },
  ]);
  it("matches one segment per template parameter, never across slashes", () => {
    expect(cases?.pattern.test("/v1/cases/abc")).toBe(true);
    expect(cases?.pattern.test("/v1/cases/abc/")).toBe(true);
    expect(cases?.pattern.test("/v1/cases/abc/timeline")).toBe(false);
    expect(cases?.pattern.test("/v1/cases/")).toBe(false);
    expect([...(cases?.methods ?? [])].sort((a, b) => a.localeCompare(b))).toEqual(["GET", "HEAD", "PATCH"]);
  });
  it("matches special characters literally (a dot is not any character)", () => {
    expect(jwks?.pattern.test("/.well-known/jwks.json")).toBe(true);
    expect(jwks?.pattern.test("/xwell-known/jwksxjson")).toBe(false);
  });
  it("refuses characters that are unsafe in a class", () => {
    expect(() => routeMatchers([{ method: "GET", path: "/v1/a^b" }])).toThrow(TypeError);
  });
});

describe("the path a request addresses (Phase 17, OpenAPI: concrete before templated)", () => {
  const matchers = routeMatchers([
    { method: "GET", path: "/v1/events/{eventId}" },
    { method: "POST", path: "/v1/events/replay" },
    { method: "GET", path: "/v1/events/replay/{jobId}" },
    { method: "PATCH", path: "/v1/events/{eventId}/classification" },
  ]);
  const sorted = (s: Set<string>): string[] => [...s].sort((a, b) => a.localeCompare(b));
  it("GET /v1/events/replay addresses the concrete path (POST only), not /v1/events/{eventId}", () => {
    expect(sorted(allowedMethods(matchers, "/v1/events/replay"))).toEqual(["POST"]);
  });
  it("any other id addresses the template", () => {
    expect(sorted(allowedMethods(matchers, "/v1/events/0b6c…"))).toEqual(["GET", "HEAD"]);
    expect(sorted(allowedMethods(matchers, "/v1/events/replay/j1"))).toEqual(["GET", "HEAD"]);
    expect(sorted(allowedMethods(matchers, "/v1/events/e1/classification"))).toEqual(["PATCH"]);
  });
  it("an unknown path allows nothing (404 as before)", () => {
    expect(allowedMethods(matchers, "/v1/nothing").size).toBe(0);
  });
});
