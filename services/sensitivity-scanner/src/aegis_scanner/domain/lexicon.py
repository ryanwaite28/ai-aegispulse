"""``sensitivity-stub-v0`` (FR-CLS-04, Phase 12a): a deterministic lexicon over the redacted text fields of an event.

Pure. The same text always gives the same result, on every machine: no model, no randomness, no clock. It exists so
the Stage 2 path (request, patch, degradation) is real before the trained classifier of Phase 12b replaces it.

What it reads is already redacted by Stage 1 (secrets, card numbers and identifiers are masked), so it looks for
*language*, not for values: handling markers, regulatory actions, financial distress.
"""

import re
from dataclasses import dataclass
from enum import IntEnum, StrEnum

CLASSIFIER_VERSION = "sensitivity-stub-v0"
MAX_SPANS = 50


class Severity(IntEnum):
    INFO = 0
    LOW = 1
    MEDIUM = 2
    HIGH = 3
    CRITICAL = 4


class Sensitivity(IntEnum):
    INTERNAL = 0
    CONFIDENTIAL = 1
    RESTRICTED = 2


class Category(StrEnum):
    PII = "PII"
    MNPI = "MNPI"
    REGULATORY = "REGULATORY"
    FINANCIAL = "FINANCIAL"


@dataclass(frozen=True, slots=True)
class Term:
    phrase: str
    category: Category
    severity: Severity
    sensitivity: Sensitivity = Sensitivity.CONFIDENTIAL


def _terms(category: Category, severity: Severity, phrases: str, sensitivity: Sensitivity) -> tuple[Term, ...]:
    return tuple(Term(p.strip(), category, severity, sensitivity) for p in phrases.split(",") if p.strip())


_C, _R, _I = Sensitivity.CONFIDENTIAL, Sensitivity.RESTRICTED, Sensitivity.INTERNAL
LEXICON: tuple[Term, ...] = (
    # Handling markers: the author says who may read it.
    *_terms(
        Category.MNPI,
        Severity.HIGH,
        "strictly confidential, attorney-client privileged, restricted distribution, insider information",
        _R,
    ),
    *_terms(
        Category.MNPI,
        Severity.HIGH,
        "material non-public, embargoed until, under embargo, not for distribution, pre-announcement, "
        "prior to public announcement, confidential draft",
        _C,
    ),
    # Regulatory action against a firm.
    *_terms(
        Category.REGULATORY,
        Severity.CRITICAL,
        "cease and desist, trading halt, trading suspension, license revoked, criminal charges, asset freeze",
        _C,
    ),
    *_terms(
        Category.REGULATORY,
        Severity.HIGH,
        "enforcement action, consent order, wells notice, subpoena, sanctions, civil penalty, "
        "regulatory investigation, market manipulation, insider trading, money laundering",
        _C,
    ),
    *_terms(
        Category.REGULATORY,
        Severity.MEDIUM,
        "final rule, proposed rule, comment period, compliance deadline, regulatory filing, supervisory guidance",
        _I,
    ),
    # Financial distress and corporate events.
    *_terms(
        Category.FINANCIAL,
        Severity.CRITICAL,
        "bankruptcy, insolvency, chapter 11, accounting fraud, delisting",
        _C,
    ),
    *_terms(
        Category.FINANCIAL,
        Severity.HIGH,
        "going concern, material weakness, restatement, covenant breach, event of default, "
        "profit warning, credit downgrade, hostile takeover",
        _C,
    ),
    *_terms(
        Category.FINANCIAL,
        Severity.MEDIUM,
        "merger agreement, tender offer, acquisition of, initial public offering, earnings guidance, "
        "share buyback, dividend cut",
        _I,
    ),
    # Personal data described in words (values are masked upstream).
    *_terms(
        Category.PII,
        Severity.MEDIUM,
        "date of birth, social security number, passport number, home address, medical record",
        _C,
    ),
)


def _pattern(phrase: str) -> re.Pattern[str]:
    # Whole words, any run of whitespace or a hyphen between them: "material  non-public" and "material non public".
    words = [re.escape(w) for w in re.split(r"[\s-]+", phrase)]
    return re.compile(r"(?<![a-z0-9])" + r"[\s-]+".join(words) + r"(?![a-z0-9])", re.IGNORECASE)


_COMPILED: tuple[tuple[Term, re.Pattern[str]], ...] = tuple((t, _pattern(t.phrase)) for t in LEXICON)


@dataclass(frozen=True, slots=True)
class Span:
    field: str
    start: int
    end: int
    category: Category


@dataclass(frozen=True, slots=True)
class Scan:
    sensitivity: Sensitivity
    categories: tuple[Category, ...]
    severity: Severity
    confidence: float
    spans: tuple[Span, ...]


#: No term matched: nothing to add, and below the 0.60 at which a Stage 2 result counts (§1.4.3).
NOTHING_FOUND = Scan(Sensitivity.INTERNAL, (), Severity.LOW, 0.3, ())


def confidence(distinct_terms: int) -> float:
    """One matched term is a signal (0.65), each further distinct term adds 0.10, up to 0.95."""
    if distinct_terms <= 0:
        return NOTHING_FOUND.confidence
    return round(min(0.95, 0.55 + 0.10 * distinct_terms), 2)


def scan(fields: dict[str, str]) -> Scan:
    """Fields are read in name order, so the result does not depend on the order they were sent in."""
    spans: list[Span] = []
    matched: dict[str, Term] = {}
    for name in sorted(fields):
        text = fields[name]  # matched as sent (case-insensitive), so span positions are positions in that text
        for term, pattern in _COMPILED:
            for m in pattern.finditer(text):
                matched[term.phrase] = term
                spans.append(Span(name, m.start(), m.end(), term.category))
    if not matched:
        return NOTHING_FOUND
    terms = matched.values()
    spans.sort(key=lambda s: (s.field, s.start, s.end, s.category))
    return Scan(
        sensitivity=max(t.sensitivity for t in terms),
        categories=tuple(sorted({t.category for t in terms})),
        severity=max(t.severity for t in terms),
        confidence=confidence(len(matched)),
        spans=tuple(spans[:MAX_SPANS]),
    )
