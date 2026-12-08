"""FR-DOC-01 / FR-DOC-02 / FR-DOC-05: the processFile use case with in-memory ports, the downloader and the
consumer adapter."""

import asyncio
import hashlib
import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import httpx
import pytest

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import QueueName
from aegis_extract.adapters.amqp.doc_extraction import doc_extraction_handler
from aegis_extract.domain import batch
from aegis_extract.domain.batch import ChunkVerdict, RowIssue
from aegis_extract.domain.entities import Mention, Resolution
from aegis_extract.domain.event_type import EventGuess, EventType, Source
from aegis_extract.domain.parsing import ParsedDocument, Parser, Skip
from aegis_extract.domain.result import Extracted, ResolvedMention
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
    def __init__(self, body: bytes = BODY, delay: float = 0.0, spool_dir: Path | None = None) -> None:
        self.body, self.delay, self.spool_dir = body, delay, spool_dir
        self.urls: list[str] = []
        self.requests: list[tuple[int, int]] = []

    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int, spool_bytes: int = 0) -> Downloaded:
        self.urls.append(url)
        self.requests.append((keep_bytes, spool_bytes))
        await asyncio.sleep(self.delay)
        path = None
        if self.spool_dir is not None and 0 < len(self.body) <= spool_bytes:
            path = self.spool_dir / "spooled"
            path.write_bytes(self.body)
        return Downloaded(self.body[:keep_bytes], len(self.body), hashlib.sha256(self.body).hexdigest(), path)


class Store:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.writes = 0

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        self.writes += 1
        self.objects[key] = (data, content_type)


class Parsers:
    """Stands in for the child process: returns what it is told to, and records what it was asked to read."""

    def __init__(self, result: ParsedDocument | None = None, delay: float = 0.0) -> None:
        self.result, self.delay = result, delay
        self.seen: list[tuple[Parser, bytes]] = []

    async def parse(self, parser: Parser, source: Path) -> ParsedDocument:
        self.seen.append((parser, source.read_bytes()))
        await asyncio.sleep(self.delay)
        return self.result or ParsedDocument(parser, "parsed text")


class Extraction:
    """Stands in for the extraction use case: returns what it is told to (nothing extracted by default)."""

    def __init__(self, extracted: Extracted | None = None) -> None:
        self.extracted = extracted or Extracted.nothing("event-type-lr-test")
        self.seen: list[tuple[str, str]] = []

    async def extract(self, tenant_id: str, text: str) -> Extracted:
        self.seen.append((tenant_id, text))
        return self.extracted


class NoIngestion:
    """Documents never reach Ingestion."""

    async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Any) -> Any:
        raise AssertionError("a document must not be submitted as a batch")


def service(files: Files, downloads: Downloads, store: "Store", **options: Any) -> ProcessFileService:
    parser = options.pop("parser", Parsers())
    extraction = options.pop("extraction", Extraction())
    ingestion = options.pop("ingestion", NoIngestion())
    return ProcessFileService(files, downloads, store, parser, extraction, ingestion, **options)


def job(**changes: str) -> FileJob:
    fields = {"tenant_id": TENANT, "file_id": FILE, "sha256": SHA, "content_type": "text/plain", "purpose": "FILING"}
    return FileJob(**(fields | changes))


async def test_fr_doc_01_process_file_calls_files_in_order_and_writes_the_three_artifacts() -> None:
    files, store = Files(), Store()
    outcome = await service(files, Downloads(), store, extractor_version="extract-9.9.9").process_file(job())
    assert outcome is ProcessOutcome.PROCESSED
    assert [name for name, _ in files.calls] == ["mark", "url", "result"]
    prefix = f"artifacts/{TENANT}/{FILE}/extract-9.9.9"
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
    assert document["parse"] == {
        "parser": "text",
        "pages": 0,
        "ocrPages": 0,
        "ocrPagesSkipped": 0,
        "quality": 1.0,
        "skipped": None,
    }


async def test_fr_doc_05_a_redelivery_writes_identical_artifacts() -> None:
    first, second = Store(), Store()
    await service(Files(), Downloads(), first).process_file(job())
    await service(Files(), Downloads(), second).process_file(job())
    assert first.objects == second.objects
    assert first.writes == 3


