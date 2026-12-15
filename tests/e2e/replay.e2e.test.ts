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

  it("FR-RPL-01 §3 Idempotency-Key: a repeated create returns the same job; another body under the key is 409", async () => {
    const w = await world();
    const token = w.token("TENANT_ADMIN");
    const key = `e2e-replay-${randomUUID()}`;
    const body = {
      filter: { correlationId: `corr-${randomUUID()}` },
      target: "ORIGINAL_ROUTE",
      reason: "E2E idempotent replay create",
      maxEvents: 10,
    };
    const headers = { "idempotency-key": key };
    const first = await call("POST", "/v1/events/replay", { token, body, headers });
    expect(first.status, JSON.stringify(first.body.error)).toBe(202);
    const again = await call("POST", "/v1/events/replay", { token, body, headers });
    expect(again.status).toBe(202);
    expect(again.body.data?.["jobId"]).toBe(first.body.data?.["jobId"]);
    const other = await call("POST", "/v1/events/replay", { token, body: { ...body, maxEvents: 5 }, headers });
    expect(other.status).toBe(409);
    expect(other.body.error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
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

  it("FR-RPL-02 / FR-RPL-03 a transaction's chain replayed to its original route: consumers accept it, nothing is duplicated", async () => {
    const w = await world();
    const analyst = w.token("ANALYST");
    const admin = w.token("TENANT_ADMIN");
    const auditor = w.token("COMPLIANCE_AUDITOR");
    // A scored transaction with a case: txn.submitted → saga → risk evaluation → case transitions → audit entries.
    let caseId: string | null = null;
    let eventId = "";
    // One account: velocity grows with each transaction until the score opens a case.
    const account = `acc-rpl-${randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 6 && caseId === null; i++) {
      const tx = await call("POST", "/v1/transactions", {
        token: analyst,
        body: {
          idempotencyKey: `e2e-${randomUUID()}`,
          accountId: account,
          counterpartyId: `cp-${randomUUID().slice(0, 8)}`,
          counterpartyName: "E2E Replay Counterparty",
          amount: "60000.00",
          currency: "EUR",
          country: "IR",
          channel: "WIRE",
          occurredAt: new Date().toISOString(),
        },
      });
      const accepted = tx.body.data as unknown as { transactionId: string; eventId: string };
      eventId = accepted.eventId;
      for (let j = 0; j < 120; j++) {
        const d = (await call("GET", `/v1/transactions/${accepted.transactionId}`, { token: analyst })).body
          .data as unknown as { processingStatus: string; caseId: string | null };
        if (d.processingStatus !== "ACCEPTED") {
          caseId = d.caseId;
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (caseId === null) throw new Error("no case after 6 transactions");
    // Let the case settle, then count what exists.
    await new Promise((r) => setTimeout(r, 5_000));
    const transitions = async (): Promise<number> =>
      (
        (await call("GET", `/v1/cases/${String(caseId)}/timeline`, { token: analyst })).body.data as unknown as {
          transitions: unknown[];
        }
      ).transitions.length;
    const audit = async (): Promise<{ action: string; subjectType: string; subjectId?: string }[]> =>
      (await call("GET", "/v1/audit?limit=100", { token: auditor })).body.data as unknown as {
        action: string;
        subjectType: string;
        subjectId?: string;
      }[];
    // The replay itself is audited (FR-RPL-04); everything else must stay as it was.
    const auditEntries = async (): Promise<number> =>
      (await audit()).filter((e) => e.subjectType !== "REPLAY_JOB").length;
    const before = { transitions: await transitions(), audit: await auditEntries() };
    const event = await call("GET", `/v1/events/${eventId}`, { token: analyst });
    const correlationId = String(event.body.data?.["correlationId"]);

    const job = await call("POST", "/v1/events/replay", {
      token: admin,
      body: {
        filter: { correlationId },
        target: "ORIGINAL_ROUTE",
        reason: "E2E replay of a scored transaction",
        maxEvents: 100,
      },
    });
    expect(job.status, JSON.stringify(job.body.error)).toBe(202);
    const jobId = String(job.body.data?.["jobId"]);
    let status = "";
    for (let i = 0; i < 90 && !["COMPLETED", "FAILED", "CANCELLED"].includes(status); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      status = String((await call("GET", `/v1/events/replay/${jobId}`, { token: admin })).body.data?.["status"]);
    }
    const done = (await call("GET", `/v1/events/replay/${jobId}`, { token: admin })).body.data as unknown as {
      status: string;
      publishedCount: number;
      matchedCount: number;
    };
    expect(done.status).toBe("COMPLETED");
    expect(done.publishedCount).toBe(done.matchedCount);
    expect(done.publishedCount).toBeGreaterThan(1);
    // Give the consumers time to take the copies, then nothing may have changed (FR-RPL-03).
    await new Promise((r) => setTimeout(r, 10_000));
    expect({ transitions: await transitions(), audit: await auditEntries() }).toEqual(before);
    // This job's entries only: other tests in the tenant create jobs too.
    const replayAudit = (await audit()).filter((e) => e.subjectType === "REPLAY_JOB" && e.subjectId === jobId);
    expect(replayAudit).toHaveLength(2);
    const replayed = (await call("GET", `/v1/events/${eventId}`, { token: analyst })).body.data as unknown as {
      status: string;
      replay: { count: number; lastJobId: string };
    };
    expect(replayed).toMatchObject({ status: "REPLAYED", replay: { lastJobId: jobId } });
    // No replayed copy was refused by a consumer: the dead-letter registry has nothing for this chain.
    const dead = await call("GET", "/v1/ops/dead-letters?limit=100", { token: admin });
    const chain = new Set<string>(
      (
        (await call("GET", `/v1/events/correlation/${correlationId}`, { token: analyst })).body.data as unknown as {
          eventId: string;
        }[]
      ).map((e) => e.eventId),
    );
    expect(
      (dead.body.data as unknown as { eventId: string | null }[]).filter(
        (d) => d.eventId !== null && chain.has(d.eventId),
      ),
    ).toEqual([]);
  }, 600_000);
});
