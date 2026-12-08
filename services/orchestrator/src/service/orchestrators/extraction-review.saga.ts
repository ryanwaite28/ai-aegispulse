// ExtractionReviewSaga (FR-DOC-04, FR-CASE-01; spec FR-DOC-04-extraction-review-saga). Stateless and idempotent:
//   doc.extraction.review_required → (1) tenant settings (registry, cached ≤ 60 s, FR-TEN-08)
//                                  → (2) cases.openCase(EXTRACTION_REVIEW), idempotent by
//                                        extraction-review:{fileId}:{extractorVersion}
// A tenant that is not ACTIVE gets no case (FR-TEN-02): the event is acknowledged and a warning is logged.
// Failures surface as the kit's classes: dependency 5xx/timeout/breaker-open → TransientError (retry tiers, then DLQ);
// dependency 4xx → PermanentError (DLQ); an event that is not a review request → PoisonMessageError.
// The payload's text excerpt, entities and red flags are not copied anywhere: the case points at the file.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";

export const EXTRACTION_REVIEW_EVENT = "doc.extraction.review_required";
/** A review is a data-quality task, not a risk signal: it opens at the lowest severity and policy evaluation may raise it. */
export const EXTRACTION_REVIEW_SEVERITY = "LOW";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[a-z0-9][a-z0-9.-]{0,63}$/;

export interface OpenedCase {
  readonly id: string;
  readonly caseNumber: string;
  readonly status: string;
}

export interface OpenReviewCase {
  readonly tenantId: string;
  readonly caseType: "EXTRACTION_REVIEW";
  readonly severity: typeof EXTRACTION_REVIEW_SEVERITY;
  readonly triggerEventId: string;
  readonly triggerFileId: string;
  readonly openIdempotencyKey: string;
}

/** The saga's callees (typed internal clients, src/clients/). */
export interface ExtractionReviewPorts {
  tenantStatus(tenantId: string): Promise<"ACTIVE" | "SUSPENDED" | "DEACTIVATED">;
  openCase(input: OpenReviewCase): Promise<OpenedCase>;
}

export type ExtractionReviewOutcome =
  | { readonly outcome: "opened"; readonly caseId: string }
  | { readonly outcome: "suppressed"; readonly tenantStatus: string };

function reviewRequest(envelope: CanonicalEnvelope): { tenantId: string; fileId: string; extractorVersion: string } {
  if (envelope.eventType !== EXTRACTION_REVIEW_EVENT) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `orchestrator.review.q received ${envelope.eventType}`);
  }
  if (envelope.tenantId === null) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${EXTRACTION_REVIEW_EVENT} without a tenant`);
  }
  const p = envelope.payload as { fileId?: unknown; extractorVersion?: unknown };
  if (typeof p.fileId !== "string" || !UUID.test(p.fileId)) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${EXTRACTION_REVIEW_EVENT} payload lacks a fileId`);
  }
  if (typeof p.extractorVersion !== "string" || !VERSION.test(p.extractorVersion)) {
    throw new PoisonMessageError("ENVELOPE_INVALID", `${EXTRACTION_REVIEW_EVENT} payload lacks an extractorVersion`);
  }
  return { tenantId: envelope.tenantId, fileId: p.fileId, extractorVersion: p.extractorVersion };
}

export class ExtractionReviewSaga {
  constructor(
    private readonly ports: ExtractionReviewPorts,
    private readonly logger: Logger,
  ) {}

  async run(envelope: CanonicalEnvelope): Promise<ExtractionReviewOutcome> {
    const { tenantId, fileId, extractorVersion } = reviewRequest(envelope);
    const tenantStatus = await this.ports.tenantStatus(tenantId);
    if (tenantStatus !== "ACTIVE") {
      this.logger.warn(
        { tenantId, eventId: envelope.eventId, fileId, tenantStatus },
        "extraction review case suppressed: tenant not active",
      );
      return { outcome: "suppressed", tenantStatus };
    }
    const opened = await this.ports.openCase({
      tenantId,
      caseType: "EXTRACTION_REVIEW",
      severity: EXTRACTION_REVIEW_SEVERITY,
      triggerEventId: envelope.eventId,
      triggerFileId: fileId,
      openIdempotencyKey: `extraction-review:${fileId}:${extractorVersion}`,
    });
    this.logger.info(
      {
        tenantId,
        eventId: envelope.eventId,
        fileId,
        extractorVersion,
        caseId: opened.id,
        caseNumber: opened.caseNumber,
      },
      "extraction review case open",
    );
    return { outcome: "opened", caseId: opened.id };
  }
}
