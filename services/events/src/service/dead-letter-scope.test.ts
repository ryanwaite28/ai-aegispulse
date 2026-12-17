// FR-AUTH-06 (Phase 17 security review M-1): a PLATFORM_ADMIN reading dead letters leaves the actingAs trace, with
// the named tenant or "*" for the platform-wide view; other callers leave none.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { runWithContext, type RequestTrace } from "@aegispulse/ts-platform/logging";
import { describe, expect, it } from "vitest";
import { scope } from "./dead-letter.service.js";

const T = "22222222-2222-4222-8222-222222222222";
const user = (roles: string[], tenantId = T): Principal => ({
  kind: "user",
  userId: "11111111-1111-4111-8111-111111111111",
  tenantId,
  tenantSlug: "t",
  roles,
  tokenId: "x",
});

function traced(fn: () => unknown): RequestTrace {
  const trace: RequestTrace = {};
  runWithContext({ trace }, fn);
  return trace;
}

describe("dead-letter scope actingAs trace (FR-AUTH-06)", () => {
  it("FR-AUTH-06 PLATFORM_ADMIN naming a tenant is traced with that tenant", () => {
    const pa = user(["PLATFORM_ADMIN"], "00000000-0000-0000-0000-000000000001");
    const trace = traced(() => scope(pa, T, "listDeadLetters"));
    expect(trace.actingAs).toEqual({ actor: "user:11111111-1111-4111-8111-111111111111", tenantId: T });
  });

  it("FR-AUTH-06 PLATFORM_ADMIN's platform-wide view is traced as *", () => {
    const pa = user(["PLATFORM_ADMIN"], "00000000-0000-0000-0000-000000000001");
    expect(traced(() => scope(pa, undefined, "getDeadLetter")).actingAs?.tenantId).toBe("*");
  });

  it("FR-AUTH-06 a tenant role on its own tenant leaves no trace", () => {
    expect(traced(() => scope(user(["TENANT_ADMIN"]), undefined, "listDeadLetters")).actingAs).toBeUndefined();
  });
});
