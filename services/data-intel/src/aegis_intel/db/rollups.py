"""Daily rollups (§7.5, FR-INTEL-02), SQL-first: one tenant and one UTC day per transaction, under RLS.

A run upserts every key of the day with its ``computed_at``, then deletes the day's keys it did not write, so the
result equals a rebuild and a rerun changes nothing. The ``intel.rollup.completed`` event joins the same transaction
(outbox, §6.6).
"""

import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Any

from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import ExchangeName
from aegis_intel.domain.rollups import ROLLUP_COMPLETED, DayWindow, RollupCounts
from aegis_platform.db import tenant_transaction, transaction
from aegis_platform.outbox import OutboxMessage, OutboxRepository

# The classified events first finalized on the day, each with its latest fact (an analyst override wins).
_EFFECTIVE = """
subjects AS (
  SELECT DISTINCT d.subject_event_id FROM analytics.fact_classifications d
   WHERE NOT d.overridden AND d.occurred_at >= %(start)s AND d.occurred_at < %(end)s
     AND NOT EXISTS (SELECT 1 FROM analytics.fact_classifications e
                      WHERE e.subject_event_id = d.subject_event_id AND NOT e.overridden AND e.occurred_at < %(start)s)
),
effective AS (
  SELECT DISTINCT ON (f.subject_event_id) f.*
    FROM analytics.fact_classifications f JOIN subjects s USING (subject_event_id)
   ORDER BY f.subject_event_id, f.occurred_at DESC
)"""

_ENTITY = """
WITH {effective},
risk AS (
  SELECT e AS entity_id, count(*) AS txn_count, round(avg(r.score), 2) AS mean_score, max(r.score) AS max_score,
         count(*) FILTER (WHERE r.band IN ('HIGH','CRITICAL')) AS high_plus_count
    FROM analytics.fact_risk_scores r, unnest(r.entity_ids) AS e
   WHERE r.occurred_at >= %(start)s AND r.occurred_at < %(end)s
   GROUP BY e
),
opened AS (
  SELECT e AS entity_id, count(*) AS case_count
    FROM analytics.fact_case_events c, unnest(c.entity_ids) AS e
   WHERE c.event_type = 'case.opened' AND c.occurred_at >= %(start)s AND c.occurred_at < %(end)s
   GROUP BY e
),
signals AS (
  SELECT e AS entity_id, count(*) AS high_sev_signals
    FROM effective f, unnest(f.entity_ids) AS e
   WHERE f.final_severity IN ('HIGH','CRITICAL')
     AND (f.subject_event_type LIKE 'external.%%' OR f.subject_event_type LIKE 'doc.%%')
   GROUP BY e
)
INSERT INTO analytics.rollup_entity_risk_daily AS t
  (tenant_id, entity_id, day, txn_count, mean_score, max_score, high_plus_count, case_count, high_sev_signals,
   computed_at)
SELECT %(tenant)s, k.entity_id, %(day)s, COALESCE(risk.txn_count, 0), COALESCE(risk.mean_score, 0),
       COALESCE(risk.max_score, 0), COALESCE(risk.high_plus_count, 0), COALESCE(opened.case_count, 0),
       COALESCE(signals.high_sev_signals, 0), %(at)s
  FROM (SELECT entity_id FROM risk UNION SELECT entity_id FROM opened UNION SELECT entity_id FROM signals) k
  LEFT JOIN risk USING (entity_id) LEFT JOIN opened USING (entity_id) LEFT JOIN signals USING (entity_id)
ON CONFLICT (tenant_id, entity_id, day) DO UPDATE SET
  txn_count = EXCLUDED.txn_count, mean_score = EXCLUDED.mean_score, max_score = EXCLUDED.max_score,
  high_plus_count = EXCLUDED.high_plus_count, case_count = EXCLUDED.case_count,
  high_sev_signals = EXCLUDED.high_sev_signals, computed_at = EXCLUDED.computed_at
"""