async def test_fr_doc_01_a_file_files_already_holds_a_result_for_is_a_duplicate() -> None:
    files, downloads, store = Files(status="PROCESSED"), Downloads(), Store()
    assert await service(files, downloads, store).process_file(job()) is ProcessOutcome.DUPLICATE
    assert ([name for name, _ in files.calls], downloads.urls, store.writes) == (["mark"], [], 0)


@pytest.mark.parametrize("status", [404, 409])
async def test_fr_doc_01_a_file_that_is_gone_or_not_processable_is_skipped(status: int) -> None:
    files = Files(mark_error=DependencyStatusError("files", "markProcessing", status, "FILE_STATE_CONFLICT"))
    store = Store()
    assert await service(files, Downloads(), store).process_file(job()) is ProcessOutcome.SKIPPED
    assert store.writes == 0


async def test_fr_doc_01_other_rejections_by_files_stay_permanent() -> None:
    files = Files(mark_error=DependencyStatusError("files", "markProcessing", 403, "FORBIDDEN"))
    subject = service(files, Downloads(), Store())
    the_job = job()
    with pytest.raises(PermanentError):
        await subject.process_file(the_job)


async def test_fr_doc_01_hash_mismatch_is_permanent_and_writes_nothing() -> None:
    files, store = Files(), Store()
    outcome = await service(files, Downloads(body=b"tampered"), store).process_file(job())
    assert outcome is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, "CONTENT_HASH_MISMATCH", False))
    assert store.writes == 0


async def test_fr_doc_01_a_file_without_an_extractor_yet_is_left_untouched() -> None:
    files, downloads, store = Files(), Downloads(), Store()
    unsupported = job(content_type="application/zip")
    assert await service(files, downloads, store).process_file(unsupported) is ProcessOutcome.SKIPPED
    assert (files.calls, downloads.urls, store.writes) == ([], [], 0)  # the file stays VALIDATED


async def test_fr_doc_01_a_file_of_another_tenant_fails_permanently_without_a_download() -> None:
    files, downloads, store = Files(), Downloads(), Store()
    foreign = job(tenant_id="33333333-3333-4333-8333-333333333333")
    assert await service(files, downloads, store).process_file(foreign) is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, "TENANT_MISMATCH", False))
    assert (downloads.urls, store.writes) == ([], 0)


async def test_fr_doc_05_budget_exceeded_is_retryable() -> None:
    files, store = Files(), Store()
    subject = service(files, Downloads(delay=0.2), store, budget_seconds=0.02)
    the_job = job()
    with pytest.raises(TransientError) as raised:
        await subject.process_file(the_job)
    assert raised.value.code == "EXTRACTION_TIMEOUT"
    assert "failure" not in [name for name, _ in files.calls]  # the queue retries; the file is not failed
    assert store.writes == 0


async def test_fr_doc_01_only_the_leading_text_is_kept_but_the_whole_object_is_hashed() -> None:
    big = b"word " * 4_000_000  # 20 MB
    files, store = Files(), Store()
    await service(files, Downloads(body=big), store).process_file(job(sha256=hashlib.sha256(big).hexdigest()))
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


