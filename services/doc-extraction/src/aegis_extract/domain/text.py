"""Text for the content types slice 11a handles (plain text, CSV and JSON previews), normalization and chunking
(FR-DOC-02: NFKC, whitespace collapsing, 1,000-token windows with a 100-token overlap, chunk ids ``{fileId}:{n}``).
PDF, OCR, HTML and de-hyphenation arrive with slice 11b."""

import json
import re
import unicodedata

from aegis_extract.domain.artifacts import Chunk

CHUNK_TOKENS = 1000
CHUNK_OVERLAP = 100
_SPACES = re.compile(r"[^\S\n]+")
_BLANK_LINES = re.compile(r"\n{3,}")


def decode(data: bytes) -> str:
    """UTF-8 (a byte-order mark is dropped); undecodable bytes become U+FFFD instead of failing the file."""
    return data.decode("utf-8-sig", errors="replace")


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).replace("\r\n", "\n").replace("\r", "\n")
    lines = [_SPACES.sub(" ", line).strip() for line in text.split("\n")]
    return _BLANK_LINES.sub("\n\n", "\n".join(lines)).strip()


def json_preview(data: bytes) -> str:
    """A stable, readable rendering of a JSON document; text that is not JSON is kept as it is."""
    raw = decode(data)
    try:
        return json.dumps(json.loads(raw), indent=2, sort_keys=True, ensure_ascii=False)
    except ValueError:
        return raw


def chunk(file_id: str, text: str, size: int = CHUNK_TOKENS, overlap: int = CHUNK_OVERLAP) -> list[Chunk]:
    """Windows of ``size`` whitespace-separated tokens, each starting ``size - overlap`` tokens after the previous."""
    if not 0 <= overlap < size:
        raise ValueError("overlap must be smaller than the window")
    tokens = text.split()
    chunks: list[Chunk] = []
    start = 0
    while start < len(tokens):
        chunks.append(Chunk(f"{file_id}:{len(chunks)}", " ".join(tokens[start : start + size])))
        if start + size >= len(tokens):
            break
        start += size - overlap
    return chunks