_SOURCE = """
WITH {effective},
stated AS (
  SELECT source, count(*) AS event_count,
         count(*) FILTER (WHERE publisher_stated_severity IS NOT NULL) AS stated_count,
         count(*) FILTER (WHERE publisher_stated_severity IS NOT NULL
                            AND publisher_stated_severity <> algorithm_severity) AS disagreement_count,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY COALESCE(ingest_latency_ms, 0) + archive_latency_ms)
           FILTER (WHERE archive_latency_ms IS NOT NULL) AS p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY COALESCE(ingest_latency_ms, 0) + archive_latency_ms)
           FILTER (WHERE archive_latency_ms IS NOT NULL) AS p95
    FROM effective GROUP BY source
),
overrides AS (
  SELECT source, count(*) AS override_count FROM analytics.fact_classifications
   WHERE overridden AND occurred_at >= %(start)s AND occurred_at < %(end)s GROUP BY source
)
INSERT INTO analytics.rollup_source_reliability_daily AS t
  (tenant_id, source, day, event_count, disagreement_count, disagreement_rate, override_count, p50_latency_ms,
   p95_latency_ms, computed_at)
SELECT %(tenant)s, k.source, %(day)s, COALESCE(s.event_count, 0), COALESCE(s.disagreement_count, 0),
       CASE WHEN COALESCE(s.stated_count, 0) = 0 THEN 0
            ELSE round(s.disagreement_count::numeric / s.stated_count, 4) END,
       COALESCE(o.override_count, 0), round(s.p50)::int, round(s.p95)::int, %(at)s
  FROM (SELECT source FROM stated UNION SELECT source FROM overrides) k
  LEFT JOIN stated s USING (source) LEFT JOIN overrides o USING (source)
ON CONFLICT (tenant_id, source, day) DO UPDATE SET
  event_count = EXCLUDED.event_count, disagreement_count = EXCLUDED.disagreement_count,
  disagreement_rate = EXCLUDED.disagreement_rate, override_count = EXCLUDED.override_count,
  p50_latency_ms = EXCLUDED.p50_latency_ms, p95_latency_ms = EXCLUDED.p95_latency_ms,
  computed_at = EXCLUDED.computed_at
"""

_EXPOSURE = """
WITH {effective}
INSERT INTO analytics.rollup_exposure_daily AS t
  (tenant_id, category, day, event_count, high_plus, critical, computed_at)
SELECT %(tenant)s, c, %(day)s, count(*), count(*) FILTER (WHERE f.final_severity IN ('HIGH','CRITICAL')),
       count(*) FILTER (WHERE f.final_severity = 'CRITICAL'), %(at)s
  FROM effective f, unnest(f.categories) AS c
 GROUP BY c
ON CONFLICT (tenant_id, category, day) DO UPDATE SET
  event_count = EXCLUDED.event_count, high_plus = EXCLUDED.high_plus, critical = EXCLUDED.critical,
  computed_at = EXCLUDED.computed_at
"""

_ROLLUPS = ("rollup_entity_risk_daily", "rollup_source_reliability_daily", "rollup_exposure_daily")
_STALE = "DELETE FROM {table} WHERE day = %(day)s AND computed_at < %(at)s"


def _with_effective(template: str) -> sql.Composed:
    return sql.SQL(template).format(effective=sql.SQL(_EFFECTIVE))


class PostgresRollupStore:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool
        self._outbox = OutboxRepository("analytics")

    async def tenants_with_facts(self, w: DayWindow) -> list[uuid.UUID]:
        """Cross-tenant lookup through the definer function (ids only, ADR-0016)."""
        async with transaction(self._pool) as conn:
            cur = await conn.execute("SELECT tenant_id FROM analytics.fact_tenants(%s, %s)", (w.start, w.end))
            return sorted(row[0] for row in await cur.fetchall())

    async def rollup_day(
        self,
        tenant: uuid.UUID,
        w: DayWindow,
        computed_at: datetime,
        completed: Callable[[RollupCounts], CanonicalEnvelope],
    ) -> RollupCounts:
        params: dict[str, Any] = {"tenant": tenant, "day": w.day, "start": w.start, "end": w.end, "at": computed_at}
        async with tenant_transaction(self._pool, tenant) as conn:
            rows = [(await conn.execute(_with_effective(q), params)).rowcount for q in (_ENTITY, _SOURCE, _EXPOSURE)]
            for table in _ROLLUPS:
                await conn.execute(sql.SQL(_STALE).format(table=sql.Identifier("analytics", table)), params)
            counts = RollupCounts(*rows)
            await self._outbox.enqueue(
                conn,
                OutboxMessage(ExchangeName.AEGISPULSE_INTELLIGENCE.value, ROLLUP_COMPLETED, completed(counts)),
            )
            return counts

    async def read(self, tenant: uuid.UUID, table: str, day: object) -> list[dict[str, Any]]:
        """Rows of one rollup table for a day (tests and the read APIs)."""
        if table not in _ROLLUPS:
            raise ValueError("unknown rollup table")
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(
                sql.SQL("SELECT * FROM {} WHERE day = %s ORDER BY 2").format(sql.Identifier("analytics", table)), (day,)
            )
            names = [d.name for d in cur.description or []]
            return [dict(zip(names, r, strict=True)) for r in await cur.fetchall()]
