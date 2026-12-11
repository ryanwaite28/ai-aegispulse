// FR-RPL-01 / FR-RPL-04 through the gateway against the compose stack: replay jobs are created (dry run counts),
// read and cancelled by a TENANT_ADMIN for its own tenant only; invalid filters and targets are 422.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { call, world } from "./support/world.js";

const window = (): { from: string; to: string } => ({
  from: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
  to: new Date(Date.now() + 60_000).toISOString(),
});

describe("replay jobs over the gateway (FR-RPL-01, FR-RPL-04)", () => {
  it("FR-RPL-01 dry run counts, a job is recorded PENDING, read back and cancelled", async () => {
    const w = await world();
    const token = w.token("TENANT_ADMIN");
    const dry = await call("POST", "/v1/events/replay", {
      token,
      body: {
        filter: window(),
        target: "ORIGINAL_ROUTE",
        reason: "E2E dry run of a day",
        dryRun: true,
        maxEvents: 100,
      },
    });
    expect(dry.status, JSON.stringify(dry.body.error)).toBe(202);
    expect(dry.body.data?.["matchedCount"]).toEqual(expect.any(Number));

    const job = await call("POST", "/v1/events/replay", {
      token,
      body: {
        filter: { correlationId: `corr-${randomUUID()}` },
        target: "QUEUE:orchestrator.correlation.q",
        reason: "E2E replay of one chain",
        maxEvents: 10,
      },
    });
    expect(job.status, JSON.stringify(job.body.error)).toBe(202);
    const jobId = String(job.body.data?.["jobId"]);
    const read = await call("GET", `/v1/events/replay/${jobId}`, { token });
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ jobId, target: "QUEUE:orchestrator.correlation.q", matchedCount: 0 });
    const cancelled = await call("POST", `/v1/events/replay/${jobId}/cancel`, { token });
    expect(cancelled.status).toBe(200);
    // A runner may have finished the empty job first; either way it has ended.
    expect(["CANCELLED", "COMPLETED"]).toContain(cancelled.body.data?.["status"]);
  });

  it("FR-RPL-01 invalid filters and targets are 422; a TENANT_ADMIN cannot see or cancel another tenant's job", async () => {
    const w = await world();
    const token = w.token("TENANT_ADMIN");
    const refused = async (body: Record<string, unknown>): Promise<{ status: number; code: string | undefined }> => {
      const r = await call("POST", "/v1/events/replay", {
        token,
        body: { target: "ORIGINAL_ROUTE", reason: "E2E refused replay", maxEvents: 10, ...body },
      });
      return { status: r.status, code: r.body.error?.code };
    };
    expect(await refused({ filter: {} })).toEqual({ status: 422, code: "REPLAY_FILTER_INVALID" });
    expect(await refused({ filter: { correlationId: "c", ...window() } })).toEqual({
      status: 422,
      code: "REPLAY_FILTER_INVALID",
    });
    expect(await refused({ filter: { from: "2026-01-01T00:00:00Z", to: "2026-03-01T00:00:00Z" } })).toEqual({
      status: 422,
      code: "REPLAY_FILTER_INVALID",
    });
    expect(await refused({ filter: window(), target: "QUEUE:events.archive.q" })).toEqual({
      status: 422,
      code: "REPLAY_TARGET_NOT_ALLOWED",
    });
    expect((await refused({ filter: window(), maxEvents: 10_001 })).status).toBe(422);

    const own = await call("POST", "/v1/events/replay", {
      token,
      body: { filter: window(), target: "ORIGINAL_ROUTE", reason: "E2E tenant A dry run", dryRun: true, maxEvents: 10 },
    });
    const jobId = String(own.body.data?.["jobId"]);
    const other = w.b.users.TENANT_ADMIN.token;
    expect((await call("GET", `/v1/events/replay/${jobId}`, { token: other })).status).toBe(404);
    expect((await call("POST", `/v1/events/replay/${jobId}/cancel`, { token: other })).status).toBe(404);
    expect((await call("GET", `/v1/events/replay/${jobId}`, { token: w.token("ANALYST") })).status).toBe(403);
  });
});
