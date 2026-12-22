"""``POST /internal/v1/scan`` (§6.2 ``scanner.scan``; contract sensitivity-scanner.internal.yaml). Transport only:
SERVICE token with ``scanner.scan`` in act[] (caller: events) → contract model → one service call → §8.2 envelope
with the contract's ``ScanResult`` (FR-CLS-04: the output is a validated Pydantic model, never a free dict)."""

import asyncio
from typing import Annotated, Any

from fastapi import APIRouter, Body, Header

from aegis_contracts.openapi.sensitivity_scanner import (
    ScanRequest,
    ScanResult,
    ScanSpan,
    Sensitivity,
    SensitivityCategory,
    Severity,
)
from aegis_platform.auth import JwtVerifier, ServicePrincipal
from aegis_platform.errors import ForbiddenError
from aegis_platform.web import parse_model, success
from aegis_scanner.service.scan import ScanInput, ScanService

ACTION = "scanner.scan"


def scan_router(verifier: JwtVerifier, service: ScanService, chaos_latency_ms: int = 0) -> APIRouter:
    """``chaos_latency_ms`` (settings ``CHAOS_LATENCY_MS``, dev chaos only): every answer waits this long first."""
    router = APIRouter()

    @router.post("/internal/v1/scan")
    async def scan(
        raw: Annotated[Any, Body()] = None, authorization: Annotated[str | None, Header()] = None
    ) -> dict[str, Any]:
        principal = await verifier.authorize(authorization, ACTION)
        if not isinstance(principal, ServicePrincipal):
            raise ForbiddenError("FORBIDDEN", "scans are requested by services only")
        body = parse_model(ScanRequest, raw)
        if chaos_latency_ms > 0:
            await asyncio.sleep(chaos_latency_ms / 1000)
        out = await service.scan(
            ScanInput(
                tenant_id=str(body.tenantId.root),
                event_id=str(body.eventId.root),
                revision=body.revision,
                fields=body.fields,
            )
        )
        r = out.result
        result = ScanResult(
            sensitivity=Sensitivity(r.sensitivity.name),
            categories=[SensitivityCategory(c.value) for c in r.categories],
            severity=Severity(r.severity.name),
            confidence=r.confidence,
            classifierVersion=out.classifier_version,
            spans=[
                ScanSpan(field=s.field, start=s.start, end=s.end, category=SensitivityCategory(s.category.value))
                for s in r.spans
            ],
        )
        return success(result.model_dump(mode="json"))

    return router
