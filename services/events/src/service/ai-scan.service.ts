// runAiScan and sweepPendingScans (FR-CLS-03, FR-CLS-05, FR-CLS-06; §1.4.3).
//
// runAiScan: a classification.scan.requested message names an archived event and the revision it was requested for.
//   The scanner is shown the event's redacted text fields; its result is applied elevate-only (domain/stage2) and
//   the event is patched in one Mongo transaction that holds only while the revision is unchanged: status
//   RULE_SCANNED → AI_SCANNED → CLASSIFIED, histories appended, classification.finalized enqueued, and N-02 when the
//   event became RESTRICTED or CRITICAL. A result that raises sensitivity to RESTRICTED moves the record to the
//   restricted tier in the same transaction. A second result for the same revision finds the revision changed and
//   does nothing (NFR-02).
//
// Degradation (FR-CLS-06): the event is never blocked on the scanner. It stays RULE_SCANNED with the rule result as
//   its final severity and pendingAiScan set. An open circuit is not retried at all; any other transient failure
//   uses the queue's retry tiers, and when they are spent the message is acknowledged, not dead-lettered: the
//   15-minute sweep asks again for events up to 24 h old. A scanner outage therefore fills no dead-letter queue.
//
// An analyst override is final: an OVERRIDDEN event is not pending and is left alone.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { DomainError, PermanentError, TransientError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { getMeter } from "@aegispulse/ts-platform/telemetry";
import type { MongoClient } from "mongodb";
import { RESOLVER_VERSION } from "../domain/classification/severity-resolver.js";
import { applyScan, scanFields, type ScanResult } from "../domain/classification/stage2.js";
import { expireAt } from "../domain/retention.js";
import type { ArchivedEvent, ArchiveRepository, Tier } from "../db/archive.repository.js";
import type { MongoOutboxRepository } from "../db/outbox.repository.js";
import { classificationFinalized, restrictedOrCriticalNotice, scanRequested } from "./events.js";
import { classificationStages } from "./metrics.js";

export interface ScanRequest {
  readonly tenantId: string;
  readonly eventId: string;
  readonly revision: number;
  readonly eventType: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** scanner.scan (10 s, circuit breaker). Throws TransientError (code CIRCUIT_OPEN when the breaker is open). */
export interface ScannerPort {
  scan(request: ScanRequest): Promise<ScanResult>;
}

export interface AiScanDeps {
  readonly client: MongoClient;
  readonly archive: ArchiveRepository;
  readonly outbox: MongoOutboxRepository;
  readonly scanner: ScannerPort;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => Date;
}

export type AiScanOutcome =
  /** Patched with the scan result (it may or may not have counted). */
  | "classified"
  /** Nothing to scan, or the scanner refused the request for good: finalized with the rule result. */
  | "finalized-by-rules"
  /** Not pending any more, another revision, or unknown: a repeat or a stale request. */
  | "skipped"
  /** The scanner could not answer: left pending for the sweep. */
  | "deferred";

export const SWEEP_MAX_AGE_MS = 24 * 3_600_000;
/** A request this young is still on its way through the queue and its retry tiers; the sweep leaves it alone. */
export const SWEEP_MIN_AGE_MS = 2 * 60_000;
export const SWEEP_BATCH = 500;

export class AiScanService {
  private readonly now: () => Date;
  private readonly outcomes = getMeter().createCounter("aegispulse_ai_scans_total", {
    description: "Stage 2 scan requests by outcome",
  });
  private readonly stages = classificationStages();

