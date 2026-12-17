"""JWT verification (FR-AUTH-01/04/05, FR-TEN-07, PROJECT.md §8 "JWT validation note", ADR-0010).

RS256 only; kid from the registry JWKS (cached 10 min, refetched on unknown kid); iss, exp/nbf with 60 s leeway; jti
required. ``typ`` is exactly one of:
  user        aud = JWT_AUDIENCE         sub, tid, tslug, roles[]
  integration aud = JWT_AUDIENCE         sub (clientId), tid, tslug, roles = ["INTEGRATION"]
  service     aud = aegispulse-internal  sub (svc-<runtime>), act[]
Anything else (unknown/missing typ, typ on the other audience) is rejected with UNAUTHORIZED.
"""

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import jwt
from jwt import PyJWKClient

from aegis_platform.errors import (
    ErrorDetail,
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
    ValidationFailedError,
)

INTERNAL_AUDIENCE = "aegispulse-internal"


@dataclass(frozen=True, slots=True)
class UserPrincipal:
    user_id: str
    tenant_id: str
    tenant_slug: str
    roles: tuple[str, ...]
    token_id: str


@dataclass(frozen=True, slots=True)
class IntegrationPrincipal:
    client_id: str
    tenant_id: str
    tenant_slug: str
    roles: tuple[str, ...]
    token_id: str


@dataclass(frozen=True, slots=True)
class ServicePrincipal:
    client_id: str
    actions: tuple[str, ...]


TenantPrincipal = UserPrincipal | IntegrationPrincipal
Principal = TenantPrincipal | ServicePrincipal

KeyResolver = Callable[[str], Any]

# Remote JWKS fetch settings, the same as the TS kit's JWKS_FETCH_OPTIONS (FR-AUTH-05): keys cached 10 min, a rotated-in
# kid picked up within 5 s, and a 5 s fetch timeout. At 1 s a CPU-starved registry on dev made a refetch fail and a
# valid scheduler token was rejected (dataIntel.runRollups, 401 PyJWKClientConnectionError, pipeline 197).
JWKS_FETCH_OPTIONS: dict[str, int] = {"lifespan": 600, "cooldown_duration": 5, "timeout": 5}
"""Returns the verification key for a token (default: PyJWKClient over the registry JWKS)."""


def bearer_token(authorization: str | None) -> str:
    if authorization is None or not authorization.startswith("Bearer ") or " " in authorization[7:].strip():
        raise UnauthorizedError("UNAUTHORIZED", "missing or malformed bearer token")
    return authorization[7:].strip()


def _str_claim(claims: dict[str, Any], name: str) -> str:
    value = claims.get(name)
    if not isinstance(value, str) or value == "":
        raise UnauthorizedError("UNAUTHORIZED", f"token claim {name} missing")
    return value


def _list_claim(claims: dict[str, Any], name: str) -> tuple[str, ...]:
    value = claims.get(name)
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise UnauthorizedError("UNAUTHORIZED", f"token claim {name} missing")
    return tuple(value)


