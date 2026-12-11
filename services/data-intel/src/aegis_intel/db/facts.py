"""Fact tables under tenant RLS (§7.5, FR-INTEL-01). Every call runs in its tenant's transaction."""

import uuid
from typing import Any

from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

from aegis_intel.domain.facts import TABLES, Fact, OverrideFact
from aegis_platform.db import tenant_transaction

_CLASSIFICATION_COPY = (
    "subject_event_type, source, publisher_stated_severity, algorithm_severity, algorithm_confidence, "
    "classifier_version, rule_version, ingest_latency_ms, archive_latency_ms, categories, entity_ids"
)


def _table(table: str) -> sql.Identifier:
    if table not in TABLES:
        raise ValueError("unknown fact table")
    return sql.Identifier("analytics", table)


class PostgresFactStore:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool

    async def insert(self, tenant: uuid.UUID, fact: Fact) -> bool:
        """False when the event was already recorded."""
        columns = list(fact.row)
        query = sql.SQL("INSERT INTO {} ({}) VALUES ({}) ON CONFLICT (event_id) DO NOTHING").format(
            _table(fact.table),
            sql.SQL(", ").join(sql.Identifier(c) for c in columns),
            sql.SQL(", ").join(sql.Placeholder() for _ in columns),
        )
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(query, [fact.row[c] for c in columns])
            return cur.rowcount == 1

    async def insert_override(self, tenant: uuid.UUID, o: OverrideFact) -> bool | None:
        """A row for the override, copied from the subject's latest classification fact with the analyst's final
        severity. None when the subject has no classification fact yet (its finalized event has not arrived)."""
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(
                sql.SQL(
                    "INSERT INTO analytics.fact_classifications (event_id, tenant_id, subject_event_id, {copy}, "
                    "final_severity, classification_source, overridden, occurred_at) "
                    "SELECT %s, tenant_id, subject_event_id, {copy}, COALESCE(%s, final_severity), 'ANALYST', TRUE, "
                    "%s FROM analytics.fact_classifications WHERE subject_event_id = %s AND NOT overridden "
                    "ORDER BY occurred_at DESC LIMIT 1 ON CONFLICT (event_id) DO NOTHING"
                ).format(copy=sql.SQL(_CLASSIFICATION_COPY)),
                (o.event_id, o.final_severity, o.occurred_at, o.subject_event_id),
            )
            if cur.rowcount == 1:
                return True
            exists = await conn.execute(
                "SELECT 1 FROM analytics.fact_classifications WHERE event_id = %s", (o.event_id,)
            )
            if await exists.fetchone() is not None:
                return False
            return None

    async def count(self, tenant: uuid.UUID, table: str) -> int:
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(sql.SQL("SELECT count(*) FROM {}").format(_table(table)))
            row: Any = await cur.fetchone()
            return int(row[0])

    async def get(self, tenant: uuid.UUID, table: str, event_id: uuid.UUID) -> dict[str, Any] | None:
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(sql.SQL("SELECT * FROM {} WHERE event_id = %s").format(_table(table)), (event_id,))
            row = await cur.fetchone()
            if row is None or cur.description is None:
                return None
            return {d.name: v for d, v in zip(cur.description, row, strict=True)}