async def test_fr_doc_02_download_spools_the_object_for_a_parser(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    subject = downloader(lambda _: httpx.Response(200, content=BODY))
    got = await subject.fetch(URL, keep_bytes=0, max_bytes=1000, spool_bytes=len(BODY))
    assert got.path is not None
    assert (got.head, got.size, got.sha256, got.path.read_bytes()) == (b"", len(BODY), SHA, BODY)
    assert got.path.parent == tmp_path
    assert oct(got.path.stat().st_mode & 0o777) == "0o600"  # readable by this service's user only
    got.path.unlink()

    # One byte too many for the parser: hashed to the end, but no file is kept.
    over = await subject.fetch(URL, keep_bytes=0, max_bytes=1000, spool_bytes=len(BODY) - 1)
    assert (over.path, over.size, over.sha256) == (None, len(BODY), SHA)
    assert list(tmp_path.iterdir()) == []


async def test_fr_doc_02_a_failed_download_leaves_no_spool_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    unavailable = downloader(lambda _: httpx.Response(503))
    with pytest.raises(TransientError):
        await unavailable.fetch(URL, keep_bytes=0, max_bytes=1000, spool_bytes=1000)
    too_large = downloader(lambda _: httpx.Response(200, content=BODY))
    with pytest.raises(PermanentError):
        await too_large.fetch(URL, keep_bytes=0, max_bytes=10, spool_bytes=1000)
    assert list(tmp_path.iterdir()) == []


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


# --- FR-DOC-02: documents that go through a parser --------------------------------------------------------------------
def stored_document(store: Store) -> dict[str, Any]:
    loaded: dict[str, Any] = json.loads(next(v[0] for k, v in store.objects.items() if k.endswith("extraction.json")))
    return loaded


@pytest.mark.parametrize(
    ("content_type", "parser", "spool"),
    [("application/pdf", Parser.PDF, 64 * 1024 * 1024), ("text/html", Parser.HTML, 8 * 1024 * 1024)],
)
async def test_fr_doc_02_a_pdf_or_html_file_is_spooled_parsed_and_its_file_removed(
    tmp_path: Path, content_type: str, parser: Parser, spool: int
) -> None:
    files, store, downloads = Files(), Store(), Downloads(spool_dir=tmp_path)
    parsed = ParsedDocument(parser, "Annual re-\nport\n\n\n\nSecond  page", 2, 2, 1, 0)
    parsers = Parsers(parsed)
    outcome = await service(files, downloads, store, parser=parsers).process_file(job(content_type=content_type))
    assert outcome is ProcessOutcome.PROCESSED
    assert downloads.requests == [(0, spool)]  # nothing kept in memory; the whole object goes to the spool file
    assert parsers.seen == [(parser, BODY)]
    assert list(tmp_path.iterdir()) == []  # the spool file is removed
    text_key = next(k for k in store.objects if k.endswith("text.txt"))
    assert store.objects[text_key][0].decode() == "Annual report\n\nSecond page"
    document = stored_document(store)
    assert document["parse"] == {
        "parser": parser.value,
        "pages": 2,
        "ocrPages": 1,
        "ocrPagesSkipped": 0,
        "quality": 1.0,
        "skipped": None,
    }
    assert (document["truncated"], document["status"]) == (False, "REVIEW_REQUIRED")
    assert document["confidence"] == {"entities": 0.0, "eventType": 0.0, "parseQuality": 1.0, "overall": 0.2}


@pytest.mark.parametrize(
    "reason", [Skip.DOCUMENT_ENCRYPTED, Skip.DOCUMENT_UNREADABLE, Skip.PARSER_FAILED, Skip.DOCUMENT_TOO_LARGE]
)
async def test_fr_doc_02_an_unparseable_document_goes_to_review(tmp_path: Path, reason: Skip) -> None:
    files, store = Files(), Store()
    too_large = reason is Skip.DOCUMENT_TOO_LARGE
    downloads = Downloads(spool_dir=None if too_large else tmp_path)  # too large: the downloader kept no file
    parsers = Parsers(ParsedDocument.without_text(Parser.PDF, reason))
    outcome = await service(files, downloads, store, parser=parsers).process_file(job(content_type="application/pdf"))
    assert outcome is ProcessOutcome.PROCESSED
    assert [name for name, _ in files.calls] == ["mark", "url", "result"]  # recorded as a result, never as a failure
    recorded = files.calls[-1][1]
    assert (recorded["status"], recorded["confidence"]) == ("REVIEW_REQUIRED", 0.0)
    document = stored_document(store)
    assert (document["parse"]["skipped"], document["parse"]["quality"], document["chunkCount"]) == (
        reason.value,
        0.0,
        0,
    )
    assert len(parsers.seen) == (0 if too_large else 1)
    assert list(tmp_path.iterdir()) == []


async def test_fr_doc_02_the_spool_file_is_removed_when_the_hash_does_not_match(tmp_path: Path) -> None:
    files, store, parsers = Files(), Store(), Parsers()
    downloads = Downloads(body=b"tampered", spool_dir=tmp_path)
    outcome = await service(files, downloads, store, parser=parsers).process_file(job(content_type="application/pdf"))
    assert outcome is ProcessOutcome.FAILED
    assert (parsers.seen, store.writes, list(tmp_path.iterdir())) == ([], 0, [])  # a tampered object is never parsed


async def test_fr_doc_05_a_parser_over_budget_is_retryable_and_leaves_no_file(tmp_path: Path) -> None:
    files, store = Files(), Store()
    subject = service(files, Downloads(spool_dir=tmp_path), store, parser=Parsers(delay=0.5), budget_seconds=0.05)
    the_job = job(content_type="application/pdf")
    with pytest.raises(TransientError) as raised:
        await subject.process_file(the_job)
    assert raised.value.code == "EXTRACTION_TIMEOUT"
    assert (store.writes, list(tmp_path.iterdir())) == (0, [])
    assert "failure" not in [name for name, _ in files.calls]


async def test_fr_doc_02_parsed_text_beyond_the_limit_is_cut_and_flagged(tmp_path: Path) -> None:
    files, store = Files(), Store()
    parsers = Parsers(ParsedDocument(Parser.PDF, "word " * 2_000_000, 1, 1))  # 10 MB of text from a small PDF
    await service(files, Downloads(spool_dir=tmp_path), store, parser=parsers).process_file(
        job(content_type="application/pdf")
    )
    text_key = next(k for k in store.objects if k.endswith("text.txt"))
    assert len(store.objects[text_key][0]) <= 8 * 1024 * 1024
    assert stored_document(store)["truncated"] is True


# --- FR-DOC-03 / FR-DOC-04 / FR-DOC-06: what is extracted reaches the artifact and the summary -----------------------
ENTITY_ID = "66666666-6666-4666-8666-666666666666"


def extracted(*mentions: ResolvedMention, event: EventGuess | None = None, entities: float = 1.0) -> Extracted:
    return Extracted(
        mentions=mentions,
        truncated=False,
        event=event or EventGuess(EventType.ACQUISITION_ANNOUNCED, 0.9, Source.RULES),
        classifier_version="event-type-lr-test",
        red_flags=(),
        entities_confidence=entities,
    )


ACME = ResolvedMention(Mention("Acme Corp", "ORG", 17, 26), Resolution("Acme Corp", ENTITY_ID, "NAME_NORMALIZED", 1.0))
PERSON = ResolvedMention(Mention("Maria Lopez", "PERSON", 30, 41), None)


async def test_fr_doc_04_a_confident_extraction_is_recorded_completed_with_its_entities() -> None:
    files, store = Files(), Store()
    extraction = Extraction(extracted(ACME, PERSON))
    await service(files, Downloads(), store, extraction=extraction).process_file(job())
    assert extraction.seen == [(TENANT, "Quarterly filing\nAcme Corp announces results.")]  # the normalized text
    recorded = files.calls[-1][1]
    assert (recorded["status"], recorded["confidence"]) == ("COMPLETED", 0.96)  # 0.4 x 1 + 0.4 x 0.9 + 0.2 x 1
    document = stored_document(store)
    assert document["schemaVersion"] == "extraction-result-v1"
    assert document["confidence"] == {"entities": 1.0, "eventType": 0.9, "parseQuality": 1.0, "overall": 0.96}
    assert document["eventType"] == {
        "guess": "ACQUISITION_ANNOUNCED",
        "confidence": 0.9,
        "source": "rules",
        "rulesVersion": "event-rules-v1",
        "classifierVersion": "event-type-lr-test",
    }
    assert document["entities"] == [
        {
            "text": "Acme Corp",
            "label": "ORG",
            "start": 17,
            "end": 26,
            "entityId": ENTITY_ID,
            "matchType": "NAME_NORMALIZED",
        },
        {"text": "Maria Lopez", "label": "PERSON", "start": 30, "end": 41, "entityId": None, "matchType": None},
    ]


async def test_fr_doc_06_the_summary_carries_an_excerpt_and_organisations_never_the_text_or_people() -> None:
    body = ("Acme Corp agreed to acquire a rival. " * 200).encode()  # 7,400 characters
    files, store = Files(), Store()
    await service(files, Downloads(body=body), store, extraction=Extraction(extracted(ACME, PERSON))).process_file(
        job(sha256=hashlib.sha256(body).hexdigest())
    )
    summary = files.calls[-1][1]["summary"]
    assert sorted(summary) == ["eventTypeGuess", "mentionedEntities", "redFlags", "textExcerpt"]
    assert len(summary["textExcerpt"]) == 2000
    assert summary["mentionedEntities"] == ["Acme Corp"]  # a person's name does not travel in the event


@pytest.mark.parametrize(
    "bad",
    [
        ResolvedMention(Mention("USD 5 million", "MONEY", 0, 13), None),  # a label the schema does not know
        ResolvedMention(Mention("Acme Corp", "ORG", 26, 17), None),  # ends before it starts
        ResolvedMention(Mention("Acme Corp", "ORG", 17, 26), Resolution("Acme Corp", "not-a-uuid", "ALIAS_EXACT", 1.0)),
    ],
)
async def test_fr_doc_04_a_result_that_fails_validation_goes_to_review(bad: ResolvedMention) -> None:
    files, store = Files(), Store()
    await service(files, Downloads(), store, extraction=Extraction(extracted(ACME, bad))).process_file(job())
    recorded = files.calls[-1][1]
    assert [name for name, _ in files.calls] == ["mark", "url", "result"]  # recorded, not dropped and not failed
    assert (recorded["status"], recorded["confidence"]) == ("REVIEW_REQUIRED", 0.0)
    assert recorded["summary"]["mentionedEntities"] == []  # nothing of the invalid result is passed on
    document = stored_document(store)
    assert (document["validationFailed"], document["entities"], document["eventType"]["guess"]) == (True, [], "OTHER")
    assert document["textExcerpt"].startswith("Quarterly filing")  # the text is kept for the reviewer


async def test_fr_doc_03_a_document_without_text_is_not_sent_to_extraction_ports(tmp_path: Path) -> None:
    files, store = Files(), Store()
    parsers = Parsers(ParsedDocument.without_text(Parser.PDF, Skip.DOCUMENT_ENCRYPTED))
    extraction = Extraction()
    await service(files, Downloads(spool_dir=tmp_path), store, parser=parsers, extraction=extraction).process_file(
        job(content_type="application/pdf")
    )
    assert extraction.seen == [
        (TENANT, "")
    ]  # the use case decides: empty text extracts nothing (see ExtractionService)
    assert stored_document(store)["confidence"]["overall"] == 0.0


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
    handler = doc_extraction_handler(service(files, Downloads(), store))
    assert await handler(envelope(), CONTEXT) is Outcome.PROCESSED
    assert files.calls[0][0] == "mark"
    assert store.writes == 3
    duplicate = doc_extraction_handler(service(Files(status="PROCESSED"), Downloads(), Store()))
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
    handler = doc_extraction_handler(service(Files(), Downloads(), Store()))
    message = envelope(**changes)
    with pytest.raises(PoisonMessageError):
        await handler(message, CONTEXT)


# --- transaction batch files (FR-TXN-02) -----------------------------------------------------------------------------
BATCH_HEADER = "accountId,counterpartyId,counterpartyName,amount,currency,country,channel,occurredAt,metadata"
BATCH_LINE = 'acc-{n},cp-1,"Globex, Clearing",1250.50,EUR,DE,WIRE,2026-12-01T10:00:00Z,'
PREFIX = f"artifacts/{TENANT}/{FILE}/extract-1.2.0"


def csv_file(rows: int, header: str = BATCH_HEADER) -> bytes:
    return (header + "\r\n" + "".join(BATCH_LINE.format(n=n) + "\r\n" for n in range(1, rows + 1))).encode()


class Ingestion:
    """Rejects the rows whose accountId is ``bad``; answers like the real action."""

    def __init__(self, error: Exception | None = None, fail_from_call: int = 0) -> None:
        self.calls: list[tuple[str, str, int, int]] = []
        self.rows: list[Any] = []
        self.error, self.fail_from_call = error, fail_from_call

    async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Sequence[Any]) -> ChunkVerdict:
        self.calls.append((tenant_id, file_id, start_row, len(rows)))
        if self.error is not None and len(self.calls) > self.fail_from_call:
            raise self.error
        self.rows.extend(rows)
        issues = [
            RowIssue(start_row + i, "accountId", "rejected by the fake")
            for i, row in enumerate(rows)
            if not isinstance(row, dict) or row.get("accountId") == "bad"
        ]
        return ChunkVerdict(len(rows) - len(issues), len(issues), issues)


