// ClassifiedSignalSaga (FR-COR-02, FR-COR-03; spec FR-COR-01-03-correlation §2.3). Stateless and idempotent:
//   classification.finalized of an external.* or doc.extraction.completed event at HIGH or CRITICAL
//     → (1) tenant status (registry, cached ≤ 60 s)
//     → (2) registry.resolveEntities(mentioned names, ≤ 50) → entity ids
//     → (3) registry.checkWatchlists(entity ids)
//     → (4) cases.reevaluateOpenCases(entity ids, the event, its severity): open cases on those entities get the
//           event as evidence and, when escalated or cleared, a new policy evaluation (≤ 100 cases)
//     → (5) per watchlisted entity without an open case: cases.openCase(DOCUMENT_RISK), idempotent by
//           doc-risk:{eventId}:{entityId}
// Every step is idempotent on the callee's side, so a redelivery or a later revision of the same event changes nothing.
// Failures surface as the kit's classes: dependency 5xx/timeout/breaker-open → TransientError (retry tiers, then DLQ);
// dependency 4xx → PermanentError (DLQ); a message that is not a finalized classification → PoisonMessageError.
// Only names and ids are passed on: no payload text.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";

export const CLASSIFIED_EVENT = "classification.finalized";
/** FR-COR-03 */
export const MAX_ENTITIES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SignalSeverity = "HIGH" | "CRITICAL";

export interface ReevaluationSummary {
  readonly matchedCases: number;
  readonly reevaluatedCases: number;
  readonly truncated: boolean;
  readonly entitiesWithOpenCases: readonly string[];
}

export interface OpenDocumentRiskCase {
  readonly tenantId: string;
  readonly caseType: "DOCUMENT_RISK";
  readonly severity: SignalSeverity;
  readonly triggerEventId: string;
  readonly primaryEntityIds: readonly string[];
  readonly openIdempotencyKey: string;
}

/** The saga's callees (typed internal clients, src/clients/). */
export interface ClassifiedSignalPorts {
  tenantStatus(tenantId: string): Promise<"ACTIVE" | "SUSPENDED" | "DEACTIVATED">;
  resolveEntities(tenantId: string, mentions: readonly string[]): Promise<readonly string[]>;
  watchlistedEntities(tenantId: string, entityIds: readonly string[]): Promise<readonly string[]>;
  reevaluateOpenCases(input: {
    tenantId: string;
    entityIds: readonly string[];
    triggerEventId: string;
    triggerFinalSeverity: SignalSeverity;
  }): Promise<ReevaluationSummary>;
  openDocumentRiskCase(input: OpenDocumentRiskCase): Promise<{ readonly id: string }>;
}

export type ClassifiedSignalOutcome =
  | { readonly outcome: "ignored"; readonly reason: "event_type" | "severity" }
  | { readonly outcome: "suppressed"; readonly tenantStatus: string }
  | { readonly outcome: "no_entities" }
  | {
      readonly outcome: "correlated";
      readonly entities: number;
      readonly reevaluatedCases: number;
      readonly openedCases: number;
    };

interface Signal {
  readonly tenantId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly severity: string;
  readonly mentions: readonly string[];
}

