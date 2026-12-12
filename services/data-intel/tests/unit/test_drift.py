"""FR-INTEL-03: PSI and thresholds, minimum samples, windows, and the breach events (pure)."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest

from aegis_intel.domain.drift import (
    BINS,
    DriftInputs,
    breach_events,
    confidence_metric,
    disagreement_metric,
    psi,
    psi_metric,
    score_bin,
    windows,
)
from aegis_intel.service.run_drift_checks import metrics_of

NOW = datetime(2026, 12, 11, 2, 15, tzinfo=UTC)
W = windows(NOW)
UNIFORM = [100] * BINS


def test_fr_intel_03_windows_end_at_the_start_of_the_utc_day() -> None:
    assert W.end == datetime(2026, 12, 11, tzinfo=UTC)
    assert W.psi_current == (W.end - timedelta(days=7), W.end)
    assert W.psi_baseline == (W.end - timedelta(days=35), W.end - timedelta(days=7))
    assert W.confidence_current == (W.end - timedelta(days=1), W.end)
    assert W.confidence_baseline == (W.end - timedelta(days=8), W.end - timedelta(days=1))


def test_fr_intel_03_bins_are_fixed_tenths_with_100_in_the_last() -> None:
    assert [score_bin(s) for s in (0, 9, 10, 55, 99, 100)] == [0, 0, 1, 5, 9, 9]


def test_fr_intel_03_identical_distributions_have_zero_psi() -> None:
    assert psi(UNIFORM, UNIFORM) == pytest.approx(0.0)
    m = psi_metric("risk-heuristic-v1.0.0", W, UNIFORM, UNIFORM)
    assert m is not None
    assert m.severity == "NONE"


def test_fr_intel_03_a_shifted_distribution_is_high() -> None:
    shifted = [0, 0, 0, 0, 0, 100, 200, 300, 200, 200]  # mass moved to high scores
    m = psi_metric("risk-heuristic-v1.0.0", W, UNIFORM, shifted)
    assert m is not None
    assert m.value > 0.3
    assert (m.severity, m.threshold) == ("HIGH", 0.2)


def test_fr_intel_03_a_moderate_shift_is_medium() -> None:
    moderate = [56] * 5 + [144] * 5  # PSI 0.2078
    m = psi_metric("v", W, UNIFORM, moderate)
    assert m is not None
    assert 0.2 < m.value <= 0.3
    assert m.severity == "MEDIUM"


def test_fr_intel_03_too_few_observations_record_nothing() -> None:
    few = [1] * BINS  # 10 < 30
    assert psi_metric("v", W, UNIFORM, few) is None
    assert confidence_metric("x", W, 0.9, 5, 0.5, 50) is None
    assert disagreement_metric("s", W, 10, 19) is None


def test_fr_intel_03_confidence_drop_and_disagreement_thresholds() -> None:
    drop = confidence_metric("extractor-v1.0.0", W, 0.90, 50, 0.79, 20)
    assert drop is not None
    assert drop.value == pytest.approx(0.1222, abs=1e-4)
    assert drop.severity == "MEDIUM"
    steady = confidence_metric("extractor-v1.0.0", W, 0.90, 50, 0.85, 20)
    assert steady is not None
    assert steady.severity == "NONE"
    disagree = disagreement_metric("connector:sec", W, 8, 20)
    assert disagree is not None
    assert (disagree.value, disagree.severity) == (0.4, "MEDIUM")
    agree = disagreement_metric("connector:sec", W, 7, 20)
    assert agree is not None
    assert agree.severity == "NONE"


def test_fr_intel_03_metrics_of_skips_thin_scopes() -> None:
    inputs = DriftInputs(
        psi={"a": (UNIFORM, UNIFORM), "thin": ([1] * BINS, UNIFORM)},
        confidence={"x": (0.9, 50, 0.5, 20)},
        disagreement={"s": (1, 5)},
    )
    assert [(m.metric, m.scope) for m in metrics_of(inputs, W)] == [
        ("RISK_SCORE_PSI", "a"),
        ("EXTRACTION_CONFIDENCE_DROP", "x"),
    ]


def test_fr_intel_03_a_breach_emits_drift_detected_and_n07_with_one_correlation() -> None:
    tenant = uuid.uuid4()
    m = disagreement_metric("connector:sec", W, 8, 20)
    assert m is not None
    detected, notify = breach_events(tenant, m, NOW, "dev")
    assert detected.eventType == "intel.drift.detected"
    assert detected.payload["threshold"] == 0.35
    assert notify.eventType == "notification.requested"
    assert notify.payload["templateId"] == "N-07"
    assert set(notify.payload["vars"]) == {"metric", "value", "threshold", "scope"}  # N-07's variables only
    assert notify.payload["notificationKey"] == f"drift:{tenant}:SEVERITY_DISAGREEMENT_RATE:connector:sec:2026-12-11"
    assert notify.correlationId == detected.correlationId
    assert notify.causationId is not None
    assert notify.causationId.root == detected.eventId.root
