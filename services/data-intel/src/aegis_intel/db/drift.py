"""Drift inputs from the fact tables and ``drift_metrics`` rows (§7.5, FR-INTEL-03), one tenant per transaction under
RLS. A metric row and the breach events it causes commit together (outbox, §6.6); a metric already recorded for the
same window inserts nothing and emits nothing."""

import uuid
from collections.abc import Callable

from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import ExchangeName
from aegis_intel.domain.drift import BINS, DriftInputs, DriftMetric, DriftWindows, RecordedDrift
from aegis_platform.db import tenant_transaction, transaction
from aegis_platform.outbox import OutboxMessage, OutboxRepository


class PostgresDriftStore:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool
        self._outbox = OutboxRepository("analytics")

    async def tenants(self, w: DriftWindows) -> list[uuid.UUID]:
        async with transaction(self._pool) as conn:
            cur = await conn.execute("SELECT tenant_id FROM analytics.fact_tenants(%s, %s)", (w.earliest, w.end))
            return sorted(row[0] for row in await cur.fetchall())

    async def inputs(self, tenant: uuid.UUID, w: DriftWindows) -> DriftInputs:
        out = DriftInputs()
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(
                "SELECT model_version, occurred_at >= %(cur)s, least(greatest(score, 0) / 10, 9), count(*)"
                " FROM analytics.fact_risk_scores WHERE occurred_at >= %(start)s AND occurred_at < %(end)s"
                " GROUP BY 1, 2, 3",
                {"cur": w.psi_current[0], "start": w.psi_baseline[0], "end": w.end},
            )
            for version, current, bin_, n in await cur.fetchall():
                base, now = out.psi.setdefault(version, ([0] * BINS, [0] * BINS))
                (now if current else base)[bin_] += n
            cur = await conn.execute(
                "SELECT extractor_version, occurred_at >= %(cur)s, avg(confidence)::float8, count(*)"
                " FROM analytics.fact_extractions WHERE occurred_at >= %(start)s AND occurred_at < %(end)s"
                " GROUP BY 1, 2",
                {"cur": w.confidence_current[0], "start": w.confidence_baseline[0], "end": w.end},
            )
            rows = await cur.fetchall()
            for version in {r[0] for r in rows}:
                before: tuple[float, int] = next(((m, n) for v, c, m, n in rows if v == version and not c), (0.0, 0))
                latest: tuple[float, int] = next(((m, n) for v, c, m, n in rows if v == version and c), (0.0, 0))
                out.confidence[version] = (before[0], before[1], latest[0], latest[1])
            cur = await conn.execute(
                "SELECT source, count(*) FILTER (WHERE publisher_stated_severity <> algorithm_severity), count(*)"
                " FROM (SELECT DISTINCT ON (subject_event_id) source, publisher_stated_severity, algorithm_severity"
                "         FROM analytics.fact_classifications"
                "        WHERE NOT overridden AND publisher_stated_severity IS NOT NULL"
                "          AND occurred_at >= %(start)s AND occurred_at < %(end)s"
                "        ORDER BY subject_event_id, occurred_at DESC) latest"
                " GROUP BY source",
                {"start": w.disagreement[0], "end": w.end},
            )
            for source, disagreements, stated in await cur.fetchall():
                out.disagreement[source] = (disagreements, stated)
        return out

    async def record(
        self,
        tenant: uuid.UUID,
        metrics: list[DriftMetric],
        breach: Callable[[DriftMetric], list[CanonicalEnvelope]],
    ) -> RecordedDrift:
        recorded = breaches = 0
        async with tenant_transaction(self._pool, tenant) as conn:
            for m in metrics:
                cur = await conn.execute(
                    "INSERT INTO analytics.drift_metrics"
                    " (tenant_id, metric, scope, window_start, window_end, value, threshold, severity)"
                    " VALUES (%s, %s, %s, %s, %s, round(%s::numeric, 4), %s, %s) ON CONFLICT DO NOTHING",
                    (tenant, m.metric, m.scope, m.window_start, m.window_end, m.value, m.threshold, m.severity),
                )
                if cur.rowcount != 1:
                    continue
                recorded += 1
                if m.breached:
                    breaches += 1
                    for env in breach(m):
                        await self._outbox.enqueue(
                            conn, OutboxMessage(ExchangeName.AEGISPULSE_INTELLIGENCE.value, env.eventType, env)
                        )
        return RecordedDrift(recorded, breaches)