def batch_job(body: bytes, content_type: str = "text/csv") -> Any:
    return job(purpose="TRANSACTION_BATCH", content_type=content_type, sha256=hashlib.sha256(body).hexdigest())


async def test_fr_txn_02_a_batch_is_submitted_in_chunks_and_recorded_with_counts() -> None:
    body = csv_file(1201).replace(b"acc-7,", b"bad,").replace(b"acc-900,", b"bad,")
    files, store, ingestion = Files(), Store(), Ingestion()
    downloads = Downloads(body=body)
    outcome = await service(files, downloads, store, ingestion=ingestion).process_file(batch_job(body))

    assert outcome is ProcessOutcome.PROCESSED
    assert downloads.requests == [(batch.MAX_BYTES, 0)]  # read in memory, never spooled
    assert ingestion.calls == [(TENANT, FILE, 1, 500), (TENANT, FILE, 501, 500), (TENANT, FILE, 1001, 201)]
    assert [name for name, _ in files.calls] == ["mark", "url", "result"]
    recorded = files.calls[-1][1]
    assert recorded == {
        "fileId": FILE,
        "extractorVersion": "extract-1.2.0",
        "status": "COMPLETED",
        "confidence": 1.0,
        "artifactKeys": {"extractionKey": f"{PREFIX}/extraction.json", "rowErrorsKey": f"{PREFIX}/row-errors.csv"},
        "rowsAccepted": 1199,
        "rowsRejected": 2,
        "summary": {"eventTypeGuess": "OTHER", "mentionedEntities": [], "redFlags": [], "textExcerpt": ""},
    }
    assert sorted(store.objects) == [f"{PREFIX}/extraction.json", f"{PREFIX}/row-errors.csv"]  # no text, no chunks
    assert store.objects[f"{PREFIX}/row-errors.csv"][0].decode() == (
        "rowNumber,field,issue\n7,accountId,rejected by the fake\n900,accountId,rejected by the fake\n"
    )
    assert json.loads(store.objects[f"{PREFIX}/extraction.json"][0]) == {
        "schemaVersion": "1",
        "kind": "transaction-batch",
        "fileId": FILE,
        "extractorVersion": "extract-1.2.0",
        "contentType": "text/csv",
        "format": "csv",
        "sourceBytes": len(body),
        "rows": 1201,
        "rowsAccepted": 1199,
        "rowsRejected": 2,
    }


