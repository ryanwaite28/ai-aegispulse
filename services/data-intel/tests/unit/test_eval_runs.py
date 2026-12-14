"""FR-EVAL-02 / FR-INTEL-05: evaluation runs. The run-key rule, the intel.eval.completed event, paging, and the
adapter's roles with real signed tokens (PLATFORM_ADMIN records, ANALYST+ lists, 201 new / 200 recorded)."""

import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.adapters.http.eval_runs import eval_runs_router
from aegis_intel.domain.eval_runs import NewEvalRun, RecordedEvalRun, check_run_key, completed_event
from aegis_intel.service.eval_runs import EvalRunService
from aegis_platform.auth import JwtVerifier
from aegis_platform.errors import ValidationFailedError
from aegis_platform.web import install_http

NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
SHA = "dd4f10b0c1d2e3f405162738495a6b7c8d9e0f1a"
DATASET = "golden-v2+b8f349304044"


def _run(component: str = "SCANNER", run_key: str = f"{SHA}:{DATASET}", passed: bool = True) -> NewEvalRun:
    return NewEvalRun(run_key, SHA, DATASET, component, "scanner-tfidf-v1.0.0", {"sensitivity_macro_f1": 1.0}, passed,
                      None)  # fmt: skip


def _row(run: NewEvalRun, at: datetime = NOW) -> dict[str, Any]:
    return {"id": uuid.uuid4(), "run_key": run.run_key, "git_sha": run.git_sha, "dataset_version": run.dataset_version,
            "component": run.component, "component_version": run.component_version, "metrics": run.metrics,
            "passed": run.passed, "report_key": run.report_key, "created_at": at}  # fmt: skip


class _Store:
    """In-memory stand-in for the repository's contract: first record wins, newest first."""

    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []
        self.events: list[CanonicalEnvelope] = []

    async def record(
        self, run: NewEvalRun, completed: Callable[[dict[str, Any]], CanonicalEnvelope]
    ) -> RecordedEvalRun:
        for row in self.rows:
            if (row["run_key"], row["component"]) == (run.run_key, run.component):
                return RecordedEvalRun(row, False)
        row = _row(run, NOW + timedelta(seconds=len(self.rows)))
        self.rows.append(row)
        self.events.append(completed(row))
        return RecordedEvalRun(row, True)

    async def page(self, after: tuple[datetime, uuid.UUID] | None, limit: int) -> list[dict[str, Any]]:
        rows = sorted(self.rows, key=lambda r: (r["created_at"], r["id"]), reverse=True)
        if after is not None:
            rows = [r for r in rows if (r["created_at"], r["id"]) < after]
        return rows[:limit]


def test_fr_eval_02_the_run_key_must_name_the_commit_and_the_dataset() -> None:
    check_run_key(_run())
    other = _run(run_key=f"{SHA}:golden-v1")
    with pytest.raises(ValidationFailedError):
        check_run_key(other)


def test_fr_eval_02_completed_event_is_platform_level_and_keyed_by_run_and_component() -> None:
    row = _row(_run(passed=False))
    env = completed_event(row, "abc1234")
    assert env.tenantId is None
    assert env.eventType == "intel.eval.completed"
    assert env.idempotencyKey == f"intel.eval.completed:{SHA}:{DATASET}:SCANNER"
    payload = env.payload
    assert {k: payload[k] for k in ("metric", "scope", "value", "threshold", "window", "passed")} == {
        "metric": "eval_scanner",
        "scope": "scanner-tfidf-v1.0.0",
        "value": 0,
        "threshold": 1,
        "window": DATASET,
        "passed": False,
    }


async def test_fr_eval_02_first_record_wins_and_emits_once() -> None:
    store = _Store()
    service = EvalRunService(store, "abc1234")
    first = await service.record(_run(), "user:u1")
    again = await service.record(_run(passed=False), "user:u1")
    assert (first.created, again.created) == (True, False)
    assert again.run["passed"] is True
    assert again.run["id"] == first.run["id"]
    assert len(store.events) == 1


