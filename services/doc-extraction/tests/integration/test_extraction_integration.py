"""FR-DOC-01 / FR-DOC-05 against RabbitMQ 4 and the S3 object store (the compose images and identities).

The consumer runs as the kit's ``AmqpClient`` on the contract topology with a runtime user that may only read
``doc.extraction.q`` and publish to the retry and dead-letter exchanges. The source object is read through a presigned
URL signed by the ``files`` identity, and artifacts are written by the ``doc_extraction`` identity (§5.7.3). Files
itself is a recording stand-in: its own idempotency is proven in the Files suites.
"""

import asyncio
import hashlib
import json
import re
import secrets
import time
import uuid
from collections.abc import AsyncIterator, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import aio_pika
import boto3
import pytest
import pytest_asyncio
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError
from testcontainers.core.container import DockerContainer
from testcontainers.core.waiting_utils import wait_for_logs
from testcontainers.rabbitmq import RabbitMqContainer

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import QueueName
from aegis_extract.adapters.amqp.doc_extraction import doc_extraction_handler
from aegis_extract.domain.artifacts import EXTRACTOR_VERSION, artifact_keys
from aegis_extract.domain.result import Extracted
from aegis_extract.parsing.runner import SubprocessParser
from aegis_extract.service.process_file import ProcessFileService
from aegis_extract.storage.artifact_store import S3ArtifactStore
from aegis_extract.storage.download import PresignedDownloader
from aegis_platform.amqp import AmqpClient, DeliveryContext, Outcome
from aegis_platform.envelope import encode_envelope
from aegis_platform.errors import TransientError

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="module")]
ROOT = Path(__file__).resolve().parents[4]
BUCKET_PREFIX = "aegispulse-local"  # the identities in s3.json.tmpl are scoped to these bucket names
RUNTIME_USER = "svc_doc_extraction"
QUEUES = ("doc.extraction.q", "doc.extraction.q.retry.5s", "doc.extraction.q.retry.30s", "doc.extraction.q.dlq")
TEXT = ("Quarterly filing.\n\nRevenue rose 4% on the prior year.\n" * 40).encode()


@dataclass
class ObjectStore:
    endpoint: str
    keys: dict[str, str]

    def client(self, identity: str) -> Any:
        return boto3.client(
            "s3",
            endpoint_url=self.endpoint,
            region_name="us-east-1",
            aws_access_key_id=self.keys[f"S3_{identity}_ACCESS_KEY"],
            aws_secret_access_key=self.keys[f"S3_{identity}_SECRET_KEY"],
            config=BotoConfig(s3={"addressing_style": "path"}, retries={"max_attempts": 2}),
        )


@pytest.fixture(scope="module")
def object_store(tmp_path_factory: pytest.TempPathFactory) -> Iterator[ObjectStore]:
    keys: dict[str, str] = {"S3_BUCKET_PREFIX": BUCKET_PREFIX}

    def value(match: re.Match[str]) -> str:
        return keys.setdefault(match.group(1), secrets.token_hex(16))

    template = (ROOT / "deploy/compose/init/objectstore/s3.json.tmpl").read_text()
    conf = tmp_path_factory.mktemp("objectstore") / "s3.json"
    conf.write_text(re.sub(r"__([A-Z0-9_]+)__", value, template))
    conf.chmod(0o644)
    container = (
        DockerContainer("chrislusf/seaweedfs:4.54")
        .with_exposed_ports(8333)
        .with_volume_mapping(str(conf), "/etc/seaweedfs/s3.json")
        .with_command(
            "server -s3 -s3.config=/etc/seaweedfs/s3.json -dir=/data -volume.max=0 -master.volumeSizeLimitMB=64"
        )
    )
    container.start()
    try:
        store = ObjectStore(f"http://{container.get_container_host_ip()}:{container.get_exposed_port(8333)}", keys)
        admin = store.client("ADMIN")
        deadline = time.monotonic() + 180
        for bucket in (f"{BUCKET_PREFIX}-raw", f"{BUCKET_PREFIX}-artifacts"):
            while True:  # the S3 gateway answers before the filer is ready
                try:
                    admin.create_bucket(Bucket=bucket)
                    break
                except (BotoCoreError, ClientError):
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(1)
        yield store
    finally:
        container.stop()


class _RabbitMq(RabbitMqContainer):
    """Ready when the broker says so: on the CI container runtime a mapped port accepts before the broker listens."""

    def readiness_probe(self) -> bool:
        wait_for_logs(self, "Server startup complete", timeout=180)
        return True


def _rabbitctl(container: RabbitMqContainer, *args: str) -> None:
    code, output = container.get_wrapped_container().exec_run(["rabbitmqctl", "-q", *args], user="rabbitmq")
    if code != 0:
        raise RuntimeError(f"rabbitmqctl {args[0]} failed: {output.decode()}")