async def test_fr_txn_02_a_10000_row_csv_with_3_percent_invalid_rows_has_exact_counts_and_reprocesses_identically() -> (
    None
):
    lines = [
        BATCH_LINE.format(n=n).replace(f"acc-{n},", "bad,") if n % 100 < 3 else BATCH_LINE.format(n=n)
        for n in range(1, 10_001)
    ]
    body = (BATCH_HEADER + "\n" + "\n".join(lines) + "\n").encode()
    runs = []
    for _ in range(2):  # the second run is a reprocessing of the same file
        files, store, ingestion = Files(), Store(), Ingestion()
        await service(files, Downloads(body=body), store, ingestion=ingestion).process_file(batch_job(body))
        recorded = files.calls[-1][1]
        assert (recorded["rowsAccepted"], recorded["rowsRejected"]) == (9_700, 300)
        assert [(start, count) for _, _, start, count in ingestion.calls] == [(1 + 500 * i, 500) for i in range(20)]
        runs.append((ingestion.calls, ingestion.rows, store.objects))
    assert runs[0] == runs[1]  # the same chunks with the same rows under the same numbers, and the same artifacts
    errors = runs[0][2][f"{PREFIX}/row-errors.csv"][0].decode().splitlines()
    assert len(errors) == 301
    assert errors[1:4] == [f"{n},accountId,rejected by the fake" for n in (1, 2, 100)]


