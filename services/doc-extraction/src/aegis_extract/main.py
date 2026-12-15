"""doc-extraction composition root: settings → telemetry → logs → owned clients → consumer → probes.

Run: ``uvicorn aegis_extract.main:app --host 0.0.0.0 --port 8088``.
No business logic: it wires the ``doc.extraction.q`` consumer (FR-DOC-01) to the ``processFile`` use case.
Uvicorn delivers SIGTERM as lifespan shutdown, which runs the ordered NFR-11 stages.
"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

import boto3
from botocore.config import Config as BotoConfig
from fastapi import FastAPI

from aegis_contracts.topology import QueueName
from aegis_extract.adapters.amqp.doc_extraction import doc_extraction_handler
from aegis_extract.config import PORT, SERVICE, Settings
from aegis_extract.models import load_event_type_model
from aegis_extract.nlp.spacy_ner import SpacyNer
from aegis_extract.parsing.runner import SubprocessParser
from aegis_extract.service.cpu import ProcessCpu
from aegis_extract.service.extract import ExtractionService
from aegis_extract.service.process_file import ProcessFileService
from aegis_extract.storage.artifact_store import S3ArtifactStore
from aegis_extract.storage.download import PresignedDownloader
from aegis_extract.storage.files_client import FilesClient
from aegis_extract.storage.ingestion_client import IngestionClient
from aegis_extract.storage.registry_client import RegistryClient
from aegis_platform.amqp import AmqpClient
from aegis_platform.build_info import build_version
from aegis_platform.config import ConfigError, load_settings
from aegis_platform.health import HealthRegistry, Lifecycle, Phase, Stage, connect_with_retry, health_router
from aegis_platform.logging import configure_logging, get_logger
from aegis_platform.service_client import InternalServiceClient, registry_service_tokens
from aegis_platform.telemetry import start_telemetry

FILES_TIMEOUT_S = 5.0  # per attempt; the whole use case has a 120 s budget (FR-DOC-05)
REGISTRY_TIMEOUT_S = 5.0
INGESTION_TIMEOUT_S = 15.0  # one chunk of 500 rows, inserted with their events in one transaction


def create_app(settings: Settings | None = None) -> FastAPI:
    health = HealthRegistry()
    lifecycle = Lifecycle(health)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        loaded = settings or load_settings(Settings)
        version = build_version()
        telemetry = start_telemetry(
            service=f"aegispulse-{SERVICE}",
            version=version,
            env=loaded.AEGIS_ENV,
            namespace=loaded.OTEL_SERVICE_NAMESPACE,
        )
        configure_logging(service=SERVICE, version=version, env=loaded.AEGIS_ENV, level=loaded.LOG_LEVEL)
        await _start(loaded, health, lifecycle)
        lifecycle.on_shutdown(Stage.TELEMETRY, "otel", lambda: asyncio.to_thread(telemetry.shutdown))
        health.phase = Phase.RUNNING
        get_logger(SERVICE).info("doc-extraction ready", port=PORT)
        yield
        await lifecycle.shutdown("SIGTERM")

    app = FastAPI(title=f"aegispulse-{SERVICE}", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.include_router(health_router(health))
    return app


async def _start(settings: Settings, health: HealthRegistry, lifecycle: Lifecycle) -> None:
    tokens = registry_service_tokens(
        str(settings.REGISTRY_URL), settings.SERVICE_CLIENT_ID, settings.SERVICE_CLIENT_SECRET.get_secret_value()
    )
    files_http = InternalServiceClient("files", str(settings.FILES_URL), timeout_s=FILES_TIMEOUT_S, token=tokens.token)
    downloads = PresignedDownloader(urlsplit(str(settings.S3_ENDPOINT)).netloc)
    s3 = boto3.client(
        "s3",
        endpoint_url=str(settings.S3_ENDPOINT),
        region_name=settings.S3_REGION,
        aws_access_key_id=settings.S3_ACCESS_KEY_ID.get_secret_value(),
        aws_secret_access_key=settings.S3_SECRET_ACCESS_KEY.get_secret_value(),
        config=BotoConfig(
            s3={"addressing_style": "path" if settings.S3_FORCE_PATH_STYLE else "auto"}, retries={"max_attempts": 2}
        ),
    )
    store = S3ArtifactStore(s3, f"{settings.S3_BUCKET_PREFIX}-artifacts")
    # No object-store readiness probe: this identity may only read and write objects under artifacts/ (§5.7), not
    # inspect the bucket. A failed write is a transient failure and the queue retries it.
    lifecycle.on_shutdown(Stage.POOLS, "files-client", files_http.close)
    lifecycle.on_shutdown(Stage.POOLS, "downloads", downloads.close)
    lifecycle.on_shutdown(Stage.POOLS, "service-tokens", tokens.close)
    registry_http = InternalServiceClient(
        "registry", str(settings.REGISTRY_URL), timeout_s=REGISTRY_TIMEOUT_S, token=tokens.token
    )
    lifecycle.on_shutdown(Stage.POOLS, "registry-client", registry_http.close)
    # Both loads fail the start when the artifact is missing or does not match its manifest (FR-DOC-03): a service
    # without its models must not consume.
    cpu = ProcessCpu()
    lifecycle.on_shutdown(Stage.POOLS, "cpu-worker", cpu.close)
    extraction = ExtractionService(SpacyNer(), RegistryClient(registry_http), load_event_type_model(), cpu)
    ingestion_http = InternalServiceClient(
        "ingestion", str(settings.INGESTION_URL), timeout_s=INGESTION_TIMEOUT_S, token=tokens.token
    )
    lifecycle.on_shutdown(Stage.POOLS, "ingestion-client", ingestion_http.close)
    service = ProcessFileService(
        FilesClient(files_http),
        downloads,
        store,
        SubprocessParser(),
        extraction,
        IngestionClient(ingestion_http),
        cpu=cpu,
    )

    amqp = AmqpClient(
        settings.AMQP_URL.get_secret_value(),
        service="aegispulse-doc-extraction",
        consumes=[QueueName.DOC_EXTRACTION_Q],
        publishes_to=[],
    )
    await connect_with_retry("rabbitmq", amqp.connect)
    health.add_check("rabbitmq", amqp.ready_check)
    lifecycle.on_shutdown(Stage.CONSUMERS, "rabbitmq", amqp.close)
    await amqp.consume(QueueName.DOC_EXTRACTION_Q, doc_extraction_handler(service))


def _app() -> FastAPI:
    try:
        return create_app()
    except ConfigError as e:  # pragma: no cover - exercised by the container smoke test
        raise SystemExit(str(e)) from None


app = _app()
