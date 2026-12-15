"""FR-DOC-01 / FR-DOC-05: the ``docExtraction.processFile`` use case (one call per ``doc.file.ready`` delivery).

markProcessing → download through the Files service's presigned URL (hash-checked) → route by purpose:
- a document: parse to text (FR-DOC-02) → extract and validate (FR-DOC-03/04) → artifacts under deterministic keys →
  recordExtractionResult;
- a transaction batch (FR-TXN-02): ``process_batch``.
Files owns the file's state and the completion event; this service owns the artifacts.
Everything is idempotent by ``(fileId, extractorVersion)``, so a redelivery or a replay repeats the same writes and
Files records the result once.

Failures:
- a content type this version has no reader for: skipped before anything is changed, the file stays VALIDATED;
- a batch file that cannot be read as a batch, or whose tenant is suspended: permanent, recorded on the file;
- a document that cannot be parsed (too large for the parser, encrypted, damaged, parser crash): not a failure of the
  file; recorded as REVIEW_REQUIRED without text and with the reason;
- the file is gone or no longer processable (Files answers 404/409 to markProcessing): skipped, nothing to do;
- hash mismatch or tenant mismatch: permanent, recorded on the file;
- a dependency that is down or the 120 s budget exceeded: transient, the queue's retry tiers apply.
"""

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any, Protocol

from pydantic import ValidationError

from aegis_extract.domain import artifacts, batch, result, text
from aegis_extract.domain.extraction_result import ExtractionResultV1
from aegis_extract.domain.parsing import ParsedDocument, Parser, Skip, parser_for, spool_limit
from aegis_extract.domain.result import Extracted, FileFacts
from aegis_extract.domain.routing import Route, route
from aegis_extract.service.cpu import CpuPort, ThreadCpu
from aegis_extract.service.process_batch import BatchFailedError, IngestionPort, ProcessBatchService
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
    path: Path | None = None  # the whole object in a temporary file, when a spool was asked for and it fitted


class FilesPort(Protocol):
    async def mark_processing(self, file_id: str, extractor_version: str) -> Mapping[str, Any]: ...
    async def internal_download_url(self, file_id: str) -> str: ...
    async def record_result(self, payload: Mapping[str, Any]) -> None: ...
    async def record_failure(self, file_id: str, reason: str, retryable: bool) -> None: ...


class DownloadPort(Protocol):
    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int, spool_bytes: int = 0) -> Downloaded: ...


class ParserPort(Protocol):
    async def parse(self, parser: Parser, source: Path) -> ParsedDocument: ...


class ExtractionPort(Protocol):
    async def extract(self, tenant_id: str, text: str) -> Extracted: ...


class ArtifactStorePort(Protocol):
    async def put(self, key: str, data: bytes, content_type: str) -> None: ...