  constructor(private readonly deps: AiScanDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  /** `retriesLeft` is what the queue still offers after this delivery (0 on the last one). */
  async runAiScan(
    input: { tenantId: string; eventId: string; revision: number },
    delivery: { retriesLeft: number },
  ): Promise<AiScanOutcome> {
    const outcome = await this.run(input, delivery);
    this.outcomes.add(1, { outcome });
    return outcome;
  }

  private async run(
    input: { tenantId: string; eventId: string; revision: number },
    delivery: { retriesLeft: number },
  ): Promise<AiScanOutcome> {
    const found = await this.findPending(input.tenantId, input.eventId);
    if (found?.event.classification.revision !== input.revision) return "skipped";
    const { tier, event } = found;

    const fields = scanFields(event.payload);
    if (Object.keys(fields).length === 0) return this.patch(tier, event, undefined);

    let result: ScanResult;
    try {
      result = await this.deps.scanner.scan({
        tenantId: input.tenantId,
        eventId: event.eventId,
        revision: input.revision,
        eventType: event.eventType,
        fields,
      });
    } catch (error: unknown) {
      if (error instanceof TransientError) {
        const open = error.code === "CIRCUIT_OPEN";
        if (!open && delivery.retriesLeft > 0) throw error; // the queue's next tier
        this.deps.logger.warn(
          { tenantId: input.tenantId, eventId: event.eventId, code: error.code, circuitOpen: open },
          "event.ai_scan.deferred",
        );
        return "deferred";
      }
      if (error instanceof PermanentError) {
        // The scanner will never accept this request. Waiting changes nothing, so the rule result becomes final.
        this.deps.logger.warn(
          { tenantId: input.tenantId, eventId: event.eventId, code: error.code },
          "event.ai_scan.refused",
        );
        return this.patch(tier, event, undefined);
      }
      throw error;
    }
    return this.patch(tier, event, result);
  }

  /** Scheduler action, every 15 min: asks again for events still pending after a scanner outage (FR-CLS-06). */
  async sweepPendingScans(
    principal: Principal,
  ): Promise<{ processedCount: number; startedAt: Date; finishedAt: Date }> {
    if (principal.kind !== "service") throw new DomainError("FORBIDDEN", "this action is run by the scheduler");
    const startedAt = this.now();
    const from = new Date(startedAt.getTime() - SWEEP_MAX_AGE_MS);
    const to = new Date(startedAt.getTime() - SWEEP_MIN_AGE_MS);
    const pending = await this.deps.archive.findPendingScans(from, to, SWEEP_BATCH);
    for (const event of pending) {
      await this.deps.client.withSession((session) =>
        session.withTransaction(() => this.deps.outbox.enqueue(session, scanRequested(this.deps.version, event))),
      );
    }
    this.deps.logger.info({ requested: pending.length, batch: SWEEP_BATCH }, "event.ai_scan.sweep");
    return { processedCount: pending.length, startedAt, finishedAt: this.now() };
  }

  private async findPending(tenantId: string, eventId: string): Promise<{ tier: Tier; event: ArchivedEvent } | null> {
    for (const tier of ["standard", "restricted"] as const) {
      const event = await this.deps.archive.find(tier, tenantId, eventId);
      if (event !== null) return event.status === "RULE_SCANNED" && event.pendingAiScan ? { tier, event } : null;
    }
    return null;
  }

  /** `scan` undefined: no Stage 2 result exists for this event, and the rule result is made final. */
  private async patch(tier: Tier, current: ArchivedEvent, scan: ScanResult | undefined): Promise<AiScanOutcome> {
    const at = this.now();
    const c = current.classification;
    const next = scan === undefined ? finalizedByRules(current, at) : scanned(current, scan, at);
    const becameRestricted = tier === "standard" && next.classification.sensitivity === "RESTRICTED";
    if (becameRestricted) next.expireAt = expireAt(next.archivedAt, "restricted", 0);
    const becameCritical = c.final_severity !== "CRITICAL" && next.classification.final_severity === "CRITICAL";

    const done = await this.deps.client.withSession((session) =>
      session.withTransaction(async () => {
        const ok = becameRestricted
          ? await this.deps.archive.moveToRestricted(session, c.revision, next)
          : await this.deps.archive.replaceIfRevision(session, tier, c.revision, next);
        if (!ok) return false;
        await this.deps.outbox.enqueue(session, classificationFinalized(this.deps.version, next), at);
        if (becameRestricted || becameCritical) {
          await this.deps.outbox.enqueue(session, restrictedOrCriticalNotice(this.deps.version, next), at);
        }
        return true;
      }),
    );
    if (!done) return "skipped"; // another result or an override got there first
    if (scan !== undefined)
      this.stages.add(1, { stage: "AI_SCANNER", source: next.classification.classification_source });
    this.deps.logger.info(
      {
        tenantId: next.tenantId,
        eventId: next.eventId,
        eventType: next.eventType,
        source: next.classification.classification_source,
        sensitivity: next.classification.sensitivity,
        algorithmSeverity: next.classification.algorithm_severity,
        finalSeverity: next.classification.final_severity,
        confidence: scan?.confidence ?? null,
        classifierVersion: scan?.classifierVersion ?? null,
        movedToRestricted: becameRestricted,
      },
      "event.ai_scan.classified",
    );
    return scan === undefined ? "finalized-by-rules" : "classified";
  }
}

/** The rule result made final: no Stage 2 result exists for this event. */
function finalizedByRules(current: ArchivedEvent, at: Date): ArchivedEvent {
  return {
    ...current,
    classification: { ...current.classification, revision: current.classification.revision + 1 },
    status: "CLASSIFIED",
    statusHistory: [...current.statusHistory, { status: "CLASSIFIED", at, by: RESOLVER_VERSION }],
    pendingAiScan: false,
  };
}

/** The event with a Stage 2 result recorded and, when it counts, applied (elevate-only, domain/stage2). */
function scanned(current: ArchivedEvent, scan: ScanResult, at: Date): ArchivedEvent {
  const c = current.classification;
  const rule = current.classificationHistory.find((h) => h.stage === "RULES");
  const applied = applyScan(
    {
      ruleSeverity: rule?.severity ?? c.algorithm_severity,
      sensitivity: c.sensitivity,
      categories: c.categories,
      publisher: c.publisher_stated_severity,
      trustedSource: c.source_trust_level === "TRUSTED",
    },
    scan,
  );
  return {
    ...current,
    classification: {
      ...c,
      sensitivity: applied.sensitivity,
      categories: applied.categories,
      algorithm_severity: applied.algorithm,
      algorithm_confidence: scan.confidence,
      final_severity: applied.final,
      classification_source: applied.source,
      classifier_version: scan.classifierVersion,
      revision: c.revision + 1,
    },
    status: "CLASSIFIED",
    statusHistory: [
      ...current.statusHistory,
      { status: "AI_SCANNED", at, by: scan.classifierVersion },
      { status: "CLASSIFIED", at, by: RESOLVER_VERSION },
    ],
    classificationHistory: [
      ...current.classificationHistory,
      {
        stage: "AI_SCANNER",
        source: "AI_SCANNER",
        sensitivity: scan.sensitivity,
        severity: scan.severity,
        confidence: scan.confidence,
        version: scan.classifierVersion,
        at,
      },
    ],
    pendingAiScan: false,
  };
}
