// CaseCorrelationSaga (FR-COR-01, FR-COR-03; spec FR-COR-01-03-correlation). Stateless and idempotent:
//   correlation.requested (a case escalated to HIGH or above) → (1) tenant status (registry, cached ≤ 60 s)
//     → (2) events.searchEventsForEntities(entityIds ≤ 50, external.* and doc.extraction.completed, since now − 30 d)
//     → (3) keep final_severity ≥ MEDIUM, newest first, at most 20
//     → (4) cases.attachEvidence(caseId, those events)
// attachEvidence is idempotent by (caseId, evidenceType, evidenceRef), so a redelivery attaches nothing new.
// Failures surface as the kit's classes: dependency 5xx/timeout/breaker-open → TransientError (retry tiers, then DLQ);
// dependency 4xx → PermanentError (DLQ); an event that is not a correlation request → PoisonMessageError.
// Only ids, types, severities and times are passed on: no event payload is read or copied.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";

export const CORRELATION_REQUEST_EVENT = "correlation.requested";
/** FR-COR-01: the event types a case is correlated with. */
export const CORRELATED_TYPES = ["external.*", "doc.extraction.completed"] as const;
/** FR-COR-01: the lookback. A request may ask for less, never for more. */
export const LOOKBACK_DAYS = 30;
/** FR-COR-01: at most this many items are attached. */
export const MAX_EVIDENCE = 20;
/** FR-COR-03: entities per request. */
export const MAX_ENTITIES = 50;
/** Events asked for, so that 20 remain after the severity filter in all but extreme cases. */
const SEARCH_LIMIT = 100;

const SEVERITY_RANK: Readonly<Record<Severity, number>> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const isSeverity = (s: string | undefined): s is Severity => s !== undefined && Object.hasOwn(SEVERITY_RANK, s);
const MEDIUM_RANK = 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CorrelatedEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly source?: string | undefined;
  readonly occurredAt: string;
  readonly classification?: { readonly final_severity?: string | undefined } | undefined;
}

export type Severity = "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface EvidenceItem {
  readonly evidenceType: "EVENT";
  readonly evidenceRef: string;
  readonly finalSeverity: Severity;
  readonly summary: { readonly eventType: string; readonly occurredAt: string; readonly source?: string };
}

export interface AttachResult {
  readonly caseId: string;
  readonly attached: number;
  readonly duplicates: number;
}

/** The saga's callees (typed internal clients, src/clients/). */
export interface CaseCorrelationPorts {
  tenantStatus(tenantId: string): Promise<"ACTIVE" | "SUSPENDED" | "DEACTIVATED">;
  searchEventsForEntities(input: {
    tenantId: string;
    entityIds: readonly string[];
    eventTypes: readonly string[];
    since: string;
    limit: number;
  }): Promise<readonly CorrelatedEvent[]>;
  attachEvidence(input: { tenantId: string; caseId: string; items: readonly EvidenceItem[] }): Promise<AttachResult>;
}

export type CaseCorrelationOutcome =
  | { readonly outcome: "attached"; readonly attached: number; readonly duplicates: number }
  | { readonly outcome: "nothing_found" }
  | { readonly outcome: "suppressed"; readonly tenantStatus: string };

interface CorrelationRequest {
  readonly tenantId: string;
  readonly caseId: string;
  readonly entityIds: readonly string[];
  readonly lookbackDays: number;
}

function requestOf(envelope: CanonicalEnvelope): CorrelationRequest {
  if (envelope.eventType !== CORRELATION_REQUEST_EVENT) {
    throw new PoisonMessageError(
      "ENVELOPE_INVALID",
      `orchestrator.correlation-request.q received ${envelope.eventType}`,
    );
  }
  if (envelope.tenantId === null) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CORRELATION_REQUEST_EVENT} without a tenant`);
  }
  const p = envelope.payload as { caseId?: unknown; entityIds?: unknown; lookbackDays?: unknown };
  if (typeof p.caseId !== "string" || !UUID.test(p.caseId)) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CORRELATION_REQUEST_EVENT} payload lacks a caseId`);
  }
  if (
    !Array.isArray(p.entityIds) ||
    !p.entityIds.every((id): id is string => typeof id === "string" && UUID.test(id))
  ) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CORRELATION_REQUEST_EVENT} payload has invalid entityIds`);
  }
  const days = typeof p.lookbackDays === "number" && Number.isInteger(p.lookbackDays) ? p.lookbackDays : LOOKBACK_DAYS;
  return {
    tenantId: envelope.tenantId,
    caseId: p.caseId,
    entityIds: [...new Set(p.entityIds)],
    lookbackDays: Math.min(Math.max(days, 1), LOOKBACK_DAYS),
  };
}

/** FR-COR-01: final_severity ≥ MEDIUM, newest first, at most 20. */
export function evidenceFrom(events: readonly CorrelatedEvent[]): EvidenceItem[] {
  return events
    .flatMap((e) => {
      const severity = e.classification?.final_severity;
      return isSeverity(severity) && SEVERITY_RANK[severity] >= MEDIUM_RANK ? [{ event: e, severity }] : [];
    })
    .toSorted(
      (a, b) =>
        Date.parse(b.event.occurredAt) - Date.parse(a.event.occurredAt) ||
        a.event.eventId.localeCompare(b.event.eventId),
    )
    .slice(0, MAX_EVIDENCE)
    .map(({ event: e, severity }) => ({
      evidenceType: "EVENT",
      evidenceRef: e.eventId,
      finalSeverity: severity,
      summary: {
        eventType: e.eventType,
        occurredAt: e.occurredAt,
        ...(e.source === undefined ? {} : { source: e.source }),
      },
    }));
}

export class CaseCorrelationSaga {
  constructor(
    private readonly ports: CaseCorrelationPorts,
    private readonly logger: Logger,
    private readonly truncated: (count: number) => void,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(envelope: CanonicalEnvelope): Promise<CaseCorrelationOutcome> {
    const request = requestOf(envelope);
    const log = { tenantId: request.tenantId, caseId: request.caseId };
    const status = await this.ports.tenantStatus(request.tenantId);
    if (status !== "ACTIVE") {
      this.logger.warn({ ...log, tenantStatus: status }, "correlation.case.suppressed");
      return { outcome: "suppressed", tenantStatus: status };
    }
    if (request.entityIds.length === 0) return this.done(log, { outcome: "nothing_found" });
    const entityIds = request.entityIds.slice(0, MAX_ENTITIES);
    if (request.entityIds.length > MAX_ENTITIES) {
      // FR-COR-03: the excess is logged and counted, never silently dropped.
      this.truncated(request.entityIds.length - MAX_ENTITIES);
      this.logger.warn({ ...log, entities: request.entityIds.length, kept: MAX_ENTITIES }, "correlation.truncated");
    }
    const since = new Date(this.now().getTime() - request.lookbackDays * 86_400_000).toISOString();
    const events = await this.ports.searchEventsForEntities({
      tenantId: request.tenantId,
      entityIds,
      eventTypes: CORRELATED_TYPES,
      since,
      limit: SEARCH_LIMIT,
    });
    const items = evidenceFrom(events);
    if (items.length === 0) return this.done(log, { outcome: "nothing_found" });
    const result = await this.ports.attachEvidence({ tenantId: request.tenantId, caseId: request.caseId, items });
    return this.done(log, { outcome: "attached", attached: result.attached, duplicates: result.duplicates });
  }

  private done(log: Record<string, string>, outcome: CaseCorrelationOutcome): CaseCorrelationOutcome {
    this.logger.info({ ...log, ...outcome }, "correlation.case");
    return outcome;
  }
}
