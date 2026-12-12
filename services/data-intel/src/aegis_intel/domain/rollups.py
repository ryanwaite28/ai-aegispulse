"""Rollup windows and the ``intel.rollup.completed`` envelope (FR-INTEL-02). Pure."""

import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from datetime import time as dtime

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.envelopes import intel_envelope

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


def rollup_completed(
    tenant: uuid.UUID, w: DayWindow, counts: RollupCounts, computed_at: datetime, version: str
) -> CanonicalEnvelope:
    """One event per tenant and run: ``value`` = rollup rows written, ``window`` = the UTC day."""
    return intel_envelope(
        tenant=tenant,
        event_type=ROLLUP_COMPLETED,
        payload={
            "metric": "rollups",
            "scope": "tenant",
            "value": counts.total,
            "window": w.day.isoformat(),
            "entityRows": counts.entity_rows,
            "sourceRows": counts.source_rows,
            "exposureRows": counts.exposure_rows,
        },
        at=computed_at,
        version=version,
        idempotency_key=f"{ROLLUP_COMPLETED}:{tenant}:{w.day.isoformat()}:{computed_at.astimezone(UTC).isoformat()}",
    )
