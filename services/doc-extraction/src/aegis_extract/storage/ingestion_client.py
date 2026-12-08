"""The Ingestion action this service may call (§5.7: ``ingestion.submitTransactionBatch``, FR-TXN-02), with its
SERVICE token. A typed client only: no business logic."""

from collections.abc import Sequence
from typing import Any

from aegis_extract.domain.batch import ChunkVerdict, RowIssue
from aegis_platform.errors import TransientError
from aegis_platform.service_client import InternalServiceClient


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


class IngestionClient:
    def __init__(self, http: InternalServiceClient) -> None:
        self._http = http

    async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Sequence[Any]) -> ChunkVerdict:
        # Rows are keyed {fileId}:{rowNumber} in Ingestion: a repeated chunk inserts nothing, so it is safe to retry.
        data = await self._http.invoke(
            "submitTransactionBatch",
            {"tenantId": tenant_id, "fileId": file_id, "startRow": start_row, "rows": list(rows)},
            idempotent=True,
        )
        body = data if isinstance(data, dict) else {}
        accepted, rejected, errors = (
            _count(body.get("rowsAccepted")),
            _count(body.get("rowsRejected")),
            body.get("rowErrors"),
        )
        if accepted is None or rejected is None or not isinstance(errors, list):
            raise TransientError("DEPENDENCY_UNAVAILABLE", "ingestion.submitTransactionBatch sent no verdict")
        return ChunkVerdict(accepted, rejected, [issue for e in errors if (issue := _issue(e)) is not None])


def _issue(error: Any) -> RowIssue | None:
    if not isinstance(error, dict):
        return None
    number, issue, field = _count(error.get("rowNumber")), error.get("issue"), error.get("field")
    if number is None or not isinstance(issue, str):
        return None
    return RowIssue(number, field if isinstance(field, str) else "", issue)
