"""FR-DOC-05: artifact keys and serialization. Both depend only on their inputs, so a redelivery writes the same bytes
to the same keys (no timestamps, sorted keys, fixed separators)."""

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

EXTRACTOR_VERSION = "extract-1.2.0"  # part of every artifact key; bump when the output for the same input changes

_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_VERSION = re.compile(r"[a-z0-9][a-z0-9.-]{0,63}")


@dataclass(frozen=True, slots=True)
class ArtifactKeys:
    text: str
    chunks: str
    extraction: str
    row_errors: str  # transaction batch files only (FR-TXN-02)


@dataclass(frozen=True, slots=True)
class Chunk:
    id: str
    text: str


def artifact_keys(tenant_id: str, file_id: str, extractor_version: str) -> ArtifactKeys:
    """``artifacts/{tenantId}/{fileId}/{extractorVersion}/…`` (§7). Only server-generated ids enter a key."""
    if not _UUID.fullmatch(tenant_id) or not _UUID.fullmatch(file_id):
        raise ValueError("tenant id and file id must be lower-case UUIDs")
    if not _VERSION.fullmatch(extractor_version):
        raise ValueError("malformed extractor version")
    prefix = f"artifacts/{tenant_id}/{file_id}/{extractor_version}"
    return ArtifactKeys(
        f"{prefix}/text.txt", f"{prefix}/chunks.jsonl", f"{prefix}/extraction.json", f"{prefix}/row-errors.csv"
    )


def _dump(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def text_bytes(text: str) -> bytes:
    return text.encode("utf-8")


def chunks_jsonl(chunks: Sequence[Chunk]) -> bytes:
    return "".join(_dump({"id": c.id, "text": c.text}) + "\n" for c in chunks).encode("utf-8")


def extraction_json(extraction: Mapping[str, Any]) -> bytes:
    return (_dump(extraction) + "\n").encode("utf-8")
