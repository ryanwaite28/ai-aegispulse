"""Trains the anomaly model of risk scoring (FR-TXN-04 part 2, ``risk-iforest-v1.0.0``).

An isolation forest over the five features the service computes (``aegis_risk.domain.iforest_v1.features``), trained
on seeded synthetic transactions of which one in a hundred is anomalous and unlabelled, as in real traffic. The trees
are written as JSON (per node: feature, threshold, children, points at a leaf): the service walks them itself and
loads no pickle. The artifact also carries the calibration points that turn the forest's raw score into the anomaly
score of §1.4.4, and each feature's usual value for the explanation. A manifest records the artifact's SHA-256, the
corpus and the parameters.

    uv run python -m eval.runner.train_risk          # rewrites the artifact and its manifest
    uv run python -m eval.runner.train_risk --check  # fails when the committed artifact is not reproduced

Calibration, from the ordinary rows of the training set: the median raw score maps to 0, the raw score that 1 in 100
ordinary rows pass maps to 0.40 (the MEDIUM limit), the one that 1 in 1000 pass maps to 0.70 (the case threshold),
and a raw score of 1 maps to 1.
"""

import argparse
import hashlib
import json
import statistics
import sys
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np
import sklearn
from sklearn.ensemble import IsolationForest

from aegis_risk.domain import iforest_v1
from aegis_risk.domain.heuristic_v1 import Inputs
from aegis_risk.domain.iforest_v1 import LEAF, AnomalyModel, Tree
from eval.runner.synth_transactions import GENERATOR_VERSION, Row, rows

MODEL_VERSION = "risk-iforest-v1.0.0"
TRAIN_SEED = 97
TRAIN_NORMAL = 19_800
TRAIN_ANOMALOUS = 200
TREES = 100
SAMPLE_SIZE = 256
#: (share of ordinary training rows at or below the raw score, anomaly score).
QUANTILES = ((0.50, 0.0), (0.99, 0.40), (0.999, 0.70))
TOLERANCE = 1e-6  # largest difference between two trainings of the same corpus that still counts as the same model
MODELS = Path(__file__).resolve().parents[2] / "services" / "risk-scoring" / "src" / "aegis_risk" / "models"
ARTIFACT = MODELS / f"{MODEL_VERSION}.json"
MANIFEST = MODELS / "manifest.json"
HIGH_RISK = "XX"


def inputs(row: Row) -> Inputs:
    """A row as the scoring service's inputs. The country is the placeholder high-risk one, or none."""
    return Inputs(
        amount_usd=Decimal(str(row.amount_usd)),
        high_value_threshold_usd=Decimal(row.high_value_threshold_usd),
        txn_count_1h=row.txn_count_1h,
        country=HIGH_RISK if row.high_risk_country else "",
        high_risk_countries=frozenset({HIGH_RISK}),
        watchlist_hit=row.watchlist_hit,
        counterparty_seen_within_30d=not row.new_counterparty,
        demo_mode=False,
        demo_scenario=None,
    )


def vector(row: Row) -> tuple[float, ...]:
    return iforest_v1.features(inputs(row))


def fit(matrix: list[tuple[float, ...]]) -> IsolationForest:
    forest = IsolationForest(n_estimators=TREES, max_samples=SAMPLE_SIZE, random_state=TRAIN_SEED)
    forest.fit(np.asarray(matrix, dtype=np.float32))
    return forest


def _trees(forest: IsolationForest) -> list[dict[str, list[Any]]]:
    out: list[dict[str, list[Any]]] = []
    for estimator, columns in zip(forest.estimators_, forest.estimators_features_, strict=True):
        t = estimator.tree_
        leaf = [int(left) == -1 for left in t.children_left]
        out.append(
            {
                "feature": [LEAF if leaf[i] else int(columns[int(f)]) for i, f in enumerate(t.feature)],
                "threshold": [0.0 if leaf[i] else float(v) for i, v in enumerate(t.threshold)],
                "left": [0 if leaf[i] else int(c) for i, c in enumerate(t.children_left)],
                "right": [0 if leaf[i] else int(c) for i, c in enumerate(t.children_right)],
                "samples": [int(n) if leaf[i] else 0 for i, n in enumerate(t.n_node_samples)],
            }
        )
    return out


