"""``dataIntel.exportParquet`` (FR-INTEL-06; spec FR-INTEL-02-06-rollups §export): one Parquet file per fact table and
UTC day with every tenant's rows (tenant column retained). A table that fails is counted and the others continue."""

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


class ParquetSink(Protocol):
    async def write(self, table: str, key: str, rows: list[dict[str, Any]]) -> tuple[int, str]: ...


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
            try:
                rows: list[dict[str, Any]] = []
                for tenant in tenants:
                    rows.extend(await self._reader.rows(tenant, table, w))
                size, digest = await self._sink.write(table, key, rows)
            except Exception as e:  # noqa: BLE001 — per-table fault isolation; counted and logged
                failed += 1
                log.error("intel.export.failed", table=table, day=w.day.isoformat(), err=describe_error(e))
                continue
            files.append(ExportedFile(table, key, len(rows), size, digest))
            log.info("intel.export.written", table=table, day=w.day.isoformat(), rows=len(rows), bytes=size,
                     sha256=digest, key=key)  # fmt: skip
        return ExportRun(w.day, files, failed, started, self._clock())
