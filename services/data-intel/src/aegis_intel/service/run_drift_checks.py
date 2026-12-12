"""``dataIntel.runDriftChecks`` (FR-INTEL-03; spec FR-INTEL-03-drift): every tenant with facts in the 35 days before
today, each in its own transaction; one tenant's failure is counted and the rest continue."""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.drift import (
    DriftInputs,
    DriftMetric,
    DriftWindows,
    RecordedDrift,
    breach_events,
    confidence_metric,
    disagreement_metric,
    psi_metric,
    windows,
)
from aegis_platform.errors import describe_error
from aegis_platform.logging import get_logger

log = get_logger(__name__)


class DriftStore(Protocol):
    async def tenants(self, w: DriftWindows) -> list[uuid.UUID]: ...

    async def inputs(self, tenant: uuid.UUID, w: DriftWindows) -> DriftInputs: ...

    async def record(
        self, tenant: uuid.UUID, metrics: list[DriftMetric], breach: Callable[[DriftMetric], list[CanonicalEnvelope]]
    ) -> RecordedDrift: ...


@dataclass(frozen=True, slots=True)
class DriftRun:
    recorded: int
    breaches: int
    failed: int
    started_at: datetime
    finished_at: datetime


def metrics_of(inputs: DriftInputs, w: DriftWindows) -> list[DriftMetric]:
    found: list[DriftMetric | None] = [psi_metric(v, w, b, c) for v, (b, c) in sorted(inputs.psi.items())]
    found += [confidence_metric(v, w, *x) for v, x in sorted(inputs.confidence.items())]
    found += [disagreement_metric(s, w, d, n) for s, (d, n) in sorted(inputs.disagreement.items())]
    return [m for m in found if m is not None]


class RunDriftChecksService:
    def __init__(self, store: DriftStore, version: str, clock: Callable[[], datetime] = lambda: datetime.now(UTC)):
        self._store = store
        self._version = version
        self._clock = clock

    def _breach(self, tenant: uuid.UUID, at: datetime) -> Callable[[DriftMetric], list[CanonicalEnvelope]]:
        def build(m: DriftMetric) -> list[CanonicalEnvelope]:
            return breach_events(tenant, m, at, self._version)

        return build

    async def run(self) -> DriftRun:
        started = self._clock()
        w = windows(started)
        recorded = breaches = failed = 0
        for tenant in await self._store.tenants(w):
            try:
                metrics = metrics_of(await self._store.inputs(tenant, w), w)
                result = await self._store.record(tenant, metrics, self._breach(tenant, self._clock()))
            except Exception as e:  # noqa: BLE001 — per-tenant fault isolation; counted and logged
                failed += 1
                log.error("intel.drift.failed", tenantId=str(tenant), err=describe_error(e))
                continue
            recorded += result.recorded
            breaches += result.breaches
            for m in metrics:
                if m.breached:
                    log.warning("intel.drift.detected", tenantId=str(tenant), metric=m.metric, scope=m.scope,
                                value=round(m.value, 4), threshold=m.threshold, severity=m.severity)  # fmt: skip
        return DriftRun(recorded, breaches, failed, started, self._clock())