class JwtVerifier:
    """Verifies tokens locally; no service trusts the gateway's validation alone (FR-AUTH-05)."""

    def __init__(
        self,
        *,
        issuer: str,
        audience: str,
        jwks_url: str | None = None,
        key_resolver: KeyResolver | None = None,
        internal_audience: str = INTERNAL_AUDIENCE,
        leeway_seconds: int = 60,
    ) -> None:
        if key_resolver is None:
            if jwks_url is None:
                raise ValueError("jwks_url or key_resolver is required")
            client = PyJWKClient(
                jwks_url,
                cache_jwk_set=True,
                lifespan=JWKS_FETCH_OPTIONS["lifespan"],
                timeout=JWKS_FETCH_OPTIONS["timeout"],
                cooldown_duration=JWKS_FETCH_OPTIONS["cooldown_duration"],
            )
            key_resolver = lambda token: client.get_signing_key_from_jwt(token).key  # noqa: E731
        self._keys = key_resolver
        self._issuer = issuer
        self._audience = audience
        self._internal_audience = internal_audience
        self._leeway = leeway_seconds

    def _decode(self, token: str, audience: str) -> dict[str, Any]:
        try:
            claims: dict[str, Any] = jwt.decode(
                token,
                key=self._keys(token),
                algorithms=["RS256"],
                audience=audience,
                issuer=self._issuer,
                leeway=self._leeway,
                options={"require": ["exp", "iat", "sub", "jti", "iss", "aud"]},
            )
        except (jwt.PyJWTError, ValueError) as e:
            raise UnauthorizedError("UNAUTHORIZED", f"token rejected ({type(e).__name__})") from None
        return claims

    def verify_tenant(self, token: str) -> TenantPrincipal:
        """Public-audience token: typ=user or typ=integration."""
        claims = self._decode(token, self._audience)
        typ = claims.get("typ")
        roles = _list_claim(claims, "roles")
        tenant = (_str_claim(claims, "tid"), _str_claim(claims, "tslug"), roles, _str_claim(claims, "jti"))
        if typ == "user":
            return UserPrincipal(_str_claim(claims, "sub"), *tenant)
        if typ == "integration":
            if roles != ("INTEGRATION",):
                raise UnauthorizedError("UNAUTHORIZED", "integration token roles")
            return IntegrationPrincipal(_str_claim(claims, "sub"), *tenant)
        raise UnauthorizedError("UNAUTHORIZED", "token typ not accepted on this audience")

    def verify_service(self, token: str) -> ServicePrincipal:
        """Internal-audience token: typ=service with act[] (FR-TEN-07)."""
        claims = self._decode(token, self._internal_audience)
        if claims.get("typ") != "service":
            raise UnauthorizedError("UNAUTHORIZED", "not a service token")
        return ServicePrincipal(_str_claim(claims, "sub"), _list_claim(claims, "act"))

    def authorize_internal(self, authorization: str | None, action: str) -> Principal:
        """§6.2: a forwarded user/integration token, or a SERVICE token whose act[] includes ``action``."""
        token = bearer_token(authorization)
        try:
            return self.verify_tenant(token)
        except UnauthorizedError as tenant_error:
            try:
                service = self.verify_service(token)
            except UnauthorizedError:
                raise tenant_error from None
        if action not in service.actions:
            raise ForbiddenError("FORBIDDEN", f"service {service.client_id} may not call {action}")
        return service

    async def authorize(self, authorization: str | None, action: str) -> Principal:
        """``authorize_internal`` for async handlers. Verification may fetch the JWKS (a rotated-in key, an expired
        cache: up to the 5 s timeout), a blocking call: it runs in a worker thread so the event loop keeps serving
        other requests and consumers while the registry is slow (Phase 16 security review m-3)."""
        return await asyncio.to_thread(self.authorize_internal, authorization, action)


def has_role(principal: Principal, *roles: str) -> bool:
    return not isinstance(principal, ServicePrincipal) and any(r in principal.roles for r in roles)


# ── Tenant-scoped authorization (FR-AUTH-06, §6.2) ─────────────────────────────

PLATFORM_TENANT_ID = "00000000-0000-0000-0000-000000000001"
"""FR-TEN-09 reserved tenant: never an acting tenant."""


@dataclass(frozen=True, slots=True)
class TenantAccess:
    tenant_id: str
    """The tenant the action runs in (own tenant, or the X-Aegis-Tenant target for PLATFORM_ADMIN)."""
    actor: str
    roles: tuple[str, ...]
    acting_as_platform_admin: bool