async def test_fr_txn_02_a_batch_without_rejected_rows_writes_no_row_error_artifact() -> None:
    body = json.dumps([{"accountId": "a"}, {"accountId": "b"}]).encode()
    files, store = Files(), Store()
    job_ = batch_job(body, "application/json")
    assert await service(files, Downloads(body=body), store, ingestion=Ingestion()).process_file(job_)
    assert files.calls[-1][1]["artifactKeys"] == {"extractionKey": f"{PREFIX}/extraction.json"}
    assert (files.calls[-1][1]["rowsAccepted"], files.calls[-1][1]["rowsRejected"]) == (2, 0)
    assert list(store.objects) == [f"{PREFIX}/extraction.json"]


async def test_fr_txn_02_a_redelivery_submits_the_same_chunks_and_writes_identical_artifacts() -> None:
    body = csv_file(600).replace(b"acc-3,", b"bad,")
    first, second = Store(), Store()
    for store in (first, second):
        ingestion = Ingestion()
        await service(Files(), Downloads(body=body), store, ingestion=ingestion).process_file(batch_job(body))
        assert ingestion.calls == [(TENANT, FILE, 1, 500), (TENANT, FILE, 501, 100)]
    assert first.objects == second.objects


@pytest.mark.parametrize(
    ("body", "content_type", "reason"),
    [
        (b"%PDF-1.7", "application/pdf", "BATCH_CONTENT_TYPE_UNSUPPORTED"),
        (b"a,b,c\n1,2,3\n", "text/csv", "BATCH_HEADER_INVALID"),
        (b'{"not":"an array"}', "application/json", "BATCH_UNREADABLE"),
        (b"[]", "application/json", "BATCH_EMPTY"),
        (csv_file(batch.MAX_ROWS + 1), "text/csv", "BATCH_ROW_LIMIT_EXCEEDED"),
        (BATCH_HEADER.encode() + b"\n" + b"x" * batch.MAX_BYTES, "text/csv", "BATCH_TOO_LARGE"),
    ],
)
async def test_fr_txn_02_an_unreadable_batch_fails_the_file_and_submits_nothing(
    body: bytes, content_type: str, reason: str
) -> None:
    files, store, ingestion = Files(), Store(), Ingestion()
    downloads = Downloads(body=body)
    outcome = await service(files, downloads, store, ingestion=ingestion).process_file(batch_job(body, content_type))
    assert outcome is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, reason, False))
    assert (ingestion.calls, store.writes) == ([], 0)
    if reason == "BATCH_CONTENT_TYPE_UNSUPPORTED":
        assert downloads.urls == []  # not downloaded to find out


