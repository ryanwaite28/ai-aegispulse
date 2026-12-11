"""``POST /internal/v1/runRollups`` (§6.2 ``dataIntel.runRollups``; contract data-intel.internal.yaml). Transport only:
SERVICE token with the action in act[] (callers: scheduler-trigger) → contract model → one service call → §8.2."""

from typing import Annotated, Any

from fastapi import APIRouter, Body, Header

from aegis_contracts.openapi.data_intel import RunRollupsInput
from aegis_intel.service.run_rollups import RunRollupsService
from aegis_platform.auth import JwtVerifier, ServicePrincipal
from aegis_platform.errors import ForbiddenError
from aegis_platform.web import parse_model, success

ACTION = "dataIntel.runRollups"


def _iso(d: Any) -> str:
    return str(d.isoformat()).replace("+00:00", "Z")


def rollups_router(verifier: JwtVerifier, service: RunRollupsService) -> APIRouter:
    router = APIRouter()

    @router.post("/internal/v1/runRollups")
    async def run_rollups(
        raw: Annotated[Any, Body()] = None, authorization: Annotated[str | None, Header()] = None
    ) -> dict[str, Any]:
        principal = verifier.authorize_internal(authorization, ACTION)
        if not isinstance(principal, ServicePrincipal):
            raise ForbiddenError("FORBIDDEN", "rollups are run by the scheduler only")
        body = parse_model(RunRollupsInput, raw)
        run = await service.run(body.scope.value)
        return success(
            {
                "processedCount": run.processed,
                "failedCount": run.failed,
                "startedAt": _iso(run.started_at),
                "finishedAt": _iso(run.finished_at),
            }
        )

    return router
