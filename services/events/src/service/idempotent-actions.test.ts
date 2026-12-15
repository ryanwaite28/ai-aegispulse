// §3 / NFR-02 Idempotency-Key in the Events service: the claim, wait and take-over rules (Phase 17).
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@aegispulse/ts-platform/idempotency";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { ClaimResult, IdempotencyRecord, IdempotencyRecordRepository } from "../db/idempotency.repository.js";
import { CLAIM_MS, IdempotentActions } from "./idempotent-actions.js";

class MemoryRecords {
  readonly rows = new Map<string, IdempotencyRecord>();

  claim(record: IdempotencyRecord): Promise<ClaimResult> {
    const existing = this.rows.get(record._id);
    if (existing !== undefined) return Promise.resolve({ kind: "existing", record: { ...existing } });
    this.rows.set(record._id, { ...record });
    return Promise.resolve({ kind: "claimed" });
  }

  takeOver(previous: IdempotencyRecord, next: IdempotencyRecord): Promise<boolean> {
    const current = this.rows.get(previous._id);
    if (current?.claimedUntil.getTime() !== previous.claimedUntil.getTime()) return Promise.resolve(false);
    this.rows.set(next._id, { ...next });
    return Promise.resolve(true);
  }

  extend(claim: IdempotencyRecord, until: Date): Promise<boolean> {
    const r = this.rows.get(claim._id);
    if (r?.status !== "PENDING" || r.claimedUntil.getTime() !== claim.claimedUntil.getTime()) {
      return Promise.resolve(false);
    }
    this.rows.set(claim._id, { ...r, claimedUntil: until });
    return Promise.resolve(true);
  }

  get(id: string): Promise<IdempotencyRecord | null> {
    const r = this.rows.get(id);
    return Promise.resolve(r === undefined ? null : { ...r });
  }

