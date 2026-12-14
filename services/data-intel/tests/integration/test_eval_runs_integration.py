"""FR-EVAL-02 / FR-INTEL-05 evaluation runs against PostgreSQL 18 with the real migrations (V8), as svc_analytics: the
first record of (run key, component) wins and emits one intel.eval.completed, concurrent records create one row, the
history is append-only for the service role, and lists page newest first."""

import asyncio
import uuid

import psycopg
import pytest
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.eval_runs import PostgresEvalRunStore
from aegis_intel.domain.eval_runs import NewEvalRun
from aegis_intel.service.eval_runs import EvalRunService
from aegis_platform.db import transaction

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]


def _run(sha: str, component: str, passed: bool = True) -> NewEvalRun:
    dataset = "golden-v2+b8f349304044"
    return NewEvalRun(f"{sha}:{dataset}", sha, dataset, component, f"{component.lower()}-v1",
                      {"rejection_rate": 1.0, "cases": 47}, passed, None)  # fmt: skip


def _sha() -> str:
    return uuid.uuid4().hex[:12]


async def _events(pool: Pool, run_key: str) -> list[dict[str, object]]:
    async with transaction(pool) as conn:
        cur = await conn.execute(
            "SELECT envelope FROM analytics.outbox_events"
            " WHERE routing_key = 'intel.eval.completed' AND tenant_id IS NULL AND envelope->'payload'->>'runKey' = %s",
            (run_key,),
        )
        return [row[0] for row in await cur.fetchall()]


async def test_fr_eval_02_first_record_wins_and_emits_one_event(pool: Pool) -> None:
    service = EvalRunService(PostgresEvalRunStore(pool), "abc1234")
    run = _run(_sha(), "WEBHOOK_ADVERSARIAL")
    first = await service.record(run, "user:u1")
    failed_rerun = NewEvalRun(run.run_key, run.git_sha, run.dataset_version, run.component, run.component_version,
                              {"rejection_rate": 0.5}, False, None)  # fmt: skip
    again = await service.record(failed_rerun, "user:u1")
    assert (first.created, again.created) == (True, False)
    assert again.run == first.run
    assert first.run["metrics"] == {"rejection_rate": 1.0, "cases": 47}
    events = await _events(pool, run.run_key)
    assert len(events) == 1
    payload = events[0]["payload"]
    assert isinstance(payload, dict)
    assert (payload["metric"], payload["value"], payload["evalRunId"]) == ("eval_webhook_adversarial", 1,
                                                                           first.run["id"])  # fmt: skip


async def test_fr_eval_02_concurrent_records_of_one_run_create_one_row(pool: Pool) -> None:
    service = EvalRunService(PostgresEvalRunStore(pool), "abc1234")
    run = _run(_sha(), "IDEMPOTENCY")
    results = await asyncio.gather(*(service.record(run, "user:u1") for _ in range(5)))
    assert sum(r.created for r in results) == 1
    assert len({r.run["id"] for r in results}) == 1
    assert len(await _events(pool, run.run_key)) == 1


async def _as_service_role(pool: Pool, statement: str, run_id: object) -> None:
    async with transaction(pool) as conn:
        await conn.execute(statement, (run_id,))


async def test_fr_eval_02_history_is_append_only_for_the_service_role(pool: Pool) -> None:
    service = EvalRunService(PostgresEvalRunStore(pool), "abc1234")
    recorded = await service.record(_run(_sha(), "SCORING"), "user:u1")
    for statement in ("UPDATE analytics.eval_runs SET passed = false WHERE id = %s",
                      "DELETE FROM analytics.eval_runs WHERE id = %s"):  # fmt: skip
        attempt = _as_service_role(pool, statement, recorded.run["id"])
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await attempt


async def test_fr_intel_05_list_pages_newest_first(pool: Pool) -> None:
    service = EvalRunService(PostgresEvalRunStore(pool), "abc1234")
    sha = _sha()
    for component in ("EXTRACTION", "SCANNER", "SCORING"):
        await service.record(_run(sha, component), "user:u1")
    seen: list[str] = []
    cursor: str | None = None
    for _ in range(20):
        page = await service.list(2, cursor)
        seen += [r["component"] for r in page.items if r["gitSha"] == sha]
        cursor = page.next_cursor
        if cursor is None:
            break
    assert seen == ["SCORING", "SCANNER", "EXTRACTION"]