class ProcessFileService:
    def __init__(
        self,
        files: FilesPort,
        downloads: DownloadPort,
        store: ArtifactStorePort,
        parser: ParserPort,
        extraction: ExtractionPort,
        ingestion: IngestionPort,
        *,
        extractor_version: str = artifacts.EXTRACTOR_VERSION,
        budget_seconds: float = BUDGET_SECONDS,
        cpu: CpuPort | None = None,
    ) -> None:
        self._cpu: CpuPort = cpu if cpu is not None else ThreadCpu()
        self._batches = ProcessBatchService(files, store, ingestion, extractor_version=extractor_version)
        self._files = files
        self._downloads = downloads
        self._store = store
        self._parser = parser
        self._extraction = extraction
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
        kind = parser_for(job.content_type)
        if destination is Route.UNSUPPORTED_CONTENT_TYPE:
            # No reader for this file in this version. The file is left as it is, VALIDATED and downloadable:
            # failing a valid file for a missing extractor would be wrong.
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
        if destination is Route.BATCH:
            return await self._process_batch(job)
        if kind is None:  # not reachable: a document route has a parser
            return ProcessOutcome.SKIPPED
        url = await self._files.internal_download_url(job.file_id)
        spool = spool_limit(kind)
        downloaded = await self._downloads.fetch(
            url, keep_bytes=0 if spool else MAX_TEXT_BYTES, max_bytes=MAX_FILE_BYTES, spool_bytes=spool
        )
        try:
            if downloaded.sha256 != job.sha256:
                return await self._fail(job, "CONTENT_HASH_MISMATCH")
            await self._extract(job, downloaded, await self._parse(kind, downloaded))
        finally:
            if downloaded.path is not None:
                downloaded.path.unlink(missing_ok=True)
        return ProcessOutcome.PROCESSED

    async def _process_batch(self, job: FileJob) -> ProcessOutcome:
        try:
            batch.batch_format(job.content_type)  # before the download: a PDF is not read to find it is not a batch
            url = await self._files.internal_download_url(job.file_id)
            downloaded = await self._downloads.fetch(url, keep_bytes=batch.MAX_BYTES, max_bytes=MAX_FILE_BYTES)
            if downloaded.sha256 != job.sha256:
                return await self._fail(job, "CONTENT_HASH_MISMATCH")
            await self._batches.process(
                tenant_id=job.tenant_id,
                file_id=job.file_id,
                content_type=job.content_type,
                data=downloaded.head,
                size=downloaded.size,
            )
        except batch.UnreadableBatchError as e:
            return await self._fail(job, e.reason.value)
        except BatchFailedError as e:
            return await self._fail(job, e.reason)
        return ProcessOutcome.PROCESSED

    async def _parse(self, kind: Parser, downloaded: Downloaded) -> ParsedDocument:
        if kind is Parser.JSON:
            return ParsedDocument(kind, text.json_preview(downloaded.head))
        if kind is Parser.TEXT:
            return ParsedDocument(kind, text.decode(downloaded.head))
        if downloaded.path is None:
            return ParsedDocument.without_text(kind, Skip.DOCUMENT_TOO_LARGE)
        return await self._parser.parse(kind, downloaded.path)

    async def _extract(self, job: FileJob, downloaded: Downloaded, parsed: ParsedDocument) -> None:
        # CPU work over up to 8 MiB runs in the CPU worker, so the probes keep answering (pipelines 212, 213).
        body, cut, chunks = await self._cpu.run(prepare_text, job.file_id, parsed.text)
        in_memory = parsed.parser in (Parser.TEXT, Parser.JSON)
        facts = FileFacts(
            file_id=job.file_id,
            extractor_version=self._version,
            content_type=job.content_type,
            purpose=job.purpose,
            source_bytes=downloaded.size,
            truncated=cut or (in_memory and downloaded.size > len(downloaded.head)),
            chunk_count=len(chunks),
        )
        extraction = await self._result(job, facts, parsed, body)
        keys = artifacts.artifact_keys(job.tenant_id, job.file_id, self._version)
        await self._store.put(keys.text, artifacts.text_bytes(body), "text/plain; charset=utf-8")
        await self._store.put(keys.chunks, artifacts.chunks_jsonl(chunks), "application/x-ndjson")
        await self._store.put(keys.extraction, artifacts.extraction_json(extraction.to_json()), "application/json")
        await self._files.record_result(
            {
                "fileId": job.file_id,
                "extractorVersion": self._version,
                "status": extraction.status,
                "confidence": extraction.confidence.overall,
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
            confidence=extraction.confidence.overall,
            parser=parsed.parser.value,
            pages=parsed.pages,
            ocrPages=parsed.ocr_pages,
            parseSkipped=None if parsed.skipped is None else parsed.skipped.value,
            eventType=extraction.event_type.guess,
            eventTypeSource=extraction.event_type.source,
            entities=len(extraction.entities),
            resolvedEntities=sum(1 for e in extraction.entities if e.entity_id is not None),
            redFlags=len(extraction.red_flags),
            validationFailed=extraction.validation_failed,
        )

    async def _result(self, job: FileJob, facts: FileFacts, parsed: ParsedDocument, body: str) -> ExtractionResultV1:
        """Extract (FR-DOC-03) and validate (FR-DOC-04). A result that does not validate is recorded for review with
        the text only: it is never passed on as an extraction, and never dropped silently."""
        extracted = await self._extraction.extract(job.tenant_id, body)
        try:
            return result.build(facts, parsed, body, extracted)
        except ValidationError as e:
            # Field paths only: the values are document content.
            fields = sorted({".".join(str(part) for part in error["loc"]) for error in e.errors()})[:10]
            log.warning("extraction result failed validation; recorded for review", fileId=job.file_id, fields=fields)
            return result.for_review(facts, parsed, body, extracted.classifier_version)

    async def _fail(self, job: FileJob, reason: str) -> ProcessOutcome:
        await self._files.record_failure(job.file_id, reason, False)
        log.warning("file failed permanently", fileId=job.file_id, purpose=job.purpose, reason=reason)
        return ProcessOutcome.FAILED


def prepare_text(file_id: str, raw: str) -> tuple[str, bool, list[artifacts.Chunk]]:
    """Normalized text within the extraction limit, whether it was cut, and its chunks (FR-DOC-05)."""
    body, cut = text.limit(text.normalize(raw), MAX_TEXT_BYTES)
    return body, cut, text.chunk(file_id, body)
