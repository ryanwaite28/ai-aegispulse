"""Parquet files of fact rows in the analytics bucket (FR-INTEL-06): pyarrow (zstd) + S3 PutObject. The object store
grants this bucket to data-intel only (§5.7.3)."""

import asyncio
import hashlib
import io
import uuid
from decimal import Decimal
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq

from aegis_intel.domain.export import FACT_COLUMNS

_TYPES: dict[str, pa.DataType] = {
    "uuid": pa.string(),
    "text": pa.string(),
    "int": pa.int32(),
    "float": pa.float64(),
    "bool": pa.bool_(),
    "ts": pa.timestamp("ms", tz="UTC"),
    "text[]": pa.list_(pa.string()),
    "uuid[]": pa.list_(pa.string()),
}


def schema(table: str) -> pa.Schema:
    return pa.schema([pa.field(name, _TYPES[kind]) for name, kind in FACT_COLUMNS[table]])


def _plain(value: Any) -> Any:
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def to_parquet(table: str, rows: list[dict[str, Any]]) -> bytes:
    """Rows (as the store reads them) → Parquet bytes with the table's explicit schema."""
    s = schema(table)
    columns = {f.name: [_plain(r[f.name]) for r in rows] for f in s}
    out = io.BytesIO()
    pq.write_table(pa.table(columns, schema=s), out, compression="zstd")
    return out.getvalue()


class S3ParquetSink:
    def __init__(self, s3: Any, bucket: str) -> None:
        self._s3 = s3
        self._bucket = bucket

    async def write(self, table: str, key: str, rows: list[dict[str, Any]]) -> tuple[int, str]:
        """Writes the file; returns its size and SHA-256."""
        body = await asyncio.to_thread(to_parquet, table, rows)
        digest = hashlib.sha256(body).hexdigest()
        await asyncio.to_thread(
            self._s3.put_object,
            Bucket=self._bucket,
            Key=key,
            Body=body,
            ContentType="application/vnd.apache.parquet",
            Metadata={"sha256": digest, "rows": str(len(rows))},
        )
        return len(body), digest
