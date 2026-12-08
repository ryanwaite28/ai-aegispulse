"""FR-DOC-01 / FR-DOC-05: the processFile use case with in-memory ports, the downloader and the consumer adapter."""

import asyncio
import hashlib
import json
from collections.abc import Mapping
from typing import Any

import httpx
import pytest

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import QueueName
from aegis_extract.adapters.amqp.doc_extraction import doc_extraction_handler
from aegis_extract.service.process_file import Downloaded, FileJob, ProcessFileService, ProcessOutcome
from aegis_extract.storage.artifact_store import S3ArtifactStore
from aegis_extract.storage.download import PresignedDownloader
from aegis_platform.amqp import DeliveryContext, Outcome
from aegis_platform.errors import PermanentError, PoisonMessageError, TransientError
from aegis_platform.service_client import DependencyStatusError

TENANT = "11111111-1111-4111-8111-111111111111"
FILE = "22222222-2222-4222-8222-222222222222"
BODY = b"Quarterly  filing\r\nAcme Corp announces results."
SHA = hashlib.sha256(BODY).hexdigest()
URL = "http://objectstore:8333/aegispulse-local-raw/raw/x?X-Amz-Signature=secret"


class Files:
    def __init__(self, status: str = "PROCESSING", tenant: str = TENANT, mark_error: Exception | None = None) -> None:
        self.calls: list[tuple[str, Any]] = []
        self.status, self.tenant, self.mark_error = status, tenant, mark_error

    async def mark_processing(self, file_id: str, extractor_version: str) -> Mapping[str, Any]:
        self.calls.append(("mark", (file_id, extractor_version)))
        if self.mark_error is not None:
            raise self.mark_error
        return {"id": file_id, "status": self.status, "tenantId": self.tenant}

    async def internal_download_url(self, file_id: str) -> str:
        self.calls.append(("url", file_id))
        return URL

    async def record_result(self, payload: Mapping[str, Any]) -> None:
        self.calls.append(("result", dict(payload)))

    async def record_failure(self, file_id: str, reason: str, retryable: bool) -> None:
        self.calls.append(("failure", (file_id, reason, retryable)))


class Downloads:
    def __init__(self, body: bytes = BODY, delay: float = 0.0) -> None:
        self.body, self.delay, self.urls = body, delay, []  # type: ignore[var-annotated]

    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int) -> Downloaded:
        self.urls.append(url)
        await asyncio.sleep(self.delay)
        return Downloaded(self.body[:keep_bytes], len(self.body), hashlib.sha256(self.body).hexdigest())


class Store:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.writes = 0

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        self.writes += 1
        self.objects[key] = (data, content_type)


def job(**changes: str) -> FileJob:
    fields = {"tenant_id": TENANT, "file_id": FILE, "sha256": SHA, "content_type": "text/plain", "purpose": "FILING"}
    return FileJob(**(fields | changes))


async def test_fr_doc_01_process_file_calls_files_in_order_and_writes_the_three_artifacts() -> None:
    files, store = Files(), Store()
    outcome = await ProcessFileService(files, Downloads(), store, extractor_version="extract-1.0.0").process_file(job())
    assert outcome is ProcessOutcome.PROCESSED
    assert [name for name, _ in files.calls] == ["mark", "url", "result"]
    prefix = f"artifacts/{TENANT}/{FILE}/extract-1.0.0"
    assert sorted(store.objects) == [f"{prefix}/chunks.jsonl", f"{prefix}/extraction.json", f"{prefix}/text.txt"]
    assert store.objects[f"{prefix}/text.txt"][0].decode() == "Quarterly filing\nAcme Corp announces results."
    recorded = files.calls[-1][1]
    assert recorded["status"] == "REVIEW_REQUIRED"  # nothing is extracted yet, so nothing is claimed
    assert recorded["artifactKeys"] == {
        "textKey": f"{prefix}/text.txt",
        "chunksKey": f"{prefix}/chunks.jsonl",
        "extractionKey": f"{prefix}/extraction.json",
    }
    assert recorded["summary"]["eventTypeGuess"] == "OTHER"
    document = json.loads(store.objects[f"{prefix}/extraction.json"][0])
    assert (document["sourceBytes"], document["truncated"], document["chunkCount"]) == (len(BODY), False, 1)


async def test_fr_doc_05_a_redelivery_writes_identical_artifacts() -> None:
    first, second = Store(), Store()
    await ProcessFileService(Files(), Downloads(), first).process_file(job())
    await ProcessFileService(Files(), Downloads(), second).process_file(job())
    assert first.objects == second.objects
    assert first.writes == 3


