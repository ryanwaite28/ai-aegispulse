"""FR-DOC-03: event type by rules, then by classifier.

``event-rules-v1`` are phrase patterns per type; when one type is clearly ahead, the rules decide. Otherwise a linear
classifier over TF-IDF features decides. Its arithmetic is here (pure); its weights are an artifact loaded by
``aegis_extract.models``. Features follow scikit-learn's ``TfidfVectorizer(lowercase=True, ngram_range=(1, 2))`` and
``LogisticRegression`` exactly, because that is what the training script uses.
"""

import itertools
import math
import re
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum

RULES_VERSION = "event-rules-v1"
RULE_CONFIDENCE = 0.90
RULE_MIN_SCORE = 2.0  # at least two rule points for the leading type …
RULE_MIN_LEAD = 1.0  # … and at least one more than the next type
CLASSIFIER_MIN_CONFIDENCE = 0.50  # below this the guess is OTHER


class EventType(StrEnum):
    REGULATION_PUBLISHED = "REGULATION_PUBLISHED"
    IPO_FILED = "IPO_FILED"
    ACQUISITION_ANNOUNCED = "ACQUISITION_ANNOUNCED"
    COMPLIANCE_DISCLOSURE = "COMPLIANCE_DISCLOSURE"
    OTHER = "OTHER"


class Source(StrEnum):
    RULES = "rules"
    CLASSIFIER = "classifier"
    NONE = "none"  # nothing decided: OTHER by default


@dataclass(frozen=True, slots=True)
class EventGuess:
    event_type: EventType
    confidence: float
    source: Source


def _rules(*patterns: tuple[str, float]) -> tuple[tuple[re.Pattern[str], float], ...]:
    return tuple((re.compile(r"(?<![A-Za-z0-9])" + p + r"(?![A-Za-z0-9])", re.I), w) for p, w in patterns)


_RULES: Mapping[EventType, tuple[tuple[re.Pattern[str], float], ...]] = {
    EventType.REGULATION_PUBLISHED: _rules(
        (r"final rule", 2.0),
        (r"notice of proposed rulemaking", 2.0),
        (r"proposed rule", 1.0),
        (r"regulatory technical standards?", 1.0),
        (r"adopts? amendments? to", 1.0),
        (r"effective date", 1.0),
        (r"compliance date", 1.0),
        (r"code of federal regulations|\d+ cfr", 1.0),
    ),
    EventType.IPO_FILED: _rules(
        (r"initial public offering", 2.0),
        (r"form s-1|form f-1", 2.0),
        (r"registration statement", 1.0),
        (r"prospectus", 1.0),
        (r"underwriters?", 1.0),
        (r"proposed (?:maximum )?offering price|price range", 1.0),
        (r"to list (?:its )?(?:ordinary |common )?shares", 1.0),
    ),
    EventType.ACQUISITION_ANNOUNCED: _rules(
        (r"agreement and plan of merger", 2.0),
        (r"definitive (?:merger )?agreement", 2.0),
        (r"(?:agreed|agrees|agreement) to acquire", 2.0),
        (r"tender offer", 1.0),
        (r"merger consideration", 1.0),
        (r"all-cash transaction|per share in cash", 1.0),
        (r"expected to close", 1.0),
    ),
    EventType.COMPLIANCE_DISCLOSURE: _rules(
        (r"form 8-k", 1.0),
        (r"material weakness", 2.0),
        (r"consent order", 2.0),
        (r"cease[\s-]and[\s-]desist", 2.0),
        (r"wells notice", 2.0),
        (r"restatement", 1.0),
        (r"civil (?:money )?penalty", 1.0),
        (r"enforcement action", 1.0),
        (r"going concern", 1.0),
        (r"subpoena", 1.0),
    ),
}


def rule_scores(text: str) -> dict[EventType, float]:
    """Points per type: each pattern counts once, however often it occurs."""
    return {
        event_type: sum(weight for pattern, weight in patterns if pattern.search(text))
        for event_type, patterns in _RULES.items()
    }


def by_rules(text: str) -> EventGuess | None:
    ranked = sorted(rule_scores(text).items(), key=lambda item: item[1], reverse=True)
    (leader, top), (_, runner_up) = ranked[0], ranked[1]
    if top >= RULE_MIN_SCORE and top - runner_up >= RULE_MIN_LEAD:
        return EventGuess(leader, RULE_CONFIDENCE, Source.RULES)
    return None


# --- classifier arithmetic -------------------------------------------------------------------------------------------
_TOKEN = re.compile(r"\b\w\w+\b")


@dataclass(frozen=True, slots=True)
class LinearModel:
    """TF-IDF vocabulary and multinomial logistic-regression weights, as written by the training script."""

    version: str
    classes: tuple[EventType, ...]
    vocabulary: Mapping[str, int]
    idf: Sequence[float]
    coefficients: Sequence[Sequence[float]]  # one row per class
    intercepts: Sequence[float]

    def __post_init__(self) -> None:
        width = len(self.idf)
        if (
            len(self.classes) < 2
            or len(self.coefficients) != len(self.classes)
            or len(self.intercepts) != len(self.classes)
            or any(len(row) != width for row in self.coefficients)
            or any(not 0 <= index < width for index in self.vocabulary.values())
        ):
            raise ValueError("inconsistent classifier artifact")


def features(text: str, model: LinearModel) -> dict[int, float]:
    """L2-normalized TF-IDF over unigrams and bigrams, as ``{feature index: value}``."""
    tokens = _TOKEN.findall(text.lower())
    terms = tokens + [f"{a} {b}" for a, b in itertools.pairwise(tokens)]
    counts = Counter(model.vocabulary[t] for t in terms if t in model.vocabulary)
    weighted = {index: count * model.idf[index] for index, count in counts.items()}
    norm = math.sqrt(sum(v * v for v in weighted.values()))
    return {index: v / norm for index, v in weighted.items()} if norm else {}


def probabilities(text: str, model: LinearModel) -> dict[EventType, float]:
    x = features(text, model)
    logits = [
        intercept + sum(row[index] * value for index, value in x.items())
        for row, intercept in zip(model.coefficients, model.intercepts, strict=True)
    ]
    peak = max(logits)
    exps = [math.exp(v - peak) for v in logits]
    total = sum(exps)
    return {c: e / total for c, e in zip(model.classes, exps, strict=True)}


def by_classifier(text: str, model: LinearModel) -> EventGuess:
    ranked = sorted(probabilities(text, model).items(), key=lambda item: item[1], reverse=True)
    best, p = ranked[0]
    if best is EventType.OTHER or p < CLASSIFIER_MIN_CONFIDENCE:
        return EventGuess(EventType.OTHER, 0.0, Source.CLASSIFIER)
    return EventGuess(best, round(p, 4), Source.CLASSIFIER)


def guess(text: str, model: LinearModel | None) -> EventGuess:
    """Rules first; the classifier when no rule decides; OTHER with confidence 0 when there is neither."""
    if not text.strip():
        return EventGuess(EventType.OTHER, 0.0, Source.NONE)
    decided = by_rules(text)
    if decided is not None:
        return decided
    if model is None:
        return EventGuess(EventType.OTHER, 0.0, Source.NONE)
    return by_classifier(text, model)
