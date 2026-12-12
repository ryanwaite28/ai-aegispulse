"""FR-INTEL-02: rollup windows, the completion event, and per-tenant fault isolation (pure / fake store)."""

import asyncio
import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime

import pytest

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.envelopes import producer, uuid7
from aegis_intel.domain.rollups import DayWindow, RollupCounts, rollup_completed, window
from aegis_intel.service.run_rollups import RunRollupsService

NOW = datetime(2026, 12, 11, 0, 7, tzinfo=UTC)


def test_fr_intel_02_today_and_yesterday_are_whole_utc_days() -> None:
    today = window("today", NOW)
    assert (today.day, today.start, today.end) == (
        date(2026, 12, 11),
        datetime(2026, 12, 11, tzinfo=UTC),
        datetime(2026, 12, 12, tzinfo=UTC),
    )
    assert window("yesterday", NOW).day == date(2026, 12, 10)
    bad_scope = "week"
    with pytest.raises(ValueError, match="scope"):
        window(bad_scope, NOW)


def test_uuid7_is_version_7_and_time_ordered() -> None:
    a, b = uuid7(1_000), uuid7(2_000)
    assert (a.version, a.variant) == (7, uuid.RFC_4122)
    assert a < b


def test_fr_intel_02_completion_event_is_a_valid_envelope() -> None:
    tenant = uuid.uuid4()
    env = rollup_completed(tenant, window("today", NOW), RollupCounts(3, 2, 4), NOW, "dev")
    assert env.eventType == "intel.rollup.completed"
    assert env.producer == "aegispulse-data-intel@0000000"
    assert env.tenantId is not None
    assert env.tenantId.root == str(tenant)
    assert env.payload["value"] == 9
    assert env.payload["window"] == "2026-12-11"
    assert producer("abc1234") == "aegispulse-data-intel@abc1234"


class _Store:
    def __init__(self, tenants: list[uuid.UUID], failing: uuid.UUID) -> None:
        self.tenants, self.failing = tenants, failing
        self.events: list[CanonicalEnvelope] = []

    async def tenants_with_facts(self, _w: DayWindow) -> list[uuid.UUID]:
        return self.tenants

    async def rollup_day(
        self,
        tenant: uuid.UUID,
        _w: DayWindow,
        _at: datetime,
        completed: Callable[[RollupCounts], CanonicalEnvelope],
    ) -> RollupCounts:
        if tenant == self.failing:
            raise RuntimeError("boom")
        counts = RollupCounts(1, 1, 1)
        self.events.append(completed(counts))
        return counts


def test_fr_intel_02_one_tenant_failing_does_not_stop_the_others() -> None:
    tenants = [uuid.uuid4() for _ in range(3)]
    store = _Store(tenants, failing=tenants[1])
    run = asyncio.run(RunRollupsService(store, "dev", clock=lambda: NOW).run("today"))
    assert (run.processed, run.failed) == (2, 1)
    assert [e.tenantId.root for e in store.events if e.tenantId] == [str(tenants[0]), str(tenants[2])]
