"""Text rules of FR-DOC-02: CSV and JSON previews, normalization (NFKC, whitespace collapsing, de-hyphenation), the
text limit, and chunking (1,000-token windows with a 100-token overlap, chunk ids ``{fileId}:{n}``).
Reading PDF and HTML is the parsing adapters' work; what they return goes through ``normalize`` like any other text."""

import json
import re
import unicodedata

from aegis_extract.domain.artifacts import Chunk

CHUNK_TOKENS = 1000
CHUNK_OVERLAP = 100
_SPACES = re.compile(r"[^\S\n]+")
_BLANK_LINES = re.compile(r"\n{3,}")
_BROKEN_WORD = re.compile(r"([^\W\d_])-\n([^\W\d_])")


def decode(data: bytes) -> str:
    """UTF-8 (a byte-order mark is dropped); undecodable bytes become U+FFFD instead of failing the file."""
    return data.decode("utf-8-sig", errors="replace")


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).replace("\r\n", "\n").replace("\r", "\n")
    lines = [_SPACES.sub(" ", line).strip() for line in text.split("\n")]
    return _BLANK_LINES.sub("\n\n", dehyphenate("\n".join(lines))).strip()


def dehyphenate(text: str) -> str:
    """Joins a word broken across a line end: ``exam-`` / ``ple`` becomes ``example``. Only when a letter precedes
    the hyphen and the next line starts with a lower-case letter, so ``well-`` / ``Known`` and ``2026-`` / ``12``
    stay as they are."""
    return _BROKEN_WORD.sub(lambda m: m[1] + m[2] if m[2].islower() else m[0], text)


def limit(text: str, max_bytes: int) -> tuple[str, bool]:
    """The text cut to at most ``max_bytes`` of UTF-8 (never inside a character), and whether it was cut."""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text, False
    return encoded[:max_bytes].decode("utf-8", errors="ignore"), True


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
