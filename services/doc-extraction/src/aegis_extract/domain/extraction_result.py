"""FR-DOC-04: ``ExtractionResultV1``, the strict shape of ``extraction.json``.

Every field is bounded and unknown fields are refused (``extra="forbid"``). The use case builds the result through this
model; a result that does not validate is never written as a completed extraction (it goes to review).
"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

from aegis_extract.domain.entities import MAX_MENTION_CHARS, MAX_MENTIONS

EXCERPT_CHARS = 2000  # FR-DOC-06: an excerpt, never the full text
MAX_RED_FLAGS = 100
MAX_SUMMARY_ENTITIES = 100

EventTypeName = Literal["REGULATION_PUBLISHED", "IPO_FILED", "ACQUISITION_ANNOUNCED", "COMPLIANCE_DISCLOSURE", "OTHER"]
Offset = Annotated[int, Field(ge=0)]
Unit = Annotated[float, Field(ge=0.0, le=1.0)]
Uuid = Annotated[str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")]


class _Strict(BaseModel):
    """Field names are snake_case here and camelCase in ``extraction.json``; unknown fields are refused either way."""

    model_config = ConfigDict(extra="forbid", frozen=True, alias_generator=to_camel, populate_by_name=True)

    def to_json(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True)


class EntityV1(_Strict):
    text: Annotated[str, Field(min_length=1, max_length=MAX_MENTION_CHARS)]
    label: Literal["ORG", "PERSON", "GPE", "AGENCY", "TICKER"]
    start: Offset
    end: Offset
    entity_id: Uuid | None = None
    match_type: Literal["TICKER_EXACT", "ALIAS_EXACT", "NAME_NORMALIZED", "TRIGRAM"] | None = None

    @model_validator(mode="after")
    def _span(self) -> "EntityV1":
        if self.end < self.start:
            raise ValueError("an entity ends before it starts")
        if (self.entity_id is None) != (self.match_type is None):
            raise ValueError("entity_id and match_type come together")
        return self


class RedFlagV1(_Strict):
    clause: Annotated[str, Field(min_length=1, max_length=100)]
    start_offset: Offset
    end_offset: Offset


class EventTypeV1(_Strict):
    guess: EventTypeName
    confidence: Unit
    source: Literal["rules", "classifier", "none"]
    rules_version: Annotated[str, Field(min_length=1, max_length=64)]
    classifier_version: Annotated[str, Field(min_length=1, max_length=64)] | None


class ParseV1(_Strict):
    parser: Literal["text", "json", "pdf", "html"]
    pages: Offset
    ocr_pages: Offset
    ocr_pages_skipped: Offset
    quality: Unit
    skipped: Literal["DOCUMENT_TOO_LARGE", "DOCUMENT_ENCRYPTED", "DOCUMENT_UNREADABLE", "PARSER_FAILED"] | None = None


class ConfidenceV1(_Strict):
    entities: Unit
    event_type: Unit
    parse_quality: Unit
    overall: Unit


class ExtractionResultV1(_Strict):
    schema_version: Literal["extraction-result-v1"] = "extraction-result-v1"
    file_id: Uuid
    extractor_version: Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9.-]{0,63}$")]
    content_type: Annotated[str, Field(min_length=1, max_length=100)]
    purpose: Annotated[str, Field(min_length=1, max_length=64)]
    source_bytes: Offset
    truncated: bool
    chunk_count: Offset
    status: Literal["COMPLETED", "REVIEW_REQUIRED"]
    confidence: ConfidenceV1
    parse: ParseV1
    event_type: EventTypeV1
    entities: Annotated[list[EntityV1], Field(max_length=2 * MAX_MENTIONS)]
    entities_truncated: bool
    red_flags: Annotated[list[RedFlagV1], Field(max_length=MAX_RED_FLAGS)]
    text_excerpt: Annotated[str, Field(max_length=EXCERPT_CHARS)]
    validation_failed: bool = False

    def summary(self) -> dict[str, object]:
        """What Files stores and publishes (FR-DOC-06): names, flags and an excerpt, never the text.

        People are left out: the summary travels in an event, and a person's name adds nothing to correlating a filing
        with registry entities. They stay in the artifact, which is read through Files' access control.
        """
        names: list[str] = []
        for entity in self.entities:
            if entity.label != "PERSON" and entity.text not in names:
                names.append(entity.text)
        return {
            "eventTypeGuess": self.event_type.guess,
            "mentionedEntities": names[:MAX_SUMMARY_ENTITIES],
            "redFlags": [flag.to_json() for flag in self.red_flags],
            "textExcerpt": self.text_excerpt,
        }
