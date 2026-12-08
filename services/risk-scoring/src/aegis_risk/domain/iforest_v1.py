"""Anomaly model ``risk-iforest-v1`` (PROJECT.md §1.4.4, FR-TXN-04 part 2). Pure: features in, score + factors out.

An isolation forest scores how easily a transaction is separated from the others: an unusual one sits alone after
few random splits. The trees are trained by ``eval/runner/train_risk.py`` and stored as numbers; the arithmetic
here is the forest's own (path length to a leaf, averaged over the trees), so the service loads no pickle and needs
no scikit-learn.

raw            = 2 ** (-mean path length / c(sample size))            in (0, 1], about 0.4 for an ordinary transaction
anomaly_score  = raw mapped through the model's calibration points    0 for an ordinary transaction, 1 at raw = 1
final score    = max(heuristic score, round(100 * anomaly_score))     band by the same limits (§1.4.4)

Both factor sets are returned: the heuristic's, then ``anomaly_score`` and one factor per model feature saying how
much lower the anomaly score would be with that feature at its usual value.
"""

import itertools
import math
import struct
from collections.abc import Sequence
from dataclasses import dataclass

from aegis_risk.domain.heuristic_v1 import Factor, Inputs, Score, band

#: The model's inputs, in order. Each is a quantity the heuristic also reads (features-v1).
FEATURES = ("amount", "velocity", "geo", "watchlist", "new_counterparty")
#: An amount this many times the tenant's high-value threshold, or more, is the same to the model.
MAX_AMOUNT_RATIO = 100.0
MAX_VELOCITY = 20
_EULER_GAMMA = 0.5772156649015329
LEAF = -1


def average_path_length(samples: int) -> float:
    """c(n): the average path length of an unsuccessful search in a binary search tree of n points."""
    if samples <= 1:
        return 0.0
    if samples == 2:
        return 1.0
    return 2.0 * (math.log(samples - 1.0) + _EULER_GAMMA) - 2.0 * (samples - 1.0) / samples


@dataclass(frozen=True, slots=True)
class Tree:
    """Nodes by index, the root at 0. ``feature`` is ``LEAF`` at a leaf, where ``samples`` counts its points."""

    feature: tuple[int, ...]
    threshold: tuple[float, ...]
    left: tuple[int, ...]
    right: tuple[int, ...]
    samples: tuple[int, ...]

    def __post_init__(self) -> None:
        n = len(self.feature)
        sizes = {len(self.threshold), len(self.left), len(self.right), len(self.samples)}
        children = [c for i in range(n) if self.feature[i] != LEAF for c in (self.left[i], self.right[i])]
        # A child always has a higher index than its parent, so a walk ends.
        ordered = all(self.left[i] > i and self.right[i] > i for i in range(n) if self.feature[i] != LEAF)
        if n == 0 or sizes != {n} or not ordered or any(not 0 < c < n for c in children):
            raise ValueError("inconsistent anomaly model: a tree")
        if any(not (f == LEAF or 0 <= f < len(FEATURES)) for f in self.feature):
            raise ValueError("inconsistent anomaly model: a feature index")


@dataclass(frozen=True, slots=True)
class AnomalyModel:
    version: str
    trees: tuple[Tree, ...]
    sample_size: int
    #: (raw, anomaly score) points, both rising; between two points the score is a straight line.
    calibration: tuple[tuple[float, float], ...]
    #: The usual value of each feature (the training median), for the explanation.
    baseline: tuple[float, ...]

    def __post_init__(self) -> None:
        raws = [r for r, _ in self.calibration]
        scores = [s for _, s in self.calibration]
        rising = all(a < b for a, b in itertools.pairwise(raws)) and all(a <= b for a, b in itertools.pairwise(scores))
        if (
            not self.trees
            or self.sample_size < 2
            or len(self.baseline) != len(FEATURES)
            or len(self.calibration) < 2
            or not rising
            or scores[0] != 0.0
            or (raws[-1], scores[-1]) != (1.0, 1.0)
        ):
            raise ValueError("inconsistent anomaly model")


def _float32(value: float) -> float:
    """The trees were grown on single-precision values and compare against them."""
    return float(struct.unpack("<f", struct.pack("<f", value))[0])


def features(i: Inputs) -> tuple[float, ...]:
    """The model's view of a transaction. The amount is relative to the tenant's threshold, on a log scale."""
    amount = float(i.amount_usd)
    threshold = float(i.high_value_threshold_usd)
    if threshold > 0:
        ratio = min(MAX_AMOUNT_RATIO, max(0.0, amount) / threshold)
    else:
        ratio = MAX_AMOUNT_RATIO if amount > 0 else 0.0
    return (
        _float32(math.log10(1.0 + 100.0 * ratio)),
        float(min(MAX_VELOCITY, max(0, i.txn_count_1h))),
        1.0 if i.country in i.high_risk_countries else 0.0,
        1.0 if i.watchlist_hit else 0.0,
        0.0 if i.counterparty_seen_within_30d else 1.0,
    )


def _path_length(tree: Tree, x: Sequence[float]) -> float:
    node = 0
    depth = 0
    while tree.feature[node] != LEAF:
        node = tree.left[node] if x[tree.feature[node]] <= tree.threshold[node] else tree.right[node]
        depth += 1
    return depth + average_path_length(tree.samples[node])


def raw_score(x: Sequence[float], model: AnomalyModel) -> float:
    mean = sum(_path_length(tree, x) for tree in model.trees) / len(model.trees)
    return float(2.0 ** (-mean / average_path_length(model.sample_size)))


def calibrated(raw: float, model: AnomalyModel) -> float:
    points = model.calibration
    if raw <= points[0][0]:
        return 0.0
    for (r0, s0), (r1, s1) in itertools.pairwise(points):
        if raw <= r1:
            return s0 + (s1 - s0) * (raw - r0) / (r1 - r0)
    return 1.0


def anomaly_score(x: Sequence[float], model: AnomalyModel) -> float:
    return calibrated(raw_score(x, model), model)


def explain(x: Sequence[float], model: AnomalyModel) -> tuple[Factor, ...]:
    """``anomaly_score``, then per feature the points the score loses when that feature takes its usual value."""
    score = anomaly_score(x, model)
    factors = [Factor("anomaly_score", round(score, 4), float(round(100.0 * score)))]
    for index, name in enumerate(FEATURES):
        usual = [*x]
        usual[index] = model.baseline[index]
        gain = max(0.0, score - anomaly_score(usual, model))
        factors.append(Factor(f"anomaly_{name}", round(x[index], 4), round(100.0 * gain, 2)))
    return tuple(factors)


def combine(heuristic: Score, i: Inputs, model: AnomalyModel) -> Score:
    """§1.4.4: the higher of the heuristic's score and the anomaly model's, with both factor sets."""
    anomaly = explain(features(i), model)
    value = max(heuristic.score, min(100, int(anomaly[0].contribution)))
    return Score(value, band(value), (*heuristic.factors, *anomaly))
