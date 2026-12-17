"""FR-AUTH-01/04/05, FR-TEN-07: token typ rules, audiences, leeway, act[]."""

import asyncio
import time
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from aegis_platform.auth import (
    JWKS_FETCH_OPTIONS,
    PLATFORM_TENANT_ID,
    IntegrationPrincipal,
    JwtVerifier,
    ServicePrincipal,
    UserPrincipal,
    bearer_token,
    has_role,
    tenant_access,
)
from aegis_platform.errors import ForbiddenError, NotFoundError, UnauthorizedError, ValidationFailedError

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
FOREIGN = rsa.generate_private_key(public_exponent=65537, key_size=2048)
ISS = "aegispulse-registry"
VERIFIER = JwtVerifier(issuer=ISS, audience="aegispulse", key_resolver=lambda _: KEY.public_key())


def sign(claims: dict[str, Any], aud: str = "aegispulse", exp_in: int = 900, key: Any = KEY, alg: str = "RS256") -> str:
    now = int(time.time())
    body = {"iss": ISS, "aud": aud, "sub": "u-1", "jti": "j-1", "iat": now + exp_in - 900, "exp": now + exp_in}
    body.update(claims)
    return jwt.encode(body, key if alg == "RS256" else "x" * 32, algorithm=alg, headers={"kid": "k1"})


USER = {"typ": "user", "tid": "t-1", "tslug": "acme", "roles": ["ANALYST"]}


def test_user_and_integration_tokens_are_tenant_principals() -> None:
    assert VERIFIER.verify_tenant(sign(USER)) == UserPrincipal("u-1", "t-1", "acme", ("ANALYST",), "j-1")
    integ = VERIFIER.verify_tenant(sign({**USER, "typ": "integration", "sub": "cli_1", "roles": ["INTEGRATION"]}))
    assert integ == IntegrationPrincipal("cli_1", "t-1", "acme", ("INTEGRATION",), "j-1")
    assert has_role(integ, "INTEGRATION")
    with pytest.raises(UnauthorizedError):
        VERIFIER.verify_tenant(sign({**USER, "typ": "integration", "roles": ["TENANT_ADMIN"]}))


@pytest.mark.parametrize(
    ("claims", "aud", "exp_in", "key", "alg"),
    [
        (USER, "aegispulse-dev", 900, KEY, "RS256"),  # dev token in prod
        (USER, "aegispulse", 900, FOREIGN, "RS256"),  # foreign key
        (USER, "aegispulse", 900, KEY, "HS256"),  # alg confusion
        (USER, "aegispulse", -120, KEY, "RS256"),  # expired beyond leeway
        ({k: v for k, v in USER.items() if k != "typ"}, "aegispulse", 900, KEY, "RS256"),  # missing typ
        ({**USER, "typ": "admin"}, "aegispulse", 900, KEY, "RS256"),  # unknown typ
        ({"typ": "service", "act": ["x"]}, "aegispulse", 900, KEY, "RS256"),  # service token on the public audience
    ],
)
def test_rejects_wrong_tokens(claims: dict[str, Any], aud: str, exp_in: int, key: Any, alg: str) -> None:
    with pytest.raises(UnauthorizedError):
        VERIFIER.verify_tenant(sign(claims, aud, exp_in, key, alg))


def test_jwks_fetch_settings_match_the_ts_kit() -> None:
    # FR-AUTH-05: 10 min cache, 5 s cooldown, 5 s timeout (1 s rejected valid tokens on a busy registry).
    assert JWKS_FETCH_OPTIONS == {"lifespan": 600, "cooldown_duration": 5, "timeout": 5}
    client = JwtVerifier(issuer=ISS, audience="aegispulse", jwks_url="http://registry.invalid/jwks")
    assert isinstance(client, JwtVerifier)


def test_leeway_accepts_recently_expired() -> None:
    assert isinstance(VERIFIER.verify_tenant(sign(USER, exp_in=-30)), UserPrincipal)