async def test_fr_intel_05_list_pages_newest_first() -> None:
    store = _Store()
    service = EvalRunService(store, "abc1234")
    for component in ("EXTRACTION", "SCANNER", "SCORING"):
        await service.record(_run(component), "user:u1")
    first = await service.list(2, None)
    assert [r["component"] for r in first.items] == ["SCORING", "SCANNER"]
    assert first.next_cursor is not None
    rest = await service.list(2, first.next_cursor)
    assert [r["component"] for r in rest.items] == ["EXTRACTION"]
    assert rest.next_cursor is None
    with pytest.raises(ValidationFailedError):
        await service.list(2, "bm90LWEta2V5")


def _token(roles: list[str]) -> str:
    now = int(time.time())
    claims = {"iss": "aegispulse-registry", "aud": "aegispulse", "sub": "u1", "typ": "user", "tid": str(uuid.uuid4()),
              "tslug": "acme", "roles": roles, "jti": "j", "iat": now, "exp": now + 600}  # fmt: skip
    return "Bearer " + jwt.encode(claims, KEY, algorithm="RS256", headers={"kid": "k1"})


@pytest.fixture
def client() -> tuple[TestClient, _Store]:
    store = _Store()
    app = FastAPI()
    install_http(app)
    verifier = JwtVerifier(issuer="aegispulse-registry", audience="aegispulse", key_resolver=lambda _: KEY.public_key())
    app.include_router(eval_runs_router(verifier, EvalRunService(store, "abc1234")))
    return TestClient(app), store


BODY = {
    "runKey": f"{SHA}:{DATASET}",
    "gitSha": SHA,
    "datasetVersion": DATASET,
    "component": "WEBHOOK_ADVERSARIAL",
    "componentVersion": "system-tests",
    "metrics": {"rejection_rate": 1.0, "cases": 47},
    "passed": True,
}


def test_fr_eval_02_platform_admin_records_201_then_200(client: tuple[TestClient, _Store]) -> None:
    http, store = client
    admin = {"authorization": _token(["PLATFORM_ADMIN"])}
    first = http.post("/internal/v1/recordEvalRun", json=BODY, headers=admin)
    again = http.post("/internal/v1/recordEvalRun", json=BODY, headers=admin)
    assert (first.status_code, again.status_code) == (201, 200)
    assert first.json()["data"]["metrics"] == {"rejection_rate": 1.0, "cases": 47}
    assert again.json()["data"]["id"] == first.json()["data"]["id"]
    assert len(store.events) == 1


def test_fr_eval_02_recording_is_refused_to_other_roles_and_bad_bodies(client: tuple[TestClient, _Store]) -> None:
    http, store = client
    analyst = {"authorization": _token(["ANALYST", "TENANT_ADMIN"])}
    admin = {"authorization": _token(["PLATFORM_ADMIN"])}
    assert http.post("/internal/v1/recordEvalRun", json=BODY).status_code == 401
    assert http.post("/internal/v1/recordEvalRun", json=BODY, headers=analyst).status_code == 403
    wrong_key = {**BODY, "runKey": "something-else"}
    assert http.post("/internal/v1/recordEvalRun", json=wrong_key, headers=admin).status_code == 422
    nested = {**BODY, "metrics": {"deep": {"x": 1}}}
    assert http.post("/internal/v1/recordEvalRun", json=nested, headers=admin).status_code == 422
    assert store.rows == []


def test_fr_intel_05_analysts_list_and_viewers_do_not(client: tuple[TestClient, _Store]) -> None:
    http, _ = client
    admin = {"authorization": _token(["PLATFORM_ADMIN"])}
    http.post("/internal/v1/recordEvalRun", json=BODY, headers=admin)
    listed = http.post("/internal/v1/listEvalRuns", json={"limit": 10}, headers={"authorization": _token(["ANALYST"])})
    assert listed.status_code == 200
    assert [r["component"] for r in listed.json()["data"]] == ["WEBHOOK_ADVERSARIAL"]
    viewer = http.post("/internal/v1/listEvalRuns", json={}, headers={"authorization": _token(["VIEWER"])})
    assert viewer.status_code == 403
    unknown = http.post("/internal/v1/listEvalRuns", json={"tenantId": "x"}, headers=admin)
    assert unknown.status_code == 422
