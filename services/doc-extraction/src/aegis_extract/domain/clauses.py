"""FR-DOC-03: red-flag clauses (``clauses-v1``, PROJECT.md §1.4.5) with the offsets of the sentence that holds them.

Offsets are character positions in the normalized text (``text.txt``), so a reviewer can be shown the sentence.
"""

import re
from dataclasses import dataclass

CLAUSES_VERSION = "clauses-v1"
CLAUSES = (
    "material weakness",
    "going concern",
    "restatement",
    "consent order",
    "cease and desist",
    "sanctions",
    "subpoena",
    "wells notice",
    "delisting",
    "default",
    "covenant breach",
    "investigation",
)
MAX_RED_FLAGS = 100

# A sentence ends at ., ! or ? followed by space and a capital, digit, quote or bracket, or at a blank line.
_BOUNDARY = re.compile(r"(?<=[.!?])[\"')\]]*\s+(?=[\"'(\[]?[A-Z0-9])|\n{2,}")
# Abbreviations whose full stop does not end a sentence.
_ABBREVIATION = re.compile(r"\b(?:Inc|Ltd|Corp|Co|No|Mr|Mrs|Ms|Dr|St|vs|U\.S|U\.K|e\.g|i\.e|Sec|Art|Reg)\.$")
_PATTERNS = tuple(
    (
        clause,
        re.compile(r"(?<![A-Za-z0-9])" + r"[\s-]+".join(map(re.escape, clause.split())) + r"(?![A-Za-z0-9])", re.I),
    )
    for clause in CLAUSES
)


@dataclass(frozen=True, slots=True)
class RedFlag:
    clause: str
    start_offset: int
    end_offset: int

    def to_json(self) -> dict[str, object]:
        return {"clause": self.clause, "startOffset": self.start_offset, "endOffset": self.end_offset}


def sentence_spans(text: str) -> list[tuple[int, int]]:
    """``(start, end)`` of each sentence, without the surrounding whitespace."""
    spans: list[tuple[int, int]] = []
    start = 0
    for boundary in _BOUNDARY.finditer(text):
        if _ABBREVIATION.search(text, start, boundary.start()):
            continue
        spans.append((start, boundary.start()))
        start = boundary.end()
    spans.append((start, len(text)))
    trimmed = []
    for a, b in spans:
        sentence = text[a:b]
        left = len(sentence) - len(sentence.lstrip())
        right = len(sentence.rstrip())
        if right > left:
            trimmed.append((a + left, a + right))
    return trimmed


def find_red_flags(text: str) -> list[RedFlag]:
    """One entry per clause and sentence, in text order (then lexicon order)."""
    flags: list[RedFlag] = []
    for start, end in sentence_spans(text):
        for clause, pattern in _PATTERNS:
            if pattern.search(text, start, end):
                flags.append(RedFlag(clause, start, end))
                if len(flags) == MAX_RED_FLAGS:
                    return flags
    return flags
