"""FR-INTEL-01: domain events map to fact rows (pure)."""

import sys
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from intel_envelopes import envelope, finalized, payload

from aegis_intel.domain.facts import Fact, OverrideFact, UnknownFactError, fact_of

TENANT = uuid.UUID("7d1c0a2e-0000-4000-8000-000000000001")
T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


def _fact(event_type: str, body: dict[str, object] | None = None) -> Fact:
    fact = fact_of(envelope(event_type, TENANT, body, T0))
    assert isinstance(fact, Fact)
    return fact


def test_fr_intel_01_classification_fact_carries_lineage_versions_and_latencies() -> None:
    subject = uuid.uuid4()
    fact = _fact("classification.finalized", finalized(subject, T0))
    row = fact.row
    assert fact.table == "fact_classifications"
    assert row["tenant_id"] == TENANT
    assert row["subject_event_id"] == subject
    assert row["subject_event_type"] == "external.regulatory.published"
    assert row["source"] == "connector:sec-rss"
    assert (row["publisher_stated_severity"], row["algorithm_severity"], row["final_severity"]) == (
        "MEDIUM",
        "HIGH",
        "HIGH",
    )
    assert row["classification_source"] == "AI_SCANNER"
    assert row["algorithm_confidence"] == 0.877
    assert (row["rule_version"], row["classifier_version"]) == ("rules-v1.0.0", "tfidf-v1.0.0")
    assert (row["ingest_latency_ms"], row["archive_latency_ms"]) == (250, 150)
    assert row["overridden"] is False
    assert row["occurred_at"] == T0


def test_fr_intel_01_a_latency_beyond_the_int_column_is_unknown_not_a_failure() -> None:
    # Fuzz run 7 on dev: a transaction occurredAt in 1876 overflowed INT ingest_latency_ms (NumericValueOutOfRange,
    # dead-lettered). A gap over ~24.8 days is recorded as unknown; the fact itself is still written.
    occurred = datetime(1876, 12, 13, 11, 49, 55, tzinfo=UTC)
    body = finalized(uuid.uuid4(), occurred)
    body["subjectIngestedAt"] = T0.isoformat()
    body["subjectArchivedAt"] = T0.replace(microsecond=150_000).isoformat()
    row = _fact("classification.finalized", body).row
    assert (row["ingest_latency_ms"], row["archive_latency_ms"]) == (None, 150)


def test_fr_intel_01_an_older_finalized_payload_still_records_a_fact() -> None:
    row = _fact("classification.finalized", payload("classification.finalized")).row
    assert row["source"] == "service:events"
    assert row["rule_version"] == "unknown"
    assert (row["ingest_latency_ms"], row["archive_latency_ms"], row["algorithm_confidence"]) == (None, None, None)


def test_fr_intel_01_override_carries_the_analyst_severity() -> None:
    fact = fact_of(envelope("classification.overridden", TENANT, at=T0))
    assert isinstance(fact, OverrideFact)
    assert fact.final_severity == "MEDIUM"
    assert fact.subject_event_id == uuid.UUID(payload("classification.overridden")["eventId"])
    assert fact.tenant_id == TENANT


def test_fr_intel_01_risk_extraction_and_file_facts() -> None:
    risk = _fact("risk.evaluation.recorded").row
    assert (risk["score"], risk["band"], risk["model_version"]) == (82, "HIGH", "risk-heuristic-v1.0.0")
    assert risk["latency_ms"] is None
    ext = _fact("doc.extraction.completed").row
    assert (ext["result_status"], ext["confidence"], ext["entity_count"], ext["red_flag_count"]) == (
        "COMPLETED",
        0.91,
        1,
        0,
    )
    review = _fact("doc.extraction.review_required")
    assert review.table == "fact_extractions"
    assert review.row["result_status"] == "REVIEW_REQUIRED"
    status = _fact("file.status.changed").row
    assert (status["from_status"], status["to_status"]) == ("INITIATED", "UPLOADED")


def test_fr_intel_01_disposition_fact_keeps_versions_for_precision() -> None:
    fact = _fact("case.disposition.recorded")
    row = fact.row
    assert fact.table == "fact_case_events"
    assert (row["event_type"], row["case_type"], row["disposition"], row["to_status"]) == (
        "case.disposition.recorded",
        "TRANSACTION_RISK",
        "TRUE_POSITIVE",
        "ESCALATED",
    )
    assert row["model_versions"] == ["risk-heuristic-v1.0.0"]
    assert row["rule_versions"] == ["rules-v1.0.0"]
    assert row["policy_version"] == "policy-v1.0.0"
    assert row["entity_ids"] == [uuid.UUID("2b7d3e51-9c4a-4f08-8d1e-5a6b7c8d9e0f")]


@pytest.mark.parametrize(
    "event_type",
    ["case.opened", "case.transitioned", "case.escalated", "case.resolved", "case.evidence.attached"],
)
def test_fr_intel_01_every_case_event_records_a_fact(event_type: str) -> None:
    row = _fact(event_type).row
    assert row["event_type"] == event_type
    assert row["case_id"] == uuid.UUID(payload(event_type)["caseId"])


PLAIN = (str, int, float, bool, uuid.UUID, datetime, type(None))


@pytest.mark.parametrize(
    "event_type",
    [
        "risk.evaluation.recorded",
        "classification.finalized",
        "doc.extraction.completed",
        "doc.extraction.review_required",
        "file.status.changed",
        "case.opened",
        "case.transitioned",
        "case.escalated",
        "case.resolved",
        "case.evidence.attached",
        "case.disposition.recorded",
    ],
)
def test_fr_intel_01_rows_hold_only_plain_database_values(event_type: str) -> None:
    """Found on the compose stack: a contract wrapper type (PolicyVersion) reached the driver."""
    for column, value in _fact(event_type).row.items():
        values = value if isinstance(value, list) else [value]
        assert all(isinstance(v, PLAIN) for v in values), (column, type(value))


def test_fr_intel_01_dead_letters_record_no_fact() -> None:
    env = envelope("ops.dead_letter.recorded", TENANT, {"queue": "x"})
    with pytest.raises(UnknownFactError):
        fact_of(env)


def test_fr_intel_01_an_invalid_payload_is_refused() -> None:
    env = envelope("risk.evaluation.recorded", TENANT, {"score": "high"})
    with pytest.raises(ValidationError):
        fact_of(env)
