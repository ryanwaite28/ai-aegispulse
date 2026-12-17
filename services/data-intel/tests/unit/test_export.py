"""FR-INTEL-06: export day, object keys, Parquet files with explicit types, per-table fault isolation."""

import asyncio
import hashlib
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
from aegis_intel.storage.parquet_export import ParquetParts, S3ParquetSink, schema, to_parquet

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


class _File:
    def __init__(self, sink: "_Sink", key: str) -> None:
        self._sink, self._key, self._rows = sink, key, 0

    async def append(self, rows: list[dict[str, Any]]) -> None:
        self._rows += len(rows)

    async def close(self) -> tuple[int, int, str]:
        self._sink.closed.append(self._key)
        return self._rows, self._rows, "0" * 64

    async def abort(self) -> None:
        self._sink.aborted.append(self._key)


class _Sink:
    def __init__(self) -> None:
        self.closed: list[str] = []
        self.aborted: list[str] = []

    async def open(self, _table: str, key: str) -> _File:
        return _File(self, key)


def test_fr_intel_06_one_table_failing_does_not_stop_the_others() -> None:
    sink = _Sink()
    run = asyncio.run(ExportParquetService(_Reader(), sink, clock=lambda: NOW).run(None))
    assert run.failed == 1
    assert len(run.files) == 4
    assert all("dt=2026-12-10" in k for k in sink.closed)
    assert sink.aborted == ["analytics/fact_extractions/dt=2026-12-10/part-0.parquet"]  # never published


def _rows(n: int) -> list[dict[str, Any]]:
    """fact_file_status rows; random ids keep the encoded size near 100 bytes a row (zstd cannot shrink them)."""
    return [
        {"event_id": uuid.uuid4(), "tenant_id": uuid.uuid4(), "file_id": uuid.uuid4(), "from_status": "SCANNING",
         "to_status": "PROCESSED", "occurred_at": NOW, "created_at": NOW}
        for _ in range(n)
    ]  # fmt: skip


def test_fr_intel_06_parts_concatenate_to_one_file_with_every_tenant() -> None:
    """Phase 16 review m-4: row groups per tenant, parts of at least the part size, the last one smaller."""
    parts = ParquetParts("fact_file_status", part_bytes=4096)
    out: list[bytes] = []
    for _tenant in range(5):
        out += parts.append(_rows(200))
    out.append(parts.finish())
    assert len(out) > 2
    assert all(len(p) >= 4096 for p in out[:-1])
    body = b"".join(out)
    read = pq.ParquetFile(io.BytesIO(body))
    assert read.metadata.num_rows == 1000 == parts.rows
    assert read.metadata.num_row_groups == 5
    assert read.schema_arrow.equals(schema("fact_file_status"))
    assert (parts.size, parts.sha256) == (len(body), hashlib.sha256(body).hexdigest())


def test_fr_intel_06_a_streamed_empty_day_is_still_a_typed_file() -> None:
    parts = ParquetParts("fact_case_events")
    assert parts.append([]) == []
    read = pq.read_table(io.BytesIO(parts.finish()))
    assert read.num_rows == 0
    assert read.schema.equals(schema("fact_case_events"))


class _S3:
    """Records the multipart calls (the PutObject path against a real object store runs on the compose stack)."""

    def __init__(self, fail_part: int = 0) -> None:
        self.calls: list[str] = []
        self.parts: dict[int, bytes] = {}
        self.fail_part = fail_part

    def create_multipart_upload(self, **kw: Any) -> dict[str, str]:
        self.calls.append(f"create {kw['Key']}")
        return {"UploadId": "u1"}

    def upload_part(self, **kw: Any) -> dict[str, str]:
        if kw["PartNumber"] == self.fail_part:
            raise OSError("connection reset")
        self.parts[kw["PartNumber"]] = kw["Body"]
        self.calls.append(f"part {kw['PartNumber']}")
        return {"ETag": f"e{kw['PartNumber']}"}

    def complete_multipart_upload(self, **kw: Any) -> None:
        self.calls.append(f"complete {[p['PartNumber'] for p in kw['MultipartUpload']['Parts']]}")

    def abort_multipart_upload(self, **kw: Any) -> None:
        self.calls.append(f"abort {kw['UploadId']}")


def test_fr_intel_06_the_file_is_published_only_by_completing_the_upload() -> None:
    async def run(s3: _S3) -> tuple[int, int, str]:
        file = await S3ParquetSink(s3, "b", part_bytes=4096).open("fact_file_status", "k")
        for _tenant in range(3):
            await file.append(_rows(200))
        return await file.close()

    s3 = _S3()
    rows, size, digest = asyncio.run(run(s3))
    assert s3.calls[0] == "create k"
    assert s3.calls[-1] == f"complete {list(range(1, len(s3.parts) + 1))}"
    body = b"".join(s3.parts[n] for n in sorted(s3.parts))
    assert (rows, size, digest) == (600, len(body), hashlib.sha256(body).hexdigest())
    assert pq.read_table(io.BytesIO(body)).num_rows == 600


def test_fr_intel_06_a_failed_part_aborts_the_upload() -> None:
    s3 = _S3(fail_part=2)
    sink = S3ParquetSink(s3, "b", part_bytes=4096)
    service = ExportParquetService(_BigReader(), sink, clock=lambda: NOW)
    run = asyncio.run(service.run(None))
    assert run.failed == len(FACT_COLUMNS)  # every table hits the failing second part
    assert s3.calls.count("abort u1") == len(FACT_COLUMNS)
    assert not any(c.startswith("complete") for c in s3.calls)


class _BigReader:
    async def tenants(self, _w: DayWindow) -> list[uuid.UUID]:
        return [uuid.uuid4(), uuid.uuid4(), uuid.uuid4()]

    async def rows(self, _tenant: uuid.UUID, table: str, _w: DayWindow) -> list[dict[str, Any]]:
        if table != "fact_file_status":
            raise OSError("connection reset")  # the other tables fail before any part
        return _rows(200)
