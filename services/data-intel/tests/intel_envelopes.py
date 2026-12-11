"""Schema-valid envelopes for the fact tests, built from the contract examples (PROJECT.md §6.4)."""

import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope

REPO = Path(__file__).resolve().parents[3]
EXAMPLES = REPO / "packages" / "contracts" / "events" / "examples"


def payload(event_type: str) -> dict[str, Any]:
    loaded: dict[str, Any] = json.loads((EXAMPLES / f"{event_type}.json").read_text())
    return loaded


def envelope(
    event_type: str, tenant: uuid.UUID, body: dict[str, Any] | None = None, at: datetime | None = None
) -> CanonicalEnvelope:
    when = (at or datetime.now(UTC)).isoformat()
    return CanonicalEnvelope.model_validate(
        {
            "eventId": str(uuid.uuid4()),
            "correlationId": f"corr-{uuid.uuid4()}",
            "causationId": None,
            "tenantId": str(tenant),
            "schemaVersion": "1.1.0",
            "eventType": event_type,
            "source": "service:events",
            "producer": "aegispulse-events@abc1234",
            "occurredAt": when,
            "ingestedAt": when,
            "idempotencyKey": f"t:{uuid.uuid4()}",
            "classification": {"sensitivity": "INTERNAL", "status": "INGESTED"},
            "payload": body if body is not None else payload(event_type),
        }
    )


def finalized(subject: uuid.UUID, occurred: datetime, **extra: Any) -> dict[str, Any]:
    return {
        **payload("classification.finalized"),
        "eventId": str(subject),
        "subjectOccurredAt": occurred.isoformat(),
        "subjectIngestedAt": (occurred + timedelta(milliseconds=250)).isoformat(),
        "subjectArchivedAt": (occurred + timedelta(milliseconds=400)).isoformat(),
        "subjectSource": "connector:sec-rss",
        "algorithm_confidence": 0.8767,
        "rule_version": "rules-v1.0.0",
        "classifier_version": "tfidf-v1.0.0",
        **extra,
    }
