"""FR-DOC-01: what a file is routed to, by purpose and content type."""

from enum import StrEnum

from aegis_extract.domain.parsing import parser_for

TRANSACTION_BATCH = "TRANSACTION_BATCH"


class Route(StrEnum):
    BATCH = "batch"  # FR-TXN-02 (slice 11d)
    DOCUMENT = "document"  # FR-DOC-02: a content type this version has a parser for
    UNSUPPORTED_CONTENT_TYPE = "unsupported_content_type"


def route(purpose: str, content_type: str) -> Route:
    if purpose == TRANSACTION_BATCH:
        return Route.BATCH
    if parser_for(content_type) is not None:
        return Route.DOCUMENT
    return Route.UNSUPPORTED_CONTENT_TYPE
