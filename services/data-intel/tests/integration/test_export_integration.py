"""FR-INTEL-06 export against PostgreSQL 18 with the real migrations (V6 fact_tenants over all five tables): every
tenant's rows of the day, tenant column retained, nothing from other days, written as readable Parquet."""

import io
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pyarrow.parquet as pq
import pytest
from intel_envelopes import envelope, finalized
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_intel.db.export import PostgresFactReader
from aegis_intel.db.facts import PostgresFactStore
from aegis_intel.service.export_parquet import ExportParquetService
from aegis_intel.service.record_fact import RecordFactService
from aegis_intel.storage.parquet_export import ParquetParts

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
Pool = AsyncConnectionPool[AsyncConnection]
DAY = datetime(2026, 10, 5, tzinfo=UTC)


class _MemoryFile:
    def __init__(self, files: dict[str, bytes], table: str, key: str) -> None:
        self._files, self._key, self._parts = files, key, ParquetParts(table, part_bytes=1024)
        self._out: list[bytes] = []

    async def append(self, rows: list[dict[str, Any]]) -> None:
        self._out += self._parts.append(rows)

    async def close(self) -> tuple[int, int, str]:
        self._out.append(self._parts.finish())
        self._files[self._key] = b"".join(self._out)
        return self._parts.rows, self._parts.size, self._parts.sha256

    async def abort(self) -> None:
        return None


class _FileSink:
    """The real streamed Parquet writer; the parts stay in memory (the multipart upload runs on the compose stack)."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}

    async def open(self, table: str, key: str) -> _MemoryFile:
        return _MemoryFile(self.files, table, key)


async def test_fr_intel_06_every_tenant_of_the_day_in_one_file_per_table(pool: Pool) -> None:
    facts = RecordFactService(PostgresFactStore(pool))
    a, b = uuid.uuid4(), uuid.uuid4()
    at = DAY + timedelta(hours=3)
    for e in [
        envelope("file.status.changed", a, None, at),
        envelope("file.status.changed", b, None, at),
        envelope("doc.extraction.completed", b, None, at),
        envelope("classification.finalized", a, finalized(uuid.uuid4(), at), at),
        envelope("file.status.changed", a, None, at + timedelta(days=1)),  # next day: not exported
    ]:
        await facts.record(e)
    sink = _FileSink()
    run = await ExportParquetService(PostgresFactReader(pool), sink, clock=lambda: DAY + timedelta(days=1)).run(None)
    assert run.failed == 0
    status = pq.read_table(io.BytesIO(sink.files["analytics/fact_file_status/dt=2026-10-05/part-0.parquet"]))
    assert sorted(status.column("tenant_id").to_pylist()) == sorted([str(a), str(b)])
    extraction = pq.read_table(io.BytesIO(sink.files["analytics/fact_extractions/dt=2026-10-05/part-0.parquet"]))
    assert extraction.column("tenant_id").to_pylist() == [str(b)]  # V6: extraction-only tenants are found
    cls = pq.read_table(io.BytesIO(sink.files["analytics/fact_classifications/dt=2026-10-05/part-0.parquet"]))
    assert cls.num_rows == 1
    assert {f.table for f in run.files} == {
        "fact_risk_scores",
        "fact_classifications",
        "fact_extractions",
        "fact_case_events",
        "fact_file_status",
    }
