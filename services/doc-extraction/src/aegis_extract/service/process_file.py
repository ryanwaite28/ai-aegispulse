"""FR-DOC-01 / FR-DOC-05: the ``docExtraction.processFile`` use case (one call per ``doc.file.ready`` delivery).

markProcessing → download through the Files service's presigned URL (hash-checked) → route by purpose → text →
artifacts under deterministic keys → recordExtractionResult. Files owns the file's state and the completion event;
this service owns the artifacts. Everything is idempotent by ``(fileId, extractorVersion)``, so a redelivery or a
replay repeats the same writes and Files records the result once.

Failures:
- no extractor for the file yet (transaction batches, PDF, HTML): skipped before anything is changed, the file stays
  VALIDATED;
- the file is gone or no longer processable (Files answers 404/409 to markProcessing): skipped, nothing to do;
- hash mismatch or tenant mismatch: permanent, recorded on the file;
- a dependency that is down or the 120 s budget exceeded: transient, the queue's retry tiers apply.
"""

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Protocol

from aegis_extract.domain import artifacts, result, text
from aegis_extract.domain.routing import Route, route
from aegis_platform.errors import PermanentError, TransientError
from aegis_platform.logging import get_logger

log = get_logger(__name__)

BUDGET_SECONDS = 120.0  # FR-DOC-05
MAX_FILE_BYTES = 512 * 1024 * 1024  # FR-FILE-13: the largest object Files accepts
MAX_TEXT_BYTES = 8 * 1024 * 1024  # text kept for extraction; the rest of a larger file is hashed but not read
_NOT_PROCESSABLE = frozenset({404, 409})


class ProcessOutcome(StrEnum):
    PROCESSED = "processed"
    DUPLICATE = "duplicate"  # Files already holds a result for this file
    SKIPPED = "skipped"  # no extractor for it yet, or the file is gone or not in a processable state
    FAILED = "failed"  # permanent failure recorded on the file


@dataclass(frozen=True, slots=True)
class FileJob:
    tenant_id: str
    file_id: str
    sha256: str
    content_type: str
    purpose: str


@dataclass(frozen=True, slots=True)
class Downloaded:
    head: bytes  # at most the requested number of leading bytes
    size: int
    sha256: str  # of the whole object


class FilesPort(Protocol):
    async def mark_processing(self, file_id: str, extractor_version: str) -> Mapping[str, Any]: ...
    async def internal_download_url(self, file_id: str) -> str: ...
    async def record_result(self, payload: Mapping[str, Any]) -> None: ...
    async def record_failure(self, file_id: str, reason: str, retryable: bool) -> None: ...


class DownloadPort(Protocol):
    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int) -> Downloaded: ...


class ArtifactStorePort(Protocol):
    async def put(self, key: str, data: bytes, content_type: str) -> None: ...


class ProcessFileService:
    def __init__(
        self,
        files: FilesPort,
        downloads: DownloadPort,
        store: ArtifactStorePort,
        *,
        extractor_version: str = artifacts.EXTRACTOR_VERSION,
        budget_seconds: float = BUDGET_SECONDS,
    ) -> None:
        self._files = files
        self._downloads = downloads
        self._store = store
        self._version = extractor_version
        self._budget = budget_seconds

    async def process_file(self, job: FileJob) -> ProcessOutcome:
        try:
            async with asyncio.timeout(self._budget):
                return await self._process(job)
        except TimeoutError as e:
            raise TransientError("EXTRACTION_TIMEOUT", f"processing exceeded {self._budget:g} s") from e

    async def _process(self, job: FileJob) -> ProcessOutcome:
        destination = route(job.purpose, job.content_type)
        if destination is not Route.TEXT:
            # No reader for this file in this version (batches: slice 11d; PDF and HTML: slice 11b). The file is left
            # as it is, VALIDATED and downloadable: failing a valid file for a missing extractor would be wrong.
            log.info("no extractor for this file yet; left untouched", fileId=job.file_id, route=destination.value)
            return ProcessOutcome.SKIPPED
        try:
            record = await self._files.mark_processing(job.file_id, self._version)
        except PermanentError as e:
            if getattr(e, "status", None) in _NOT_PROCESSABLE:
                log.warning("file not processable; skipped", fileId=job.file_id, code=e.code)
                return ProcessOutcome.SKIPPED
            raise
        if record.get("status") == "PROCESSED":
            return ProcessOutcome.DUPLICATE
        owner = record.get("tenantId")
        if owner is not None and owner != job.tenant_id:
            return await self._fail(job, "TENANT_MISMATCH")
        url = await self._files.internal_download_url(job.file_id)
        downloaded = await self._downloads.fetch(url, keep_bytes=MAX_TEXT_BYTES, max_bytes=MAX_FILE_BYTES)
        if downloaded.sha256 != job.sha256:
            return await self._fail(job, "CONTENT_HASH_MISMATCH")
        await self._extract(job, downloaded)
        return ProcessOutcome.PROCESSED

    async def _extract(self, job: FileJob, downloaded: Downloaded) -> None:
        raw = (
            text.json_preview(downloaded.head)
            if job.content_type == "application/json"
            else text.decode(downloaded.head)
        )
        body = text.normalize(raw)
        chunks = text.chunk(job.file_id, body)
        extraction = result.text_only_extraction(body)
        keys = artifacts.artifact_keys(job.tenant_id, job.file_id, self._version)
        document = {
            "fileId": job.file_id,
            "extractorVersion": self._version,
            "contentType": job.content_type,
            "purpose": job.purpose,
            "sourceBytes": downloaded.size,
            "truncated": downloaded.size > len(downloaded.head),
            "chunkCount": len(chunks),
            "status": extraction.status,
            "confidence": extraction.confidence,
            **extraction.summary(),
        }
        await self._store.put(keys.text, artifacts.text_bytes(body), "text/plain; charset=utf-8")
        await self._store.put(keys.chunks, artifacts.chunks_jsonl(chunks), "application/x-ndjson")
        await self._store.put(keys.extraction, artifacts.extraction_json(document), "application/json")
        await self._files.record_result(
            {
                "fileId": job.file_id,
                "extractorVersion": self._version,
                "status": extraction.status,
                "confidence": extraction.confidence,
                "artifactKeys": {"textKey": keys.text, "chunksKey": keys.chunks, "extractionKey": keys.extraction},
                "summary": extraction.summary(),
            }
        )
        log.info(
            "file extracted",
            fileId=job.file_id,
            purpose=job.purpose,
            extractorVersion=self._version,
            sourceBytes=downloaded.size,
            chunks=len(chunks),
            status=extraction.status,
        )

    async def _fail(self, job: FileJob, reason: str) -> ProcessOutcome:
        await self._files.record_failure(job.file_id, reason, False)
        log.warning("file failed permanently", fileId=job.file_id, purpose=job.purpose, reason=reason)
        return ProcessOutcome.FAILED
