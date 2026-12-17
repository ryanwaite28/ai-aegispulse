"""Fact rows from domain events (FR-INTEL-01). Pure: one validated envelope in, one fact row out (or none).

Every fact is keyed by the source event's ``eventId``, so ingesting an event twice stores it once. Latencies come from
the envelope's own times, and for classifications from the classified event's times the payload carries.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.events.case_disposition_recorded_v1_schema import CaseDispositionRecordedPayloadV1
from aegis_contracts.events.case_escalated_v1_schema import CaseEscalatedPayloadV1
from aegis_contracts.events.case_evidence_attached_v1_schema import CaseEvidenceAttachedPayloadV1
from aegis_contracts.events.case_opened_v1_schema import CaseOpenedPayloadV1
from aegis_contracts.events.case_resolved_v1_schema import CaseResolvedPayloadV1
from aegis_contracts.events.case_transitioned_v1_schema import CaseTransitionedPayloadV1
from aegis_contracts.events.classification_finalized_v1_schema import ClassificationFinalizedPayloadV1
from aegis_contracts.events.classification_overridden_v1_schema import ClassificationOverriddenPayloadV1
from aegis_contracts.events.doc_extraction_completed_v1_schema import DocExtractionCompletedPayloadV1
from aegis_contracts.events.doc_extraction_review_required_v1_schema import DocExtractionReviewRequiredPayloadV1
from aegis_contracts.events.file_status_changed_v1_schema import FileStatusChangedPayloadV1
from aegis_contracts.events.risk_evaluation_recorded_v1_schema import RiskEvaluationRecordedPayloadV1

# Older finalized events (before the payload carried it) have no rule version; the column is NOT NULL.
UNKNOWN_RULE_VERSION = "unknown"

TABLES = (
    "fact_risk_scores",
    "fact_classifications",
    "fact_extractions",
    "fact_case_events",
    "fact_file_status",
)

CASE_PAYLOADS: dict[str, type[Any]] = {
    "case.opened": CaseOpenedPayloadV1,
    "case.transitioned": CaseTransitionedPayloadV1,
    "case.escalated": CaseEscalatedPayloadV1,
    "case.resolved": CaseResolvedPayloadV1,
    "case.disposition.recorded": CaseDispositionRecordedPayloadV1,
    "case.evidence.attached": CaseEvidenceAttachedPayloadV1,
}
EXTRACTION_PAYLOADS: dict[str, tuple[type[Any], str]] = {
    "doc.extraction.completed": (DocExtractionCompletedPayloadV1, "COMPLETED"),
    "doc.extraction.review_required": (DocExtractionReviewRequiredPayloadV1, "REVIEW_REQUIRED"),
}


@dataclass(frozen=True, slots=True)
class Fact:
    table: str
    row: dict[str, Any]


@dataclass(frozen=True, slots=True)
class OverrideFact:
    """An override copies the subject's latest classification fact (the payload carries only what changed)."""

    event_id: uuid.UUID
    tenant_id: uuid.UUID
    subject_event_id: uuid.UUID
    final_severity: str | None
    occurred_at: datetime


class UnknownFactError(Exception):
    """The event type is bound to the fact queue but records no fact (acknowledged and counted)."""


INT_MAX = 2**31 - 1
"""§7.5 latency columns are INT: about 24.8 days in milliseconds."""


def _ms(later: datetime | None, earlier: datetime | None) -> int | None:
    """Milliseconds from `earlier` to `later`, never negative. A gap that does not fit the INT column (an event
    reported more than ~24.8 days after it occurred, e.g. a backfill, or a producer's far-past `occurredAt`) is
    recorded as unknown (None): it says nothing about pipeline latency, and it must not dead-letter the fact
    (fuzz run 7: `occurredAt` 1876 → NumericValueOutOfRange)."""
    if later is None or earlier is None:
        return None
    ms = max(0, round((later - earlier).total_seconds() * 1000))
    return ms if ms <= INT_MAX else None


def _value(v: Any) -> Any:
    """Enum members and root models to their plain values."""
    if v is None:
        return None
    if hasattr(v, "root"):
        return _value(v.root)
    if hasattr(v, "value"):
        return v.value
    return v


def _uuid(v: Any) -> uuid.UUID:
    return uuid.UUID(str(_value(v)))


def _uuids(values: Any) -> list[uuid.UUID]:
    return [_uuid(v) for v in (values or [])]


