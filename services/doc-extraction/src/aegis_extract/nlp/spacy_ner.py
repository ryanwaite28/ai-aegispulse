"""spaCy ``en_core_web_sm`` as the NER port (FR-DOC-03). The pipeline is loaded once, at start.

Only the components NER needs are loaded. Text is processed in pieces cut at paragraph or line ends, so memory stays
flat for long documents; offsets are those of the whole text. One document is processed at a time (the pipeline is not
shared between threads), in a worker thread so the consumer's event loop keeps running.
"""

import asyncio
from collections.abc import Iterator
from typing import Any

import spacy

from aegis_extract.domain.entities import Mention
from aegis_platform.telemetry import timed_inference

MODEL = "en_core_web_sm"
# Measured in the image on 160,000 characters: 5,000-character pieces in batches of 4 peak at 196 MB and take 1.5 s;
# 20,000-character pieces in the default batches peak at 637 MB and take 2.6 s.
PIECE_CHARS = 5_000
BATCH = 4
_NOT_NEEDED = ["tagger", "parser", "attribute_ruler", "lemmatizer"]


def pieces(text: str, size: int = PIECE_CHARS) -> Iterator[tuple[int, str]]:
    """``(offset, piece)`` covering the text, each at most ``size`` long and cut at a paragraph, line or space."""
    start = 0
    while start < len(text):
        end = min(len(text), start + size)
        if end < len(text):
            for separator in ("\n\n", "\n", " "):
                cut = text.rfind(separator, start + size // 2, end)
                if cut != -1:
                    end = cut + len(separator)
                    break
        yield start, text[start:end]
        start = end


class SpacyNer:
    def __init__(self, nlp: Any | None = None) -> None:
        self._nlp = nlp if nlp is not None else spacy.load(MODEL, exclude=_NOT_NEEDED)
        self._one_at_a_time = asyncio.Lock()

    @property
    def model_version(self) -> str:
        meta = self._nlp.meta
        return f"{meta['lang']}_{meta['name']}-{meta['version']}"

    def _read(self, text: str) -> list[Mention]:
        found: list[Mention] = []
        parts = list(pieces(text))
        for (offset, _), doc in zip(
            parts, self._nlp.pipe((piece for _, piece in parts), batch_size=BATCH), strict=True
        ):
            found.extend(Mention(e.text, e.label_, offset + e.start_char, offset + e.end_char) for e in doc.ents)
        return found

    async def mentions(self, text: str) -> list[Mention]:
        async with self._one_at_a_time:
            with timed_inference(self.model_version):
                return await asyncio.to_thread(self._read, text)
