// FR-COR-02 / FR-COR-03: the classified signal saga with fake ports.
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import {
  ClassifiedSignalSaga,
  isSignalType,
  type ClassifiedSignalPorts,
  type OpenDocumentRiskCase,
} from "./classified-signal.saga.js";

const logger = createLogger({
  service: "orchestrator",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const TENANT = "7b0e6f1c-0000-4000-8000-000000000001";
const EVENT = "0b9f6c1e-0000-4000-8000-00000000e001";
const id = (n: number): string => `7b0e6f1c-0000-4000-8000-${String(n).padStart(12, "0")}`;

const finalized = (payload: Record<string, unknown> = {}, over: Partial<CanonicalEnvelope> = {}): CanonicalEnvelope =>
  ({
    eventId: "x",
    eventType: "classification.finalized",
    tenantId: TENANT,
    payload: {
      eventId: EVENT,
      eventType: "external.acquisition.announced",
      final_severity: "HIGH",
      mentionedEntities: ["ACME Holdings", "Globex Corp"],
      ...payload,
    },
    ...over,
  }) as unknown as CanonicalEnvelope;

interface Calls {
  resolved: string[][];
  watchlistChecks: string[][];
  reevaluations: Parameters<ClassifiedSignalPorts["reevaluateOpenCases"]>[0][];
  opened: OpenDocumentRiskCase[];
  truncated: [string, number][];
}

function harness(options: {
  resolve?: Record<string, string>;
  watchlisted?: string[];
  withOpenCase?: string[];
  status?: "ACTIVE" | "SUSPENDED";
  matched?: number;
}): { saga: ClassifiedSignalSaga; calls: Calls } {
  const calls: Calls = { resolved: [], watchlistChecks: [], reevaluations: [], opened: [], truncated: [] };
  const names = options.resolve ?? { "ACME Holdings": id(1), "Globex Corp": id(2) };
  const ports: ClassifiedSignalPorts = {
    tenantStatus: () => Promise.resolve(options.status ?? "ACTIVE"),
    resolveEntities: (_t, mentions) => {
      calls.resolved.push([...mentions]);
      return Promise.resolve(mentions.flatMap((m) => (names[m] === undefined ? [] : [names[m] as string])));
    },
    watchlistedEntities: (_t, ids) => {
      calls.watchlistChecks.push([...ids]);
      return Promise.resolve((options.watchlisted ?? []).filter((w) => ids.includes(w)));
    },
    reevaluateOpenCases: (input) => {
      calls.reevaluations.push(input);
      const matched = options.matched ?? (options.withOpenCase ?? []).length;
      return Promise.resolve({
        matchedCases: matched,
        reevaluatedCases: Math.min(matched, 100),
        truncated: matched > 100,
        entitiesWithOpenCases: (options.withOpenCase ?? []).filter((e) => input.entityIds.includes(e)),
      });
    },
    openDocumentRiskCase: (input) => {
      calls.opened.push(input);
      return Promise.resolve({ id: `case-${input.primaryEntityIds[0] ?? ""}` });
    },
  };
  const saga = new ClassifiedSignalSaga(ports, logger, (what, count) => calls.truncated.push([what, count]));
  return { saga, calls };
}

describe("classified signal saga (FR-COR-02, FR-COR-03)", () => {
  it("FR-COR-02 resolves the mentions, re-evaluates open cases and opens DOCUMENT_RISK for a watchlisted entity without one", async () => {
    const { saga, calls } = harness({ watchlisted: [id(1), id(2)], withOpenCase: [id(2)] });
    expect(await saga.run(finalized())).toEqual({
      outcome: "correlated",
      entities: 2,
      reevaluatedCases: 1,
      openedCases: 1,
    });
    expect(calls.resolved).toEqual([["ACME Holdings", "Globex Corp"]]);
    expect(calls.reevaluations).toEqual([
      { tenantId: TENANT, entityIds: [id(1), id(2)], triggerEventId: EVENT, triggerFinalSeverity: "HIGH" },
    ]);
    // Globex has an open case (re-evaluated); ACME is watchlisted without one: a DOCUMENT_RISK case.
    expect(calls.opened).toEqual([
      {
        tenantId: TENANT,
        caseType: "DOCUMENT_RISK",
        severity: "HIGH",
        triggerEventId: EVENT,
        primaryEntityIds: [id(1)],
        openIdempotencyKey: `doc-risk:${EVENT}:${id(1)}`,
      },
    ]);
  });

  it("FR-COR-02 an entity that is not watchlisted gets no new case; its open cases are still re-evaluated", async () => {
    const { saga, calls } = harness({ watchlisted: [], withOpenCase: [id(1)] });
    expect(await saga.run(finalized({ final_severity: "CRITICAL" }))).toMatchObject({ openedCases: 0 });
    expect(calls.reevaluations[0]?.triggerFinalSeverity).toBe("CRITICAL");
    expect(calls.opened).toEqual([]);
  });

  it("FR-COR-02 only external.* and extraction events at HIGH or CRITICAL are signals", async () => {
    const { saga, calls } = harness({ watchlisted: [id(1)] });
    expect(await saga.run(finalized({ final_severity: "MEDIUM" }))).toEqual({ outcome: "ignored", reason: "severity" });
    expect(await saga.run(finalized({ eventType: "txn.submitted" }))).toEqual({
      outcome: "ignored",
      reason: "event_type",
    });
    expect(
      await saga.run(finalized({ eventType: "doc.extraction.completed", final_severity: "CRITICAL" })),
    ).toMatchObject({
      outcome: "correlated",
    });
    expect(calls.resolved).toHaveLength(1);
    expect(["external.market.alert", "doc.extraction.completed"].map(isSignalType)).toEqual([true, true]);
    expect(["doc.extraction.review_required", "classification.finalized"].map(isSignalType)).toEqual([false, false]);
  });

  it("FR-COR-02 no mentions, or none that resolves: nothing else is asked", async () => {
    const empty = harness({});
    expect(await empty.saga.run(finalized({ mentionedEntities: [] }))).toEqual({ outcome: "no_entities" });
    expect(empty.calls.resolved).toEqual([]);
    const unknown = harness({ resolve: {} });
    expect(await unknown.saga.run(finalized())).toEqual({ outcome: "no_entities" });
    expect([unknown.calls.watchlistChecks, unknown.calls.reevaluations]).toEqual([[], []]);
  });

  it("FR-COR-03 more than 50 mentions: the first 50 are resolved and the excess counted; more than 100 cases is counted too", async () => {
    const names = Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`Entity ${String(n)}`, id(n + 1)]));
    const { saga, calls } = harness({ resolve: names, matched: 130 });
    await saga.run(finalized({ mentionedEntities: Object.keys(names) }));
    expect(calls.resolved[0]).toHaveLength(50);
    expect(calls.truncated).toEqual([
      ["entities", 10],
      ["cases", 30],
    ]);
  });

  it("FR-TEN-02 a tenant that is not ACTIVE gets no correlation", async () => {
    const { saga, calls } = harness({ status: "SUSPENDED", watchlisted: [id(1)] });
    expect(await saga.run(finalized())).toEqual({ outcome: "suppressed", tenantStatus: "SUSPENDED" });
    expect(calls.resolved).toEqual([]);
  });

  it("FR-COR-02 anything that is not a finalized classification is a poison message", async () => {
    const { saga } = harness({});
    for (const bad of [
      finalized({}, { eventType: "classification.scan.requested" }),
      finalized({}, { tenantId: null }),
      finalized({ eventId: "nope" }),
      finalized({ final_severity: 3 }),
    ]) {
      await expect(saga.run(bad)).rejects.toBeInstanceOf(PoisonMessageError);
    }
  });
});
