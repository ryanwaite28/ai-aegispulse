// FR-INTEL-04 / FR-INTEL-05 through the gateway against the compose stack: an ANALYST reads its tenant's intel
// summary, drift, disagreement, latency and precision; VIEWER and a tenant header from a non-admin are refused.
// FR-EVAL-02: a PLATFORM_ADMIN records an evaluation run (201, then 200 for the same run) and an ANALYST lists it. The
// probe's dataset version starts with `e2e-probe+`, so the (append-only) history shows it as a test record.
import { randomBytes } from "node:crypto";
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

  it("FR-EVAL-02 a PLATFORM_ADMIN records an evaluation run once and an ANALYST lists it", async () => {
    const w = await world();
    const gitSha = randomBytes(6).toString("hex");
    const datasetVersion = `e2e-probe+${randomBytes(6).toString("hex")}`;
    const run = {
      runKey: `${gitSha}:${datasetVersion}`,
      gitSha,
      datasetVersion,
      component: "IDEMPOTENCY",
      componentVersion: "system-tests",
      metrics: { pass_rate: 1, checks: 2 },
      passed: true,
    };
    const first = await call("POST", "/v1/intel/eval-runs", { token: w.pa, body: run });
    expect(first.status, JSON.stringify(first.body.error)).toBe(201);
    const again = await call("POST", "/v1/intel/eval-runs", { token: w.pa, body: { ...run, passed: false } });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ id: first.body.data?.["id"], passed: true });
    expect((await call("POST", "/v1/intel/eval-runs", { token: w.token("ANALYST"), body: run })).status).toBe(403);
    const wrongKey = await call("POST", "/v1/intel/eval-runs", { token: w.pa, body: { ...run, runKey: "x" } });
    expect(wrongKey.status).toBe(422);

    const listed = await call("GET", "/v1/intel/eval-runs?limit=100", { token: w.token("ANALYST") });
    expect(listed.status, JSON.stringify(listed.body.error)).toBe(200);
    const runs = listed.body.data as unknown as { runKey: string; component: string }[];
    expect(runs.filter((r) => r.runKey === run.runKey).map((r) => r.component)).toEqual(["IDEMPOTENCY"]);
    expect((await call("GET", "/v1/intel/eval-runs", { token: w.token("VIEWER") })).status).toBe(403);
  });
});
