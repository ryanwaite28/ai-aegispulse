"""sensitivity-scanner composition root: settings → telemetry → logs → probes → the scan route (FR-CLS-03/04).

Run: ``uvicorn aegis_scanner.main:app --host 0.0.0.0 --port 8087``.
No business logic here.
Uvicorn delivers SIGTERM as lifespan shutdown, which runs the ordered NFR-11 stages.
"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from aegis_platform.auth import JwtVerifier
from aegis_platform.build_info import build_version
from aegis_platform.config import ConfigError, load_settings
from aegis_platform.health import HealthRegistry, Lifecycle, Phase, Stage, health_router
from aegis_platform.logging import configure_logging, get_logger
from aegis_platform.telemetry import start_telemetry
from aegis_platform.web import install_http
from aegis_scanner.adapters.http.scan import scan_router
from aegis_scanner.adapters.llm.claude import ClaudeAdjudicator, claude_client
from aegis_scanner.config import PORT, SERVICE, Settings
from aegis_scanner.models import load_sensitivity_model
from aegis_scanner.service.adjudicator import LlmAdjudicator, MonthlyBudget
from aegis_scanner.service.scan import ScanService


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
        _start(loaded, app, lifecycle)
        lifecycle.on_shutdown(Stage.TELEMETRY, "otel", lambda: asyncio.to_thread(telemetry.shutdown))
        health.phase = Phase.RUNNING
        get_logger(SERVICE).info("sensitivity-scanner ready", port=PORT)
        yield
        await lifecycle.shutdown("SIGTERM")

    app = FastAPI(title=f"aegispulse-{SERVICE}", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    install_http(app)
    app.include_router(health_router(health))
    return app


def _start(settings: Settings, app: FastAPI, lifecycle: Lifecycle) -> None:
    verifier = JwtVerifier(
        issuer=settings.JWT_ISSUER,
        audience=settings.JWT_AUDIENCE,
        jwks_url=f"{str(settings.REGISTRY_URL).rstrip('/')}/.well-known/jwks.json",
    )
    adjudicator: LlmAdjudicator | None = None
    if settings.SCANNER_LLM_ENABLED and settings.ANTHROPIC_API_KEY is not None:
        client = claude_client(settings.ANTHROPIC_API_KEY.get_secret_value())
        adjudicator = ClaudeAdjudicator(client, settings.SCANNER_LLM_MODEL)
        lifecycle.on_shutdown(Stage.POOLS, "llm", client.close)
    get_logger(SERVICE).info(
        "adjudicator configured",
        enabled=adjudicator is not None,
        monthlyBudgetUsd=settings.SCANNER_LLM_MONTHLY_BUDGET_USD,
    )
    # The model is loaded once, and only when the artifact matches its manifest: a start with a changed model fails.
    service = ScanService(load_sensitivity_model(), adjudicator, MonthlyBudget(settings.SCANNER_LLM_MONTHLY_BUDGET_USD))
    if settings.CHAOS_LATENCY_MS > 0:
        get_logger(SERVICE).warning("chaos latency injected", latencyMs=settings.CHAOS_LATENCY_MS)
    app.include_router(scan_router(verifier, service, settings.CHAOS_LATENCY_MS))


def _app() -> FastAPI:
    try:
        return create_app()
    except ConfigError as e:  # pragma: no cover - exercised by the container smoke test
        raise SystemExit(str(e)) from None


app = _app()
