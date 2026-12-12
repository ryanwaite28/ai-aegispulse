"""Envelopes data-intel produces (§6.4): UUIDv7 ids, ``service:data-intel`` source, producer from the build. Pure."""

import os
import re
import time
import uuid
from datetime import UTC, datetime
from typing import Any

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope


def uuid7(now_ms: int | None = None) -> uuid.UUID:
    """UUIDv7 (RFC 9562): 48-bit Unix milliseconds, version 7, random rest."""
    ms = (time.time_ns() // 1_000_000 if now_ms is None else now_ms) & ((1 << 48) - 1)
    rand = int.from_bytes(os.urandom(10), "big")
    value = (ms << 80) | (0x7 << 76) | ((rand >> 62) & 0xFFF) << 64 | (0b10 << 62) | (rand & ((1 << 62) - 1))
    return uuid.UUID(int=value)


def producer(version: str) -> str:
    return f"aegispulse-data-intel@{version if re.fullmatch(r'[0-9a-f]{7,40}', version) else '0000000'}"


def intel_envelope(
    *,
    tenant: uuid.UUID | None,
    event_type: str,
    payload: dict[str, Any],
    at: datetime,
    version: str,
    idempotency_key: str,
    correlation_id: str | None = None,
    causation_id: uuid.UUID | None = None,
) -> CanonicalEnvelope:
    when = at.astimezone(UTC).isoformat()
    return CanonicalEnvelope.model_validate(
        {
            "eventId": str(uuid7()),
            "correlationId": correlation_id or f"corr-{uuid.uuid4()}",
            "causationId": None if causation_id is None else str(causation_id),
            "tenantId": None if tenant is None else str(tenant),
            "schemaVersion": "1.0.0",
            "eventType": event_type,
            "source": "service:data-intel",
            "producer": producer(version),
            "occurredAt": when,
            "ingestedAt": when,
            "idempotencyKey": idempotency_key,
            "classification": {"sensitivity": "INTERNAL", "status": "INGESTED", "classification_source": "PRODUCER"},
            "payload": payload,
        }
    )
