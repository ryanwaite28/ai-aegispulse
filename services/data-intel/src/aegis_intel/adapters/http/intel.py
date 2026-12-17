"""``POST /internal/v1/{getIntelSummary,getDrift,getDisagreement,getLatency,getPrecision}`` (§6.2; contract
data-intel.internal.yaml; callers: gateway). Transport only: the forwarded user/integration token → ``tenant_access``
(contract roles; PLATFORM_ADMIN names the tenant with X-Aegis-Tenant or ``tenantId``) → one service call → §8.2."""

import uuid
from collections.abc import Awaitable, Callable
from typing import Annotated, Any

from fastapi import APIRouter, Body, Header

from aegis_contracts.openapi.data_intel import IntelQuery
from aegis_intel.domain.intel_read import READ_ROLES
from aegis_intel.service.intel_queries import IntelQueryService, Page, ReadQuery
from aegis_platform.auth import JwtVerifier, tenant_access
from aegis_platform.errors import ErrorDetail, ValidationFailedError
from aegis_platform.logging import get_logger
from aegis_platform.web import parse_model, success

log = get_logger(__name__)


async def _query(
    verifier: JwtVerifier, action: str, raw: Any, authorization: str | None, header: str | None
) -> ReadQuery:
    principal = await verifier.authorize(authorization, f"dataIntel.{action}")
    body = parse_model(IntelQuery, raw if raw is not None else {})
    field = None if body.tenantId is None else str(body.tenantId.root)
    if header is not None and field is not None and header.lower() != field:
        raise ValidationFailedError(
            "VALIDATION_ERROR", "request failed validation", (ErrorDetail("tenantId", "differs from X-Aegis-Tenant"),)
        )
    access = tenant_access(principal, header or field, READ_ROLES)
    if access.acting_as_platform_admin:
        # FR-AUTH-06: a PLATFORM_ADMIN read of another tenant leaves an actingAs trace.
        log.info("intel.read", action=action, actor=access.actor, actingAs="PLATFORM_ADMIN", tenantId=access.tenant_id)
    return ReadQuery(
        tenant=uuid.UUID(access.tenant_id),
        start=None if body.from_ is None else body.from_.root,
        end=None if body.to is None else body.to.root,
        limit=25 if body.limit is None else body.limit.root,
        cursor=None if body.cursor is None else body.cursor.root,
    )


def intel_router(verifier: JwtVerifier, service: IntelQueryService) -> APIRouter:
    router = APIRouter()

    def page_route(action: str, run: Callable[[ReadQuery], Awaitable[Page]]) -> None:
        @router.post(f"/internal/v1/{action}", name=action)
        async def handle(
            raw: Annotated[Any, Body()] = None,
            authorization: Annotated[str | None, Header()] = None,
            x_aegis_tenant: Annotated[str | None, Header()] = None,
        ) -> dict[str, Any]:
            page = await run(await _query(verifier, action, raw, authorization, x_aegis_tenant))
            return success(page.items, page.next_cursor)

    page_route("getDrift", service.drift)
    page_route("getDisagreement", service.disagreement)
    page_route("getLatency", service.latency)

    @router.post("/internal/v1/getIntelSummary")
    async def get_intel_summary(
        raw: Annotated[Any, Body()] = None,
        authorization: Annotated[str | None, Header()] = None,
        x_aegis_tenant: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        return success(
            await service.summary(await _query(verifier, "getIntelSummary", raw, authorization, x_aegis_tenant))
        )

    @router.post("/internal/v1/getPrecision")
    async def get_precision(
        raw: Annotated[Any, Body()] = None,
        authorization: Annotated[str | None, Header()] = None,
        x_aegis_tenant: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        return success(
            await service.precision(await _query(verifier, "getPrecision", raw, authorization, x_aegis_tenant))
        )

    return router
