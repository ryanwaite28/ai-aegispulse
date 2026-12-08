"""FR-DOC-03: entity mentions and ticker candidates. Pure rules: the NER model is an adapter, and a ticker candidate
becomes a ticker only when the Registry confirms it."""

import re
from collections.abc import Iterable
from dataclasses import dataclass

AGENCIES_VERSION = "agencies-v1"
ORG, PERSON, GPE, AGENCY, TICKER = "ORG", "PERSON", "GPE", "AGENCY", "TICKER"
KEPT_LABELS = frozenset({ORG, PERSON, GPE})
MAX_MENTIONS = 200
MAX_MENTION_CHARS = 200  # Files accepts names up to this length; a longer span is not a name
MAX_TICKER_CANDIDATES = 200
MAX_ANALYSED_CHARS = 200_000  # NER runs in a thread, which cannot be stopped at the deadline: its input is bounded

_AGENCIES = frozenset(
    {
        "sec",
        "securities and exchange commission",
        "u.s. securities and exchange commission",
        "finra",
        "financial industry regulatory authority",
        "cftc",
        "commodity futures trading commission",
        "ofac",
        "office of foreign assets control",
        "doj",
        "department of justice",
        "fincen",
        "financial crimes enforcement network",
        "federal reserve",
        "federal reserve board",
        "fdic",
        "federal deposit insurance corporation",
        "occ",
        "office of the comptroller of the currency",
        "fca",
        "financial conduct authority",
        "pra",
        "prudential regulation authority",
        "esma",
        "european securities and markets authority",
        "eba",
        "european banking authority",
        "ecb",
        "european central bank",
        "bafin",
        "mas",
        "monetary authority of singapore",
        "markets authority",
    }
)
# Job titles and document names the small model tends to tag as organisations.
_NOT_ENTITIES = frozenset(
    {
        "general counsel",
        "chair of the board",
        "board",
        "board of directors",
        "chief executive officer",
        "chief financial officer",
        "wells notice",
        "form 8-k",
        "form s-1",
        "form f-1",
        "form 10-k",
        "form 10-q",
        "code of federal regulations",
    }
)
_SPACE = re.compile(r"\s+")
# FR-DOC-03: \$?[A-Z]{1,5}(\.[A-Z])? as a whole token.
_TICKER = re.compile(r"(?<![A-Za-z0-9$.])\$?([A-Z]{1,5}(?:\.[A-Z])?)(?![A-Za-z0-9])")


@dataclass(frozen=True, slots=True)
class Mention:
    text: str
    label: str
    start: int
    end: int


def normalize_name(name: str) -> str:
    """The form two mentions are compared in: lower case, single spaces, no leading article, no trailing punctuation
    (``Acme Inc`` at the end of a sentence and ``Acme Inc.`` are one company)."""
    key = _SPACE.sub(" ", name).strip().strip(",;:.").lower()
    return key.removeprefix("the ")


def label_for(name: str, model_label: str) -> str | None:
    """The label a mention is kept under, or None when it is not an entity FR-DOC-03 asks for."""
    key = normalize_name(name)
    if model_label not in KEPT_LABELS or key in _NOT_ENTITIES:
        return None
    if model_label == ORG and key in _AGENCIES:
        return AGENCY
    return model_label


def distinct_mentions(found: Iterable[Mention], limit: int = MAX_MENTIONS) -> tuple[list[Mention], bool]:
    """First occurrence of each (label, name), in text order; and whether the limit cut the list."""
    seen: set[tuple[str, str]] = set()
    kept: list[Mention] = []
    for mention in sorted(found, key=lambda m: (m.start, m.end)):
        key = (mention.label, normalize_name(mention.text))
        if not key[1] or key in seen or len(mention.text) > MAX_MENTION_CHARS:
            continue
        if len(kept) == limit:
            return kept, True
        seen.add(key)
        kept.append(Mention(_SPACE.sub(" ", mention.text).strip(), mention.label, mention.start, mention.end))
    return kept, False


def ticker_candidates(text: str, limit: int = MAX_TICKER_CANDIDATES) -> list[Mention]:
    """Distinct candidate symbols at their first position, without the ``$``. Most are ordinary words: a candidate is
    a ticker only when the Registry confirms it."""
    found: list[Mention] = []
    seen: set[str] = set()
    for match in _TICKER.finditer(text):
        symbol = match.group(1)
        if symbol not in seen:
            seen.add(symbol)
            found.append(Mention(symbol, TICKER, match.start(1), match.end(1)))
            if len(found) == limit:
                break
    return found


@dataclass(frozen=True, slots=True)
class Resolution:
    """The Registry's answer for one mention or ticker (FR-ENT-03). ``entity_id`` is None when nothing matched."""

    mention: str
    entity_id: str | None
    match_type: str | None
    similarity: float | None


_EXACT = frozenset({"TICKER_EXACT", "ALIAS_EXACT"})


def match_quality(resolution: Resolution) -> float:
    """How far a match can be relied on, 0..1: exact 1.0, a normalized name 0.9, a fuzzy match its similarity."""
    if resolution.entity_id is None or resolution.match_type is None:
        return 0.0
    if resolution.match_type in _EXACT:
        return 1.0
    if resolution.match_type == "NAME_NORMALIZED":
        return 0.9
    return min(1.0, max(0.0, resolution.similarity or 0.0))
