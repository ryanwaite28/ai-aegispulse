"""``dataIntel.exportParquet`` (FR-INTEL-06; spec FR-INTEL-02-06-rollups §export): one Parquet file per fact table and
UTC day with every tenant's rows (tenant column retained), streamed tenant by tenant. A table that fails is counted,
its upload aborted, and the others continue."""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Protocol

from aegis_intel.domain.export import FACT_COLUMNS, ExportedFile, export_day, object_key
from aegis_intel.domain.rollups import DayWindow
from aegis_platform.errors import describe_error
from aegis_platform.logging import get_logger

log = get_logger(__name__)


class FactReader(Protocol):
    async def tenants(self, w: DayWindow) -> list[uuid.UUID]: ...

    async def rows(self, tenant: uuid.UUID, table: str, w: DayWindow) -> list[dict[str, Any]]: ...


class ParquetFile(Protocol):
    """One file being written: rows appended tenant by tenant, published only by ``close``."""

    async def append(self, rows: list[dict[str, Any]]) -> None: ...

    async def close(self) -> tuple[int, int, str]: ...  # rows, bytes, SHA-256

    async def abort(self) -> None: ...


class ParquetSink(Protocol):
    async def open(self, table: str, key: str) -> ParquetFile: ...


@dataclass(frozen=True, slots=True)
class ExportRun:
    day: date
    files: list[ExportedFile]
    failed: int
    started_at: datetime
    finished_at: datetime


class ExportParquetService:
    def __init__(
        self, reader: FactReader, sink: ParquetSink, clock: Callable[[], datetime] = lambda: datetime.now(UTC)
    ) -> None:
        self._reader = reader
        self._sink = sink
        self._clock = clock

    async def run(self, requested: date | None) -> ExportRun:
        started = self._clock()
        w = export_day(requested, started)
        tenants = await self._reader.tenants(w)
        files: list[ExportedFile] = []
        failed = 0
        for table in FACT_COLUMNS:
            key = object_key(table, w.day)
            file: ParquetFile | None = None
            try:
                file = await self._sink.open(table, key)
                for tenant in tenants:  # one tenant's rows in memory at a time (Phase 16 review m-4)
                    await file.append(await self._reader.rows(tenant, table, w))
                rows, size, digest = await file.close()
            except Exception as e:  # noqa: BLE001 — per-table fault isolation; counted and logged
                failed += 1
                log.error("intel.export.failed", table=table, day=w.day.isoformat(), err=describe_error(e))
                if file is not None:
                    await file.abort()
                continue
            files.append(ExportedFile(table, key, rows, size, digest))
            log.info("intel.export.written", table=table, day=w.day.isoformat(), rows=rows, bytes=size,
                     sha256=digest, key=key)  # fmt: skip
        return ExportRun(w.day, files, failed, started, self._clock())
