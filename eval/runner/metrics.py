"""Evaluation metrics (FR-EVAL-02). Pure functions over expected and observed values; no models, no I/O."""

import math
from collections.abc import Sequence


def precision_recall(hits: int, false_positives: int, misses: int) -> tuple[float, float]:
    """Micro precision and recall from counts; 0 when nothing was found or nothing was expected."""
    found, expected = hits + false_positives, hits + misses
    return (hits / found if found else 0.0), (hits / expected if expected else 0.0)


def macro_f1(expected: Sequence[str], got: Sequence[str], classes: Sequence[str]) -> float:
    """The mean of each class's F1; a class that is neither expected nor predicted scores 0."""
    if len(expected) != len(got):
        raise ValueError("expected and got differ in length")
    scores = []
    for c in classes:
        tp = sum(e == c and g == c for e, g in zip(expected, got, strict=True))
        fp = sum(e != c and g == c for e, g in zip(expected, got, strict=True))
        fn = sum(e == c and g != c for e, g in zip(expected, got, strict=True))
        scores.append(2 * tp / (2 * tp + fp + fn) if tp else 0.0)
    return sum(scores) / len(scores)


def accuracy(expected: Sequence[str], got: Sequence[str]) -> float:
    if len(expected) != len(got):
        raise ValueError("expected and got differ in length")
    return sum(e == g for e, g in zip(expected, got, strict=True)) / len(expected) if expected else 0.0


def auc(scores: Sequence[float], positive: Sequence[bool]) -> float:
    """Area under the ROC curve: the chance that a positive item scores above a negative one (ties count half)."""
    pos = [s for s, p in zip(scores, positive, strict=True) if p]
    neg = [s for s, p in zip(scores, positive, strict=True) if not p]
    if not pos or not neg:
        raise ValueError("auc needs positive and negative items")
    wins = sum(1.0 if p > n else 0.5 if p == n else 0.0 for p in pos for n in neg)
    return wins / (len(pos) * len(neg))


def percentile(values: Sequence[float], share: float) -> float:
    """Nearest-rank percentile (``share`` in (0, 1]); 0 for no values."""
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[max(math.ceil(share * len(ordered)) - 1, 0)]


def latency(milliseconds: Sequence[float]) -> dict[str, float]:
    return {
        "latency_ms_p50": round(percentile(milliseconds, 0.50), 3),
        "latency_ms_p95": round(percentile(milliseconds, 0.95), 3),
    }
