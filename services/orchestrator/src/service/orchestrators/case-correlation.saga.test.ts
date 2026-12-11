// FR-COR-01 / FR-COR-03: the case correlation saga with fake ports.
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import {
  CaseCorrelationSaga,
  evidenceFrom,
  type CaseCorrelationPorts,
  type CorrelatedEvent,
  type EvidenceItem,
} from "./case-correlation.saga.js";

const logger = createLogger({
  service: "orchestrator",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const TENANT = "7b0e6f1c-0000-4000-8000-000000000001";
const CASE = "7b0e6f1c-0000-4000-8000-00000000000c";
const entity = (n: number): string => `7b0e6f1c-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NOW = new Date("2026-12-11T12:00:00Z");

const request = (payload: Record<string, unknown> = {}, over: Partial<CanonicalEnvelope> = {}): CanonicalEnvelope =>
  ({
    eventId: "e",
    eventType: "correlation.requested",
    tenantId: TENANT,
    payload: { caseId: CASE, entityIds: [entity(1), entity(2)], lookbackDays: 30, ...payload },
    ...over,
  }) as unknown as CanonicalEnvelope;

const event = (n: number, severity: string, day: number, type = "external.market.alert"): CorrelatedEvent => ({
  eventId: `0b9f6c1e-0000-4000-8000-${String(n).padStart(12, "0")}`,
  eventType: type,
  source: "connector:sec-press",
  occurredAt: new Date(Date.UTC(2026, 11, day, 9)).toISOString(),
  classification: { final_severity: severity },
});

interface Harness {
  saga: CaseCorrelationSaga;
  searches: Parameters<CaseCorrelationPorts["searchEventsForEntities"]>[0][];
  attached: { tenantId: string; caseId: string; items: readonly EvidenceItem[] }[];
  truncated: number[];
}

function harness(found: readonly CorrelatedEvent[], status: "ACTIVE" | "SUSPENDED" = "ACTIVE"): Harness {
  const searches: Parameters<CaseCorrelationPorts["searchEventsForEntities"]>[0][] = [];
  const attached: { tenantId: string; caseId: string; items: readonly EvidenceItem[] }[] = [];
  const truncated: number[] = [];
  const stored = new Set<string>();
  const ports: CaseCorrelationPorts = {
    tenantStatus: () => Promise.resolve(status),
    searchEventsForEntities: (input) => {
      searches.push(input);
      return Promise.resolve(found);
    },
    attachEvidence: (input) => {
      attached.push(input);
      // The real action is idempotent by (caseId, evidenceType, evidenceRef).
      const fresh = input.items.filter((i) => !stored.has(i.evidenceRef));
      for (const i of fresh) stored.add(i.evidenceRef);
      return Promise.resolve({
        caseId: input.caseId,
        attached: fresh.length,
        duplicates: input.items.length - fresh.length,
      });
    },
  };
  const saga = new CaseCorrelationSaga(
    ports,
    logger,
    (n) => truncated.push(n),
    () => NOW,
  );
  return { saga, searches, attached, truncated };
}

describe("case correlation saga (FR-COR-01, FR-COR-03)", () => {
  it("FR-COR-01 searches the case's entities over 30 days and attaches the MEDIUM-or-above events, newest first", async () => {
    const found = [
      event(1, "LOW", 3),
      event(2, "HIGH", 5),
      event(3, "MEDIUM", 9, "doc.extraction.completed"),
      event(4, "INFO", 10),
      event(5, "CRITICAL", 1),
    ];
    const { saga, searches, attached } = harness(found);
    expect(await saga.run(request())).toEqual({ outcome: "attached", attached: 3, duplicates: 0 });
    expect(searches).toEqual([
      {
        tenantId: TENANT,
        entityIds: [entity(1), entity(2)],
        eventTypes: ["external.*", "doc.extraction.completed"],
        since: "2026-11-11T12:00:00.000Z",
        limit: 100,
      },
    ]);
    expect([attached[0]?.tenantId, attached[0]?.caseId]).toEqual([TENANT, CASE]);
    expect(attached[0]?.items.map((i) => [i.evidenceRef.slice(-1), i.finalSeverity])).toEqual([
      ["3", "MEDIUM"],
      ["2", "HIGH"],
      ["5", "CRITICAL"],
    ]);
    expect(attached[0]?.items[0]).toEqual({
      evidenceType: "EVENT",
      evidenceRef: "0b9f6c1e-0000-4000-8000-000000000003",
      finalSeverity: "MEDIUM",
      summary: {
        eventType: "doc.extraction.completed",
        occurredAt: "2026-12-09T09:00:00.000Z",
        source: "connector:sec-press",
      },
    });
  });

  it("FR-COR-01 at most 20 items; a redelivery attaches none", async () => {
    const found = Array.from({ length: 30 }, (_, n) => event(n + 1, "HIGH", 1 + (n % 28)));
    const { saga, attached } = harness(found);
    expect(await saga.run(request())).toEqual({ outcome: "attached", attached: 20, duplicates: 0 });
    expect(attached[0]?.items).toHaveLength(20);
    expect(await saga.run(request())).toEqual({ outcome: "attached", attached: 0, duplicates: 20 });
  });

  it("FR-COR-01 nothing at MEDIUM or above, or no entities: nothing is attached", async () => {
    const low = harness([
      event(1, "LOW", 3),
      event(2, "INFO", 4),
      { ...event(3, "HIGH", 5), classification: undefined },
    ]);
    expect(await low.saga.run(request())).toEqual({ outcome: "nothing_found" });
    expect(low.attached).toEqual([]);
    const none = harness([event(1, "HIGH", 3)]);
    expect(await none.saga.run(request({ entityIds: [] }))).toEqual({ outcome: "nothing_found" });
    expect(none.searches).toEqual([]);
  });

  it("FR-COR-03 more than 50 entities: the first 50 are searched and the excess is counted", async () => {
    const many = Array.from({ length: 57 }, (_, n) => entity(n + 1));
    const { saga, searches, truncated } = harness([event(1, "HIGH", 3)]);
    await saga.run(request({ entityIds: [...many, entity(1)] }));
    expect(searches[0]?.entityIds).toHaveLength(50);
    expect(searches[0]?.entityIds[0]).toBe(entity(1));
    expect(truncated).toEqual([7]);
  });

  it("FR-COR-01 the lookback is at most 30 days and at least 1", async () => {
    const { saga, searches } = harness([]);
    await saga.run(request({ lookbackDays: 7 }));
    await saga.run(request({ lookbackDays: 365 }));
    await saga.run(request({ lookbackDays: 0 }));
    expect(searches.map((s) => s.since)).toEqual([
      "2026-12-04T12:00:00.000Z",
      "2026-11-11T12:00:00.000Z",
      "2026-12-10T12:00:00.000Z",
    ]);
  });

  it("FR-TEN-02 a tenant that is not ACTIVE gets no correlation", async () => {
    const { saga, searches, attached } = harness([event(1, "HIGH", 3)], "SUSPENDED");
    expect(await saga.run(request())).toEqual({ outcome: "suppressed", tenantStatus: "SUSPENDED" });
    expect([searches, attached]).toEqual([[], []]);
  });

  it("FR-COR-01 anything that is not a valid correlation request is a poison message", async () => {
    const { saga } = harness([]);
    for (const bad of [
      request({}, { eventType: "case.escalated" }),
      request({}, { tenantId: null }),
      request({ caseId: "not-a-uuid" }),
      request({ entityIds: ["x"] }),
      request({ entityIds: "x" }),
    ]) {
      await expect(saga.run(bad)).rejects.toBeInstanceOf(PoisonMessageError);
    }
  });

  it("FR-COR-01 ties in time are ordered by id, so the same events give the same 20", () => {
    const same = [event(2, "HIGH", 4), event(1, "HIGH", 4)];
    expect(evidenceFrom(same).map((i) => i.evidenceRef.slice(-1))).toEqual(["1", "2"]);
  });
});
