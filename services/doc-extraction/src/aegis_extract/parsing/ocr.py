"""Tesseract 5 through pytesseract (FR-DOC-02). pytesseract starts the ``tesseract`` binary with an argument list (no
shell) and passes the page as a temporary image file under TMPDIR."""

from typing import Any

import pytesseract

LANGUAGE = "eng"
PAGE_TIMEOUT_S = 60


class TesseractEngine:
    def read(self, image: Any) -> str:
        text: str = pytesseract.image_to_string(image, lang=LANGUAGE, timeout=PAGE_TIMEOUT_S)
        return text
