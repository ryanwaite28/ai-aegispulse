"""FR-INTEL-04/05 reads against PostgreSQL 18 with the real migrations, as svc_analytics under RLS: seeded TP/FP
dispositions → precision per version (latest disposition per case), summary counts, and keyset paging."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from intel_envelopes import envelope, finalized, payload
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.drift import PostgresDriftStore
from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.db.intel_read import PostgresIntelReader
from aegis_intel.domain.drift import DriftMetric
from aegis_intel.service.intel_queries import IntelQueryService, ReadQuery
from aegis_intel.service.record_fact import RecordFactService

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]
NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)


def _disposition(case: uuid.UUID, verdict: str, model: str, case_type: str = "TRANSACTION_RISK") -> dict[str, object]:
    return {**payload("case.disposition.recorded"), "caseId": str(case), "disposition": verdict, "type": case_type,
            "modelVersions": [model], "ruleVersions": ["rules-v1.0.0"]}  # fmt: skip


def _q(tenant: uuid.UUID, limit: int = 25, cursor: str | None = None) -> ReadQuery:
    return ReadQuery(tenant, None, None, limit, cursor)


async def test_fr_intel_04_precision_per_version_from_the_latest_disposition(pool: Pool) -> None:
    facts = RecordFactService(PostgresFactStore(pool))
    tenant, other = uuid.uuid4(), uuid.uuid4()
    v1, v2 = "risk-heuristic-v1.0.0", "risk-iforest-v1.0.0"
    at = NOW - timedelta(days=2)
    cases = [uuid.uuid4() for _ in range(6)]
    seeded = [
        (cases[0], "TRUE_POSITIVE", v1), (cases[1], "TRUE_POSITIVE", v1), (cases[2], "FALSE_POSITIVE", v1),
        (cases[3], "FALSE_POSITIVE", v2), (cases[4], "NEEDS_REVIEW", v2),
    ]  # fmt: skip
    for case, verdict, model in seeded:
        await facts.record(envelope("case.disposition.recorded", tenant, _disposition(case, verdict, model), at))
    # A case re-dispositioned later counts once, with its latest verdict (FP → TP).
    await facts.record(envelope("case.disposition.recorded", tenant, _disposition(cases[5], "FALSE_POSITIVE", v2), at))
    later = at + timedelta(hours=1)
    await facts.record(
        envelope("case.disposition.recorded", tenant, _disposition(cases[5], "TRUE_POSITIVE", v2), later)
    )
    # Older than 30 days, and another tenant: not counted.
    old = NOW - timedelta(days=31)
    await facts.record(
        envelope("case.disposition.recorded", tenant, _disposition(uuid.uuid4(), "TRUE_POSITIVE", v2), old)
    )
    await facts.record(
        envelope("case.disposition.recorded", other, _disposition(uuid.uuid4(), "FALSE_POSITIVE", v1), at)
    )

    rows = await IntelQueryService(PostgresIntelReader(pool), clock=lambda: NOW).precision(_q(tenant))
    by = {(r["dimension"], r["key"]): r for r in rows}
    assert (by[("modelVersion", v1)]["truePositives"], by[("modelVersion", v1)]["falsePositives"]) == (2, 1)
    assert by[("modelVersion", v1)]["precision"] == 0.6667
    assert (by[("modelVersion", v2)]["truePositives"], by[("modelVersion", v2)]["falsePositives"]) == (1, 1)
    assert by[("caseType", "TRANSACTION_RISK")]["precision"] == 0.6
    assert by[("ruleVersion", "rules-v1.0.0")]["truePositives"] == 3
    assert by[("policyVersion", "policy-v1.0.0")]["falsePositives"] == 2


async def test_fr_intel_05_summary_and_drift_paging(pool: Pool) -> None:
    facts = RecordFactService(PostgresFactStore(pool))
    tenant = uuid.uuid4()
    at = NOW - timedelta(days=1)
    for sev in ("HIGH", "CRITICAL", "LOW"):
        body = finalized(uuid.uuid4(), at, algorithm_severity=sev, final_severity=sev)
        await facts.record(envelope("classification.finalized", tenant, body, at))
    await facts.record(envelope("risk.evaluation.recorded", tenant, None, at))
    await facts.record(envelope("case.opened", tenant, None, at))
    service = IntelQueryService(PostgresIntelReader(pool), clock=lambda: NOW)
    summary = await service.summary(_q(tenant))
    assert (summary["eventCount"], summary["highPlusCount"], summary["criticalCount"]) == (3, 2, 1)
    assert (summary["txnCount"], summary["meanRiskScore"], summary["caseCount"]) == (1, 82.0, 1)

    end = datetime(2026, 12, 10, tzinfo=UTC)
    week = timedelta(days=7)
    metrics = [
        DriftMetric("SEVERITY_DISAGREEMENT_RATE", f"src-{i}", end - week, end - timedelta(days=i), 0.1, 0.35, "NONE")
        for i in range(5)
    ]
    await PostgresDriftStore(pool).record(tenant, metrics, lambda _m: [])
    first = await service.drift(_q(tenant, limit=2))
    assert [x["scope"] for x in first.items] == ["src-0", "src-1"]
    assert first.next_cursor is not None
    second = await service.drift(_q(tenant, limit=2, cursor=first.next_cursor))
    third = await service.drift(_q(tenant, limit=2, cursor=second.next_cursor))
    assert [x["scope"] for x in second.items + third.items] == ["src-2", "src-3", "src-4"]
    assert third.next_cursor is None
