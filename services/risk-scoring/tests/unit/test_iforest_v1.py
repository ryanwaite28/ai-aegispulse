"""FR-TXN-04 part 2: the anomaly model ``risk-iforest-v1.0.0`` and its combination with the heuristic (§1.4.4)."""

import hashlib
import json
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

import numpy as np
import pytest

from aegis_risk import models
from aegis_risk.domain import iforest_v1
from aegis_risk.domain.heuristic_v1 import Inputs, score
from aegis_risk.domain.iforest_v1 import FEATURES, LEAF, AnomalyModel, Tree
from aegis_risk.models import load_anomaly_model

MODEL = load_anomaly_model()
VERSION = "risk-iforest-v1.0.0"
GOLDEN = Path(__file__).resolve().parents[4] / "eval" / "golden" / "transactions" / "v1" / "transactions.jsonl"
ANOMALY_NAMES = ["anomaly_score", *(f"anomaly_{name}" for name in FEATURES)]


def inputs(
    amount: str,
    *,
    count: int = 1,
    country: str = "US",
    watchlist: bool = False,
    seen: bool = True,
    threshold: str = "50000",
    demo: str | None = None,
) -> Inputs:
    return Inputs(
        amount_usd=Decimal(amount),
        high_value_threshold_usd=Decimal(threshold),
        txn_count_1h=count,
        country=country,
        high_risk_countries=frozenset({"IR"}),
        watchlist_hit=watchlist,
        counterparty_seen_within_30d=seen,
        demo_mode=demo is not None,
        demo_scenario=demo,
    )


def auc(scores: list[float], anomalous: list[bool]) -> float:
    """The share of (anomalous, ordinary) pairs the score orders correctly; a tie counts half."""
    high = [s for s, a in zip(scores, anomalous, strict=True) if a]
    low = [s for s, a in zip(scores, anomalous, strict=True) if not a]
    return sum((h > lo) + 0.5 * (h == lo) for h in high for lo in low) / (len(high) * len(low))


# --- the artifact ---


def test_fr_txn_04_the_model_loads_only_when_it_matches_its_manifest(monkeypatch: pytest.MonkeyPatch) -> None:
    manifest = json.loads(Path(models.__file__).with_name("manifest.json").read_text())
    artifact = Path(models.__file__).with_name(manifest["artifact"]).read_bytes()
    assert manifest["version"] == MODEL.version == VERSION
    assert hashlib.sha256(artifact).hexdigest() == manifest["sha256"]
    assert (len(MODEL.trees), MODEL.sample_size) == (100, 256)

    changed = artifact.replace(b'"sampleSize":256', b'"sampleSize":255')
    files = {"manifest.json": json.dumps(manifest).encode(), manifest["artifact"]: changed}
    monkeypatch.setattr(models, "_read", lambda name: files[name])
    with pytest.raises(models.ModelIntegrityError, match="does not match its manifest"):
        load_anomaly_model()


def test_fr_txn_04_an_artifact_for_other_features_or_of_another_shape_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def served(change: dict[str, object]) -> None:
        manifest = json.loads(Path(models.__file__).with_name("manifest.json").read_text())
        data = json.loads(Path(models.__file__).with_name(manifest["artifact"]).read_text()) | change
        raw = json.dumps(data).encode()
        files = {"manifest.json": json.dumps(manifest | {"sha256": hashlib.sha256(raw).hexdigest()}).encode()}
        files[manifest["artifact"]] = raw
        monkeypatch.setattr(models, "_read", lambda name: files[name])

    served({"features": ["amount", "velocity"]})
    with pytest.raises(models.ModelIntegrityError, match="other features"):
        load_anomaly_model()
    served({"trees": [{"feature": [0]}]})
    with pytest.raises(models.ModelIntegrityError, match="not a usable artifact"):
        load_anomaly_model()
    served({"version": "risk-iforest-v9"})
    with pytest.raises(models.ModelIntegrityError, match="different versions"):
        load_anomaly_model()


def test_fr_txn_04_an_inconsistent_model_is_refused() -> None:
    leaf = Tree((LEAF,), (0.0,), (0,), (0,), (1,))
    points = ((0.4, 0.0), (1.0, 1.0))
    baseline = (0.0,) * len(FEATURES)
    assert AnomalyModel("v", (leaf,), 256, points, baseline).version == "v"
    # A split whose child is itself: a walk would never end.
    with pytest.raises(ValueError, match="a tree"):
        Tree((0, LEAF, LEAF), (0.5, 0.0, 0.0), (0, 0, 0), (2, 0, 0), (0, 1, 1))
    with pytest.raises(ValueError, match="a tree"):
        Tree((0, LEAF), (0.5, 0.0), (1, 0), (5, 0), (0, 1))
    with pytest.raises(ValueError, match="a feature index"):
        Tree((len(FEATURES), LEAF, LEAF), (0.5, 0.0, 0.0), (1, 0, 0), (2, 0, 0), (0, 1, 1))
    falling = ((0.6, 0.0), (0.5, 0.4), (1.0, 1.0))
    with pytest.raises(ValueError, match="inconsistent anomaly model"):
        AnomalyModel("v", (leaf,), 256, falling, baseline)
    with pytest.raises(ValueError, match="inconsistent anomaly model"):
        AnomalyModel("v", (), 256, points, baseline)
    with pytest.raises(ValueError, match="inconsistent anomaly model"):
        AnomalyModel("v", (leaf,), 256, points, (0.0,))
    open_ended = ((0.4, 0.0), (0.9, 0.7))
    with pytest.raises(ValueError, match="inconsistent anomaly model"):
        AnomalyModel("v", (leaf,), 256, open_ended, baseline)


