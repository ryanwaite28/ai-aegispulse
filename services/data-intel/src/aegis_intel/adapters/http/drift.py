"""``POST /internal/v1/runDriftChecks`` (§6.2 ``dataIntel.runDriftChecks``; contract data-intel.internal.yaml).
Transport only: SERVICE token with the action in act[] (callers: scheduler-trigger) → one service call → §8.2."""

from typing import Annotated, Any

from fastapi import APIRouter, Body, Header

from aegis_contracts.openapi.data_intel import RunDriftChecksInput
from aegis_intel.service.run_drift_checks import RunDriftChecksService
from aegis_platform.auth import JwtVerifier, ServicePrincipal
from aegis_platform.errors import ForbiddenError
from aegis_platform.web import parse_model, success

ACTION = "dataIntel.runDriftChecks"


def _iso(d: Any) -> str:
    return str(d.isoformat()).replace("+00:00", "Z")


def drift_router(verifier: JwtVerifier, service: RunDriftChecksService) -> APIRouter:
    router = APIRouter()

    @router.post("/internal/v1/runDriftChecks")
    async def run_drift_checks(
        raw: Annotated[Any, Body()] = None, authorization: Annotated[str | None, Header()] = None
    ) -> dict[str, Any]:
        principal = verifier.authorize_internal(authorization, ACTION)
        if not isinstance(principal, ServicePrincipal):
            raise ForbiddenError("FORBIDDEN", "drift checks are run by the scheduler only")
        parse_model(RunDriftChecksInput, raw if raw is not None else {})
        run = await service.run()
        return success(
            {
                "processedCount": run.recorded,
                "failedCount": run.failed,
                "startedAt": _iso(run.started_at),
                "finishedAt": _iso(run.finished_at),
            }
        )

    return router
