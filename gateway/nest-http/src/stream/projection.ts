// SSE projections (FR-SSE-01; spec FR-SSE-01-02-streaming §2.3): the public wire shape of a streamed event — ids, type,
// status, severity and timestamps only, never payload bodies. A transport mapping like common/mappers: the filter
// applies the tenant and the §1.4 sensitivity already stamped by the producers; it decides nothing new.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";

export type Projection = Readonly<Record<string, string | number | null>>;

type Payload = Readonly<Record<string, unknown>>;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Only keys with a value: an optional field the producer left out stays out of the frame. */
function compact(fields: Record<string, string | number | null>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== null) out[k] = v;
  return out;
}

function subject(eventType: string, p: Payload): Record<string, string | number> | undefined {
  if (eventType.startsWith("case.")) {
    return compact({
      caseId: str(p["caseId"]),
      caseNumber: str(p["caseNumber"]),
      type: str(p["type"]),
      status: str(p["to"]),
      from: str(p["from"]),
      severity: str(p["severity"]),
      version: num(p["version"]),
    });
  }
  switch (eventType) {
    case "file.status.changed":
      return compact({ fileId: str(p["fileId"]), status: str(p["to"]), from: str(p["from"]) });
    case "classification.finalized":
      return compact({
        subjectEventId: str(p["eventId"]),
        subjectEventType: str(p["eventType"]),
        severity: str(p["final_severity"]),
        sensitivity: str(p["sensitivity"]),
        revision: num(p["revision"]),
      });
    case "doc.extraction.completed":
      return compact({ fileId: str(p["fileId"]), status: "COMPLETED", extractorVersion: str(p["extractorVersion"]) });
    case "doc.extraction.review_required":
      return compact({
        fileId: str(p["fileId"]),
        status: "REVIEW_REQUIRED",
        extractorVersion: str(p["extractorVersion"]),
      });
    case "risk.evaluation.recorded":
      return compact({
        evaluationId: str(p["evaluationId"]),
        transactionId: str(p["transactionId"]),
        band: str(p["band"]),
        caseId: str(p["caseId"]),
      });
    default:
      return undefined;
  }
}

export type SkipReason = "other_tenant" | "restricted" | "unknown_type";

/** Whether `envelope` may reach a stream of `tenantId` (§2.2 step 5), and why not. */
export function skipReason(envelope: CanonicalEnvelope, tenantId: string): SkipReason | undefined {
  if (envelope.tenantId === null || envelope.tenantId.toLowerCase() !== tenantId.toLowerCase()) return "other_tenant";
  const payload = (envelope.payload ?? {}) as Payload;
  if (envelope.classification.sensitivity === "RESTRICTED" || payload["sensitivity"] === "RESTRICTED") {
    return "restricted";
  }
  return undefined;
}

/** The projection of `envelope`, or undefined for an event type the stream does not carry. */
export function project(envelope: CanonicalEnvelope): Projection | undefined {
  const fields = subject(envelope.eventType, (envelope.payload ?? {}) as Payload);
  if (fields === undefined) return undefined;
  return {
    eventId: envelope.eventId,
    eventType: envelope.eventType,
    occurredAt: envelope.occurredAt,
    correlationId: envelope.correlationId,
    ...fields,
  };
}