def fact_of(envelope: CanonicalEnvelope) -> Fact | OverrideFact:
    """The fact an event records. Raises ``UnknownFactError`` for an event type that records none, and pydantic's
    ``ValidationError`` for a payload that does not match its contract."""
    event_type = envelope.eventType
    if envelope.tenantId is None:
        raise UnknownFactError(f"{event_type} without a tenant")
    base = {
        "event_id": uuid.UUID(envelope.eventId.root),
        "tenant_id": uuid.UUID(envelope.tenantId.root),
        "occurred_at": envelope.occurredAt,
    }
    payload = envelope.payload
    if event_type == "risk.evaluation.recorded":
        r = RiskEvaluationRecordedPayloadV1.model_validate(payload)
        return Fact(
            "fact_risk_scores",
            {
                **base,
                "evaluation_id": _uuid(r.evaluationId),
                "score": r.score,
                "band": _value(r.band),
                "model_version": _value(r.modelVersion),
                "entity_ids": _uuids(r.entityIds),
                # The payload does not carry the transaction's occurredAt (spec: open item), so no latency yet.
                "latency_ms": None,
            },
        )
    if event_type == "classification.finalized":
        c = ClassificationFinalizedPayloadV1.model_validate(payload)
        return Fact(
            "fact_classifications",
            {
                **base,
                "subject_event_id": _uuid(c.eventId),
                "subject_event_type": _value(c.eventType),
                "source": _value(c.subjectSource) or envelope.source,
                "publisher_stated_severity": _value(c.publisher_stated_severity),
                "algorithm_severity": _value(c.algorithm_severity),
                "final_severity": _value(c.final_severity),
                "algorithm_confidence": None if c.algorithm_confidence is None else round(c.algorithm_confidence, 3),
                "classification_source": _value(c.source) or "RULES",
                "classifier_version": _value(c.classifier_version),
                "rule_version": _value(c.rule_version) or UNKNOWN_RULE_VERSION,
                "overridden": False,
                "categories": sorted({str(_value(x)) for x in c.categories}),
                "entity_ids": _uuids(c.mentionedEntityIds),
                "ingest_latency_ms": _ms(c.subjectIngestedAt, c.subjectOccurredAt),
                "archive_latency_ms": _ms(c.subjectArchivedAt, c.subjectIngestedAt),
            },
        )
    if event_type == "classification.overridden":
        o = ClassificationOverriddenPayloadV1.model_validate(payload)
        return OverrideFact(
            event_id=uuid.UUID(envelope.eventId.root),
            tenant_id=uuid.UUID(envelope.tenantId.root),
            subject_event_id=_uuid(o.eventId),
            final_severity=_value(o.after.final_severity),
            occurred_at=envelope.occurredAt,
        )
    if event_type in EXTRACTION_PAYLOADS:
        model, status = EXTRACTION_PAYLOADS[event_type]
        x = model.model_validate(payload)
        return Fact(
            "fact_extractions",
            {
                **base,
                "file_id": _uuid(x.fileId),
                "extractor_version": _value(x.extractorVersion),
                "result_status": status,
                "confidence": round(float(x.confidence), 3),
                "entity_count": len(x.mentionedEntities),
                "red_flag_count": len(x.redFlags),
                "processing_ms": None,
            },
        )
    if event_type == "file.status.changed":
        f = FileStatusChangedPayloadV1.model_validate(payload)
        return Fact(
            "fact_file_status",
            {**base, "file_id": _uuid(f.fileId), "from_status": _value(f.from_), "to_status": _value(f.to)},
        )
    if event_type in CASE_PAYLOADS:
        k = CASE_PAYLOADS[event_type].model_validate(payload)
        return Fact(
            "fact_case_events",
            {
                **base,
                "case_id": _uuid(k.caseId),
                "case_type": _value(k.type),
                "event_type": event_type,
                "to_status": _value(getattr(k, "to", None)),
                "severity": _value(getattr(k, "severity", None)),
                "disposition": _value(getattr(k, "disposition", None)),
                "model_versions": [str(_value(v)) for v in (getattr(k, "modelVersions", None) or [])],
                "rule_versions": [str(_value(v)) for v in (getattr(k, "ruleVersions", None) or [])],
                "policy_version": _value(getattr(k, "policyVersion", None)),
                "entity_ids": _uuids(getattr(k, "entityIds", None)),
            },
        )
    raise UnknownFactError(f"{event_type} records no fact")
