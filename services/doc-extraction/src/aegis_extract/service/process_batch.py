"""FR-TXN-02: a transaction batch file, once it is downloaded and its hash checked (``process_file`` does both).

read the rows → ``ingestion.submitTransactionBatch`` in chunks of 500, in order → ``row-errors.csv`` when a row was
rejected and the batch summary → ``recordExtractionResult`` with the counts.

Every step can be repeated: Ingestion keys a row by ``{fileId}:{rowNumber}`` and answers a repeated row as accepted,
so a retry after a failure half-way ends with the same counts and the same artifacts.

A file that cannot be read as a batch fails with a stable reason and nothing is submitted. A row that is invalid is
not a failure of the file: it is counted and reported.
"""

from collections.abc import Sequence
from typing import Any, Protocol

from aegis_extract.domain import artifacts, batch
from aegis_extract.domain.batch import ChunkVerdict, RowIssue, UnreadableBatchError
from aegis_platform.errors import PermanentError
from aegis_platform.logging import get_logger

log = get_logger(__name__)

TENANT_SUSPENDED = "TENANT_SUSPENDED"
_NO_DOCUMENT = {"eventTypeGuess": "OTHER", "mentionedEntities": [], "redFlags": [], "textExcerpt": ""}


class IngestionPort(Protocol):
    async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Sequence[Any]) -> ChunkVerdict: ...


class BatchFilesPort(Protocol):
    async def record_result(self, payload: dict[str, Any]) -> None: ...


class BatchStorePort(Protocol):
    async def put(self, key: str, data: bytes, content_type: str) -> None: ...


class BatchFailedError(Exception):
    """The file cannot be processed as a batch; ``reason`` is recorded on the file."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class ProcessBatchService:
    def __init__(
        self, files: BatchFilesPort, store: BatchStorePort, ingestion: IngestionPort, *, extractor_version: str
    ) -> None:
        self._files = files
        self._store = store
        self._ingestion = ingestion
        self._version = extractor_version

    async def process(self, *, tenant_id: str, file_id: str, content_type: str, data: bytes, size: int) -> None:
        """Raises ``BatchFailedError`` for a file that is not a batch or whose tenant takes no transactions."""
        if size > len(data):
            raise BatchFailedError(batch.Rejection.TOO_LARGE.value)
        try:
            rows = batch.read(content_type, data)
        except UnreadableBatchError as e:
            raise BatchFailedError(e.reason.value) from None
        rejected, issues = await self._submit(tenant_id, file_id, rows)
        keys = artifacts.artifact_keys(tenant_id, file_id, self._version)
        artifact_keys = {"extractionKey": keys.extraction}
        if issues:
            await self._store.put(keys.row_errors, batch.row_errors_csv(issues), "text/csv; charset=utf-8")
            artifact_keys["rowErrorsKey"] = keys.row_errors
        described = batch.summary(
            file_id=file_id,
            extractor_version=self._version,
            content_type=content_type,
            source_bytes=size,
            batch=rows,
            rejected=rejected,
        )
        await self._store.put(keys.extraction, artifacts.extraction_json(described), "application/json")
        await self._files.record_result(
            {
                "fileId": file_id,
                "extractorVersion": self._version,
                "status": "COMPLETED",
                # The file was read as a batch. The number says nothing about its rows: the counts do.
                "confidence": 1.0,
                "artifactKeys": artifact_keys,
                "rowsAccepted": len(rows.rows) - rejected,
                "rowsRejected": rejected,
                "summary": dict(_NO_DOCUMENT),
            }
        )
        log.info(
            "transaction batch processed",
            fileId=file_id,
            extractorVersion=self._version,
            format=rows.format,
            sourceBytes=size,
            rows=len(rows.rows),
            rowsAccepted=len(rows.rows) - rejected,
            rowsRejected=rejected,
        )

    async def _submit(self, tenant_id: str, file_id: str, rows: batch.Batch) -> tuple[int, list[RowIssue]]:
        rejected = 0
        issues: list[RowIssue] = []
        for start_row, chunk in batch.chunks(rows):
            try:
                verdict = await self._ingestion.submit_batch(tenant_id, file_id, start_row, chunk)
            except PermanentError as e:
                if e.code == TENANT_SUSPENDED:
                    raise BatchFailedError(TENANT_SUSPENDED) from None
                raise
            if verdict.accepted + verdict.rejected != len(chunk):
                raise PermanentError("BATCH_VERDICT_MISMATCH", "ingestion answered for another number of rows")
            rejected += verdict.rejected
            issues.extend(verdict.issues)
        return rejected, batch.with_withheld(rows, issues)
