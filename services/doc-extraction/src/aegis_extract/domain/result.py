"""The extraction result of slice 11a. Entities, event type and clauses arrive with slice 11c; until then the result
says so: event type OTHER, nothing extracted, and a confidence that only reflects parse quality, which is below the
review threshold. A file is therefore recorded as REVIEW_REQUIRED, never as a completed extraction (FR-DOC-04)."""

from dataclasses import dataclass
from typing import Any

REVIEW_THRESHOLD = 0.70
WEIGHT_ENTITIES = 0.4
WEIGHT_EVENT_TYPE = 0.4
WEIGHT_PARSE_QUALITY = 0.2
EXCERPT_CHARS = 2000  # FR-DOC-06: an excerpt, never the full text


@dataclass(frozen=True, slots=True)
class Extraction:
    status: str
    confidence: float
    event_type_guess: str
    mentioned_entities: tuple[str, ...]
    text_excerpt: str

    def summary(self) -> dict[str, Any]:
        return {
            "eventTypeGuess": self.event_type_guess,
            "mentionedEntities": list(self.mentioned_entities),
            "redFlags": [],
            "textExcerpt": self.text_excerpt,
        }


def confidence(entities: float, event_type: float, parse_quality: float) -> float:
    """FR-DOC-04: weighted mean (entities 0.4, event type 0.4, parse quality 0.2), each input in [0, 1]."""
    for value in (entities, event_type, parse_quality):
        if not 0.0 <= value <= 1.0:
            raise ValueError("confidence inputs must be between 0 and 1")
    return round(WEIGHT_ENTITIES * entities + WEIGHT_EVENT_TYPE * event_type + WEIGHT_PARSE_QUALITY * parse_quality, 4)


def status_for(value: float) -> str:
    return "COMPLETED" if value >= REVIEW_THRESHOLD else "REVIEW_REQUIRED"


def text_only_extraction(text: str, parse_quality: float) -> Extraction:
    value = confidence(0.0, 0.0, parse_quality)
    return Extraction(status_for(value), value, "OTHER", (), text[:EXCERPT_CHARS])
