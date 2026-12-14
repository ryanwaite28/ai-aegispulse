// FR-INTEL-04 / FR-INTEL-05 through the gateway against the compose stack: an ANALYST reads its tenant's intel
// summary, drift, disagreement, latency and precision; VIEWER and a tenant header from a non-admin are refused.
import { describe, expect, it } from "vitest";
import { call, world } from "./support/world.js";

describe("intel read APIs over the gateway (FR-INTEL-04, FR-INTEL-05)", () => {
  it("FR-INTEL-05 an ANALYST reads every view of its own tenant", async () => {
    const w = await world();
    const token = w.token("ANALYST");
    const summary = await call("GET", "/v1/intel/summary", { token });
    expect(summary.status, JSON.stringify(summary.body.error)).toBe(200);
    expect(summary.body.data).toMatchObject({
      eventCount: expect.any(Number),
      highPlusCount: expect.any(Number),
      txnCount: expect.any(Number),
      caseCount: expect.any(Number),
    });
    for (const view of ["drift", "disagreement", "latency", "precision"]) {
      const r = await call("GET", `/v1/intel/${view}?limit=5`, { token });
      expect(r.status, `${view}: ${JSON.stringify(r.body.error)}`).toBe(200);
      expect(Array.isArray(r.body.data)).toBe(true);
    }
  });

  it("FR-INTEL-05 VIEWER is refused, and only PLATFORM_ADMIN may name a tenant", async () => {
    const w = await world();
    expect((await call("GET", "/v1/intel/summary", { token: w.token("VIEWER") })).status).toBe(403);
    const named = await call("GET", "/v1/intel/drift", {
      token: w.token("ANALYST"),
      headers: { "x-aegis-tenant": w.b.id },
    });
    expect(named.status).toBe(403);
    const admin = await call("GET", "/v1/intel/drift", { token: w.pa, headers: { "x-aegis-tenant": w.b.id } });
    expect(admin.status, JSON.stringify(admin.body.error)).toBe(200);
    expect((await call("GET", "/v1/intel/drift", { token: w.pa })).status).toBe(403);
    const bad = await call("GET", "/v1/intel/summary?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z", {
      token: w.token("ANALYST"),
    });
    expect(bad.status).toBe(422);
  });
});
