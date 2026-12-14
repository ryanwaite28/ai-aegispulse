"""Read queries for the intel APIs (FR-INTEL-04, FR-INTEL-05): one tenant's transaction under RLS each, keyset
paging."""

import uuid
from datetime import date, datetime
from typing import Any

from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_platform.db import tenant_transaction

_SUMMARY = """
WITH first_final AS (
  SELECT subject_event_id FROM analytics.fact_classifications
   WHERE NOT overridden GROUP BY subject_event_id
  HAVING min(occurred_at) >= %(start)s AND min(occurred_at) < %(end)s
),
effective AS (
  SELECT DISTINCT ON (f.subject_event_id) f.final_severity
    FROM analytics.fact_classifications f JOIN first_final USING (subject_event_id)
   ORDER BY f.subject_event_id, f.occurred_at DESC
)
SELECT (SELECT count(*) FROM effective),
       (SELECT count(*) FROM effective WHERE final_severity IN ('HIGH','CRITICAL')),
       (SELECT count(*) FROM effective WHERE final_severity = 'CRITICAL'),
       (SELECT count(*) FROM analytics.fact_risk_scores WHERE occurred_at >= %(start)s AND occurred_at < %(end)s),
       (SELECT round(avg(score), 2)::float8 FROM analytics.fact_risk_scores
         WHERE occurred_at >= %(start)s AND occurred_at < %(end)s),
       (SELECT count(*) FROM analytics.fact_case_events
         WHERE event_type = 'case.opened' AND occurred_at >= %(start)s AND occurred_at < %(end)s)
"""

# The latest TRUE_/FALSE_POSITIVE disposition of each case in the last 30 days, counted per key of each dimension.
_PRECISION = """
WITH latest AS (
  SELECT DISTINCT ON (case_id) case_id, case_type, disposition, model_versions, rule_versions, policy_version
    FROM analytics.fact_case_events
   WHERE event_type = 'case.disposition.recorded' AND disposition IN ('TRUE_POSITIVE','FALSE_POSITIVE')
     AND occurred_at >= %(start)s AND occurred_at < %(end)s
   ORDER BY case_id, occurred_at DESC
),
keyed AS (
  SELECT 'modelVersion' AS dimension, k AS key, disposition FROM latest, unnest(model_versions) AS k
  UNION ALL SELECT 'ruleVersion', k, disposition FROM latest, unnest(rule_versions) AS k
  UNION ALL SELECT 'policyVersion', policy_version, disposition FROM latest WHERE policy_version IS NOT NULL
  UNION ALL SELECT 'caseType', case_type, disposition FROM latest
)
SELECT dimension, key, count(*) FILTER (WHERE disposition = 'TRUE_POSITIVE'),
       count(*) FILTER (WHERE disposition = 'FALSE_POSITIVE')
  FROM keyed GROUP BY dimension, key ORDER BY dimension, key
"""


# Keyset pages as whole literal queries (no SQL text is assembled at run time; semgrep bandit.B608, pipeline 198).
_DRIFT_FIRST = """
SELECT id, tenant_id, metric, scope, window_start, window_end, value::float8, threshold::float8, severity, created_at
  FROM analytics.drift_metrics WHERE window_end >= %(start)s AND window_end < %(end)s
 ORDER BY window_end DESC, id DESC LIMIT %(limit)s
"""
_DRIFT_NEXT = """
SELECT id, tenant_id, metric, scope, window_start, window_end, value::float8, threshold::float8, severity, created_at
  FROM analytics.drift_metrics WHERE window_end >= %(start)s AND window_end < %(end)s
   AND (window_end, id) < (%(k1)s, %(k2)s)
 ORDER BY window_end DESC, id DESC LIMIT %(limit)s
"""
_SOURCE_FIRST = """
SELECT source, day, event_count, disagreement_count, disagreement_rate::float8, override_count, p50_latency_ms,
       p95_latency_ms
  FROM analytics.rollup_source_reliability_daily WHERE day >= %(start)s AND day <= %(end)s
 ORDER BY day DESC, source LIMIT %(limit)s
"""
_SOURCE_NEXT = """
SELECT source, day, event_count, disagreement_count, disagreement_rate::float8, override_count, p50_latency_ms,
       p95_latency_ms
  FROM analytics.rollup_source_reliability_daily WHERE day >= %(start)s AND day <= %(end)s
   AND (day < %(k1)s OR (day = %(k1)s AND source > %(k2)s))
 ORDER BY day DESC, source LIMIT %(limit)s
"""


class PostgresIntelReader:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool

    async def summary(self, tenant: uuid.UUID, start: datetime, end: datetime) -> tuple[Any, ...]:
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(_SUMMARY, {"start": start, "end": end})
            row = await cur.fetchone()
            assert row is not None
            return tuple(row)

    async def drift(
        self, tenant: uuid.UUID, start: datetime, end: datetime, after: tuple[datetime, uuid.UUID] | None, limit: int
    ) -> list[dict[str, Any]]:
        """Newest first by (window_end, id); ``after`` = the last row of the previous page."""
        params: dict[str, Any] = {"start": start, "end": end, "limit": limit}
        async with tenant_transaction(self._pool, tenant) as conn:
            if after is None:
                cur = await conn.execute(_DRIFT_FIRST, params)
            else:
                cur = await conn.execute(_DRIFT_NEXT, {**params, "k1": after[0], "k2": after[1]})
            names = [d.name for d in cur.description or []]
            return [dict(zip(names, r, strict=True)) for r in await cur.fetchall()]

    async def sources(
        self, tenant: uuid.UUID, start: date, end: date, after: tuple[date, str] | None, limit: int
    ) -> list[dict[str, Any]]:
        """Source reliability rows, newest day first then source; ``after`` = the previous page's last (day, source)."""
        params: dict[str, Any] = {"start": start, "end": end, "limit": limit}
        async with tenant_transaction(self._pool, tenant) as conn:
            if after is None:
                cur = await conn.execute(_SOURCE_FIRST, params)
            else:
                cur = await conn.execute(_SOURCE_NEXT, {**params, "k1": after[0], "k2": after[1]})
            names = [d.name for d in cur.description or []]
            return [dict(zip(names, r, strict=True)) for r in await cur.fetchall()]

    async def precision(self, tenant: uuid.UUID, start: datetime, end: datetime) -> list[tuple[str, str, int, int]]:
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(_PRECISION, {"start": start, "end": end})
            return [(d, k, int(tp), int(fp)) for d, k, tp, fp in await cur.fetchall()]
