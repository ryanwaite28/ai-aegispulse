// FR-RPL-01 / FR-RPL-04: replay filters, targets, generations. Pure.
import { describe, expect, it } from "vitest";
import { cancellable, replayFilter, replayGeneration, replayTarget, type ReplayFilterInput } from "./replay.js";

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e: unknown) {
    return (e as { code: string }).code;
  }
  return "ok";
};
const DAY = 24 * 3600 * 1000;
const from = "2026-12-01T00:00:00Z";
const plus = (ms: number): string => new Date(Date.parse(from) + ms).toISOString();

describe("replay rules (FR-RPL-01, FR-RPL-04)", () => {
  it("FR-RPL-01 exactly one filter mode", () => {
    expect(replayFilter({ correlationId: "corr-1" })).toEqual({ mode: "correlation", correlationId: "corr-1" });
    expect(replayFilter({ eventType: "external.market.alert", from, to: plus(DAY) })).toMatchObject({ mode: "type" });
    expect(replayFilter({ from, to: plus(31 * DAY) })).toMatchObject({ mode: "window" });
    const invalid: ReplayFilterInput[] = [
      {},
      { correlationId: "corr-1", eventType: "x" },
      { correlationId: "corr-1", from, to: plus(DAY) },
      { eventType: "external.market.alert" },
      { eventType: "external.market.alert", from },
      { from },
      { from, to: from },
      { from: plus(DAY), to: from },
      { from, to: plus(31 * DAY + 1) },
      { from: "not a date", to: plus(DAY) },
    ];
    for (const f of invalid)
      expect(
        code(() => replayFilter(f)),
        JSON.stringify(f),
      ).toBe("REPLAY_FILTER_INVALID");
  });

  it("FR-RPL-01 targets: the original route, or an allowlisted work queue", () => {
    const replayable = (q: string): boolean =>
      ["orchestrator.correlation.q", "events.archive.q", "events.deadletter.q"].includes(q);
    expect(replayTarget("ORIGINAL_ROUTE", replayable)).toEqual({ kind: "ORIGINAL_ROUTE" });
    expect(replayTarget("QUEUE:orchestrator.correlation.q", replayable)).toEqual({
      kind: "QUEUE",
      queue: "orchestrator.correlation.q",
    });
    for (const t of ["QUEUE:events.archive.q", "QUEUE:events.deadletter.q", "QUEUE:unknown.q", "QUEUE:", "ELSEWHERE"]) {
      expect(
        code(() => replayTarget(t, replayable)),
        t,
      ).toBe("REPLAY_TARGET_NOT_ALLOWED");
    }
  });

  it("FR-RPL-02 the generation grows with every job and fits a 32-bit column", () => {
    const a = replayGeneration(new Date("2026-12-11T10:00:00Z"));
    expect(replayGeneration(new Date("2026-12-11T10:00:01Z"))).toBe(a + 1);
    expect(a).toBeLessThan(2 ** 31);
  });

  it("FR-RPL-04 only PENDING and RUNNING jobs can be cancelled", () => {
    expect((["PENDING", "RUNNING", "COMPLETED", "CANCELLED", "FAILED"] as const).map(cancellable)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});
