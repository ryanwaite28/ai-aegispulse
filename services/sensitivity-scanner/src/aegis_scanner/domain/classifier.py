"""``sensitivity-clf-v1`` (FR-CLS-04, Phase 12b): a linear classifier over TF-IDF features, combined with the lexicon.

Pure. The weights are an artifact written by ``eval/runner/train_scanner.py`` and loaded by ``aegis_scanner.models``;
the arithmetic here follows scikit-learn's ``TfidfVectorizer(lowercase=True, ngram_range=(1, 2), binary=True,
norm=None)`` and binary ``LogisticRegression`` exactly, because that is what the training script uses.

Sensitivity and severity are ordered scales, and a text's label is that of its strongest signal. So each scale is a
set of threshold heads ("at least CONFIDENTIAL", "at least HIGH", …) and the level is the highest threshold passed;
each category has one head.

The scanner's answer is the stronger of the classifier and the lexicon on every scale: a phrase the lexicon knows is
never missed because the classifier was unsure, and the classifier adds what no phrase list covers.
"""

import itertools
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from aegis_scanner.domain import lexicon
from aegis_scanner.domain.lexicon import NOTHING_FOUND, Category, Scan, Sensitivity, Severity

THRESHOLD = 0.5
#: The order the fields are read in; any other field follows by name. Training texts are a title, then a body.
FIELD_ORDER = ("title", "summary", "body", "textExcerpt")
_TOKEN = re.compile(r"\b\w\w+\b")
_SENSITIVITY_LEVELS = (Sensitivity.CONFIDENTIAL, Sensitivity.RESTRICTED)
_SEVERITY_LEVELS = (Severity.MEDIUM, Severity.HIGH, Severity.CRITICAL)


@dataclass(frozen=True, slots=True)
class Head:
    coefficients: Sequence[float]
    intercept: float


@dataclass(frozen=True, slots=True)
class SensitivityModel:
    """Vocabulary, idf and one binary head per threshold and per category, as written by the training script."""

    version: str
    vocabulary: Mapping[str, int]
    idf: Sequence[float]
    sensitivity: Mapping[Sensitivity, Head]
    severity: Mapping[Severity, Head]
    categories: Mapping[Category, Head]

    def __post_init__(self) -> None:
        width = len(self.idf)
        heads = [*self.sensitivity.values(), *self.severity.values(), *self.categories.values()]
        if (
            width == 0
            or set(self.sensitivity) != set(_SENSITIVITY_LEVELS)
            or set(self.severity) != set(_SEVERITY_LEVELS)
            or not self.categories
            or any(len(h.coefficients) != width for h in heads)
            or any(not 0 <= index < width for index in self.vocabulary.values())
        ):
            raise ValueError("inconsistent classifier artifact")


def text_of(fields: Mapping[str, str]) -> str:
    names = [n for n in FIELD_ORDER if n in fields] + sorted(n for n in fields if n not in FIELD_ORDER)
    return "\n".join(fields[n] for n in names)


def features(text: str, model: SensitivityModel) -> dict[int, float]:
    """The idf of the unigrams and bigrams present, as ``{feature index: value}``.

    Not normalized by length: a phrase weighs the same in a title as in a long body."""
    tokens = _TOKEN.findall(text.lower())
    terms = itertools.chain(tokens, (f"{a} {b}" for a, b in itertools.pairwise(tokens)))
    return {model.vocabulary[t]: model.idf[model.vocabulary[t]] for t in terms if t in model.vocabulary}


def probability(head: Head, x: Mapping[int, float]) -> float:
    z = head.intercept + sum(head.coefficients[i] * v for i, v in x.items())
    return 1.0 / (1.0 + math.exp(-z)) if z >= 0 else math.exp(z) / (1.0 + math.exp(z))


def _level[L: (Sensitivity, Severity)](
    base: L, levels: Sequence[L], heads: Mapping[L, Head], x: Mapping[int, float]
) -> tuple[L, float]:
    """The highest level whose threshold is passed, and how clear the decisions were (the smallest margin)."""
    probabilities = [probability(heads[level], x) for level in levels]
    passed = [i for i, p in enumerate(probabilities) if p >= THRESHOLD]
    top = max(passed, default=-1)
    margin = min(p if i <= top else 1.0 - p for i, p in enumerate(probabilities))
    return (levels[top] if top >= 0 else base), margin


def classify(fields: Mapping[str, str], model: SensitivityModel) -> Scan:
    """The classifier alone: no spans, and ``NOTHING_FOUND`` when it sees nothing above the lowest levels."""
    x = features(text_of(fields), model)
    if not x:
        return NOTHING_FOUND  # no known word: there is no evidence, and the heads' intercepts are not evidence
    sensitivity, sensitivity_margin = _level(Sensitivity.INTERNAL, _SENSITIVITY_LEVELS, model.sensitivity, x)
    severity, severity_margin = _level(Severity.LOW, _SEVERITY_LEVELS, model.severity, x)
    categories = tuple(sorted(c for c, head in model.categories.items() if probability(head, x) >= THRESHOLD))
    if sensitivity is Sensitivity.INTERNAL and severity is Severity.LOW and not categories:
        return NOTHING_FOUND
    return Scan(sensitivity, categories, severity, round(min(sensitivity_margin, severity_margin), 4), ())


def scan(fields: Mapping[str, str], model: SensitivityModel) -> Scan:
    """What the scanner answers: the stronger of classifier and lexicon; the lexicon's matches as spans."""
    by_model = classify(fields, model)
    by_lexicon = lexicon.scan(dict(fields))
    if by_model is NOTHING_FOUND and by_lexicon is NOTHING_FOUND:
        return NOTHING_FOUND
    return Scan(
        sensitivity=max(by_model.sensitivity, by_lexicon.sensitivity),
        categories=tuple(sorted({*by_model.categories, *by_lexicon.categories})),
        severity=max(by_model.severity, by_lexicon.severity),
        confidence=max(
            by_model.confidence if by_model is not NOTHING_FOUND else 0.0,
            by_lexicon.confidence if by_lexicon is not NOTHING_FOUND else 0.0,
        ),
        spans=by_lexicon.spans,
    )
