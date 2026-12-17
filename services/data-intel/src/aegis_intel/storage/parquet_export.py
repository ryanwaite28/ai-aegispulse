"""Parquet files of fact rows in the analytics bucket (FR-INTEL-06): pyarrow (zstd) + S3 multipart upload. The object
store grants this bucket to data-intel only (§5.7.3).

Phase 18 (Phase 16 security review m-4): a file is streamed. Each tenant's rows become one row group; the encoded
bytes are uploaded in 16 MiB parts as they accumulate, so memory holds one tenant's rows of one table and at most one
part, never the whole day. The object appears only when the upload completes; a failure aborts it and the previous
file of that day (a rerun) stays as it was."""

import asyncio
import hashlib
import io
import uuid
from decimal import Decimal
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq

from aegis_intel.domain.export import BOOL, FACT_COLUMNS, FLOAT, INT, TEXT, TEXTS, TS, UUID, UUIDS
from aegis_platform.logging import get_logger

log = get_logger(__name__)

# S3 needs >= 5 MiB for every part but the last; 16 MiB is the project's upload part size (CLAUDE.md, Cloudflare).
PART_BYTES = 16 * 1024 * 1024

_TYPES: dict[str, pa.DataType] = {
    UUID: pa.string(),
    TEXT: pa.string(),
    INT: pa.int32(),
    FLOAT: pa.float64(),
    BOOL: pa.bool_(),
    TS: pa.timestamp("ms", tz="UTC"),
    TEXTS: pa.list_(pa.string()),
    UUIDS: pa.list_(pa.string()),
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


def _arrow(s: pa.Schema, rows: list[dict[str, Any]]) -> pa.Table:
    return pa.table({f.name: [_plain(r[f.name]) for r in rows] for f in s}, schema=s)


def to_parquet(table: str, rows: list[dict[str, Any]]) -> bytes:
    """Rows (as the store reads them) → Parquet bytes with the table's explicit schema (one row group)."""
    s = schema(table)
    out = io.BytesIO()
    pq.write_table(_arrow(s, rows), out, compression="zstd")
    return out.getvalue()


class _Spool:
    """The file object pyarrow writes into: keeps the bytes written since the last drain."""

    def __init__(self) -> None:
        self._buf = bytearray()
        self._pos = 0
        self.closed = False

    def write(self, data: bytes) -> int:
        self._buf += data
        self._pos += len(data)
        return len(data)

    def tell(self) -> int:
        return self._pos

    def flush(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True

    def pending(self) -> int:
        return len(self._buf)

    def drain(self) -> bytes:
        out = bytes(self._buf)
        self._buf.clear()
        return out


class ParquetParts:
    """Encodes row groups and hands out the file in parts of at least ``part_bytes`` (the last may be smaller). The
    parts concatenated are one Parquet file; its size and SHA-256 are known when it is finished."""

    def __init__(self, table: str, part_bytes: int = PART_BYTES) -> None:
        self._schema = schema(table)
        self._spool = _Spool()
        self._writer = pq.ParquetWriter(self._spool, self._schema, compression="zstd")
        self._part_bytes = part_bytes
        self._sha = hashlib.sha256()
        self.size = 0
        self.rows = 0

    def _take(self) -> bytes:
        part = self._spool.drain()
        self._sha.update(part)
        self.size += len(part)
        return part

    def append(self, rows: list[dict[str, Any]]) -> list[bytes]:
        """Writes the rows as one row group; returns a part when enough bytes are waiting."""
        if rows:
            self._writer.write_table(_arrow(self._schema, rows))
            self.rows += len(rows)
        return [self._take()] if self._spool.pending() >= self._part_bytes else []

    def finish(self) -> bytes:
        """Writes the footer; returns the last part (never empty: the footer is at least the magic bytes)."""
        self._writer.close()
        return self._take()

    @property
    def sha256(self) -> str:
        return self._sha.hexdigest()


class S3ParquetFile:
    """One multipart upload of one Parquet file. ``append`` per tenant, then ``close``; ``abort`` on any failure."""

    def __init__(self, s3: Any, bucket: str, key: str, table: str, part_bytes: int) -> None:
        self._s3 = s3
        self._bucket = bucket
        self._key = key
        self._parts = ParquetParts(table, part_bytes)
        self._etags: list[dict[str, Any]] = []
        self._upload_id = ""

    async def start(self) -> None:
        created = await asyncio.to_thread(
            self._s3.create_multipart_upload,
            Bucket=self._bucket,
            Key=self._key,
            ContentType="application/vnd.apache.parquet",
        )
        self._upload_id = str(created["UploadId"])

    async def _upload(self, body: bytes) -> None:
        number = len(self._etags) + 1
        sent = await asyncio.to_thread(
            self._s3.upload_part,
            Bucket=self._bucket,
            Key=self._key,
            UploadId=self._upload_id,
            PartNumber=number,
            Body=body,
        )
        self._etags.append({"PartNumber": number, "ETag": sent["ETag"]})

    async def append(self, rows: list[dict[str, Any]]) -> None:
        for part in await asyncio.to_thread(self._parts.append, rows):
            await self._upload(part)

    async def close(self) -> tuple[int, int, str]:
        """Completes the upload; returns rows, bytes and SHA-256 of the file."""
        await self._upload(await asyncio.to_thread(self._parts.finish))
        await asyncio.to_thread(
            self._s3.complete_multipart_upload,
            Bucket=self._bucket,
            Key=self._key,
            UploadId=self._upload_id,
            MultipartUpload={"Parts": self._etags},
        )
        return self._parts.rows, self._parts.size, self._parts.sha256

    async def abort(self) -> None:
        """Drops the uploaded parts; nothing is published. A failed abort is logged (the parts stay until aborted)."""
        if not self._upload_id:
            return
        try:
            await asyncio.to_thread(
                self._s3.abort_multipart_upload, Bucket=self._bucket, Key=self._key, UploadId=self._upload_id
            )
        except Exception as e:  # noqa: BLE001 — the export already failed; this is cleanup
            log.warning("intel.export.abort_failed", key=self._key, err=type(e).__name__)


class S3ParquetSink:
    def __init__(self, s3: Any, bucket: str, part_bytes: int = PART_BYTES) -> None:
        self._s3 = s3
        self._bucket = bucket
        self._part_bytes = part_bytes

    async def open(self, table: str, key: str) -> S3ParquetFile:
        file = S3ParquetFile(self._s3, self._bucket, key, table, self._part_bytes)
        await file.start()
        return file