def model_of(data: dict[str, Any]) -> AnomalyModel:
    return AnomalyModel(
        version=str(data["version"]),
        trees=tuple(
            Tree(*(tuple(tree[k]) for k in ("feature", "threshold", "left", "right", "samples")))
            for tree in data["trees"]
        ),
        sample_size=int(data["sampleSize"]),
        calibration=tuple((float(r), float(s)) for r, s in data["calibration"]),
        baseline=tuple(float(v) for v in data["baseline"]),
    )


def _quantile(ordered: list[float], share: float) -> float:
    return ordered[min(len(ordered) - 1, int(share * len(ordered)))]


def train() -> tuple[str, dict[str, Any]]:
    corpus = rows(TRAIN_SEED, TRAIN_NORMAL, TRAIN_ANOMALOUS)
    matrix = [vector(r) for r in corpus]
    forest = fit(matrix)
    data: dict[str, Any] = {
        "version": MODEL_VERSION,
        "features": list(iforest_v1.FEATURES),
        "sampleSize": int(forest.max_samples_),
        "baseline": [float(statistics.median(column)) for column in zip(*matrix, strict=True)],
        "calibration": [[0.0, 0.0], [1.0, 1.0]],
        "trees": _trees(forest),
    }
    # The calibration is taken from the service's own arithmetic on the ordinary rows.
    uncalibrated = model_of(data)
    ordinary = sorted(
        iforest_v1.raw_score(x, uncalibrated) for x, r in zip(matrix, corpus, strict=True) if r.label == "NORMAL"
    )
    data["calibration"] = [*([round(_quantile(ordinary, q), 6), s] for q, s in QUANTILES), [1.0, 1.0]]
    model_of(data)  # refuses points that do not rise
    artifact = json.dumps(data, sort_keys=True, separators=(",", ":")) + "\n"
    manifest = {
        "artifact": ARTIFACT.name,
        "version": MODEL_VERSION,
        "sha256": hashlib.sha256(artifact.encode()).hexdigest(),
        "corpus": {
            "generator": GENERATOR_VERSION,
            "seed": TRAIN_SEED,
            "normal": TRAIN_NORMAL,
            "anomalous": TRAIN_ANOMALOUS,
        },
        "parameters": {
            "model": "isolation forest",
            "trees": TREES,
            "sampleSize": SAMPLE_SIZE,
            "features": list(iforest_v1.FEATURES),
            "calibration": "ordinary training rows: median 0, 99th percentile 0.40, 99.9th percentile 0.70; raw 1 is 1",
            "scikitLearn": sklearn.__version__,
        },
    }
    return artifact, manifest


def _numbers(tree: dict[str, list[Any]]) -> list[float]:
    return [float(v) for v in tree["threshold"]]


def same_model(committed: str, trained: str) -> bool:
    """Whether two artifacts are the same model: equal trees node for node, numbers within ``TOLERANCE``."""
    a, b = json.loads(committed), json.loads(trained)
    structure = ("feature", "left", "right", "samples")
    same_shape = (
        all(a[k] == b[k] for k in ("version", "features", "sampleSize"))
        and len(a["trees"]) == len(b["trees"])
        and all(x[k] == y[k] for x, y in zip(a["trees"], b["trees"], strict=True) for k in structure)
    )
    if not same_shape:
        return False
    left = [
        *a["baseline"],
        *(v for point in a["calibration"] for v in point),
        *(v for t in a["trees"] for v in _numbers(t)),
    ]
    right = [
        *b["baseline"],
        *(v for point in b["calibration"] for v in point),
        *(v for t in b["trees"] for v in _numbers(t)),
    ]
    return len(left) == len(right) and all(abs(x - y) <= TOLERANCE for x, y in zip(left, right, strict=True))


def same_manifest(committed: dict[str, object], trained: dict[str, object]) -> bool:
    """Equal apart from the artifact's hash, which follows the last digits of the numbers."""
    return {k: v for k, v in committed.items() if k != "sha256"} == {k: v for k, v in trained.items() if k != "sha256"}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--check", action="store_true", help="compare with the committed artifact instead of writing")
    args = parser.parse_args(argv)
    artifact, manifest = train()
    if args.check:
        same = same_model(ARTIFACT.read_text(), artifact) and same_manifest(json.loads(MANIFEST.read_text()), manifest)
        print("anomaly model: reproduced" if same else "anomaly model: the committed artifact differs")
        return 0 if same else 1
    MODELS.mkdir(parents=True, exist_ok=True)
    ARTIFACT.write_text(artifact)
    MANIFEST.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print(f"{ARTIFACT.name}: {len(artifact)} bytes, sha256 {manifest['sha256']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
