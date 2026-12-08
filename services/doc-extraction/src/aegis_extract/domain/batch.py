"""FR-TXN-02: reading a transaction batch file (CSV with a header, or a JSON array) into numbered rows.

Pure rules only. A row is not judged here: Ingestion owns the FR-TXN-01 rules and answers a verdict per row. This
module decides what a row is, what its number is, and when a file cannot be read as a batch at all.
"""

import csv
import io
import json
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

MAX_ROWS = 50_000
CHUNK_ROWS = 500
MAX_BYTES = 32 * 1024 * 1024  # of the file; a larger one is not read
MAX_ROW_BYTES = 8 * 1024  # of one row as JSON: every valid FR-TXN-01 row is smaller (4 KiB of metadata at most)
MAX_ISSUE_CHARS = 300

REQUIRED = ("accountId", "counterpartyId", "counterpartyName", "amount", "currency", "country", "channel", "occurredAt")
OPTIONAL = ("metadata", "idempotencyKey")
EXTRA_CELLS = "(extra cells)"
ROW_TOO_LARGE = "the row is larger than 8 KiB"
_FORMULA_START = ("=", "+", "-", "@", "\t", "\r")
_FORMATS = {"text/csv": "csv", "application/json": "json"}


class Rejection(StrEnum):
    """Why a file is not a batch. Stable codes: they are the file's failure reason."""

    CONTENT_TYPE_UNSUPPORTED = "BATCH_CONTENT_TYPE_UNSUPPORTED"
    TOO_LARGE = "BATCH_TOO_LARGE"
    UNREADABLE = "BATCH_UNREADABLE"
    HEADER_INVALID = "BATCH_HEADER_INVALID"
    EMPTY = "BATCH_EMPTY"
    ROW_LIMIT_EXCEEDED = "BATCH_ROW_LIMIT_EXCEEDED"


class UnreadableBatchError(Exception):
    def __init__(self, reason: Rejection) -> None:
        super().__init__(reason.value)
        self.reason = reason


@dataclass(frozen=True, slots=True)
class RowIssue:
    row_number: int
    field: str
    issue: str


@dataclass(frozen=True, slots=True)
class ChunkVerdict:
    """Ingestion's answer for one chunk."""

    accepted: int
    rejected: int
    issues: Sequence[RowIssue]


@dataclass(frozen=True, slots=True)
class Batch:
    format: str  # csv | json
    rows: Sequence[Any]  # row n is rows[n - 1]
    # Rows not sent as they are (too large): Ingestion gets an empty placeholder, and this issue is reported.
    withheld: Mapping[int, str] = field(default_factory=dict)


def batch_format(content_type: str) -> str:
    try:
        return _FORMATS[content_type]
    except KeyError:
        raise UnreadableBatchError(Rejection.CONTENT_TYPE_UNSUPPORTED) from None


def read(content_type: str, data: bytes) -> Batch:
    """The file's rows, numbered from 1. Raises ``UnreadableBatchError`` when the file is not a batch."""
    kind = batch_format(content_type)
    if len(data) > MAX_BYTES:
        raise UnreadableBatchError(Rejection.TOO_LARGE)
    rows = _csv_rows(data) if kind == "csv" else _json_rows(data)
    if not rows:
        raise UnreadableBatchError(Rejection.EMPTY)
    withheld: dict[int, str] = {}
    for index, row in enumerate(rows):
        if _json_size(row) > MAX_ROW_BYTES:
            rows[index] = None
            withheld[index + 1] = ROW_TOO_LARGE
    return Batch(kind, rows, withheld)


def chunks(batch: Batch) -> Iterator[tuple[int, Sequence[Any]]]:
    """``(startRow, rows)`` for each chunk of at most 500 rows, in order."""
    for start in range(0, len(batch.rows), CHUNK_ROWS):
        yield start + 1, batch.rows[start : start + CHUNK_ROWS]


def _json_size(row: Any) -> int:
    return len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _not_finite(_: str) -> Any:
    raise ValueError("NaN and Infinity are not JSON")


