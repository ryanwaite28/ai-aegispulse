"""FR-DOC-01: what a file is routed to, by purpose and content type."""

from enum import StrEnum

TRANSACTION_BATCH = "TRANSACTION_BATCH"
TEXT_CONTENT_TYPES = frozenset({"text/plain", "text/csv", "application/json"})


class Route(StrEnum):
    BATCH = "batch"  # FR-TXN-02 (slice 11d)
    TEXT = "text"  # document path, content types this version reads
    UNSUPPORTED_CONTENT_TYPE = "unsupported_content_type"  # PDF and HTML until slice 11b


def route(purpose: str, content_type: str) -> Route:
    if purpose == TRANSACTION_BATCH:
        return Route.BATCH
    if content_type in TEXT_CONTENT_TYPES:
        return Route.TEXT
    return Route.UNSUPPORTED_CONTENT_TYPE
