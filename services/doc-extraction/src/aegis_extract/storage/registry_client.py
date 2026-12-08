"""The Registry action this service may call (§5.7: ``registry.resolveEntities``, FR-ENT-03), with its SERVICE token.
A typed client only: no business logic."""

from collections.abc import Sequence
from typing import Any

from aegis_extract.domain.entities import Resolution
from aegis_platform.errors import TransientError
from aegis_platform.service_client import InternalServiceClient


class RegistryClient:
    def __init__(self, http: InternalServiceClient) -> None:
        self._http = http

    async def resolve(self, tenant_id: str, mentions: Sequence[str], tickers: Sequence[str]) -> list[Resolution]:
        # resolveEntities reads only, and answers the same for the same input: safe to retry.
        data = await self._http.invoke(
            "resolveEntities",
            {"tenantId": tenant_id, "mentions": list(mentions), "tickers": list(tickers)},
            idempotent=True,
        )
        matches = data.get("matches") if isinstance(data, dict) else None
        if not isinstance(matches, list):
            raise TransientError("DEPENDENCY_UNAVAILABLE", "registry.resolveEntities sent no matches")
        return [_resolution(m) for m in matches if isinstance(m, dict) and isinstance(m.get("mention"), str)]


def _resolution(match: dict[str, Any]) -> Resolution:
    entity_id = match.get("entityId")
    match_type = match.get("matchType")
    similarity = match.get("similarity")
    return Resolution(
        mention=match["mention"],
        entity_id=entity_id if isinstance(entity_id, str) else None,
        match_type=match_type if isinstance(match_type, str) and isinstance(entity_id, str) else None,
        similarity=float(similarity)
        if isinstance(similarity, int | float) and not isinstance(similarity, bool)
        else None,
    )