def _json_rows(data: bytes) -> list[Any]:
    try:
        parsed = json.loads(data, parse_constant=_not_finite)
    except (ValueError, RecursionError):  # includes UnicodeDecodeError and JSONDecodeError
        raise UnreadableBatchError(Rejection.UNREADABLE) from None
    if not isinstance(parsed, list):
        raise UnreadableBatchError(Rejection.UNREADABLE)
    if len(parsed) > MAX_ROWS:
        raise UnreadableBatchError(Rejection.ROW_LIMIT_EXCEEDED)
    return parsed


def _header(record: Sequence[str]) -> list[str]:
    names = [name.strip() for name in record]
    known = set(REQUIRED) | set(OPTIONAL)
    if len(set(names)) != len(names) or not set(REQUIRED) <= set(names) or not set(names) <= known:
        raise UnreadableBatchError(Rejection.HEADER_INVALID)
    return names


def _csv_rows(data: bytes) -> list[Any]:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise UnreadableBatchError(Rejection.UNREADABLE) from None
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    rows: list[Any] = []
    header: list[str] | None = None
    try:
        for record in reader:
            if not record:  # a blank line is not a row
                continue
            if header is None:
                header = _header(record)
                continue
            if len(rows) == MAX_ROWS:
                raise UnreadableBatchError(Rejection.ROW_LIMIT_EXCEEDED)
            rows.append(_csv_row(header, record))
    except csv.Error:
        raise UnreadableBatchError(Rejection.UNREADABLE) from None
    if header is None:
        raise UnreadableBatchError(Rejection.EMPTY)
    return rows


def _csv_row(header: Sequence[str], record: Sequence[str]) -> dict[str, Any]:
    row: dict[str, Any] = {}
    for name, cell in zip(header, record, strict=False):
        if cell == "" and name in OPTIONAL:
            continue  # an empty optional cell means the field is absent
        row[name] = _metadata(cell) if name == "metadata" else cell
    if len(record) > len(header):
        row[EXTRA_CELLS] = len(record) - len(header)  # not a transaction field: Ingestion rejects the row for it
    return row


def _metadata(cell: str) -> Any:
    """The cell as a JSON object; anything else is passed on as text, and Ingestion rejects the row for it."""
    try:
        value = json.loads(cell, parse_constant=_not_finite)
    except (ValueError, RecursionError):
        return cell
    return value if isinstance(value, dict) else cell


def with_withheld(batch: Batch, issues: Sequence[RowIssue]) -> list[RowIssue]:
    """Row issues in row order; a withheld row reports why it was withheld instead of the placeholder's verdict."""
    kept = [i for i in issues if i.row_number not in batch.withheld]
    own = [RowIssue(number, "", issue) for number, issue in batch.withheld.items()]
    return sorted(kept + own, key=lambda i: i.row_number)


def _cell(value: str) -> str:
    """Bounded, and never read as a formula by a spreadsheet."""
    text = value[:MAX_ISSUE_CHARS]
    return "'" + text if text.startswith(_FORMULA_START) else text


def row_errors_csv(issues: Sequence[RowIssue]) -> bytes:
    """``rowNumber,field,issue``. Row numbers, field names and rule messages only: never a cell's value."""
    out = io.StringIO(newline="")
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(("rowNumber", "field", "issue"))
    for issue in issues:
        writer.writerow((issue.row_number, _cell(issue.field), _cell(issue.issue)))
    return out.getvalue().encode("utf-8")


def summary(
    *, file_id: str, extractor_version: str, content_type: str, source_bytes: int, batch: Batch, rejected: int
) -> dict[str, Any]:
    """``extraction.json`` of a batch file."""
    return {
        "schemaVersion": "1",
        "kind": "transaction-batch",
        "fileId": file_id,
        "extractorVersion": extractor_version,
        "contentType": content_type,
        "format": batch.format,
        "sourceBytes": source_bytes,
        "rows": len(batch.rows),
        "rowsAccepted": len(batch.rows) - rejected,
        "rowsRejected": rejected,
    }
