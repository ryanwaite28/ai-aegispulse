"""Rollup windows and the ``intel.rollup.completed`` envelope (FR-INTEL-02). Pure."""

import os
import re
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from datetime import time as dtime

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope

ROLLUP_COMPLETED = "intel.rollup.completed"
ROLLUP_TABLES = ("rollup_entity_risk_daily", "rollup_source_reliability_daily", "rollup_exposure_daily")


@dataclass(frozen=True, slots=True)
class DayWindow:
    day: date
    start: datetime
    end: datetime


@dataclass(frozen=True, slots=True)
class RollupCounts:
    entity_rows: int
    source_rows: int
    exposure_rows: int

    @property
    def total(self) -> int:
        return self.entity_rows + self.source_rows + self.exposure_rows


def window(scope: str, now: datetime) -> DayWindow:
    """``today``: the current UTC day (15-minute micro-batch); ``yesterday``: the whole previous UTC day (nightly)."""
    today = now.astimezone(UTC).date()
    if scope == "today":
        day = today
    elif scope == "yesterday":
        day = today - timedelta(days=1)
    else:
        raise ValueError(f"unknown rollup scope {scope!r}")
    start = datetime.combine(day, dtime.min, tzinfo=UTC)
    return DayWindow(day, start, start + timedelta(days=1))


def uuid7(now_ms: int | None = None) -> uuid.UUID:
    """UUIDv7 (RFC 9562): 48-bit Unix milliseconds, version 7, random rest. Envelope eventIds are UUIDv7 (§6.4)."""
    ms = (time.time_ns() // 1_000_000 if now_ms is None else now_ms) & ((1 << 48) - 1)
    rand = int.from_bytes(os.urandom(10), "big")
    value = (ms << 80) | (0x7 << 76) | ((rand >> 62) & 0xFFF) << 64 | (0b10 << 62) | (rand & ((1 << 62) - 1))
    return uuid.UUID(int=value)


def producer(version: str) -> str:
    return f"aegispulse-data-intel@{version if re.fullmatch(r'[0-9a-f]{7,40}', version) else '0000000'}"


def rollup_completed(
    tenant: uuid.UUID, w: DayWindow, counts: RollupCounts, computed_at: datetime, version: str
) -> CanonicalEnvelope:
    """One event per tenant and run: ``value`` = rollup rows written, ``window`` = the UTC day."""
    at = computed_at.astimezone(UTC).isoformat()
    return CanonicalEnvelope.model_validate(
        {
            "eventId": str(uuid7()),
            "correlationId": f"corr-{uuid.uuid4()}",
            "causationId": None,
            "tenantId": str(tenant),
            "schemaVersion": "1.0.0",
            "eventType": ROLLUP_COMPLETED,
            "source": "service:data-intel",
            "producer": producer(version),
            "occurredAt": at,
            "ingestedAt": at,
            "idempotencyKey": f"{ROLLUP_COMPLETED}:{tenant}:{w.day.isoformat()}:{at}",
            "classification": {"sensitivity": "INTERNAL", "status": "INGESTED", "classification_source": "PRODUCER"},
            "payload": {
                "metric": "rollups",
                "scope": "tenant",
                "value": counts.total,
                "window": w.day.isoformat(),
                "entityRows": counts.entity_rows,
                "sourceRows": counts.source_rows,
                "exposureRows": counts.exposure_rows,
            },
        }
    )
