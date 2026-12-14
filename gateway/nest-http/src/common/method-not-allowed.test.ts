// §8.4 METHOD_NOT_ALLOWED: path templates from the contract's route table become exact matchers.
import { describe, expect, it } from "vitest";
import { routeMatchers } from "./method-not-allowed.js";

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
