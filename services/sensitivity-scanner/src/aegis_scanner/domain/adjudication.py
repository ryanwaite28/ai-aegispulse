"""The uncertain band of a Stage 2 scan and what a second opinion may do to it (FR-CLS-04, slice 12b2).

Pure. A scan whose confidence is at least 0.40 and below 0.60 is a finding the scanner is unsure of: events does not
apply it (§1.4.3 counts a Stage 2 result from 0.60). An adjudicator may read the same redacted text and give a
verdict. The verdict can confirm the finding or reduce it; it can never go beyond what the classifier proposed,
because the adjudicator is a language model reading text an outside publisher wrote.
"""

from collections.abc import Mapping
from dataclasses import dataclass

from aegis_scanner.domain.classifier import text_of
from aegis_scanner.domain.lexicon import NOTHING_FOUND, Category, Scan, Sensitivity, Severity

BAND_LOW = 0.40
#: From here a Stage 2 result counts without a second opinion.
BAND_HIGH = 0.60
#: The most text one question carries. It bounds what a single question can cost.
MAX_EXCERPT_CHARS = 8_000

#: USD per million tokens (input, output) for prompts of at most 100,000 tokens. A model without a row cannot be
#: budgeted, so it cannot be configured.
PRICES_USD_PER_MTOK: Mapping[str, tuple[float, float]] = {"claude-haiku-5-5": (0.10, 0.50)}


@dataclass(frozen=True, slots=True)
class Verdict:
    sensitivity: Sensitivity
    categories: tuple[Category, ...]
    severity: Severity
    confidence: float


def needs_second_opinion(scan: Scan) -> bool:
    return scan is not NOTHING_FOUND and BAND_LOW <= scan.confidence < BAND_HIGH


def excerpt(fields: Mapping[str, str]) -> str:
    """The text the classifier read, in the same order, cut to the question's size."""
    return text_of(fields)[:MAX_EXCERPT_CHARS]


def decide(proposed: Scan, verdict: Verdict) -> Scan:
    """The lower of proposal and verdict on each scale, the categories both name, the verdict's confidence."""
    return Scan(
        sensitivity=min(proposed.sensitivity, verdict.sensitivity),
        categories=tuple(c for c in proposed.categories if c in verdict.categories),
        severity=min(proposed.severity, verdict.severity),
        confidence=round(min(1.0, max(0.0, verdict.confidence)), 4),
        spans=proposed.spans,
    )


def cost_usd(model: str, input_tokens: int, output_tokens: int) -> float:
    per_input, per_output = PRICES_USD_PER_MTOK[model]
    return (input_tokens * per_input + output_tokens * per_output) / 1_000_000