  complete(claim: IdempotencyRecord, response: unknown, expireAt: Date): Promise<boolean> {
    const r = this.rows.get(claim._id);
    if (r?.status === "PENDING" && r.claimedUntil.getTime() === claim.claimedUntil.getTime()) {
      this.rows.set(claim._id, { ...r, status: "DONE", response, expireAt });
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  release(claim: IdempotencyRecord): Promise<void> {
    const r = this.rows.get(claim._id);
    if (r?.status === "PENDING" && r.claimedUntil.getTime() === claim.claimedUntil.getTime()) {
      this.rows.delete(claim._id);
    }
    return Promise.resolve();
  }
}

function setup(): { records: MemoryRecords; actions: IdempotentActions; clock: { t: number } } {
  const records = new MemoryRecords();
  const clock = { t: Date.parse("2026-12-15T12:00:00Z") };
  const actions = new IdempotentActions(records as unknown as IdempotencyRecordRepository, {
    now: () => new Date(clock.t),
    sleep: (ms) => {
      clock.t += ms;
      return Promise.resolve();
    },
  });
  return { records, actions, clock };
}

const req = (key: string | undefined, request: unknown = { a: 1 }, subject = "user:a") =>
  ({ tenantId: "t-1", subject, scope: "createReplayJob", key, request }) as const;

describe("IdempotentActions (§3, NFR-02)", () => {
  it("without a key the action simply runs, every time", async () => {
    const { actions, records } = setup();
    let runs = 0;
    await actions.run(req(undefined), () => Promise.resolve(++runs));
    await actions.run(req(undefined), () => Promise.resolve(++runs));
    expect(runs).toBe(2);
    expect(records.rows.size).toBe(0);
  });

  it("a key outside 1-255 printable ASCII is a validation error before anything runs", async () => {
    const { actions } = setup();
    await expect(actions.run(req("has space"), () => Promise.resolve(1))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(actions.run(req("x".repeat(129)), () => Promise.resolve(1))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("a repeat waits for a running first request and gets its answer", async () => {
    const { actions, records } = setup();
    const key = req("k-1");
    const id = "t-1|user:a|createReplayJob|k-1";
    // The first request holds the claim and finishes on the repeat's third look.
    await records.claim({
      _id: id,
      tenantId: "t-1",
      scope: "createReplayJob",
      key: "k-1",
      requestSha256: sha256Hex(JSON.stringify({ a: 1 })), // the repeat's body: it waits instead of answering 409
      status: "PENDING",
      claimedUntil: new Date(Date.parse("2026-12-15T12:00:30Z")),
      createdAt: new Date(),
      expireAt: new Date(Date.parse("2026-12-16T12:00:00Z")),
    });
    const first = records.rows.get(id);
    if (first === undefined) throw new Error("not claimed");
    let polls = 0;
    const origGet = records.get.bind(records);
    records.get = (i: string) => {
      if (++polls === 3) records.rows.set(id, { ...first, status: "DONE", response: { jobId: "j-1" } });
      return origGet(i);
    };
    let ran = false;
    const answer = await actions.run(key, () => {
      ran = true;
      return Promise.resolve({ jobId: "j-2" });
    });
    expect(answer).toEqual({ jobId: "j-1" });
    expect(ran).toBe(false);
  });

  it("a claim whose holder died is taken over once it lapses", async () => {
    const { actions, records, clock } = setup();
    const never = new Promise<number>(() => undefined);
    void actions.run(req("k-2"), () => never); // holds the claim and never answers
    await Promise.resolve();
    clock.t += CLAIM_MS + 1;
    expect(await actions.run(req("k-2"), () => Promise.resolve(7))).toBe(7);
    expect([...records.rows.values()][0]).toMatchObject({ status: "DONE", response: 7 });
  });

  it("a failed first request stores nothing; a different body under a used key is 409", async () => {
    const { actions, records } = setup();
    await expect(actions.run(req("k-3"), () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(records.rows.size).toBe(0);
    expect(await actions.run(req("k-3"), () => Promise.resolve("ok"))).toBe("ok");
    await expect(actions.run(req("k-3", { a: 2 }), () => Promise.resolve("other"))).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("a record past its 24 h is taken over as a new request", async () => {
    const { actions, clock } = setup();
    expect(await actions.run(req("k-4"), () => Promise.resolve(1))).toBe(1);
    clock.t += 24 * 3600 * 1000 + 1;
    expect(await actions.run(req("k-4", { a: 9 }), () => Promise.resolve(2))).toBe(2);
  });

  it("keys are per caller and tenant: another user's identical request is its own (§3, security review L-1/L-2)", async () => {
    const { actions } = setup();
    expect(await actions.run(req("k-5"), () => Promise.resolve("a"))).toBe("a");
    expect(await actions.run(req("k-5", { a: 1 }, "user:b"), () => Promise.resolve("b"))).toBe("b");
    const upper = { ...req("k-6"), tenantId: "T-1" };
    expect(await actions.run(upper, () => Promise.resolve(1))).toBe(1);
    expect(await actions.run(req("k-6"), () => Promise.resolve(2))).toBe(1); // tenant ids compare lower-case
  });

  it("a codec stores a reference and a repeat re-reads it (no content copied into the store)", async () => {
    const { actions, records } = setup();
    let current = { id: "e-1", tier: "standard" };
    const codec = {
      store: (v: { id: string }) => ({ ref: v.id }),
      load: (stored: unknown) => Promise.resolve({ ...current, id: (stored as { ref: string }).ref }),
    };
    expect(await actions.run(req("k-7"), () => Promise.resolve(current), codec)).toEqual(current);
    expect([...records.rows.values()][0]?.response).toEqual({ ref: "e-1" });
    current = { id: "e-1", tier: "restricted" };
    expect(await actions.run(req("k-7"), () => Promise.resolve({ id: "x", tier: "x" }), codec)).toEqual(current);
  });

  it("the claim is extended while a slow action runs, so no repeat takes it over (security review M-2)", async () => {
    vi.useFakeTimers();
    try {
      const { actions, records, clock } = setup();
      let finish: (v: string) => void = () => undefined;
      const slow = new Promise<string>((r) => (finish = r));
      const first = actions.run(req("k-8"), () => slow);
      await vi.advanceTimersByTimeAsync(0);
      const before = [...records.rows.values()][0]?.claimedUntil.getTime() ?? 0;
      clock.t += CLAIM_MS - 1000;
      await vi.advanceTimersByTimeAsync(CLAIM_MS / 3);
      expect([...records.rows.values()][0]?.claimedUntil.getTime()).toBeGreaterThan(before);
      finish("done");
      expect(await first).toBe("done");
      expect([...records.rows.values()][0]).toMatchObject({ status: "DONE", response: "done" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a release or completion that fails is logged; the action's own error and answer still reach the caller", async () => {
    const records = new MemoryRecords();
    const warn = vi.fn();
    const actions = new IdempotentActions(records as unknown as IdempotencyRecordRepository, {
      logger: { warn } as unknown as Logger,
    });
    records.release = () => Promise.reject(new Error("mongo down"));
    await expect(actions.run(req("k-9"), () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "createReplayJob" }),
      "idempotency.release_failed",
    );
    records.rows.clear();
    records.complete = () => Promise.reject(new Error("mongo down"));
    expect(await actions.run(req("k-10"), () => Promise.resolve("answer"))).toBe("answer");
    expect(warn).toHaveBeenCalledWith(expect.anything(), "idempotency.complete_failed");
    expect(warn).toHaveBeenCalledWith(expect.anything(), "idempotency.answer_not_stored");
  });
});
