"""FR-INTEL-01 fact ingestion against PostgreSQL 18 with the real migrations, as svc_analytics under RLS."""

import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from intel_envelopes import envelope, finalized
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.service.record_fact import FactOutcome, RecordFactService
from aegis_platform.db import tenant_transaction
from aegis_platform.errors import PoisonMessageError, TransientError

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]
T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


async def _row(pool: Pool, tenant: uuid.UUID, table: str, event_id: str) -> dict[str, object] | None:
    return await PostgresFactStore(pool).get(tenant, table, uuid.UUID(event_id))


async def test_fr_intel_01_each_event_type_lands_once_in_its_tenant(pool: Pool) -> None:
    service = RecordFactService(PostgresFactStore(pool))
    tenant, other = uuid.uuid4(), uuid.uuid4()
    events = [
        envelope("risk.evaluation.recorded", tenant),
        envelope("classification.finalized", tenant, finalized(uuid.uuid4(), T0)),
        envelope("doc.extraction.completed", tenant),
        envelope("doc.extraction.review_required", tenant),
        envelope("file.status.changed", tenant),
        envelope("case.opened", tenant),
        envelope("case.disposition.recorded", tenant),
    ]
    for e in events:
        assert (await service.record(e))[0] is FactOutcome.RECORDED
    # Redelivery: the same eventIds again record nothing new.
    for e in events:
        assert (await service.record(e))[0] is FactOutcome.DUPLICATE
    store = PostgresFactStore(pool)
    counts = {t: await store.count(tenant, t) for t in ("fact_risk_scores", "fact_extractions", "fact_case_events")}
    assert counts == {"fact_risk_scores": 1, "fact_extractions": 2, "fact_case_events": 2}
    disposition = await _row(pool, tenant, "fact_case_events", events[-1].eventId.root)
    assert disposition is not None
    assert disposition["disposition"] == "TRUE_POSITIVE"
    assert disposition["model_versions"] == ["risk-heuristic-v1.0.0"]
    # RLS: another tenant sees none of it.
    assert await _row(pool, other, "fact_case_events", events[-1].eventId.root) is None


async def test_fr_intel_01_concurrent_redeliveries_store_one_row(pool: Pool) -> None:
    service = RecordFactService(PostgresFactStore(pool))
    tenant = uuid.uuid4()
    e = envelope("file.status.changed", tenant)
    outcomes = await asyncio.gather(*(service.record(e) for _ in range(6)))
    assert sorted(o for o, _ in outcomes).count(FactOutcome.RECORDED) == 1


async def test_fr_intel_01_override_copies_lineage_with_the_analyst_severity(pool: Pool) -> None:
    service = RecordFactService(PostgresFactStore(pool))
    tenant, subject = uuid.uuid4(), uuid.uuid4()
    override = envelope(
        "classification.overridden",
        tenant,
        {
            "eventId": str(subject),
            "before": {"final_severity": "HIGH"},
            "after": {"final_severity": "LOW"},
            "actorId": str(uuid.uuid4()),
            "justification": "Known benign filing.",
        },
        T0 + timedelta(minutes=5),
    )
    # The override overtook its classification: retried until the finalized fact exists.
    with pytest.raises(TransientError):
        await service.record(override)
    await service.record(envelope("classification.finalized", tenant, finalized(subject, T0)))
    assert (await service.record(override))[0] is FactOutcome.RECORDED
    assert (await service.record(override))[0] is FactOutcome.DUPLICATE
    row = await _row(pool, tenant, "fact_classifications", override.eventId.root)
    assert row is not None
    assert (row["overridden"], row["final_severity"], row["classification_source"]) == (True, "LOW", "ANALYST")
    assert (row["algorithm_severity"], row["source"], row["rule_version"]) == (
        "HIGH",
        "connector:sec-rss",
        "rules-v1.0.0",
    )
    assert row["subject_event_id"] == subject


async def test_fr_intel_01_ignored_and_invalid_events(pool: Pool) -> None:
    service = RecordFactService(PostgresFactStore(pool))
    tenant = uuid.uuid4()
    dead_letter = envelope("ops.dead_letter.recorded", tenant, {"queue": "x"})
    assert (await service.record(dead_letter))[0] is FactOutcome.IGNORED
    invalid = envelope("risk.evaluation.recorded", tenant, {"score": "high"})
    with pytest.raises(PoisonMessageError):
        await service.record(invalid)


async def test_fr_intel_01_rls_refuses_a_row_for_another_tenant(pool: Pool) -> None:
    tenant, other = uuid.uuid4(), uuid.uuid4()
    async with tenant_transaction(pool, tenant) as conn:
        with pytest.raises(Exception, match="row-level security"):
            await conn.execute(
                "INSERT INTO analytics.fact_file_status (event_id, tenant_id, file_id, to_status, occurred_at) "
                "VALUES (%s, %s, %s, 'UPLOADED', now())",
                (uuid.uuid4(), other, uuid.uuid4()),
            )