def test_internal_calls_need_user_or_service_with_act() -> None:
    svc = sign({"typ": "service", "sub": "svc-orchestrator", "act": ["dataIntel.getDrift"]}, aud="aegispulse-internal")
    assert VERIFIER.authorize_internal(f"Bearer {svc}", "dataIntel.getDrift") == ServicePrincipal(
        "svc-orchestrator", ("dataIntel.getDrift",)
    )
    with pytest.raises(ForbiddenError):
        VERIFIER.authorize_internal(f"Bearer {svc}", "dataIntel.runRollups")
    no_typ = sign({"sub": "svc-x", "act": ["dataIntel.getDrift"]}, aud="aegispulse-internal")
    with pytest.raises(UnauthorizedError):
        VERIFIER.authorize_internal(f"Bearer {no_typ}", "dataIntel.getDrift")
    user_internal = sign(USER, aud="aegispulse-internal")
    with pytest.raises(UnauthorizedError):
        VERIFIER.authorize_internal(f"Bearer {user_internal}", "dataIntel.getDrift")
    assert isinstance(VERIFIER.authorize_internal(f"Bearer {sign(USER)}", "dataIntel.getDrift"), UserPrincipal)
    for bad in (None, "Basic abc", "Bearer a b"):
        with pytest.raises(UnauthorizedError):
            bearer_token(bad)


# ── tenant_access (FR-AUTH-06, §6.2): same rule as the TS kit ───────────────────

READ = ("ANALYST", "TENANT_ADMIN", "PLATFORM_ADMIN")
OWN = "7d1c0a2e-0000-4000-8000-000000000001"
OTHER = "7d1c0a2e-0000-4000-8000-000000000002"


def _user(*roles: str) -> UserPrincipal:
    return UserPrincipal("u1", OWN, "acme", roles, "jti")


def test_tenant_access_scopes_a_tenant_role_to_its_own_tenant() -> None:
    access = tenant_access(_user("ANALYST"), None, READ)
    assert (access.tenant_id, access.actor, access.acting_as_platform_admin) == (OWN, "user:u1", False)


def test_tenant_access_refuses_roles_outside_the_contract_and_a_tenant_header_from_non_admins() -> None:
    viewer, analyst = _user("VIEWER"), _user("ANALYST")
    with pytest.raises(ForbiddenError):
        tenant_access(viewer, None, READ)
    with pytest.raises(ForbiddenError):
        tenant_access(analyst, OTHER, READ)


def test_tenant_access_platform_admin_must_name_a_real_tenant() -> None:
    admin = _user("PLATFORM_ADMIN")
    assert tenant_access(admin, OTHER.upper(), READ).tenant_id == OTHER
    with pytest.raises(ForbiddenError):
        tenant_access(admin, None, READ)
    with pytest.raises(NotFoundError):
        tenant_access(admin, PLATFORM_TENANT_ID, READ)
    with pytest.raises(ValidationFailedError):
        tenant_access(admin, "not-a-uuid", READ)


def test_tenant_access_refuses_service_principals() -> None:
    service = ServicePrincipal("svc-scheduler-trigger", ("dataIntel.getDrift",))
    with pytest.raises(ForbiddenError):
        tenant_access(service, None, READ)


def test_fr_auth_05_a_slow_jwks_fetch_does_not_stall_the_event_loop() -> None:
    """Phase 16 review m-3: a key fetch that blocks (a slow registry) runs off the loop; other work keeps going."""

    def slow_key(_token: str) -> Any:
        time.sleep(0.3)  # a blocking JWKS fetch
        return KEY.public_key()

    slow = JwtVerifier(issuer=ISS, audience="aegispulse", key_resolver=slow_key)

    async def scenario() -> tuple[object, int]:
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.01)
                ticks += 1

        task = asyncio.create_task(ticker())
        principal = await slow.authorize(f"Bearer {sign(USER)}", "dataIntel.getDrift")
        task.cancel()
        return principal, ticks

    principal, ticks = asyncio.run(scenario())
    assert isinstance(principal, UserPrincipal)
    assert ticks >= 10  # the loop ran during the 0.3 s fetch (0 if it had blocked)


def test_fr_auth_05_async_authorize_keeps_the_same_decisions() -> None:
    svc = sign({"typ": "service", "act": ["dataIntel.getDrift"]}, aud="aegispulse-internal")
    assert isinstance(asyncio.run(VERIFIER.authorize(f"Bearer {svc}", "dataIntel.getDrift")), ServicePrincipal)
    forbidden = VERIFIER.authorize(f"Bearer {svc}", "dataIntel.runRollups")
    with pytest.raises(ForbiddenError):
        asyncio.run(forbidden)
    unauthorized = VERIFIER.authorize(None, "dataIntel.getDrift")
    with pytest.raises(UnauthorizedError):
        asyncio.run(unauthorized)
