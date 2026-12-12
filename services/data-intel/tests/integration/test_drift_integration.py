"""FR-INTEL-03 drift checks against PostgreSQL 18 with the real migrations, as svc_analytics under RLS: a shifted
score distribution → a HIGH PSI row, intel.drift.detected and N-07 in the outbox; a rerun records and emits nothing."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from intel_envelopes import envelope, finalized, payload
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.drift import PostgresDriftStore
from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.service.record_fact import RecordFactService
from aegis_intel.service.run_drift_checks import RunDriftChecksService
from aegis_platform.db import transaction

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]
NOW = datetime(2026, 9, 30, 2, 15, tzinfo=UTC)
END = datetime(2026, 9, 30, tzinfo=UTC)


def _risk(score: int, model: str) -> dict[str, object]:
    return {**payload("risk.evaluation.recorded"), "score": score, "band": "LOW", "modelVersion": model}


async def _count(pool: Pool, tenant: uuid.UUID, routing_key: str) -> int:
    async with transaction(pool) as conn:
        cur = await conn.execute(
            "SELECT count(*) FROM analytics.outbox_events WHERE tenant_id = %s AND routing_key = %s",
            (tenant, routing_key),
        )
        row = await cur.fetchone()
    assert row is not None
    return int(row[0])


async def test_fr_intel_03_shifted_scores_breach_once_and_a_rerun_is_silent(pool: Pool) -> None:
    facts = RecordFactService(PostgresFactStore(pool))
    tenant = uuid.uuid4()
    model = "risk-heuristic-v1.0.0"
    # Baseline (the 28 days before the last week): scores spread over every bin.
    for i in range(60):
        await facts.record(envelope("risk.evaluation.recorded", tenant, _risk((i * 7) % 100, model),
                                    END - timedelta(days=10 + i % 20)))  # fmt: skip
    # Last week: everything above 80.
    for i in range(40):
        await facts.record(envelope("risk.evaluation.recorded", tenant, _risk(80 + i % 20, model),
                                    END - timedelta(days=1 + i % 6)))  # fmt: skip
    # Disagreement: 25 events with a publisher-stated severity, 10 of them disagreeing (40% > 35%).
    for i in range(25):
        stated = "LOW" if i < 10 else "HIGH"
        body = finalized(
            uuid.uuid4(),
            END - timedelta(days=2),
            subjectSource="connector:sec",
            publisher_stated_severity=stated,
            algorithm_severity="HIGH",
            final_severity="HIGH",
        )
        await facts.record(envelope("classification.finalized", tenant, body, END - timedelta(days=2)))

    store = PostgresDriftStore(pool)
    first = await RunDriftChecksService(store, "dev", clock=lambda: NOW).run()
    assert first.failed == 0
    async with transaction(pool) as conn:
        await conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant),))
        cur = await conn.execute(
            "SELECT metric, scope, value, severity FROM analytics.drift_metrics ORDER BY metric, scope"
        )
        rows = await cur.fetchall()
    by_metric = {(r[0], r[1]): r for r in rows}
    psi_row = by_metric[("RISK_SCORE_PSI", model)]
    assert float(psi_row[2]) > 0.3
    assert psi_row[3] == "HIGH"
    dis = by_metric[("SEVERITY_DISAGREEMENT_RATE", "connector:sec")]
    assert (float(dis[2]), dis[3]) == (0.4, "MEDIUM")
    assert await _count(pool, tenant, "intel.drift.detected") == 2
    assert await _count(pool, tenant, "notification.requested") == 2

    again = await RunDriftChecksService(store, "dev", clock=lambda: NOW + timedelta(hours=3)).run()
    assert again.failed == 0
    assert await _count(pool, tenant, "intel.drift.detected") == 2
    assert await _count(pool, tenant, "notification.requested") == 2
