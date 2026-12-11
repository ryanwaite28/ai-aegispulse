// FR-RPL-02: where a replayed event goes, from the contract topology, and the envelope it carries.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseEnvelope } from "@aegispulse/ts-platform/amqp";
import type { ArchivedEvent } from "../db/archive.repository.js";
import { replayEnvelope } from "./replay-envelope.js";
import { originalQueues, producerPrincipal, topicMatches, type Binding } from "./replay-route.js";

const topology = JSON.parse(
  readFileSync(fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology")), "utf8"),
) as { bindings: Binding[] };

describe("replay routing (FR-RPL-02)", () => {
  it("FR-RPL-02 topic patterns: * one word, # zero or more", () => {
    const cases: [string, string, boolean][] = [
      ["#", "external.market.alert", true],
      ["external.*.*", "external.market.alert", true],
      ["external.*", "external.market.alert", false],
      ["external.#", "external", true],
      ["classification.finalized", "classification.finalized", true],
      ["classification.finalized", "classification.overridden", false],
      ["*.retry.#", "a.retry.b.c", true],
    ];
    for (const [pattern, key, expected] of cases)
      expect(topicMatches(pattern, key), `${pattern} ~ ${key}`).toBe(expected);
  });

  it("FR-RPL-02 ORIGINAL_ROUTE reaches the queues the event first reached, without the archive and the registry", () => {
    expect(originalQueues(topology.bindings, "aegispulse.enrichment", "classification.finalized")).toEqual([
      "intel.facts.q",
      "orchestrator.correlation.q",
    ]);
    const alerts = originalQueues(topology.bindings, "aegispulse.ingress", "external.market.alert");
    expect(alerts).not.toContain("events.archive.q");
    expect(alerts).not.toContain("events.deadletter.q");
    expect(originalQueues(topology.bindings, "aegispulse.ingress", "txn.submitted")).toContain("orchestrator.txn.q");
    expect(originalQueues(topology.bindings, "aegispulse.nowhere", "x")).toEqual([]);
  });

  it("FR-RPL-02 the original producer's broker principal comes from the envelope's producer", () => {
    expect(producerPrincipal("aegispulse-ingestion@1a2b3c4")).toBe("svc_ingestion");
    expect(producerPrincipal("aegispulse-doc-extraction@dev")).toBe("svc_doc_extraction");
    expect(producerPrincipal("someone-else")).toBeUndefined();
  });

  it("FR-RPL-02 the replayed envelope keeps the event's identity and passes the consumers' envelope check", () => {
    const at = new Date("2026-12-05T10:00:00Z");
    const archived = {
      tenantId: "7b0e6f1c-0000-4000-8000-000000000001",
      eventId: "01939c6e-0000-7000-8000-000000000001",
      correlationId: "corr-01939c6e-0000-7000-8000-000000000001",
      causationId: null,
      eventType: "external.market.alert",
      source: "webhook:demo",
      producer: "aegispulse-ingestion@1a2b3c4",
      exchange: "aegispulse.ingress",
      routingKey: "external.market.alert",
      schemaVersion: "1.0.0",
      occurredAt: at,
      ingestedAt: at,
      archivedAt: at,
      idempotencyKey: "webhook-demo:x-1:v1",
      classification: {
        sensitivity: "CONFIDENTIAL",
        categories: ["REGULATORY"],
        publisher_stated_severity: null,
        source_trust_level: "UNTRUSTED",
        algorithm_severity: "HIGH",
        algorithm_confidence: null,
        final_severity: "HIGH",
        classification_source: "RULES",
        rule_version: "rules-v1.0.0",
        classifier_version: null,
        revision: 1,
      },
      status: "CLASSIFIED",
      statusHistory: [],
      classificationHistory: [],
      payload: { externalId: "x-1", category: "MARKET_ALERT", title: "t", publishedAt: at.toISOString() },
      redactions: [],
      payloadSha256: "0".repeat(64),
      mentionedEntityIds: [],
      pendingAiScan: false,
      replay: { count: 0, lastReplayedAt: null, lastJobId: null },
      expireAt: at,
    } as unknown as ArchivedEvent;
    const envelope = replayEnvelope(archived);
    const parsed = parseEnvelope(Buffer.from(JSON.stringify(envelope)));
    expect(parsed).toMatchObject({
      eventId: archived.eventId,
      correlationId: archived.correlationId,
      causationId: null,
      producer: "aegispulse-ingestion@1a2b3c4",
      occurredAt: "2026-12-05T10:00:00.000Z",
      classification: { sensitivity: "CONFIDENTIAL", final_severity: "HIGH", status: "CLASSIFIED" },
    });
    expect(parsed.classification).not.toHaveProperty("revision");
    expect(parsed.classification).not.toHaveProperty("algorithm_confidence");
  });
});
