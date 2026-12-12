"""Drift checks (FR-INTEL-03). Pure: metric values, severities, and the breach events.

Every window ends at the start of the run's UTC day, so a rerun on the same day computes the same windows.
- RISK_SCORE_PSI per model version: the last 7 days against the 28 days before them, 10 fixed score bins
  (0-9, 10-19, …, 90-100). PSI > 0.2 → MEDIUM, > 0.3 → HIGH.
- EXTRACTION_CONFIDENCE_DROP per extractor version: the last day's mean confidence against the 7 days before it,
  as a relative drop. > 10% → MEDIUM.
- SEVERITY_DISAGREEMENT_RATE per source: publisher-stated ≠ algorithm among events with a publisher-stated severity
  in the last 7 days. > 35% → MEDIUM.
A metric is recorded only with enough observations in each window (below), so a quiet tenant raises no alarm.
"""

import math
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime, time, timedelta
from typing import Literal

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.envelopes import intel_envelope

Metric = Literal["RISK_SCORE_PSI", "EXTRACTION_CONFIDENCE_DROP", "SEVERITY_DISAGREEMENT_RATE"]
Severity = Literal["NONE", "MEDIUM", "HIGH"]

BINS = 10
PSI_MEDIUM, PSI_HIGH = 0.2, 0.3
CONFIDENCE_DROP = 0.10
DISAGREEMENT = 0.35
MIN_PSI_SAMPLES = 30  # per window
MIN_CONFIDENCE_SAMPLES = 10  # per window
MIN_STATED = 20  # events with a publisher-stated severity
_EPSILON = 1e-4  # empty bins: PSI is undefined at 0


@dataclass(frozen=True, slots=True)
class DriftWindows:
    end: datetime
    psi_current: tuple[datetime, datetime]
    psi_baseline: tuple[datetime, datetime]
    confidence_current: tuple[datetime, datetime]
    confidence_baseline: tuple[datetime, datetime]
    disagreement: tuple[datetime, datetime]

    @property
    def earliest(self) -> datetime:
        return self.psi_baseline[0]


def windows(now: datetime) -> DriftWindows:
    end = datetime.combine(now.astimezone(UTC).date(), time.min, tzinfo=UTC)
    week, day = timedelta(days=7), timedelta(days=1)
    return DriftWindows(
        end=end,
        psi_current=(end - week, end),
        psi_baseline=(end - week - timedelta(days=28), end - week),
        confidence_current=(end - day, end),
        confidence_baseline=(end - day - week, end - day),
        disagreement=(end - week, end),
    )


@dataclass(frozen=True, slots=True)
class DriftMetric:
    metric: Metric
    scope: str
    window_start: datetime
    window_end: datetime
    value: float
    threshold: float
    severity: Severity

    @property
    def breached(self) -> bool:
        return self.severity != "NONE"


@dataclass
class DriftInputs:
    # model version → (baseline bin counts, current bin counts)
    psi: dict[str, tuple[list[int], list[int]]] = field(default_factory=dict)
    # extractor version → (baseline mean, baseline n, current mean, current n)
    confidence: dict[str, tuple[float, int, float, int]] = field(default_factory=dict)
    # source → (disagreements, events with a publisher-stated severity)
    disagreement: dict[str, tuple[int, int]] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class RecordedDrift:
    recorded: int
    breaches: int


def score_bin(score: int) -> int:
    return min(max(score, 0) // 10, BINS - 1)


def psi(baseline: list[int], current: list[int]) -> float:
    """Population stability index over fixed bins: sum of (c - b) * ln(c / b) over the bin shares."""
    if len(baseline) != BINS or len(current) != BINS:
        raise ValueError("PSI needs one count per bin")
    nb, nc = sum(baseline), sum(current)
    if nb == 0 or nc == 0:
        raise ValueError("PSI needs observations in both windows")
    total = 0.0
    for b, c in zip(baseline, current, strict=True):
        pb, pc = max(b / nb, _EPSILON), max(c / nc, _EPSILON)
        total += (pc - pb) * math.log(pc / pb)
    return total


def psi_metric(scope: str, w: DriftWindows, baseline: list[int], current: list[int]) -> DriftMetric | None:
    if sum(baseline) < MIN_PSI_SAMPLES or sum(current) < MIN_PSI_SAMPLES:
        return None
    value = psi(baseline, current)
    severity: Severity = "HIGH" if value > PSI_HIGH else "MEDIUM" if value > PSI_MEDIUM else "NONE"
    return DriftMetric("RISK_SCORE_PSI", scope, w.psi_current[0], w.end, value, PSI_MEDIUM, severity)


def confidence_metric(
    scope: str, w: DriftWindows, baseline_mean: float, baseline_n: int, current_mean: float, current_n: int
) -> DriftMetric | None:
    if baseline_n < MIN_CONFIDENCE_SAMPLES or current_n < MIN_CONFIDENCE_SAMPLES or baseline_mean <= 0:
        return None
    drop = (baseline_mean - current_mean) / baseline_mean
    return DriftMetric(
        "EXTRACTION_CONFIDENCE_DROP",
        scope,
        w.confidence_current[0],
        w.end,
        drop,
        CONFIDENCE_DROP,
        "MEDIUM" if drop > CONFIDENCE_DROP else "NONE",
    )


def disagreement_metric(scope: str, w: DriftWindows, disagreements: int, stated: int) -> DriftMetric | None:
    if stated < MIN_STATED:
        return None
    rate = disagreements / stated
    return DriftMetric(
        "SEVERITY_DISAGREEMENT_RATE",
        scope,
        w.disagreement[0],
        w.end,
        rate,
        DISAGREEMENT,
        "MEDIUM" if rate > DISAGREEMENT else "NONE",
    )


def breach_events(tenant: uuid.UUID, m: DriftMetric, at: datetime, version: str) -> list[CanonicalEnvelope]:
    """``intel.drift.detected`` and the N-07 ``notification.requested`` it causes (one correlation)."""
    key = f"drift:{tenant}:{m.metric}:{m.scope}:{m.window_end.date().isoformat()}"
    value, threshold = round(m.value, 4), round(m.threshold, 4)
    detected = intel_envelope(
        tenant=tenant,
        event_type="intel.drift.detected",
        payload={
            "metric": m.metric,
            "scope": m.scope,
            "value": value,
            "threshold": threshold,
            "window": f"{m.window_start.date().isoformat()}/{m.window_end.date().isoformat()}",
            "severity": m.severity,
        },
        at=at,
        version=version,
        idempotency_key=f"intel.drift.detected:{key}",
    )
    notify = intel_envelope(
        tenant=tenant,
        event_type="notification.requested",
        payload={
            "templateId": "N-07",
            "severity": m.severity,
            "notificationKey": key,
            "vars": {"metric": m.metric, "value": value, "threshold": threshold, "scope": m.scope},
        },
        at=at,
        version=version,
        idempotency_key=f"notification.requested:{key}",
        correlation_id=detected.correlationId,
        causation_id=uuid.UUID(detected.eventId.root),
    )
    return [detected, notify]
