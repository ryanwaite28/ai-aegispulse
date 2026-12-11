"""FR-INTEL-02 rollups against PostgreSQL 18 with the real migrations, as svc_analytics under RLS: seeded facts →
expected values, an idempotent rerun, and the completion event in the outbox."""

import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from intel_envelopes import envelope, finalized
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.db.rollups import PostgresRollupStore
from aegis_intel.domain.rollups import window
from aegis_intel.service.record_fact import RecordFactService
from aegis_intel.service.run_rollups import RunRollupsService
from aegis_platform.db import transaction

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]
DAY = datetime(2026, 11, 20, tzinfo=UTC)
AT = DAY + timedelta(hours=9)


def _risk(score: int, band: str, entities: list[uuid.UUID]) -> dict[str, object]:
    return {
        "evaluationId": str(uuid.uuid4()),
        "transactionEventId": str(uuid.uuid4()),
        "score": score,
        "band": band,
        "factors": [],
        "modelVersion": "risk-heuristic-v1.0.0",
        "entityIds": [str(e) for e in entities],
    }


def _cls(
    subject: uuid.UUID, source: str, stated: str | None, algorithm: str, entities: list[uuid.UUID], **kw: object
) -> dict[str, object]:
    return finalized(
        subject,
        AT,
        subjectSource=source,
        publisher_stated_severity=stated,
        algorithm_severity=algorithm,
        final_severity=algorithm,
        categories=kw.get("categories", ["REGULATORY"]),
        mentionedEntityIds=[str(e) for e in entities],
        eventType=kw.get("eventType", "external.regulatory.published"),
    )


async def test_fr_intel_02_seeded_facts_give_expected_rollups_and_a_rerun_changes_nothing(pool: Pool) -> None:
    facts = RecordFactService(PostgresFactStore(pool))
    tenant, other = uuid.uuid4(), uuid.uuid4()
    acme, globex = uuid.uuid4(), uuid.uuid4()
    s1, s2, s3 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    seeded = [
        envelope("risk.evaluation.recorded", tenant, _risk(90, "CRITICAL", [acme]), AT),
        envelope("risk.evaluation.recorded", tenant, _risk(40, "MEDIUM", [acme]), AT),
        envelope("risk.evaluation.recorded", tenant, _risk(75, "HIGH", [globex]), AT),
        envelope("risk.evaluation.recorded", tenant, _risk(99, "CRITICAL", [acme]), AT - timedelta(days=1)),
        envelope("case.opened", tenant, None, AT),
        envelope("classification.finalized", tenant, _cls(s1, "connector:sec", "MEDIUM", "HIGH", [acme]), AT),
        envelope("classification.finalized", tenant, _cls(s2, "connector:sec", "LOW", "LOW", [acme]), AT),
        envelope(
            "classification.finalized",
            tenant,
            _cls(s3, "webhook:feed", None, "CRITICAL", [globex], categories=["FINANCIAL", "MNPI"]),
            AT,
        ),
        # Another tenant's facts never reach this tenant's rollups.
        envelope("risk.evaluation.recorded", other, _risk(10, "LOW", [acme]), AT),
    ]
    for e in seeded:
        await facts.record(e)
    # The analyst lowers s1 to LOW: it no longer counts as a high-severity signal.
    override = envelope(
        "classification.overridden",
        tenant,
        {
            "eventId": str(s1),
            "before": {"final_severity": "HIGH"},
            "after": {"final_severity": "LOW"},
            "actorId": str(uuid.uuid4()),
            "justification": "Benign filing, already reviewed.",
        },
        AT + timedelta(hours=1),
    )
    await facts.record(override)

    store = PostgresRollupStore(pool)
    service = RunRollupsService(store, "dev", clock=lambda: DAY + timedelta(days=1, minutes=5))
    first = await service.run("yesterday")
    assert first.failed == 0
    assert first.processed >= 2  # this tenant and the other (and any tenant other tests left on that day)

    w = window("yesterday", DAY + timedelta(days=1))
    entities = {r["entity_id"]: r for r in await store.read(tenant, "rollup_entity_risk_daily", w.day)}
    a = entities[acme]
    assert (a["txn_count"], a["mean_score"], a["max_score"], a["high_plus_count"]) == (2, Decimal("65.00"), 90, 1)
    assert a["high_sev_signals"] == 0  # s1 overridden to LOW, s2 LOW
    g = entities[globex]
    assert (g["txn_count"], g["high_plus_count"], g["high_sev_signals"]) == (1, 1, 1)
    case_payload_entities = {uuid.UUID(x) for x in envelope("case.opened", tenant).payload["entityIds"]}
    for entity in case_payload_entities:
        assert entities[entity]["case_count"] == 1

    sources = {r["source"]: r for r in await store.read(tenant, "rollup_source_reliability_daily", w.day)}
    sec = sources["connector:sec"]
    assert (sec["event_count"], sec["disagreement_count"], sec["disagreement_rate"], sec["override_count"]) == (
        2,
        1,
        Decimal("0.5000"),
        1,
    )
    assert (sec["p50_latency_ms"], sec["p95_latency_ms"]) == (400, 400)
    assert sources["webhook:feed"]["disagreement_rate"] == Decimal("0")

    exposure = {r["category"]: r for r in await store.read(tenant, "rollup_exposure_daily", w.day)}
    assert (exposure["REGULATORY"]["event_count"], exposure["REGULATORY"]["high_plus"]) == (2, 0)
    assert (exposure["MNPI"]["event_count"], exposure["MNPI"]["critical"]) == (1, 1)

    # Rerun: same values, no duplicates, stale keys removed.
    second = await RunRollupsService(store, "dev", clock=lambda: DAY + timedelta(days=1, hours=2)).run("yesterday")
    assert second.failed == 0
    again = {r["entity_id"]: r for r in await store.read(tenant, "rollup_entity_risk_daily", w.day)}
    assert {k: (v["txn_count"], v["mean_score"]) for k, v in again.items()} == {
        k: (v["txn_count"], v["mean_score"]) for k, v in entities.items()
    }
    assert await store.read(other, "rollup_entity_risk_daily", w.day) != []
    assert all(r["tenant_id"] == other for r in await store.read(other, "rollup_entity_risk_daily", w.day))

    async with transaction(pool) as conn:
        cur = await conn.execute(
            "SELECT count(*) FROM analytics.outbox_events"
            " WHERE tenant_id = %s AND routing_key = 'intel.rollup.completed'",
            (tenant,),
        )
        row = await cur.fetchone()
    assert row is not None
    assert row[0] == 2  # one per run
