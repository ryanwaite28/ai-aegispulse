// FR-EVT-07 part 2: which events are exported, where, and that a file reads back with every row and column.
import { tableFromIPC } from "apache-arrow";
import { readParquet } from "parquet-wasm";
import { describe, expect, it } from "vitest";
import type { ArchivedEvent } from "../db/archive.repository.js";
import { toParquet } from "../storage/cold-tier-store.js";
import { coldTierKey, coldTierRow, exportHorizon, groupForExport, monthOf } from "./cold-tier.js";

const event = (tenantId: string, at: string, n = 0): ArchivedEvent =>
  ({
    tenantId,
    eventId: `01939c6e-0000-7000-8000-${String(n).padStart(12, "0")}`,
    correlationId: "corr-1",
    causationId: null,
    eventType: "external.market.alert",
    source: "webhook:demo",
    producer: "aegispulse-ingestion@1a2b3c4",
    exchange: "aegispulse.ingress",
    routingKey: "external.market.alert",
    schemaVersion: "1.0.0",
    occurredAt: new Date(at),
    ingestedAt: new Date(at),
    archivedAt: new Date(at),
    expireAt: new Date("2027-01-01T00:00:00Z"),
    idempotencyKey: `k-${String(n)}`,
    classification: {
      sensitivity: "CONFIDENTIAL",
      categories: [],
      publisher_stated_severity: null,
      source_trust_level: "UNTRUSTED",
      algorithm_severity: "MEDIUM",
      algorithm_confidence: null,
      final_severity: "MEDIUM",
      classification_source: "RULES",
      rule_version: "rules-v1.0.0",
      classifier_version: null,
      revision: 1,
    },
    status: "CLASSIFIED",
    statusHistory: [{ status: "INGESTED", at: new Date(at), by: "x" }],
    classificationHistory: [],
    payload: { title: "card ************1111" },
    redactions: [{ path: "payload.title", rule: "pii.payment_card", kind: "MASK" }],
    payloadSha256: "0".repeat(64),
    mentionedEntityIds: ["7b0e6f1c-0000-4000-8000-000000000009"],
    pendingAiScan: false,
    replay: { count: 0, lastReplayedAt: null, lastJobId: null },
  }) as unknown as ArchivedEvent;

describe("cold-tier export (FR-EVT-07 part 2)", () => {
  it("FR-EVT-07 the key and grouping follow §7: one file per tenant and month of occurrence", () => {
    expect(coldTierKey("t1", "2026-11", "20261201T034100-standard-1")).toBe(
      "archive/t1/2026/11/events-20261201T034100-standard-1.parquet",
    );
    expect(monthOf(new Date("2026-11-30T23:59:59Z"))).toBe("2026-11");
    const groups = groupForExport([
      event("t1", "2026-11-03T00:00:00Z", 1),
      event("t1", "2026-11-28T00:00:00Z", 2),
      event("t1", "2026-12-01T00:00:00Z", 3),
      event("t2", "2026-11-03T00:00:00Z", 4),
    ]);
    expect([...groups.keys()]).toEqual(["t1|2026-11", "t1|2026-12", "t2|2026-11"]);
    expect(groups.get("t1|2026-11")).toHaveLength(2);
    expect(exportHorizon(new Date("2026-12-01T00:00:00Z")).toISOString()).toBe("2027-01-15T00:00:00.000Z");
  });

  it("FR-EVT-07 a Parquet file reads back with every row and column; nested values are JSON; the payload stays redacted", () => {
    const rows = Array.from({ length: 250 }, (_, n) => coldTierRow(event("t1", "2026-11-03T00:00:00Z", n), "standard"));
    const bytes = toParquet(rows);
    expect(Buffer.from(bytes.subarray(0, 4)).toString()).toBe("PAR1");
    const table = tableFromIPC(readParquet(bytes).intoIPCStream());
    expect(table.numRows).toBe(250);
    expect(table.schema.fields.map((f) => f.name)).toContain("classificationHistory");
    expect(table.schema.fields).toHaveLength(31);
    // All-null columns keep their declared type: Arrow's Null type is written in a form polars cannot read.
    const types = Object.fromEntries(table.schema.fields.map((f) => [f.name, String(f.type)]));
    expect(types["causationId"]).toBe("Utf8");
    expect(types["classifierVersion"]).toBe("Utf8");
    expect(types["occurredAt"]).toMatch(/^Timestamp<MILLISECOND, UTC>$/);
    expect(types["revision"]).toBe("Int32");
    expect(Object.values(types)).not.toContain("Null");
    const first = table.get(0)?.toJSON() as Record<string, unknown>;
    expect(first).toMatchObject({ tenantId: "t1", tier: "standard", finalSeverity: "MEDIUM", revision: 1 });
    expect(JSON.parse(String(first["payload"]))).toEqual({ title: "card ************1111" });
    expect(JSON.parse(String(first["mentionedEntityIds"]))).toEqual(["7b0e6f1c-0000-4000-8000-000000000009"]);
    expect(String(first["payload"])).not.toContain("4111");
  });
});
