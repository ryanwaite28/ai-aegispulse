"""``POST /internal/v1/exportParquet`` (§6.2 ``dataIntel.exportParquet``; contract data-intel.internal.yaml). Transport
only: SERVICE token with the action in act[] (callers: scheduler-trigger) → contract model → one service call."""

from typing import Annotated, Any

from fastapi import APIRouter, Body, Header

from aegis_contracts.openapi.data_intel import ExportParquetInput
from aegis_intel.service.export_parquet import ExportParquetService
from aegis_platform.auth import JwtVerifier, ServicePrincipal
from aegis_platform.errors import ForbiddenError
from aegis_platform.web import parse_model, success

ACTION = "dataIntel.exportParquet"


def _iso(d: Any) -> str:
    return str(d.isoformat()).replace("+00:00", "Z")


def export_router(verifier: JwtVerifier, service: ExportParquetService) -> APIRouter:
    router = APIRouter()

    @router.post("/internal/v1/exportParquet")
    async def export_parquet(
        raw: Annotated[Any, Body()] = None, authorization: Annotated[str | None, Header()] = None
    ) -> dict[str, Any]:
        principal = verifier.authorize_internal(authorization, ACTION)
        if not isinstance(principal, ServicePrincipal):
            raise ForbiddenError("FORBIDDEN", "exports are run by the scheduler only")
        body = parse_model(ExportParquetInput, raw if raw is not None else {})
        requested = body.date.root if body.date is not None else None
        run = await service.run(requested)
        return success(
            {
                "processedCount": sum(f.rows for f in run.files),
                "failedCount": run.failed,
                "startedAt": _iso(run.started_at),
                "finishedAt": _iso(run.finished_at),
            }
        )

    return router
