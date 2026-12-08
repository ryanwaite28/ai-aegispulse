"""FR-DOC-04: the extraction result. What was extracted, how sure the result is, and where it is routed.

``confidence = 0.4 * entities + 0.4 * event type + 0.2 * parse quality``; 0.70 or more is a completed extraction,
anything below goes to review. The entities term is how well the document could be tied to an entity the tenant
knows: the best Registry match among its organisations and tickers (exact 1.0, normalized name 0.9, fuzzy its
similarity), and 0 when none is known. A document that names nobody the tenant tracks is therefore reviewed by a
person, however clear its event type is.
"""

from dataclasses import dataclass
from typing import Literal

from aegis_extract.domain import entities
from aegis_extract.domain.clauses import RedFlag
from aegis_extract.domain.entities import Mention, Resolution
from aegis_extract.domain.event_type import RULES_VERSION, EventGuess, EventType, Source
from aegis_extract.domain.extraction_result import (
    EXCERPT_CHARS,
    ConfidenceV1,
    EntityV1,
    EventTypeV1,
    ExtractionResultV1,
    ParseV1,
    RedFlagV1,
)
from aegis_extract.domain.parsing import ParsedDocument

REVIEW_THRESHOLD = 0.70
WEIGHT_ENTITIES = 0.4
WEIGHT_EVENT_TYPE = 0.4
WEIGHT_PARSE_QUALITY = 0.2
Status = Literal["COMPLETED", "REVIEW_REQUIRED"]


@dataclass(frozen=True, slots=True)
class ResolvedMention:
    mention: Mention
    resolution: Resolution | None  # None: not sent to the Registry (people, places, agencies)


@dataclass(frozen=True, slots=True)
class Extracted:
    mentions: tuple[ResolvedMention, ...]
    truncated: bool  # the text was longer than the analysed part, or a limit cut a list
    event: EventGuess
    classifier_version: str | None
    red_flags: tuple[RedFlag, ...]
    entities_confidence: float  # the entities term of the confidence

    @classmethod
    def nothing(cls, classifier_version: str | None) -> "Extracted":
        return cls((), False, EventGuess(EventType.OTHER, 0.0, Source.NONE), classifier_version, (), 0.0)


@dataclass(frozen=True, slots=True)
class FileFacts:
    """The file facts every result carries."""

    file_id: str
    extractor_version: str
    content_type: str
    purpose: str
    source_bytes: int
    truncated: bool
    chunk_count: int


def confidence(entity_term: float, event_type: float, parse_quality: float) -> float:
    """FR-DOC-04: weighted mean (entities 0.4, event type 0.4, parse quality 0.2), each input in [0, 1]."""
    for value in (entity_term, event_type, parse_quality):
        if not 0.0 <= value <= 1.0:
            raise ValueError("confidence inputs must be between 0 and 1")
    return round(
        WEIGHT_ENTITIES * entity_term + WEIGHT_EVENT_TYPE * event_type + WEIGHT_PARSE_QUALITY * parse_quality, 4
    )


def status_for(value: float) -> Status:
    return "COMPLETED" if value >= REVIEW_THRESHOLD else "REVIEW_REQUIRED"


def entities_confidence(found: tuple[ResolvedMention, ...]) -> float:
    qualities = [entities.match_quality(r.resolution) for r in found if r.resolution is not None]
    return round(max(qualities, default=0.0), 4)


def _parse(parsed: ParsedDocument) -> ParseV1:
    return ParseV1(
        parser=parsed.parser.value,
        pages=parsed.pages,
        ocr_pages=parsed.ocr_pages,
        ocr_pages_skipped=parsed.ocr_pages_skipped,
        quality=parsed.quality,
        skipped=None if parsed.skipped is None else parsed.skipped.value,
    )


def _entity(found: ResolvedMention) -> EntityV1:
    resolution = found.resolution
    known = resolution is not None and resolution.entity_id is not None and resolution.match_type is not None
    return EntityV1.model_validate(
        {
            "text": found.mention.text,
            "label": found.mention.label,
            "start": found.mention.start,
            "end": found.mention.end,
            "entity_id": resolution.entity_id if known and resolution is not None else None,
            "match_type": resolution.match_type if known and resolution is not None else None,
        }
    )


def build(source: FileFacts, parsed: ParsedDocument, body: str, extracted: Extracted) -> ExtractionResultV1:
    """The validated result. Raises ``pydantic.ValidationError`` when what was extracted does not fit the schema."""
    overall = confidence(extracted.entities_confidence, extracted.event.confidence, parsed.quality)
    return ExtractionResultV1(
        file_id=source.file_id,
        extractor_version=source.extractor_version,
        content_type=source.content_type,
        purpose=source.purpose,
        source_bytes=source.source_bytes,
        truncated=source.truncated,
        chunk_count=source.chunk_count,
        status=status_for(overall),
        confidence=ConfidenceV1(
            entities=extracted.entities_confidence,
            event_type=extracted.event.confidence,
            parse_quality=parsed.quality,
            overall=overall,
        ),
        parse=_parse(parsed),
        event_type=EventTypeV1.model_validate(
            {
                "guess": extracted.event.event_type.value,
                "confidence": extracted.event.confidence,
                "source": extracted.event.source.value,
                "rules_version": RULES_VERSION,
                "classifier_version": extracted.classifier_version,
            }
        ),
        entities=[_entity(found) for found in extracted.mentions],
        entities_truncated=extracted.truncated,
        red_flags=[
            RedFlagV1(clause=f.clause, start_offset=f.start_offset, end_offset=f.end_offset)
            for f in extracted.red_flags
        ],
        text_excerpt=body[:EXCERPT_CHARS],
    )


def for_review(
    source: FileFacts, parsed: ParsedDocument, body: str, classifier_version: str | None
) -> ExtractionResultV1:
    """The result recorded when the extracted one failed validation: the text only, confidence 0, flagged. A result
    that cannot be vouched for is never passed on as an extraction (FR-DOC-04)."""
    empty = Extracted.nothing(classifier_version)
    result = build(source, parsed, body, empty)
    return result.model_copy(
        update={
            "status": "REVIEW_REQUIRED",
            "validation_failed": True,
            "confidence": ConfidenceV1(entities=0.0, event_type=0.0, parse_quality=parsed.quality, overall=0.0),
        }
    )
