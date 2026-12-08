"""Outbound calls to other services' internal actions (PROJECT.md §6.2, §6.5, NFR-10; ADR-0010).

``InternalServiceClient`` posts ``/internal/v1/{action}`` with the runtime's SERVICE token and returns the §8.2
``data`` member. It carries the correlation id and the trace context of the caller, has a hard per-attempt timeout,
and repeats only calls the caller marks idempotent (at most 2 retries, full-jitter exponential from 100 ms).

Failures are classified for the consumer kit: a timeout, a connection error, 5xx, 408 and 429 raise
``TransientError`` (retry tiers); any other 4xx raises ``DependencyStatusError``, a ``PermanentError`` that carries
the dependency's stable error code. Response bodies and tokens are never put into messages or logs.

``registry_service_tokens`` is the runtime's SERVICE token source (FR-TEN-07): the registry's
``issueClientCredentialsToken`` action behind the kit's ``ServiceTokenProvider``.
"""

import asyncio
import random
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

import httpx
import structlog

from aegis_platform.auth import AccessToken, ServiceTokenProvider
from aegis_platform.errors import PermanentError, TransientError
from aegis_platform.telemetry import inject_trace_headers

DEPENDENCY_UNAVAILABLE = "DEPENDENCY_UNAVAILABLE"
INTERNAL_AUDIENCE = "aegispulse-internal"  # SERVICE tokens are for internal actions only (ADR-0010)
MAX_RETRIES = 2
RETRY_BASE_S = 0.1
# Issuing a SERVICE token costs the registry an Argon2id check that may queue behind logins; a shorter timeout
# abandons that work and asks again (same value as the TypeScript kit, dev 2026-12-07).
SERVICE_TOKEN_ISSUE_TIMEOUT_S = 15.0
_RETRYABLE_STATUS = frozenset({408, 429})

TokenSource = Callable[[], Awaitable[str]]


class DependencyStatusError(PermanentError):
    """A 4xx answer that will not change on retry. ``code`` is the dependency's §8.4 code when it sent one."""

    def __init__(self, dependency: str, action: str, status: int, code: str | None) -> None:
        super().__init__(code or "DEPENDENCY_REJECTED", f"{dependency}.{action} answered {status}")
        self.dependency = dependency
        self.action = action
        self.status = status


def _error_code(response: httpx.Response) -> str | None:
    try:
        body = response.json()
    except ValueError:
        return None
    error = body.get("error") if isinstance(body, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    return code if isinstance(code, str) and code else None


class InternalServiceClient:
    """Typed-by-convention client for one service's internal actions."""

    def __init__(
        self,
        service: str,
        base_url: str,
        *,
        timeout_s: float,
        token: TokenSource | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self.service = service
        self._token = token
        self._sleep = sleep
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            timeout=httpx.Timeout(timeout_s),
            transport=transport,
            follow_redirects=False,  # an internal action never redirects; following one could carry the token away
        )

    async def close(self) -> None:
        await self._http.aclose()

    async def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self._token is not None:
            headers["authorization"] = f"Bearer {await self._token()}"
        correlation = structlog.contextvars.get_contextvars().get("correlationId")
        if isinstance(correlation, str):
            headers["x-correlation-id"] = correlation
        inject_trace_headers(headers)
        return headers

    async def _attempt(self, action: str, payload: Mapping[str, Any]) -> Any:
        try:
            response = await self._http.post(
                f"/internal/v1/{action}", json=dict(payload), headers=await self._headers()
            )
        except httpx.TimeoutException as e:
            raise TransientError(DEPENDENCY_UNAVAILABLE, f"{self.service}.{action} timed out") from e
        except httpx.TransportError as e:
            raise TransientError(DEPENDENCY_UNAVAILABLE, f"{self.service}.{action} unreachable") from e
        status = response.status_code
        if status >= 500 or status in _RETRYABLE_STATUS:
            raise TransientError(DEPENDENCY_UNAVAILABLE, f"{self.service}.{action} answered {status}")
        if status >= 400:
            raise DependencyStatusError(self.service, action, status, _error_code(response))
        try:
            body = response.json()
        except ValueError as e:
            raise TransientError(DEPENDENCY_UNAVAILABLE, f"{self.service}.{action} sent no JSON") from e
        if not isinstance(body, dict) or "data" not in body:
            raise TransientError(DEPENDENCY_UNAVAILABLE, f"{self.service}.{action} sent no data member")
        return body["data"]

    async def invoke(self, action: str, payload: Mapping[str, Any], *, idempotent: bool = False) -> Any:
        """The action's ``data``. ``idempotent=True`` allows up to 2 retries of a transient failure."""
        attempts = 1 + (MAX_RETRIES if idempotent else 0)
        for attempt in range(attempts):
            try:
                return await self._attempt(action, payload)
            except TransientError:
                if attempt == attempts - 1:
                    raise
                # jitter between retries, not a security decision
                await self._sleep(random.uniform(0, RETRY_BASE_S * 2**attempt))  # noqa: S311
        raise AssertionError("unreachable")


class ServiceTokens:
    """The runtime's SERVICE token source and the client it is issued through."""

    def __init__(self, provider: ServiceTokenProvider, issuer: InternalServiceClient) -> None:
        self._provider = provider
        self._issuer = issuer

    async def token(self) -> str:
        return await self._provider.token()

    async def close(self) -> None:
        await self._issuer.close()


def registry_service_tokens(
    registry_url: str,
    client_id: str,
    client_secret: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> ServiceTokens:
    """SERVICE tokens from the registry's unauthenticated ``issueClientCredentialsToken`` action (FR-TEN-07)."""
    issuer = InternalServiceClient(
        "registry", registry_url, timeout_s=SERVICE_TOKEN_ISSUE_TIMEOUT_S, transport=transport
    )

    async def issue() -> AccessToken:
        data = await issuer.invoke(
            "issueClientCredentialsToken",
            {"clientId": client_id, "clientSecret": client_secret, "audience": INTERNAL_AUDIENCE},
        )
        token = data.get("accessToken") if isinstance(data, dict) else None
        expires_in = data.get("expiresIn") if isinstance(data, dict) else None
        if not isinstance(token, str) or not isinstance(expires_in, int) or expires_in <= 0:
            raise TransientError(DEPENDENCY_UNAVAILABLE, "registry.issueClientCredentialsToken sent no token")
        return AccessToken(access_token=token, expires_in=expires_in)

    return ServiceTokens(ServiceTokenProvider(issue), issuer)
