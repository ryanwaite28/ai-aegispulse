"""``dataIntel.runRollups`` (FR-INTEL-02; spec FR-INTEL-02-06-rollups): every tenant with facts on the day, each in
its own transaction; one tenant's failure is counted and the rest continue (``failedCount``)."""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.rollups import DayWindow, RollupCounts, rollup_completed, window
from aegis_platform.errors import describe_error
from aegis_platform.logging import get_logger

log = get_logger(__name__)


class RollupStore(Protocol):
    async def tenants_with_facts(self, w: DayWindow) -> list[uuid.UUID]: ...

    async def rollup_day(
        self,
        tenant: uuid.UUID,
        w: DayWindow,
        computed_at: datetime,
        completed: Callable[[RollupCounts], CanonicalEnvelope],
    ) -> RollupCounts: ...


@dataclass(frozen=True, slots=True)
class RollupRun:
    processed: int
    failed: int
    started_at: datetime
    finished_at: datetime


class RunRollupsService:
    def __init__(self, store: RollupStore, version: str, clock: Callable[[], datetime] = lambda: datetime.now(UTC)):
        self._store = store
        self._version = version
        self._clock = clock

    def _event(self, tenant: uuid.UUID, w: DayWindow, at: datetime) -> Callable[[RollupCounts], CanonicalEnvelope]:
        def build(counts: RollupCounts) -> CanonicalEnvelope:
            return rollup_completed(tenant, w, counts, at, self._version)

        return build

    async def run(self, scope: str) -> RollupRun:
        started = self._clock()
        w = window(scope, started)
        processed = failed = 0
        for tenant in await self._store.tenants_with_facts(w):
            at = self._clock()
            try:
                counts = await self._store.rollup_day(tenant, w, at, self._event(tenant, w, at))
            except Exception as e:  # noqa: BLE001 — per-tenant fault isolation; counted and logged
                failed += 1
                log.error("intel.rollup.failed", tenantId=str(tenant), day=w.day.isoformat(), err=describe_error(e))
                continue
            processed += 1
            log.info(
                "intel.rollup.completed",
                tenantId=str(tenant),
                day=w.day.isoformat(),
                entityRows=counts.entity_rows,
                sourceRows=counts.source_rows,
                exposureRows=counts.exposure_rows,
            )
        return RollupRun(processed, failed, started, self._clock())