function signalOf(envelope: CanonicalEnvelope): Signal {
  if (envelope.eventType !== CLASSIFIED_EVENT) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `orchestrator.correlation.q received ${envelope.eventType}`);
  }
  if (envelope.tenantId === null) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CLASSIFIED_EVENT} without a tenant`);
  }
  const p = envelope.payload as {
    eventId?: unknown;
    eventType?: unknown;
    final_severity?: unknown;
    mentionedEntities?: unknown;
  };
  if (typeof p.eventId !== "string" || !UUID.test(p.eventId)) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CLASSIFIED_EVENT} payload lacks an eventId`);
  }
  if (typeof p.eventType !== "string" || typeof p.final_severity !== "string") {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${CLASSIFIED_EVENT} payload lacks its type or severity`);
  }
  const mentions = Array.isArray(p.mentionedEntities)
    ? [...new Set(p.mentionedEntities.filter((m): m is string => typeof m === "string").map((m) => m.trim()))].filter(
        (m) => m !== "" && m.length <= 500,
      )
    : [];
  return {
    tenantId: envelope.tenantId,
    eventId: p.eventId,
    eventType: p.eventType,
    severity: p.final_severity,
    mentions,
  };
}

/** FR-COR-02: the event types that carry a signal. */
export function isSignalType(eventType: string): boolean {
  return eventType.startsWith("external.") || eventType === "doc.extraction.completed";
}

const isSignalSeverity = (s: string): s is SignalSeverity => s === "HIGH" || s === "CRITICAL";

export class ClassifiedSignalSaga {
  constructor(
    private readonly ports: ClassifiedSignalPorts,
    private readonly logger: Logger,
    private readonly truncated: (what: "entities" | "cases", count: number) => void,
  ) {}

  async run(envelope: CanonicalEnvelope): Promise<ClassifiedSignalOutcome> {
    const signal = signalOf(envelope);
    if (!isSignalType(signal.eventType)) return { outcome: "ignored", reason: "event_type" };
    const severity = signal.severity;
    if (!isSignalSeverity(severity)) return { outcome: "ignored", reason: "severity" };
    const log = { tenantId: signal.tenantId, eventId: signal.eventId };
    const status = await this.ports.tenantStatus(signal.tenantId);
    if (status !== "ACTIVE") {
      this.logger.warn({ ...log, tenantStatus: status }, "correlation.signal.suppressed");
      return { outcome: "suppressed", tenantStatus: status };
    }
    let mentions = signal.mentions;
    if (mentions.length > MAX_ENTITIES) {
      this.truncated("entities", mentions.length - MAX_ENTITIES);
      this.logger.warn({ ...log, mentions: mentions.length, kept: MAX_ENTITIES }, "correlation.truncated");
      mentions = mentions.slice(0, MAX_ENTITIES);
    }
    if (mentions.length === 0) return this.done(log, { outcome: "no_entities" });
    const entityIds = [...new Set(await this.ports.resolveEntities(signal.tenantId, mentions))].slice(0, MAX_ENTITIES);
    if (entityIds.length === 0) return this.done(log, { outcome: "no_entities" });

    const watchlisted = await this.ports.watchlistedEntities(signal.tenantId, entityIds);
    const summary = await this.ports.reevaluateOpenCases({
      tenantId: signal.tenantId,
      entityIds,
      triggerEventId: signal.eventId,
      triggerFinalSeverity: severity,
    });
    if (summary.truncated) {
      this.truncated("cases", summary.matchedCases - 100);
      this.logger.warn({ ...log, matchedCases: summary.matchedCases, kept: 100 }, "correlation.truncated");
    }
    const withCase = new Set(summary.entitiesWithOpenCases);
    let opened = 0;
    for (const entityId of [...new Set(watchlisted)].filter((id) => entityIds.includes(id) && !withCase.has(id))) {
      await this.ports.openDocumentRiskCase({
        tenantId: signal.tenantId,
        caseType: "DOCUMENT_RISK",
        severity,
        triggerEventId: signal.eventId,
        primaryEntityIds: [entityId],
        openIdempotencyKey: `doc-risk:${signal.eventId}:${entityId}`,
      });
      opened++;
    }
    return this.done(log, {
      outcome: "correlated",
      entities: entityIds.length,
      reevaluatedCases: summary.reevaluatedCases,
      openedCases: opened,
    });
  }

  private done(log: Record<string, string>, outcome: ClassifiedSignalOutcome): ClassifiedSignalOutcome {
    this.logger.info({ ...log, ...outcome }, "correlation.signal");
    return outcome;
  }
}
