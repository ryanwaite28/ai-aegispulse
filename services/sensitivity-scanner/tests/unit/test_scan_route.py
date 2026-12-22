"""POST /internal/v1/scan (FR-CLS-03, FR-CLS-04): SERVICE token with act scanner.scan only; contract request and
result; limits; nothing of the text in a log line."""

import time
import uuid
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from aegis_contracts.openapi.sensitivity_scanner import ScanResult
from aegis_platform.auth import JwtVerifier
from aegis_platform.web import install_http
from aegis_scanner.adapters.http.scan import scan_router
from aegis_scanner.models import load_sensitivity_model
from aegis_scanner.service.scan import MAX_FIELDS, MAX_TOTAL_CHARS, ScanService

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
ISS = "aegispulse-registry"
MODEL = load_sensitivity_model()


def token(typ: str = "service", act: list[str] | None = None) -> str:
    now = int(time.time())
    claims: dict[str, Any] = {"iss": ISS, "sub": "svc-events", "jti": "j", "iat": now, "exp": now + 600}
    if typ == "service":
        claims |= {"aud": "aegispulse-internal", "typ": "service", "act": act or ["scanner.scan"]}
    else:
        claims |= {"aud": "aegispulse", "typ": "user", "tid": "t", "tslug": "t", "roles": ["ANALYST"]}
    return jwt.encode(claims, KEY, algorithm="RS256", headers={"kid": "k"})


def client(chaos_latency_ms: int = 0) -> TestClient:
    app = FastAPI()
    install_http(app)
    verifier = JwtVerifier(issuer=ISS, audience="aegispulse", key_resolver=lambda _: KEY.public_key())
    app.include_router(scan_router(verifier, ScanService(MODEL), chaos_latency_ms))
    return TestClient(app)


def body(**over: Any) -> dict[str, Any]:
    return {
        "tenantId": str(uuid.uuid4()),
        "eventId": str(uuid.uuid4()),
        "revision": 1,
        "eventType": "external.regulatory.published",
        "fields": {"title": "Consent order announced", "body": "The filing is embargoed until Monday."},
        **over,
    }


def auth() -> dict[str, str]:
    """A fresh token per request: one built at import expired before the tests ran (30-minute CI job, pipeline 202)."""
    return {"authorization": f"Bearer {token()}"}


def test_fr_cls_04_answers_the_contract_result_validated_by_pydantic() -> None:
    r = client().post("/internal/v1/scan", json=body(), headers=auth())
    assert r.status_code == 200
    result = ScanResult.model_validate(r.json()["data"])
    assert (result.sensitivity.value, result.severity.value) == ("CONFIDENTIAL", "HIGH")
    assert result.confidence >= 0.75  # two lexicon terms give 0.75; the classifier may be surer
    assert [c.value for c in result.categories] == ["MNPI", "REGULATORY"]
    assert result.classifierVersion == "sensitivity-clf-v1.0.0"
    assert [(s.field, s.start, s.end) for s in result.spans] == [("body", 14, 29), ("title", 0, 13)]


def test_fr_cls_04_the_same_request_always_gets_the_same_answer() -> None:
    c, b = client(), body()
    answers = [c.post("/internal/v1/scan", json=b, headers=auth()).json()["data"] for _ in range(3)]
    assert answers[0] == answers[1] == answers[2]


def test_fr_cls_03_refuses_user_tokens_a_missing_action_and_no_token() -> None:
    c = client()
    assert (
        c.post("/internal/v1/scan", json=body(), headers={"authorization": f"Bearer {token('user')}"}).status_code
        == 403
    )
    other = {"authorization": f"Bearer {token(act=['riskScoring.score'])}"}
    assert c.post("/internal/v1/scan", json=body(), headers=other).status_code == 403
    assert c.post("/internal/v1/scan", json=body()).status_code == 401
    unauthenticated = c.post("/internal/v1/scan", json={}, headers={"authorization": "Bearer nope"})
    assert (unauthenticated.status_code, unauthenticated.json()["error"]["details"]) == (401, [])


def test_fr_cls_03_only_text_fields_within_the_limits_are_accepted() -> None:
    c = client()
    too_many = {f"f{i}": "x" for i in range(MAX_FIELDS + 1)}
    cases: list[dict[str, Any]] = [
        body(fields={"body": {"nested": "object"}}),  # raw payloads are not text fields
        body(fields=too_many),
        body(fields={"body": "x" * (MAX_TOTAL_CHARS + 1)}),
        body(fields={"": "x"}),
        body(extra="field"),
        body(revision=-1),
    ]
    for case in cases:
        r = c.post("/internal/v1/scan", json=case, headers=auth())
        assert r.status_code == 422, case.keys()
        assert "xxxx" not in r.text  # an error never echoes the text
    assert c.post("/internal/v1/scan", json=body(fields={}), headers=auth()).json()["data"]["confidence"] == 0.3


def test_fr_cls_03_the_log_line_carries_counts_and_labels_never_the_text(capsys: pytest.CaptureFixture[str]) -> None:
    text = "embargoed until the merger closes on 9 March"
    client().post("/internal/v1/scan", json=body(fields={"body": text}), headers=auth())
    logged = capsys.readouterr()
    assert "merger closes" not in logged.out + logged.err


def test_nfr_10_chaos_latency_delays_the_answer_and_changes_nothing_else() -> None:
    b = body()
    fast = client().post("/internal/v1/scan", json=b, headers=auth())
    started = time.monotonic()
    slow = client(chaos_latency_ms=300).post("/internal/v1/scan", json=b, headers=auth())
    assert time.monotonic() - started >= 0.3
    assert (slow.status_code, slow.json()["data"]) == (fast.status_code, fast.json()["data"])


def test_nfr_10_chaos_latency_never_delays_a_refusal() -> None:
    started = time.monotonic()
    assert client(chaos_latency_ms=5_000).post("/internal/v1/scan", json=body()).status_code == 401
    assert time.monotonic() - started < 2
