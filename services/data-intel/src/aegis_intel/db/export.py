"""Fact rows of one UTC day for the export (FR-INTEL-06): tenant by tenant under RLS, in a stable order."""

import uuid
from typing import Any

from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

from aegis_intel.domain.export import FACT_COLUMNS
from aegis_intel.domain.rollups import DayWindow
from aegis_platform.db import tenant_transaction, transaction


class PostgresFactReader:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool

    async def tenants(self, w: DayWindow) -> list[uuid.UUID]:
        async with transaction(self._pool) as conn:
            cur = await conn.execute("SELECT tenant_id FROM analytics.fact_tenants(%s, %s)", (w.start, w.end))
            return sorted(row[0] for row in await cur.fetchall())

    async def rows(self, tenant: uuid.UUID, table: str, w: DayWindow) -> list[dict[str, Any]]:
        names = [name for name, _ in FACT_COLUMNS[table]]
        query = sql.SQL(
            "SELECT {} FROM {} WHERE occurred_at >= %s AND occurred_at < %s ORDER BY occurred_at, event_id"
        ).format(sql.SQL(", ").join(sql.Identifier(n) for n in names), sql.Identifier("analytics", table))
        async with tenant_transaction(self._pool, tenant) as conn:
            cur = await conn.execute(query, (w.start, w.end))
            return [dict(zip(names, r, strict=True)) for r in await cur.fetchall()]
