"""FR-INTEL-04/05: read windows, cursors, precision, and the adapter's tenant rule with real signed tokens."""

import time
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from aegis_intel.adapters.http.intel import intel_router
from aegis_intel.domain.intel_read import decode_cursor, encode_cursor, precision, window
from aegis_intel.service.intel_queries import IntelQueryService
from aegis_platform.auth import PLATFORM_TENANT_ID, JwtVerifier
from aegis_platform.errors import ValidationFailedError
from aegis_platform.web import install_http

NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OWN = str(uuid.uuid4())
OTHER = str(uuid.uuid4())


def test_fr_intel_05_windows_default_and_are_bounded() -> None:
    w = window(None, None, 7, NOW)
    assert (w.start, w.end) == (NOW - timedelta(days=7), NOW)
    late, early = NOW, NOW - timedelta(days=1)
    with pytest.raises(ValidationFailedError):
        window(late, early, 7, NOW)
    long_ago = NOW - timedelta(days=400)
    with pytest.raises(ValidationFailedError):
        window(long_ago, None, 7, NOW)


def test_fr_intel_05_cursors_round_trip_and_unknown_ones_are_refused() -> None:
    assert decode_cursor(encode_cursor(["2026-12-01", "src"]), 2) == ["2026-12-01", "src"]
    assert decode_cursor(None, 2) is None
    for bad in ("!!!", encode_cursor(["only-one"]), encode_cursor([1, 2])):
        with pytest.raises(ValidationFailedError):
            decode_cursor(bad, 2)


def test_fr_intel_04_precision_is_tp_over_tp_plus_fp() -> None:
    assert precision(3, 1) == 0.75
    assert precision(0, 0) is None


class _Reader:
    """Records the tenant each read ran in."""

    def __init__(self) -> None:
        self.tenants: list[uuid.UUID] = []

    async def summary(self, tenant: uuid.UUID, start: datetime, end: datetime) -> tuple[Any, ...]:
        self.tenants.append(tenant)
        return (4, 2, 1, 10, 55.5, 3)

    async def drift(self, tenant: uuid.UUID, *_: Any) -> list[dict[str, Any]]:
        self.tenants.append(tenant)
        return []

    async def sources(self, tenant: uuid.UUID, _s: date, _e: date, _after: Any, limit: int) -> list[dict[str, Any]]:
        self.tenants.append(tenant)
        rows = [
            {"source": f"s{i}", "day": date(2026, 12, 13), "event_count": 1, "disagreement_count": 0,
             "disagreement_rate": 0.0, "override_count": 0, "p50_latency_ms": 10, "p95_latency_ms": 20}
            for i in range(3)
        ]  # fmt: skip
        return rows[:limit]

    async def precision(self, tenant: uuid.UUID, *_: Any) -> list[tuple[str, str, int, int]]:
        self.tenants.append(tenant)
        return [("caseType", "TRANSACTION_RISK", 3, 1), ("modelVersion", "risk-heuristic-v1.0.0", 0, 0)]


def _token(roles: list[str], tid: str = OWN) -> str:
    now = int(time.time())
    claims = {"iss": "aegispulse-registry", "aud": "aegispulse", "sub": "u1", "typ": "user", "tid": tid,
              "tslug": "acme", "roles": roles, "jti": "j", "iat": now, "exp": now + 600}  # fmt: skip
    return "Bearer " + jwt.encode(claims, KEY, algorithm="RS256", headers={"kid": "k1"})


@pytest.fixture
def client() -> tuple[TestClient, _Reader]:
    reader = _Reader()
    app = FastAPI()
    install_http(app)
    verifier = JwtVerifier(issuer="aegispulse-registry", audience="aegispulse", key_resolver=lambda _: KEY.public_key())
    app.include_router(intel_router(verifier, IntelQueryService(reader, clock=lambda: NOW)))
    return TestClient(app), reader


def test_fr_intel_05_an_analyst_reads_its_own_tenant(client: tuple[TestClient, _Reader]) -> None:
    http, reader = client
    r = http.post("/internal/v1/getIntelSummary", json={}, headers={"authorization": _token(["ANALYST"])})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["meanRiskScore"] == 55.5
    assert reader.tenants == [uuid.UUID(OWN)]


def test_fr_intel_05_roles_and_tenant_naming_are_enforced(client: tuple[TestClient, _Reader]) -> None:
    http, reader = client
    url = "/internal/v1/getDrift"
    assert http.post(url, json={}, headers={"authorization": _token(["VIEWER"])}).status_code == 403
    analyst = _token(["ANALYST"])
    assert http.post(url, json={"tenantId": OTHER}, headers={"authorization": analyst}).status_code == 403
    assert http.post(url, json={}, headers={"authorization": analyst, "x-aegis-tenant": OTHER}).status_code == 403
    admin = _token(["PLATFORM_ADMIN"], PLATFORM_TENANT_ID)
    assert http.post(url, json={}, headers={"authorization": admin}).status_code == 403
    assert http.post(url, json={"tenantId": PLATFORM_TENANT_ID}, headers={"authorization": admin}).status_code == 404
    mismatch = http.post(url, json={"tenantId": OWN}, headers={"authorization": admin, "x-aegis-tenant": OTHER})
    assert mismatch.status_code == 422
    assert http.post(url, json={"tenantId": OTHER}, headers={"authorization": admin}).status_code == 200
    assert http.post(url, json={}, headers={"authorization": admin, "x-aegis-tenant": OTHER}).status_code == 200
    bad = http.post(url, json={}, headers={"authorization": admin, "x-aegis-tenant": "not-a-uuid"})
    assert bad.status_code == 422  # never a 500 (direct internal call; the gateway checks the header too)
    assert reader.tenants == [uuid.UUID(OTHER), uuid.UUID(OTHER)]
    assert http.post(url, json={}).status_code == 401


def test_fr_intel_05_lists_page_with_a_cursor(client: tuple[TestClient, _Reader]) -> None:
    http, _ = client
    r = http.post("/internal/v1/getLatency", json={"limit": 2}, headers={"authorization": _token(["ANALYST"])})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [x["source"] for x in body["data"]] == ["s0", "s1"]
    assert decode_cursor(body["meta"]["nextCursor"], 2) == ["2026-12-13", "s1"]
    bad = http.post("/internal/v1/getLatency", json={"cursor": "!!!"}, headers={"authorization": _token(["ANALYST"])})
    assert bad.status_code == 422


def test_fr_intel_04_precision_rows_in_dimension_order(client: tuple[TestClient, _Reader]) -> None:
    http, _ = client
    r = http.post("/internal/v1/getPrecision", json={}, headers={"authorization": _token(["TENANT_ADMIN"])})
    assert r.status_code == 200, r.text
    rows = r.json()["data"]
    assert [(x["dimension"], x["precision"]) for x in rows] == [("modelVersion", None), ("caseType", 0.75)]
    assert all(x["windowDays"] == 30 for x in rows)
