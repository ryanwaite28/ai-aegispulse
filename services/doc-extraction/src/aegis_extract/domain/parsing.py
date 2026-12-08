"""FR-DOC-02: what parsing a document produced, the limits it works within, and how good the result is.

Pure rules only. The parsers themselves (pdfplumber, Tesseract, selectolax) are adapters in ``aegis_extract.parsing``.
"""

from dataclasses import dataclass
from enum import StrEnum
from typing import Any

MIN_CHARS_PER_PAGE = 50  # a PDF page that yields less text than this is treated as scanned
MAX_OCR_PAGES = 50
MIB = 1024 * 1024


class Parser(StrEnum):
    TEXT = "text"
    JSON = "json"
    PDF = "pdf"
    HTML = "html"


class Skip(StrEnum):
    """Why a document has no text. Stable codes: they are stored in ``extraction.json`` and shown to reviewers."""

    DOCUMENT_TOO_LARGE = "DOCUMENT_TOO_LARGE"
    DOCUMENT_ENCRYPTED = "DOCUMENT_ENCRYPTED"
    DOCUMENT_UNREADABLE = "DOCUMENT_UNREADABLE"
    PARSER_FAILED = "PARSER_FAILED"


_BY_CONTENT_TYPE = {
    "text/plain": Parser.TEXT,
    "text/csv": Parser.TEXT,
    "application/json": Parser.JSON,
    "application/pdf": Parser.PDF,
    "text/html": Parser.HTML,
}
# The largest object a parser is given. A larger document is not failed: it goes to review (Skip.DOCUMENT_TOO_LARGE).
_SPOOL_LIMIT = {Parser.PDF: 64 * MIB, Parser.HTML: 8 * MIB}


def parser_for(content_type: str) -> Parser | None:
    return _BY_CONTENT_TYPE.get(content_type)


def spool_limit(parser: Parser) -> int:
    """Bytes of the object written to a file for this parser; 0 for the types read from memory."""
    return _SPOOL_LIMIT.get(parser, 0)


def needs_ocr(page_text: str) -> bool:
    return len(page_text.strip()) < MIN_CHARS_PER_PAGE


@dataclass(frozen=True, slots=True)
class ParsedDocument:
    parser: Parser
    text: str
    pages: int = 0  # PDF only
    pages_with_text: int = 0
    ocr_pages: int = 0
    ocr_pages_skipped: int = 0  # low-yield pages beyond the OCR limit, or too large to render
    skipped: Skip | None = None

    @classmethod
    def without_text(cls, parser: Parser, reason: Skip) -> "ParsedDocument":
        return cls(parser, "", skipped=reason)

    @property
    def quality(self) -> float:
        """0..1, the parse-quality term of FR-DOC-04: the share of PDF pages that produced text; otherwise whether
        there is any text."""
        if self.skipped is not None or not self.text.strip():
            return 0.0
        if self.parser is Parser.PDF:
            return round(self.pages_with_text / self.pages, 4) if self.pages else 0.0
        return 1.0

    def summary(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "parser": self.parser.value,
            "pages": self.pages,
            "ocrPages": self.ocr_pages,
            "ocrPagesSkipped": self.ocr_pages_skipped,
            "quality": self.quality,
        }
        if self.skipped is not None:
            out["skipped"] = self.skipped.value
        return out

    def to_json(self) -> dict[str, Any]:
        return {
            "parser": self.parser.value,
            "text": self.text,
            "pages": self.pages,
            "pagesWithText": self.pages_with_text,
            "ocrPages": self.ocr_pages,
            "ocrPagesSkipped": self.ocr_pages_skipped,
            "skipped": None if self.skipped is None else self.skipped.value,
        }

    @classmethod
    def from_json(cls, data: Any) -> "ParsedDocument":
        """Strict: the result file is written by this service's own child process, and anything else is rejected."""
        if not isinstance(data, dict) or set(data) != set(_FIELDS):
            raise ValueError("unexpected parser result")
        if not isinstance(data["text"], str):
            raise ValueError("unexpected parser result")
        pages, with_text, ocr, ocr_skipped = (
            data[name] for name in ("pages", "pagesWithText", "ocrPages", "ocrPagesSkipped")
        )
        if any(isinstance(n, bool) or not isinstance(n, int) or n < 0 for n in (pages, with_text, ocr, ocr_skipped)):
            raise ValueError("unexpected parser result")
        skipped = None if data["skipped"] is None else Skip(data["skipped"])
        return cls(Parser(data["parser"]), data["text"], pages, with_text, ocr, ocr_skipped, skipped)


_FIELDS = ("parser", "text", "pages", "pagesWithText", "ocrPages", "ocrPagesSkipped", "skipped")