def test_fr_txn_04_the_committed_model_is_reproduced_by_training() -> None:
    from eval.runner import train_risk

    artifact, manifest = train_risk.train()
    assert train_risk.same_model(train_risk.ARTIFACT.read_text(), artifact)
    assert train_risk.same_manifest(json.loads(train_risk.MANIFEST.read_text()), manifest)
    drifted = json.loads(artifact)
    drifted["calibration"][1][0] += 10 * train_risk.TOLERANCE
    assert not train_risk.same_model(artifact, json.dumps(drifted))
    regrown = json.loads(artifact)
    regrown["trees"][0]["samples"][-1] += 1
    assert not train_risk.same_model(artifact, json.dumps(regrown))


def test_fr_txn_04_the_arithmetic_is_scikit_learns() -> None:
    """The service walks the trees itself; the forest they came from must give the same raw scores."""
    from eval.runner import synth_transactions, train_risk

    corpus = synth_transactions.rows(train_risk.TRAIN_SEED, train_risk.TRAIN_NORMAL, train_risk.TRAIN_ANOMALOUS)
    forest = train_risk.fit([train_risk.vector(r) for r in corpus])
    vectors = [train_risk.vector(r) for r in synth_transactions.read()]
    expected = -forest.score_samples(np.asarray(vectors, dtype=np.float32))
    ours = [iforest_v1.raw_score(x, MODEL) for x in vectors]
    assert max(abs(a - b) for a, b in zip(expected, ours, strict=True)) < 1e-9


# --- features, calibration, explanation ---


def test_fr_txn_04_the_models_features_are_the_heuristics_quantities() -> None:
    assert iforest_v1.features(inputs("500", count=2)) == pytest.approx((0.30103, 2.0, 0.0, 0.0, 0.0), abs=1e-6)
    risky = iforest_v1.features(inputs("50000", count=45, country="IR", watchlist=True, seen=False))
    assert risky == pytest.approx((2.004321, 20.0, 1.0, 1.0, 1.0), abs=1e-6)
    # Amounts far above the threshold are the same to the model; a tenant without a threshold counts as far above.
    capped = iforest_v1.features(inputs("900000000"))[0]
    assert capped == iforest_v1.features(inputs("10", threshold="0"))[0] == pytest.approx(4.000043, abs=1e-6)
    assert iforest_v1.features(inputs("0", threshold="0"))[0] == 0.0
    assert iforest_v1.features(inputs("-5", count=-2))[:2] == (0.0, 0.0)


def test_fr_txn_04_the_anomaly_score_is_0_for_an_ordinary_raw_score_and_rises_to_1() -> None:
    (r50, _), (r99, _), (r999, _), _ = MODEL.calibration
    assert [s for _, s in MODEL.calibration] == [0.0, 0.40, 0.70, 1.0]
    assert iforest_v1.calibrated(0.0, MODEL) == iforest_v1.calibrated(r50, MODEL) == 0.0
    assert iforest_v1.calibrated(r99, MODEL) == pytest.approx(0.40)
    assert iforest_v1.calibrated((r50 + r99) / 2, MODEL) == pytest.approx(0.20)
    assert iforest_v1.calibrated(r999, MODEL) == pytest.approx(0.70)
    assert iforest_v1.calibrated(1.0, MODEL) == iforest_v1.calibrated(1.5, MODEL) == 1.0
    raws = [i / 200 for i in range(201)]
    scores = [iforest_v1.calibrated(r, MODEL) for r in raws]
    assert scores == sorted(scores)


def test_fr_txn_04_an_ordinary_transaction_keeps_its_heuristic_score_and_gets_no_anomaly_points() -> None:
    ordinary = inputs("1500")
    heuristic = score(ordinary)
    combined = iforest_v1.combine(heuristic, ordinary, MODEL)
    assert (combined.score, combined.band) == (heuristic.score, heuristic.band) == (1, "LOW")
    assert combined.factors[: len(heuristic.factors)] == heuristic.factors
    anomaly = combined.factors[len(heuristic.factors) :]
    assert [f.name for f in anomaly] == ANOMALY_NAMES
    assert [f.contribution for f in anomaly] == [0.0] * len(ANOMALY_NAMES)


