// Cold-tier export (FR-EVT-07 part 2). Pure: which archived events are exported, where, and as which row.
import type { ArchivedEvent } from "../db/archive.repository.js";

/**
 * Events whose `expireAt` falls within this many days are exported. The job runs monthly, so the horizon covers the
 * month until the next run plus two weeks for a run that is missed or late.
 */
export const EXPORT_HORIZON_DAYS = 45;
/** Rows in one Parquet file, and events read per batch. */
export const MAX_ROWS_PER_FILE = 10_000;
/** Batches one call exports; the rest is exported by the next call (the job is idempotent). */
export const MAX_BATCHES_PER_RUN = 50;

export function exportHorizon(now: Date): Date {
  return new Date(now.getTime() + EXPORT_HORIZON_DAYS * 24 * 3600 * 1000);
}

/** §7: `archive/{tenantId}/{yyyy}/{mm}/events-{part}.parquet`, the month of the events' `occurredAt` (UTC). */
export function coldTierKey(tenantId: string, month: string, part: string): string {
  const [yyyy, mm] = month.split("-");
  return `archive/${tenantId}/${String(yyyy)}/${String(mm)}/events-${part}.parquet`;
}

export function monthOf(at: Date): string {
  return at.toISOString().slice(0, 7);
}

/** One file per tenant and month of a batch. */
export function groupForExport(events: readonly ArchivedEvent[]): Map<string, ArchivedEvent[]> {
  const groups = new Map<string, ArchivedEvent[]>();
  for (const e of events) {
    const key = `${e.tenantId ?? "none"}|${monthOf(e.occurredAt)}`;
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  return groups;
}

/** The exported row: the archived record with nested values as JSON strings. The payload is the redacted one. */
export interface ColdTierRow {
  tenantId: string;
  eventId: string;
  correlationId: string;
  causationId: string | null;
  eventType: string;
  source: string;
  producer: string;
  exchange: string;
  routingKey: string;
  schemaVersion: string;
  tier: string;
  status: string;
  occurredAt: Date;
  ingestedAt: Date;
  archivedAt: Date;
  expireAt: Date;
  sensitivity: string;
  finalSeverity: string;
  algorithmSeverity: string;
  publisherStatedSeverity: string | null;
  classificationSource: string;
  ruleVersion: string;
  classifierVersion: string | null;
  revision: number;
  idempotencyKey: string;
  payloadSha256: string;
  payload: string;
  redactions: string;
  statusHistory: string;
  classificationHistory: string;
  mentionedEntityIds: string;
}

export function coldTierRow(e: ArchivedEvent, tier: "standard" | "restricted"): ColdTierRow {
  const c = e.classification;
  return {
    tenantId: e.tenantId ?? "",
    eventId: e.eventId,
    correlationId: e.correlationId,
    causationId: e.causationId,
    eventType: e.eventType,
    source: e.source,
    producer: e.producer,
    exchange: e.exchange,
    routingKey: e.routingKey,
    schemaVersion: e.schemaVersion,
    tier,
    status: e.status,
    occurredAt: e.occurredAt,
    ingestedAt: e.ingestedAt,
    archivedAt: e.archivedAt,
    expireAt: e.expireAt,
    sensitivity: c.sensitivity,
    finalSeverity: c.final_severity,
    algorithmSeverity: c.algorithm_severity,
    publisherStatedSeverity: c.publisher_stated_severity,
    classificationSource: c.classification_source,
    ruleVersion: c.rule_version,
    classifierVersion: c.classifier_version,
    revision: c.revision,
    idempotencyKey: e.idempotencyKey,
    payloadSha256: e.payloadSha256,
    payload: JSON.stringify(e.payload),
    redactions: JSON.stringify(e.redactions),
    statusHistory: JSON.stringify(e.statusHistory),
    classificationHistory: JSON.stringify(e.classificationHistory),
    mentionedEntityIds: JSON.stringify(e.mentionedEntityIds),
  };
}
