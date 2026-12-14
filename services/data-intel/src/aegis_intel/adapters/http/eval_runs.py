"""``POST /internal/v1/{recordEvalRun,listEvalRuns}`` (§6.2; contract data-intel.internal.yaml; callers: gateway).
Transport only: the forwarded token (or a SERVICE token with the action in act[]) → the contract roles → one service
call → §8.2. Runs are platform-level: no acting tenant, X-Aegis-Tenant is not read."""

from typing import Annotated, Any

from fastapi import APIRouter, Body, Header, Response

from aegis_contracts.openapi.data_intel import EvalRunInput, PageQuery
from aegis_intel.domain.eval_runs import LIST_ROLES, RECORD_ROLES, NewEvalRun
from aegis_intel.service.eval_runs import EvalRunService
from aegis_platform.auth import JwtVerifier, Principal, ServicePrincipal, UserPrincipal, has_role
from aegis_platform.errors import ForbiddenError
from aegis_platform.web import parse_model, success


def _allow(principal: Principal, roles: tuple[str, ...]) -> str:
    """The actor label; a SERVICE principal already passed its act[] check in ``authorize_internal``."""
    if isinstance(principal, ServicePrincipal):
        return f"service:{principal.client_id}"
    if not has_role(principal, *roles):
        raise ForbiddenError("FORBIDDEN", "role not allowed for this action")
    return f"user:{principal.user_id}" if isinstance(principal, UserPrincipal) else f"integration:{principal.client_id}"


def eval_runs_router(verifier: JwtVerifier, service: EvalRunService) -> APIRouter:
    router = APIRouter()

    @router.post("/internal/v1/recordEvalRun")
    async def record_eval_run(
        response: Response,
        raw: Annotated[Any, Body()] = None,
        authorization: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        actor = _allow(verifier.authorize_internal(authorization, "dataIntel.recordEvalRun"), RECORD_ROLES)
        body = parse_model(EvalRunInput, raw)
        run = NewEvalRun(
            run_key=body.runKey,
            git_sha=body.gitSha,
            dataset_version=body.datasetVersion,
            component=body.component.value,
            component_version=body.componentVersion,
            metrics=body.model_dump(mode="json")["metrics"],
            passed=body.passed,
            report_key=body.reportKey,
        )
        result = await service.record(run, actor)
        response.status_code = 201 if result.created else 200
        return success(result.run)

    @router.post("/internal/v1/listEvalRuns")
    async def list_eval_runs(
        raw: Annotated[Any, Body()] = None,
        authorization: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        _allow(verifier.authorize_internal(authorization, "dataIntel.listEvalRuns"), LIST_ROLES)
        body = parse_model(PageQuery, raw if raw is not None else {})
        page = await service.list(25 if body.limit is None else body.limit, body.cursor)
        return success(page.items, page.next_cursor)

    return router
