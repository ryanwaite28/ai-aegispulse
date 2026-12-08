"""PDF to text (FR-DOC-02): pdfplumber page by page; a page with too little text is rendered and read by the OCR
engine, for at most ``MAX_OCR_PAGES`` pages per document. Runs inside the parser child process only."""

from pathlib import Path
from typing import Any, Protocol

import pdfplumber
from pdfminer.pdfdocument import PDFPasswordIncorrect
from pdfminer.pdfparser import PDFSyntaxError
from pdfplumber.utils.exceptions import PdfminerException

from aegis_extract.domain.parsing import MAX_OCR_PAGES, ParsedDocument, Parser, Skip, needs_ocr

OCR_DPI = 200
MAX_RENDER_PIXELS = 25_000_000  # a page that would render larger is not rendered (decompression bombs)
POINTS_PER_INCH = 72
MAX_TEXT_CHARS = 8 * 1024 * 1024  # pages after this much text are not read: the use case keeps at most 8 MiB


class OcrEngine(Protocol):
    def read(self, image: Any) -> str: ...


def _encrypted(error: BaseException) -> bool:
    """pdfplumber wraps pdfminer's error (as cause, context or first argument, depending on where it was raised)."""
    seen: BaseException | None = error
    while seen is not None:
        if isinstance(seen, PDFPasswordIncorrect):
            return True
        wrapped = seen.args[0] if seen.args and isinstance(seen.args[0], BaseException) else None
        seen = seen.__cause__ or seen.__context__ or wrapped
    return False


def _renderable(page: Any) -> bool:
    scale = OCR_DPI / POINTS_PER_INCH
    return float(page.width) * scale * float(page.height) * scale <= MAX_RENDER_PIXELS


def _page_text(page: Any) -> str:
    # A page pdfminer cannot read is a page without text, not a failed document: whatever it raises is caught.
    try:
        return page.extract_text() or ""
    except Exception:  # noqa: BLE001
        return ""


def _open(path: Path) -> Any | Skip:
    try:
        return pdfplumber.open(path)
    except (PdfminerException, PDFSyntaxError, PDFPasswordIncorrect, ValueError, OSError) as e:
        return Skip.DOCUMENT_ENCRYPTED if _encrypted(e) else Skip.DOCUMENT_UNREADABLE


def _pages(pdf: Any) -> list[Any] | None:
    try:
        return list(pdf.pages)
    except (PdfminerException, PDFSyntaxError, ValueError, KeyError, TypeError):
        return None


class _Reader:
    """Reads pages in order and keeps the counts the result reports."""

    def __init__(self, ocr: OcrEngine | None) -> None:
        self._ocr = ocr
        self.texts: list[str] = []
        self.with_text = self.ocr_pages = self.ocr_skipped = self.chars = 0

    def _recognise(self, page: Any, extracted: str) -> str:
        if self._ocr is None or self.ocr_pages >= MAX_OCR_PAGES or not _renderable(page):
            self.ocr_skipped += 1
            return extracted
        self.ocr_pages += 1
        return self._ocr.read(page.to_image(resolution=OCR_DPI).original) or extracted

    def read(self, page: Any) -> None:
        text = _page_text(page)
        if needs_ocr(text):
            text = self._recognise(page, text)
        if text.strip():
            self.with_text += 1
            self.texts.append(text)
            self.chars += len(text)
        page.close()  # drops the page's cached objects; a long document would otherwise keep them all


def parse_pdf(path: Path, ocr: OcrEngine | None) -> ParsedDocument:
    pdf = _open(path)
    if isinstance(pdf, Skip):
        return ParsedDocument.without_text(Parser.PDF, pdf)
    with pdf:
        pages = _pages(pdf)
        if pages is None:
            return ParsedDocument.without_text(Parser.PDF, Skip.DOCUMENT_UNREADABLE)
        reader = _Reader(ocr)
        for page in pages:
            if reader.chars < MAX_TEXT_CHARS:  # later pages are counted but not read
                reader.read(page)
    return ParsedDocument(
        Parser.PDF, "\n\n".join(reader.texts), len(pages), reader.with_text, reader.ocr_pages, reader.ocr_skipped
    )