def tenant_access(principal: Principal, acting_tenant: str | None, allowed_roles: tuple[str, ...]) -> TenantAccess:
    """Same rule as the TS kit's ``tenantAccess`` and the registry (§6.2): the caller's roles must intersect
    ``allowed_roles`` (the contract's x-aegis-roles); PLATFORM_ADMIN must name the tenant (never the platform tenant →
    404); any other principal naming one → 403. SERVICE principals are refused (they use their own act[] actions)."""
    if isinstance(principal, ServicePrincipal):
        raise ForbiddenError("FORBIDDEN", "this action requires a tenant principal")
    if not any(r in allowed_roles for r in principal.roles):
        raise ForbiddenError("FORBIDDEN", "role not allowed for this action")
    actor = (
        f"user:{principal.user_id}" if isinstance(principal, UserPrincipal) else f"integration:{principal.client_id}"
    )
    if "PLATFORM_ADMIN" in principal.roles:
        if acting_tenant is None:
            raise ForbiddenError("FORBIDDEN", "PLATFORM_ADMIN must name the tenant with X-Aegis-Tenant")
        try:
            uuid.UUID(acting_tenant)
        except ValueError:
            # A service never trusts the gateway's header check alone (FR-AUTH-05): 422, not a 500 further down.
            detail = ErrorDetail("X-Aegis-Tenant", "must be a UUID")
            raise ValidationFailedError("VALIDATION_ERROR", "request failed validation", (detail,)) from None
        if acting_tenant.lower() == PLATFORM_TENANT_ID:
            raise NotFoundError("NOT_FOUND", "tenant not found")
        return TenantAccess(acting_tenant.lower(), actor, principal.roles, True)
    if acting_tenant is not None:
        raise ForbiddenError("FORBIDDEN", "X-Aegis-Tenant is for PLATFORM_ADMIN only")
    return TenantAccess(principal.tenant_id, actor, principal.roles, False)


@dataclass(frozen=True, slots=True)
class AccessToken:
    access_token: str
    expires_in: int


class ServiceTokenProvider:
    """Caches the runtime's SERVICE token (FR-TEN-07); concurrent callers share one request.

    Renewal starts ``refresh_skew`` seconds before expiry (capped at half the lifetime) and runs in the
    background: callers keep getting the current token while it is valid, so a slow or busy registry does not
    fail their requests. Only a caller with no usable token waits for the registry and sees its error. Same
    behaviour as the TypeScript kit, wall clock included: ``time.monotonic`` stops while the host is suspended and
    would keep an expired token in use.
    """

    MIN_VALIDITY = 10.0
    RENEW_BACKOFF = 15.0

    def __init__(
        self,
        issue: Callable[[], Awaitable[AccessToken]],
        *,
        refresh_skew: float = 180,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._issue = issue
        self._skew = refresh_skew
        self._clock = clock
        self._token: str | None = None
        self._expires_at = 0.0
        self._renew_at = 0.0
        self._retry_at = 0.0
        self._inflight: asyncio.Task[str] | None = None

    async def token(self) -> str:
        now = self._clock()
        if self._token is not None and now < self._renew_at:
            return self._token
        if self._token is not None and now < self._expires_at - self.MIN_VALIDITY:
            if self._inflight is None and now >= self._retry_at:
                self._renew().add_done_callback(self._background_done)
            return self._token
        return await asyncio.shield(self._renew())

    def _renew(self) -> asyncio.Task[str]:
        if self._inflight is None:
            self._inflight = asyncio.ensure_future(self._fetch())
            self._inflight.add_done_callback(self._clear)
        return self._inflight

    def _clear(self, _task: asyncio.Task[str]) -> None:
        self._inflight = None

    def _background_done(self, task: asyncio.Task[str]) -> None:
        if not task.cancelled() and task.exception() is not None:
            self._retry_at = self._clock() + self.RENEW_BACKOFF

    async def _fetch(self) -> str:
        issued = await self._issue()
        now = self._clock()
        self._token = issued.access_token
        self._expires_at = now + issued.expires_in
        self._renew_at = self._expires_at - min(self._skew, issued.expires_in / 2)
        return issued.access_token