async def test_fr_doc_01_a_file_files_already_holds_a_result_for_is_a_duplicate() -> None:
    files, downloads, store = Files(status="PROCESSED"), Downloads(), Store()
    assert await ProcessFileService(files, downloads, store).process_file(job()) is ProcessOutcome.DUPLICATE
    assert ([name for name, _ in files.calls], downloads.urls, store.writes) == (["mark"], [], 0)


@pytest.mark.parametrize("status", [404, 409])
async def test_fr_doc_01_a_file_that_is_gone_or_not_processable_is_skipped(status: int) -> None:
    files = Files(mark_error=DependencyStatusError("files", "markProcessing", status, "FILE_STATE_CONFLICT"))
    store = Store()
    assert await ProcessFileService(files, Downloads(), store).process_file(job()) is ProcessOutcome.SKIPPED
    assert store.writes == 0


async def test_fr_doc_01_other_rejections_by_files_stay_permanent() -> None:
    files = Files(mark_error=DependencyStatusError("files", "markProcessing", 403, "FORBIDDEN"))
    subject = ProcessFileService(files, Downloads(), Store())
    the_job = job()
    with pytest.raises(PermanentError):
        await subject.process_file(the_job)


async def test_fr_doc_01_hash_mismatch_is_permanent_and_writes_nothing() -> None:
    files, store = Files(), Store()
    outcome = await ProcessFileService(files, Downloads(body=b"tampered"), store).process_file(job())
    assert outcome is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, "CONTENT_HASH_MISMATCH", False))
    assert store.writes == 0


@pytest.mark.parametrize(
    "changes", [{"purpose": "TRANSACTION_BATCH", "content_type": "text/csv"}, {"content_type": "application/pdf"}]
)
async def test_fr_doc_01_a_file_without_an_extractor_yet_is_left_untouched(changes: dict[str, str]) -> None:
    files, downloads, store = Files(), Downloads(), Store()
    assert await ProcessFileService(files, downloads, store).process_file(job(**changes)) is ProcessOutcome.SKIPPED
    assert (files.calls, downloads.urls, store.writes) == ([], [], 0)  # the file stays VALIDATED


async def test_fr_doc_01_a_file_of_another_tenant_fails_permanently_without_a_download() -> None:
    files, downloads, store = Files(), Downloads(), Store()
    foreign = job(tenant_id="33333333-3333-4333-8333-333333333333")
    assert await ProcessFileService(files, downloads, store).process_file(foreign) is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, "TENANT_MISMATCH", False))
    assert (downloads.urls, store.writes) == ([], 0)


async def test_fr_doc_05_budget_exceeded_is_retryable() -> None:
    files, store = Files(), Store()
    service = ProcessFileService(files, Downloads(delay=0.2), store, budget_seconds=0.02)
    the_job = job()
    with pytest.raises(TransientError) as raised:
        await service.process_file(the_job)
    assert raised.value.code == "EXTRACTION_TIMEOUT"
    assert "failure" not in [name for name, _ in files.calls]  # the queue retries; the file is not failed
    assert store.writes == 0


async def test_fr_doc_01_only_the_leading_text_is_kept_but_the_whole_object_is_hashed() -> None:
    big = b"word " * 4_000_000  # 20 MB
    files, store = Files(), Store()
    await ProcessFileService(files, Downloads(body=big), store).process_file(
        job(sha256=hashlib.sha256(big).hexdigest())
    )
    document = json.loads(next(v[0] for k, v in store.objects.items() if k.endswith("extraction.json")))
    assert (document["sourceBytes"], document["truncated"]) == (len(big), True)


# --- downloader ------------------------------------------------------------------------------------------------------
def downloader(handler: Any) -> PresignedDownloader:
    return PresignedDownloader("objectstore:8333", transport=httpx.MockTransport(handler))


async def test_fr_doc_01_download_streams_hashes_and_keeps_only_the_head() -> None:
    got = await downloader(lambda _: httpx.Response(200, content=BODY)).fetch(URL, keep_bytes=9, max_bytes=1000)
    assert got == Downloaded(BODY[:9], len(BODY), SHA)


async def test_fr_doc_01_download_refuses_another_host_and_never_quotes_the_url() -> None:
    subject = downloader(lambda _: httpx.Response(200))
    with pytest.raises(PermanentError) as raised:
        await subject.fetch("http://169.254.169.254/latest?sig=secret", keep_bytes=1, max_bytes=1)
    assert raised.value.code == "DOWNLOAD_HOST_NOT_ALLOWED"
    assert "secret" not in str(raised.value)


