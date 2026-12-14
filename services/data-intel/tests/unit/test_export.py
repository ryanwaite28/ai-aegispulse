"""FR-INTEL-06: export day, object keys, Parquet files with explicit types, per-table fault isolation."""

import asyncio
import io
import uuid
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import pyarrow.parquet as pq
import pytest

from aegis_intel.domain.export import FACT_COLUMNS, export_day, object_key
from aegis_intel.domain.rollups import DayWindow
from aegis_intel.service.export_parquet import ExportParquetService
from aegis_intel.storage.parquet_export import schema, to_parquet

NOW = datetime(2026, 12, 11, 2, 30, tzinfo=UTC)


def test_fr_intel_06_default_day_is_the_previous_utc_day() -> None:
    assert export_day(None, NOW).day == date(2026, 12, 10)
    assert export_day(date(2026, 11, 1), NOW).day == date(2026, 11, 1)
    assert (
        object_key("fact_case_events", date(2026, 12, 10)) == "analytics/fact_case_events/dt=2026-12-10/part-0.parquet"
    )
    unknown, day = "users", date(2026, 12, 10)
    with pytest.raises(ValueError, match="unknown"):
        object_key(unknown, day)


def test_fr_intel_06_rows_round_trip_with_explicit_types() -> None:
    tenant, entity = uuid.uuid4(), uuid.uuid4()
    row = {
        "event_id": uuid.uuid4(), "tenant_id": tenant, "subject_event_id": uuid.uuid4(),
        "subject_event_type": "external.regulatory.published", "source": "connector:sec",
        "publisher_stated_severity": None, "algorithm_severity": "HIGH", "final_severity": "HIGH",
        "algorithm_confidence": Decimal("0.877"), "classification_source": "RULES", "classifier_version": None,
        "rule_version": "rules-v1.0.0", "overridden": False, "ingest_latency_ms": 250, "archive_latency_ms": None,
        "categories": ["REGULATORY"], "entity_ids": [entity], "occurred_at": NOW, "created_at": NOW,
    }  # fmt: skip
    table = pq.read_table(io.BytesIO(to_parquet("fact_classifications", [row])))
    assert table.schema.equals(schema("fact_classifications"))
    got = table.to_pylist()[0]
    assert got["tenant_id"] == str(tenant)
    assert got["entity_ids"] == [str(entity)]
    assert got["algorithm_confidence"] == pytest.approx(0.877)
    assert got["publisher_stated_severity"] is None


@pytest.mark.parametrize("table", list(FACT_COLUMNS))
def test_fr_intel_06_an_empty_day_is_still_a_readable_typed_file(table: str) -> None:
    read = pq.read_table(io.BytesIO(to_parquet(table, [])))
    assert read.num_rows == 0
    assert read.schema.equals(schema(table))


class _Reader:
    async def tenants(self, _w: DayWindow) -> list[uuid.UUID]:
        return [uuid.uuid4()]

    async def rows(self, _tenant: uuid.UUID, table: str, _w: DayWindow) -> list[dict[str, Any]]:
        if table == "fact_extractions":
            raise RuntimeError("boom")
        return [{"n": 1}]


class _Sink:
    def __init__(self) -> None:
        self.keys: list[str] = []

    async def write(self, _table: str, key: str, rows: list[dict[str, Any]]) -> tuple[int, str]:
        self.keys.append(key)
        return len(rows), "0" * 64


def test_fr_intel_06_one_table_failing_does_not_stop_the_others() -> None:
    sink = _Sink()
    run = asyncio.run(ExportParquetService(_Reader(), sink, clock=lambda: NOW).run(None))
    assert run.failed == 1
    assert len(run.files) == 4
    assert all("dt=2026-12-10" in k for k in sink.keys)