@dataclass
class Broker:
    admin_url: str
    runtime_url: str


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def broker() -> AsyncIterator[Broker]:
    with _RabbitMq("rabbitmq:4.4.1-management-alpine") as container:
        host, port = container.get_container_host_ip(), container.get_exposed_port(5672)
        admin_url = f"amqp://guest:guest@{host}:{port}/"
        deadline = time.monotonic() + 60
        while True:
            try:
                connection = await aio_pika.connect(admin_url)
                break
            except (ConnectionError, OSError):
                if time.monotonic() > deadline:
                    raise
                await asyncio.sleep(1)
        topology = json.loads((ROOT / "packages/contracts/topology/aegispulse.topology.json").read_text())
        async with connection:
            channel = await connection.channel()
            for exchange in topology["exchanges"]:
                await channel.declare_exchange(exchange["name"], exchange["type"], durable=True)
            for queue in topology["queues"]:
                await channel.declare_queue(queue["name"], durable=True, arguments=queue["arguments"])
            for binding in topology["bindings"]:
                await (await channel.get_queue(binding["queue"])).bind(binding["exchange"], binding["routingKey"])
        password = secrets.token_hex(16)
        _rabbitctl(container, "add_user", RUNTIME_USER, password)
        # Testcontainers only: the admin may publish as the event's real producer (AMQP user_id, ADR-0018).
        admin_user = urlsplit(admin_url).username or "guest"
        _rabbitctl(container, "set_user_tags", admin_user, "administrator", "impersonator")
        _rabbitctl(
            container,
            "set_permissions",
            "-p",
            "/",
            RUNTIME_USER,
            "^$",
            r"^aegispulse\.(retry|dlx)$",
            r"^doc\.extraction\.q$",
        )
        yield Broker(admin_url, f"amqp://{RUNTIME_USER}:{password}@{host}:{port}/")


class Files:
    """Stand-in for the Files actions: one record per (fileId, extractorVersion), as the real service keeps."""

    def __init__(self, download_url: str, *, fail_first_record: bool) -> None:
        self.download_url = download_url
        self.fail_next_record = fail_first_record
        self.status = "VALIDATED"
        self.marks = 0
        self.record_attempts = 0
        self.results: dict[tuple[str, str], Mapping[str, Any]] = {}
        self.failures: list[tuple[str, str, bool]] = []

    async def mark_processing(self, file_id: str, extractor_version: str) -> Mapping[str, Any]:
        self.marks += 1
        if self.status != "PROCESSED":
            self.status = "PROCESSING"
        return {"id": file_id, "status": self.status, "extractorVersion": extractor_version}

    async def internal_download_url(self, file_id: str) -> str:
        return self.download_url

    async def record_result(self, payload: Mapping[str, Any]) -> None:
        self.record_attempts += 1
        if self.fail_next_record:
            self.fail_next_record = False
            raise TransientError("DEPENDENCY_UNAVAILABLE", "files.recordExtractionResult unreachable")
        self.results[(payload["fileId"], payload["extractorVersion"])] = dict(payload)
        self.status = "PROCESSED"

    async def record_failure(self, file_id: str, reason: str, retryable: bool) -> None:
        self.failures.append((file_id, reason, retryable))


class NoExtraction:
    async def extract(self, tenant_id: str, text: str) -> Extracted:
        return Extracted.nothing(None)


class NoIngestion:
    async def submit_batch(self, tenant_id: str, file_id: str, start_row: int, rows: Any) -> Any:
        raise AssertionError("no batch file in this suite")


class CountingStore:
    """The real artifact store, counting the writes that reach it."""

    def __init__(self, inner: S3ArtifactStore) -> None:
        self._inner = inner
        self.keys: list[str] = []

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        await self._inner.put(key, data, content_type)
        self.keys.append(key)


def ready_event(tenant: str, file_id: str, storage_key: str, sha256: str) -> CanonicalEnvelope:
    return CanonicalEnvelope.model_validate(
        {
            "eventId": str(uuid.uuid4()),
            "correlationId": f"corr-{uuid.uuid4()}",
            "causationId": None,
            "tenantId": tenant,
            "schemaVersion": "1.0.0",
            "eventType": "doc.file.ready",
            "source": "service:files",
            "producer": "aegispulse-files@abc1234",
            "occurredAt": "2026-12-08T00:00:00Z",
            "ingestedAt": "2026-12-08T00:00:00Z",
            "idempotencyKey": f"files:{file_id}",
            "classification": {"sensitivity": "INTERNAL", "status": "CLASSIFIED"},
            "payload": {
                "fileId": file_id,
                "storageKey": storage_key,
                "sha256": sha256,
                "contentType": "text/plain",
                "purpose": "FILING",
            },
        }
    )