async def test_fr_doc_01_download_limits_and_classification() -> None:
    subject = downloader(lambda _: httpx.Response(200, content=b"x" * 11))
    with pytest.raises(PermanentError, match="larger"):
        await subject.fetch(URL, keep_bytes=1, max_bytes=10)
    subject = downloader(lambda _: httpx.Response(503))
    with pytest.raises(TransientError):
        await subject.fetch(URL, keep_bytes=1, max_bytes=10)
    subject = downloader(lambda _: httpx.Response(403))
    with pytest.raises(PermanentError) as raised:
        await subject.fetch(URL, keep_bytes=1, max_bytes=10)
    assert "secret" not in str(raised.value)
    subject = downloader(lambda _: httpx.Response(302, headers={"location": "http://elsewhere/"}))
    with pytest.raises(PermanentError):  # a redirect is not followed
        await subject.fetch(URL, keep_bytes=1, max_bytes=10)

    def refused(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    subject = downloader(refused)
    with pytest.raises(TransientError):
        await subject.fetch(URL, keep_bytes=1, max_bytes=10)


async def test_fr_doc_05_the_artifact_store_writes_only_under_its_prefix() -> None:
    class S3:
        def __init__(self) -> None:
            self.puts: list[dict[str, Any]] = []

        def put_object(self, **kwargs: Any) -> None:
            self.puts.append(kwargs)

    s3 = S3()
    store = S3ArtifactStore(s3, "aegispulse-local-artifacts")
    await store.put("artifacts/t/f/v/text.txt", b"x", "text/plain")
    assert s3.puts == [
        {
            "Bucket": "aegispulse-local-artifacts",
            "Key": "artifacts/t/f/v/text.txt",
            "Body": b"x",
            "ContentType": "text/plain",
        }
    ]
    with pytest.raises(ValueError, match="artifacts/"):
        await store.put("raw/t/f", b"x", "text/plain")


# --- consumer adapter ------------------------------------------------------------------------------------------------
def envelope(**payload_changes: Any) -> CanonicalEnvelope:
    payload = {"fileId": FILE, "storageKey": "raw/x", "sha256": SHA, "contentType": "text/plain", "purpose": "FILING"}
    return CanonicalEnvelope.model_validate(
        {
            "eventId": "44444444-4444-4444-8444-444444444444",
            "correlationId": "corr-55555555-5555-4555-8555-555555555555",
            "causationId": None,
            "tenantId": payload_changes.pop("tenantId", TENANT),
            "schemaVersion": "1.0.0",
            "eventType": payload_changes.pop("eventType", "doc.file.ready"),
            "source": "service:files",
            "producer": "aegispulse-files@abc1234",
            "occurredAt": "2026-12-08T00:00:00Z",
            "ingestedAt": "2026-12-08T00:00:00Z",
            "idempotencyKey": f"files:{FILE}",
            "classification": {"sensitivity": "INTERNAL", "status": "CLASSIFIED"},
            "payload": payload | payload_changes,
        }
    )


CONTEXT = DeliveryContext(QueueName.DOC_EXTRACTION_Q, 0, 0, None, False)


async def test_fr_doc_01_the_consumer_maps_the_payload_to_one_service_call() -> None:
    files, store = Files(), Store()
    handler = doc_extraction_handler(ProcessFileService(files, Downloads(), store))
    assert await handler(envelope(), CONTEXT) is Outcome.PROCESSED
    assert files.calls[0][0] == "mark"
    assert store.writes == 3
    duplicate = doc_extraction_handler(ProcessFileService(Files(status="PROCESSED"), Downloads(), Store()))
    assert await duplicate(envelope(), CONTEXT) is Outcome.DUPLICATE


@pytest.mark.parametrize(
    "changes",
    [
        {"eventType": "file.uploaded"},
        {"sha256": "nope"},
        {"contentType": "application/x-msdownload"},
        {"tenantId": None},
    ],
)
async def test_fr_doc_01_a_message_that_is_not_a_valid_doc_file_ready_is_poison(changes: dict[str, Any]) -> None:
    handler = doc_extraction_handler(ProcessFileService(Files(), Downloads(), Store()))
    message = envelope(**changes)
    with pytest.raises(PoisonMessageError):
        await handler(message, CONTEXT)