async def test_fr_txn_02_a_batch_whose_hash_does_not_match_is_failed_before_it_is_read() -> None:
    body = csv_file(3)
    files, ingestion = Files(), Ingestion()
    wrong = job(purpose="TRANSACTION_BATCH", content_type="text/csv", sha256="0" * 64)
    assert await service(files, Downloads(body=body), Store(), ingestion=ingestion).process_file(wrong) is (
        ProcessOutcome.FAILED
    )
    assert files.calls[-1] == ("failure", (FILE, "CONTENT_HASH_MISMATCH", False))
    assert ingestion.calls == []


async def test_fr_txn_02_a_suspended_tenant_fails_the_file() -> None:
    body = csv_file(700)
    files, store = Files(), Store()
    ingestion = Ingestion(PermanentError("TENANT_SUSPENDED", "tenant is suspended or deactivated"), fail_from_call=1)
    outcome = await service(files, Downloads(body=body), store, ingestion=ingestion).process_file(batch_job(body))
    assert outcome is ProcessOutcome.FAILED
    assert files.calls[-1] == ("failure", (FILE, "TENANT_SUSPENDED", False))
    assert (len(ingestion.calls), store.writes) == (2, 0)  # the first chunk was taken before the suspension


async def test_fr_txn_02_ingestion_down_is_transient_and_other_rejections_stay_permanent() -> None:
    body = csv_file(3)
    for error in (TransientError("DEPENDENCY_UNAVAILABLE", "ingestion is down"), PermanentError("FORBIDDEN", "no")):
        files, store = Files(), Store()
        extraction, job = service(files, Downloads(body=body), store, ingestion=Ingestion(error)), batch_job(body)
        with pytest.raises(type(error)):
            await extraction.process_file(job)
        assert [name for name, _ in files.calls] == ["mark", "url"]  # nothing recorded: the queue decides
        assert store.writes == 0


async def test_fr_txn_02_a_verdict_for_another_number_of_rows_is_not_recorded() -> None:
    class Short(Ingestion):
        async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Sequence[Any]) -> ChunkVerdict:
            return ChunkVerdict(len(rows) - 1, 0, [])

    body = csv_file(3)
    files = Files()
    extraction, job = service(files, Downloads(body=body), Store(), ingestion=Short()), batch_job(body)
    with pytest.raises(PermanentError, match="another number of rows"):
        await extraction.process_file(job)
    assert [name for name, _ in files.calls] == ["mark", "url"]
