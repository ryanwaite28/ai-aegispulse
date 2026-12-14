"""``analytics.eval_runs`` (§7.5, V8; FR-EVAL-02, FR-INTEL-05). Platform-level rows (no tenant, no RLS). A new run and
its ``intel.eval.completed`` event commit together (outbox, §6.6); a run already recorded for (run key, component)
inserts nothing, emits nothing and is returned as stored."""

import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Any

from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import ExchangeName
from aegis_intel.domain.eval_runs import NewEvalRun, RecordedEvalRun
from aegis_platform.db import transaction
from aegis_platform.outbox import OutboxMessage, OutboxRepository

_INSERT = """
INSERT INTO analytics.eval_runs
       (run_key, git_sha, dataset_version, component, component_version, metrics, passed, report_key)
VALUES (%(run_key)s, %(git_sha)s, %(dataset_version)s, %(component)s, %(component_version)s, %(metrics)s,
        %(passed)s, %(report_key)s)
ON CONFLICT (run_key, component) DO NOTHING
RETURNING id, run_key, git_sha, dataset_version, component, component_version, metrics, passed, report_key, created_at
"""
_EXISTING = """
SELECT id, run_key, git_sha, dataset_version, component, component_version, metrics, passed, report_key, created_at
  FROM analytics.eval_runs WHERE run_key = %(run_key)s AND component = %(component)s
"""
# Keyset pages as whole literal queries (semgrep bandit.B608).
_FIRST = """
SELECT id, run_key, git_sha, dataset_version, component, component_version, metrics, passed, report_key, created_at
  FROM analytics.eval_runs ORDER BY created_at DESC, id DESC LIMIT %(limit)s
"""
_NEXT = """
SELECT id, run_key, git_sha, dataset_version, component, component_version, metrics, passed, report_key, created_at
  FROM analytics.eval_runs WHERE (created_at, id) < (%(k1)s, %(k2)s)
 ORDER BY created_at DESC, id DESC LIMIT %(limit)s
"""


class PostgresEvalRunStore:
    def __init__(self, pool: AsyncConnectionPool[AsyncConnection]) -> None:
        self._pool = pool
        self._outbox = OutboxRepository("analytics")

    async def record(
        self, run: NewEvalRun, completed: Callable[[dict[str, Any]], CanonicalEnvelope]
    ) -> RecordedEvalRun:
        params = {
            "run_key": run.run_key,
            "git_sha": run.git_sha,
            "dataset_version": run.dataset_version,
            "component": run.component,
            "component_version": run.component_version,
            "metrics": Jsonb(run.metrics),
            "passed": run.passed,
            "report_key": run.report_key,
        }
        async with transaction(self._pool) as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(_INSERT, params)
            row = await cur.fetchone()
            if row is not None:
                env = completed(row)
                await self._outbox.enqueue(
                    conn, OutboxMessage(ExchangeName.AEGISPULSE_INTELLIGENCE.value, env.eventType, env)
                )
                return RecordedEvalRun(row, True)
            await cur.execute(_EXISTING, params)
            existing = await cur.fetchone()
        if existing is None:  # pragma: no cover - the conflicting row cannot vanish (no DELETE grant, V8)
            raise RuntimeError("eval run conflict without a stored row")
        return RecordedEvalRun(existing, False)

    async def page(self, after: tuple[datetime, uuid.UUID] | None, limit: int) -> list[dict[str, Any]]:
        async with transaction(self._pool) as conn:
            cur = conn.cursor(row_factory=dict_row)
            if after is None:
                await cur.execute(_FIRST, {"limit": limit})
            else:
                await cur.execute(_NEXT, {"k1": after[0], "k2": after[1], "limit": limit})
            return list(await cur.fetchall())
