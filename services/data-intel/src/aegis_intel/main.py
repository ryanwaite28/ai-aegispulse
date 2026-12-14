"""data-intel composition root: settings → telemetry → logs → owned clients → probes → consumers, relay, routes.

Run: ``uvicorn aegis_intel.main:app --host 0.0.0.0 --port 8089``. No business logic.
Uvicorn delivers SIGTERM as lifespan shutdown, which runs the ordered NFR-11 stages.
"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError
from fastapi import FastAPI
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.topology import ExchangeName, QueueName
from aegis_intel.adapters.amqp.facts import facts_handler
from aegis_intel.adapters.http.drift import drift_router
from aegis_intel.adapters.http.eval_runs import eval_runs_router
from aegis_intel.adapters.http.export import export_router
from aegis_intel.adapters.http.intel import intel_router
from aegis_intel.adapters.http.rollups import rollups_router
from aegis_intel.config import PORT, SERVICE, Settings
from aegis_intel.db.drift import PostgresDriftStore
from aegis_intel.db.eval_runs import PostgresEvalRunStore
from aegis_intel.db.export import PostgresFactReader
from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.db.intel_read import PostgresIntelReader
from aegis_intel.db.rollups import PostgresRollupStore
from aegis_intel.service.eval_runs import EvalRunService
from aegis_intel.service.export_parquet import ExportParquetService
from aegis_intel.service.intel_queries import IntelQueryService
from aegis_intel.service.record_fact import RecordFactService
from aegis_intel.service.run_drift_checks import RunDriftChecksService
from aegis_intel.service.run_rollups import RunRollupsService
from aegis_intel.storage.parquet_export import S3ParquetSink
from aegis_platform.amqp import AmqpClient
from aegis_platform.auth import JwtVerifier
from aegis_platform.build_info import build_version
from aegis_platform.checks import Check
from aegis_platform.config import ConfigError, load_settings
from aegis_platform.db import flyway_version_check, postgres_ping_check
from aegis_platform.health import HealthRegistry, Lifecycle, Phase, Stage, connect_with_retry, health_router
from aegis_platform.logging import configure_logging, get_logger
from aegis_platform.outbox import OutboxRelay, OutboxRepository
from aegis_platform.telemetry import start_telemetry
from aegis_platform.web import install_http


def _objectstore_check(s3: Any, bucket: str) -> Check:
    """HEAD a probe key inside the identity's grant: 404 = reachable and authorized; 403/5xx = down."""

    async def check() -> None:
        try:
            await asyncio.to_thread(s3.head_object, Bucket=bucket, Key=".readiness")
        except ClientError as e:
            if e.response.get("ResponseMetadata", {}).get("HTTPStatusCode") != 404:
                raise

    return check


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
        await _start(loaded, app, health, lifecycle, version)
        lifecycle.on_shutdown(Stage.TELEMETRY, "otel", lambda: asyncio.to_thread(telemetry.shutdown))
        health.phase = Phase.RUNNING
        get_logger(SERVICE).info("data-intel ready", port=PORT)
        yield
        await lifecycle.shutdown("SIGTERM")

    app = FastAPI(title=f"aegispulse-{SERVICE}", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    install_http(app)
    app.include_router(health_router(health))
    return app


async def _start(settings: Settings, app: FastAPI, health: HealthRegistry, lifecycle: Lifecycle, version: str) -> None:
    pool: AsyncConnectionPool = AsyncConnectionPool(settings.conninfo(), min_size=1, max_size=8, open=False)
    await connect_with_retry("postgres", lambda: pool.open(wait=True, timeout=5))
    health.add_check("postgres", postgres_ping_check(pool)).add_check(
        "schema", flyway_version_check(pool, "analytics", "8")
    )
    lifecycle.on_shutdown(Stage.POOLS, "postgres", pool.close)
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
    health.add_check("objectstore", _objectstore_check(s3, f"{settings.S3_BUCKET_PREFIX}-analytics"))
    amqp = AmqpClient(
        settings.AMQP_URL.get_secret_value(),
        service="aegispulse-data-intel",
        consumes=[QueueName.INTEL_FACTS_Q],
        publishes_to=[ExchangeName.AEGISPULSE_INTELLIGENCE],
    )
    await connect_with_retry("rabbitmq", amqp.connect)
    health.add_check("rabbitmq", amqp.ready_check)
    # NFR-11: stop consuming, flush the outbox batch, then close the connection with the pools.
    lifecycle.on_shutdown(Stage.CONSUMERS, "rabbitmq-consumers", amqp.stop_consuming)
    lifecycle.on_shutdown(Stage.POOLS, "rabbitmq", amqp.close)
    relay = OutboxRelay(pool, OutboxRepository("analytics"), amqp.publish_envelope)
    relay.start()
    lifecycle.on_shutdown(Stage.OUTBOX, "outbox", relay.stop)
    # FR-INTEL-01: facts from the domain events bound to intel.facts.q.
    await amqp.consume(QueueName.INTEL_FACTS_Q, facts_handler(RecordFactService(PostgresFactStore(pool))))
    verifier = JwtVerifier(
        issuer=settings.JWT_ISSUER,
        audience=settings.JWT_AUDIENCE,
        jwks_url=f"{str(settings.REGISTRY_URL).rstrip('/')}/.well-known/jwks.json",
    )
    # FR-INTEL-02: rollups, called by scheduler-trigger.
    app.include_router(rollups_router(verifier, RunRollupsService(PostgresRollupStore(pool), version)))
    # FR-INTEL-06: daily Parquet export of the fact tables, called by scheduler-trigger.
    sink = S3ParquetSink(s3, f"{settings.S3_BUCKET_PREFIX}-analytics")
    app.include_router(export_router(verifier, ExportParquetService(PostgresFactReader(pool), sink)))
    # FR-INTEL-03: drift checks (N-07 on breach), called by scheduler-trigger.
    app.include_router(drift_router(verifier, RunDriftChecksService(PostgresDriftStore(pool), version)))
    # FR-INTEL-04/05: read APIs, called by the gateway with the caller's token.
    app.include_router(intel_router(verifier, IntelQueryService(PostgresIntelReader(pool))))
    # FR-EVAL-02 / FR-INTEL-05: evaluation runs, recorded and listed through the gateway.
    app.include_router(eval_runs_router(verifier, EvalRunService(PostgresEvalRunStore(pool), version)))


def _app() -> FastAPI:
    try:
        return create_app()
    except ConfigError as e:  # pragma: no cover - exercised by the container smoke test
        raise SystemExit(str(e)) from None


app = _app()
