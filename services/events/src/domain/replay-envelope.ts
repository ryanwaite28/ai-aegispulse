// The envelope a replay publishes (FR-RPL-02): the archived event's identity unchanged (eventId, correlationId,
// causationId), its archived (redacted) payload, and the classification fields the envelope schema allows. Pure.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import type { ArchivedEvent } from "../db/archive.repository.js";

export function replayEnvelope(e: ArchivedEvent): CanonicalEnvelope {
  const c = e.classification;
  const classification: Record<string, unknown> = {
    sensitivity: c.sensitivity,
    categories: c.categories,
    publisher_stated_severity: c.publisher_stated_severity,
    source_trust_level: c.source_trust_level,
    algorithm_severity: c.algorithm_severity,
    ...(c.algorithm_confidence === null ? {} : { algorithm_confidence: c.algorithm_confidence }),
    final_severity: c.final_severity,
    classification_source: c.classification_source,
    rule_version: c.rule_version,
    ...(c.classifier_version === null ? {} : { classifier_version: c.classifier_version }),
    status: e.status,
  };
  return {
    eventId: e.eventId,
    correlationId: e.correlationId,
    causationId: e.causationId,
    tenantId: e.tenantId,
    schemaVersion: e.schemaVersion,
    eventType: e.eventType,
    source: e.source,
    producer: e.producer,
    occurredAt: e.occurredAt.toISOString(),
    ingestedAt: e.ingestedAt.toISOString(),
    idempotencyKey: e.idempotencyKey,
    classification,
    payload: e.payload,
  } as unknown as CanonicalEnvelope;
}