def test_fr_txn_04_an_unusual_combination_scores_above_the_heuristic_and_names_what_made_it_unusual() -> None:
    # Five payments in an hour, each just under the tenant's threshold: 36 + 10 points for the heuristic.
    structuring = inputs("45000", count=5)
    heuristic = score(structuring)
    combined = iforest_v1.combine(heuristic, structuring, MODEL)
    assert (heuristic.score, heuristic.band) == (46, "MEDIUM")
    assert (combined.score, combined.band) == (73, "HIGH")  # at the case threshold of 70 or above
    by_name = {f.name: f for f in combined.factors}
    assert by_name["anomaly_score"].contribution == combined.score
    assert by_name["anomaly_score"].value == pytest.approx(0.7252, abs=5e-4)
    assert by_name["anomaly_amount"].contribution > 20
    assert by_name["anomaly_velocity"].contribution > 20
    assert by_name["anomaly_velocity"].value == 5.0
    quiet = ("anomaly_geo", "anomaly_watchlist", "anomaly_new_counterparty")
    assert [by_name[name].contribution for name in quiet] == [0.0, 0.0, 0.0]
    assert [f.name for f in combined.factors[:5]] == ["amount", "velocity", "geo", "watchlist", "new_counterparty"]


def test_fr_txn_04_the_result_is_never_below_the_heuristic() -> None:
    cases = [
        inputs("400000"),
        inputs("10", demo="FORCE_CRITICAL"),
        inputs("60000", count=9, country="IR", watchlist=True, seen=False),
        inputs("20000", country="IR", seen=False),
        inputs("900", count=12),
    ]
    for case in cases:
        heuristic = score(case)
        combined = iforest_v1.combine(heuristic, case, MODEL)
        anomaly = next(f for f in combined.factors if f.name == "anomaly_score")
        assert combined.score == max(heuristic.score, int(anomaly.contribution))
        assert 0 <= combined.score <= 100
        assert all(f.contribution >= 0 for f in combined.factors)
    forced = iforest_v1.combine(score(cases[1]), cases[1], MODEL)
    assert (forced.score, forced.band) == (100, "CRITICAL")
    assert "demo_override" in [f.name for f in forced.factors]


def test_fr_txn_04_the_score_does_not_depend_on_precision_beyond_single() -> None:
    a = iforest_v1.features(inputs("45000.00"))
    b = iforest_v1.features(replace(inputs("45000.00"), amount_usd=Decimal("45000.0000001")))
    assert a == b


# --- the golden set (FR-EVAL-01: at least 500 labelled transactions) ---


def test_fr_eval_01_the_golden_transactions_are_the_generators() -> None:
    from eval.runner import synth_transactions

    assert GOLDEN.read_text() == synth_transactions.render(synth_transactions.golden())
    rows = synth_transactions.read(GOLDEN)
    assert len(rows) == 600
    assert sum(r.label == "ANOMALOUS" for r in rows) == 100
    assert {r.kind for r in rows} == {"normal", *synth_transactions.ANOMALY_KINDS}


def test_fr_txn_04_auc_on_the_labelled_golden_set_is_at_least_0_85() -> None:
    """The anomaly model alone, the heuristic alone and the shipped combination on the golden set.

    The set is synthetic (eval/runner/synth_transactions.py): its anomalies are five kinds of behaviour the generator
    writes, so the figures say the model works as built and predict nothing about real transactions."""
    from eval.runner import synth_transactions, train_risk

    rows = synth_transactions.read(GOLDEN)
    anomalous = [r.label == "ANOMALOUS" for r in rows]
    cases = [train_risk.inputs(r) for r in rows]
    figures = {
        "anomaly": auc([iforest_v1.anomaly_score(iforest_v1.features(i), MODEL) for i in cases], anomalous),
        "heuristic": auc([float(score(i).score) for i in cases], anomalous),
        "combined": auc([float(iforest_v1.combine(score(i), i, MODEL).score) for i in cases], anomalous),
    }
    for name, value in figures.items():
        print(f"golden transactions [{name}]: AUC {value:.4f}")
    assert figures["anomaly"] >= 0.85
    assert figures["combined"] >= 0.85
    # What the model adds at the case threshold: anomalous rows the heuristic alone leaves below 70.
    found_by_heuristic = sum(a and score(i).score >= 70 for a, i in zip(anomalous, cases, strict=True))
    found_by_both = sum(
        a and iforest_v1.combine(score(i), i, MODEL).score >= 70 for a, i in zip(anomalous, cases, strict=True)
    )
    opened_wrongly = sum(
        (not a) and iforest_v1.combine(score(i), i, MODEL).score >= 70 for a, i in zip(anomalous, cases, strict=True)
    )
    print(f"golden transactions: at 70 or above, heuristic {found_by_heuristic}/100, combined {found_by_both}/100")
    print(f"golden transactions: ordinary rows at 70 or above, combined {opened_wrongly}/500")
    assert found_by_both > found_by_heuristic
    assert opened_wrongly <= 5
