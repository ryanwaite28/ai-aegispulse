"""``dataIntel.recordEvalRun`` and ``dataIntel.listEvalRuns`` (FR-EVAL-02, FR-INTEL-05; spec FR-EVAL-01-04 §2.6).
The adapter checks the caller (PLATFORM_ADMIN to record, ANALYST+ to list); runs are platform-level."""

import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Any, Protocol

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.eval_runs import (
    NewEvalRun,
    RecordedEvalRun,
    check_run_key,
    completed_event,
    cursor_key,
    parse_cursor_key,
    to_api,
)
from aegis_intel.domain.intel_read import decode_cursor, encode_cursor
from aegis_intel.service.intel_queries import Page
from aegis_platform.logging import get_logger

log = get_logger(__name__)


class EvalRunStore(Protocol):
    async def record(
        self, run: NewEvalRun, completed: Callable[[dict[str, Any]], CanonicalEnvelope]
    ) -> RecordedEvalRun: ...

    async def page(self, after: tuple[datetime, uuid.UUID] | None, limit: int) -> list[dict[str, Any]]: ...


class EvalRunService:
    def __init__(self, store: EvalRunStore, version: str) -> None:
        self._store = store
        self._version = version

    def _completed(self, row: dict[str, Any]) -> CanonicalEnvelope:
        return completed_event(row, self._version)

    async def record(self, run: NewEvalRun, actor: str) -> RecordedEvalRun:
        check_run_key(run)
        result = await self._store.record(run, self._completed)
        log.info("intel.eval.recorded", runKey=run.run_key, component=run.component, passed=run.passed,
                 created=result.created, actor=actor)  # fmt: skip
        return RecordedEvalRun(to_api(result.run), result.created)

    async def list(self, limit: int, cursor: str | None) -> Page:
        key = decode_cursor(cursor, 2)
        after = None if key is None else parse_cursor_key(key)
        rows = await self._store.page(after, limit + 1)
        page = rows[:limit]
        last = page[-1] if len(rows) > limit else None
        return Page([to_api(r) for r in page], None if last is None else encode_cursor(cursor_key(last)))