async def until(predicate: Any, timeout: float, what: str) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError(f"not reached within {timeout:g} s: {what}")
        await asyncio.sleep(0.1)


async def test_fr_doc_01_redelivery_writes_identical_artifacts(broker: Broker, object_store: ObjectStore) -> None:
    tenant, file_id = str(uuid.uuid4()), str(uuid.uuid4())
    storage_key = f"raw/{tenant}/{file_id}/filing.txt"
    sha256 = hashlib.sha256(TEXT).hexdigest()
    object_store.client("ADMIN").put_object(Bucket=f"{BUCKET_PREFIX}-raw", Key=storage_key, Body=TEXT)
    download_url = object_store.client("FILES").generate_presigned_url(
        "get_object", Params={"Bucket": f"{BUCKET_PREFIX}-raw", "Key": storage_key}, ExpiresIn=300
    )
    # The first attempt writes its artifacts and then cannot reach Files: the queue retries it (5 s tier).
    files = Files(download_url, fail_first_record=True)
    artifact_bucket = f"{BUCKET_PREFIX}-artifacts"
    store = CountingStore(S3ArtifactStore(object_store.client("DOC_EXTRACTION"), artifact_bucket))
    downloads = PresignedDownloader(urlsplit(object_store.endpoint).netloc)
    # Extraction itself is covered by the unit and golden suites; here nothing is extracted, so no Registry is needed.
    handle = doc_extraction_handler(
        ProcessFileService(files, downloads, store, SubprocessParser(), NoExtraction(), NoIngestion())
    )
    outcomes: list[Outcome | None] = []

    async def recording(envelope: CanonicalEnvelope, context: DeliveryContext) -> Outcome | None:
        outcome = await handle(envelope, context)
        outcomes.append(outcome)
        return outcome

    admin = await aio_pika.connect(broker.admin_url)
    channel = await admin.channel(publisher_confirms=True)
    for name in QUEUES:
        await (await channel.get_queue(name)).purge()
    exchange = await channel.get_exchange("aegispulse.enrichment")
    message = encode_envelope(ready_event(tenant, file_id, storage_key, sha256))

    async def publish() -> None:
        await exchange.publish(
            aio_pika.Message(
                message,
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                user_id="svc_files",
            ),
            "doc.file.ready",
        )

    reader = object_store.client("DOC_EXTRACTION")
    keys = artifact_keys(tenant, file_id, EXTRACTOR_VERSION)
    names = (keys.text, keys.chunks, keys.extraction)

    def stored() -> list[bytes]:
        return [reader.get_object(Bucket=artifact_bucket, Key=name)["Body"].read() for name in names]

    client = AmqpClient(broker.runtime_url, service="doc-extraction-test", consumes=[QueueName.DOC_EXTRACTION_Q])
    await client.connect()
    try:
        await client.consume(QueueName.DOC_EXTRACTION_Q, recording)
        await publish()
        await until(lambda: files.record_attempts == 1, 30, "the first attempt reaches Files")
        first = stored()
        assert len(store.keys) == 3
        assert files.results == {}

        await until(lambda: outcomes == [Outcome.PROCESSED], 40, "the retried delivery is processed")
        assert sorted(store.keys) == sorted(names * 2)  # the retry wrote all three again
        assert stored() == first  # and they are the same bytes, under the same keys
        assert first[0].decode().startswith("Quarterly filing.")
        assert json.loads(first[1].decode().splitlines()[0])["id"].startswith(file_id)
        assert list(files.results) == [(file_id, EXTRACTOR_VERSION)]
        recorded = files.results[(file_id, EXTRACTOR_VERSION)]
        assert recorded["status"] == "REVIEW_REQUIRED"
        assert recorded["artifactKeys"] == {
            "textKey": keys.text,
            "chunksKey": keys.chunks,
            "extractionKey": keys.extraction,
        }
        assert all(name.startswith(f"artifacts/{tenant}/{file_id}/{EXTRACTOR_VERSION}/") for name in names)

        # The same message once more, after the result is recorded: a duplicate, nothing written or recorded again.
        await publish()
        await until(
            lambda: outcomes == [Outcome.PROCESSED, Outcome.DUPLICATE], 30, "the replayed message is a duplicate"
        )
        assert len(store.keys) == 6
        assert files.record_attempts == 2
        assert files.failures == []
        for name in ("doc.extraction.q.dlq", "doc.extraction.q.retry.5s", "doc.extraction.q"):
            assert (await channel.declare_queue(name, passive=True)).declaration_result.message_count == 0
    finally:
        await client.close()
        await downloads.close()
        await admin.close()
