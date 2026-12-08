"""FR-DOC-01 / FR-DOC-02 / FR-DOC-04 / FR-DOC-05: keys, serialization, text, chunks, routing and confidence (pure)."""

import json

import pytest

from aegis_extract.domain import artifacts, result, text
from aegis_extract.domain.routing import Route, route

TENANT = "11111111-1111-4111-8111-111111111111"
FILE = "22222222-2222-4222-8222-222222222222"


def test_fr_doc_05_artifact_keys_are_deterministic() -> None:
    keys = artifacts.artifact_keys(TENANT, FILE, "extract-1.0.0")
    prefix = f"artifacts/{TENANT}/{FILE}/extract-1.0.0"
    assert keys == artifacts.ArtifactKeys(f"{prefix}/text.txt", f"{prefix}/chunks.jsonl", f"{prefix}/extraction.json")
    assert artifacts.artifact_keys(TENANT, FILE, "extract-1.0.0") == keys


@pytest.mark.parametrize(
    ("tenant", "file", "version"),
    [
        ("../etc", FILE, "v1"),
        (TENANT, "report.pdf", "v1"),
        (TENANT, FILE, "../v1"),
        (TENANT, FILE, ""),
        ("AAAAAAAA-1111-4111-8111-111111111111", FILE, "v1"),
    ],
)
def test_fr_doc_05_only_server_ids_enter_a_key(tenant: str, file: str, version: str) -> None:
    with pytest.raises(ValueError, match=r"UUIDs|version"):
        artifacts.artifact_keys(tenant, file, version)


def test_fr_doc_05_serialization_depends_only_on_content() -> None:
    a = artifacts.extraction_json({"b": 1, "a": {"z": "é", "y": [2, 1]}})
    b = artifacts.extraction_json({"a": {"y": [2, 1], "z": "é"}, "b": 1})
    assert a == b == '{"a":{"y":[2,1],"z":"é"},"b":1}\n'.encode()
    chunks = [artifacts.Chunk(f"{FILE}:0", "one two"), artifacts.Chunk(f"{FILE}:1", "two three")]
    lines = artifacts.chunks_jsonl(chunks).decode().splitlines()
    assert [json.loads(line) for line in lines] == [
        {"id": f"{FILE}:0", "text": "one two"},
        {"id": f"{FILE}:1", "text": "two three"},
    ]
    assert artifacts.chunks_jsonl([]) == b""


def test_fr_doc_02_normalization_is_nfkc_with_collapsed_whitespace() -> None:
    raw = "\ufeff\ufb01ling  \u2116\u00a05\r\n\r\n\r\n\r\n  second\tline  \rthird"
    assert text.normalize(text.decode(raw.encode())) == "filing No 5\n\nsecond line\nthird"
    assert text.decode(b"ok \xff") == "ok �"  # undecodable bytes never fail the file


def test_fr_doc_02_json_preview_is_stable_and_falls_back_to_the_text() -> None:
    assert text.json_preview(b'{"b":1,"a":[true]}') == '{\n  "a": [\n    true\n  ],\n  "b": 1\n}'
    assert text.json_preview(b"not json") == "not json"


def test_fr_doc_02_chunks_are_windows_with_overlap_and_file_scoped_ids() -> None:
    words = " ".join(f"w{i}" for i in range(2500))
    chunks = text.chunk(FILE, words)
    assert [c.id for c in chunks] == [f"{FILE}:0", f"{FILE}:1", f"{FILE}:2"]
    assert [len(c.text.split()) for c in chunks] == [1000, 1000, 700]
    assert chunks[1].text.split()[0] == "w900"  # 100-token overlap with the previous window
    assert chunks[2].text.split()[-1] == "w2499"
    assert text.chunk(FILE, "") == []
    assert len(text.chunk(FILE, "a b c", size=3, overlap=1)) == 1
    with pytest.raises(ValueError, match="overlap"):
        text.chunk(FILE, "a", size=2, overlap=2)


@pytest.mark.parametrize(
    ("purpose", "content_type", "expected"),
    [
        ("TRANSACTION_BATCH", "text/csv", Route.BATCH),
        ("FILING", "text/plain", Route.DOCUMENT),
        ("OTHER", "text/csv", Route.DOCUMENT),
        ("REGULATORY_DOCUMENT", "application/json", Route.DOCUMENT),
        ("FILING", "application/pdf", Route.DOCUMENT),
        ("FILING", "text/html", Route.DOCUMENT),
        ("FILING", "application/zip", Route.UNSUPPORTED_CONTENT_TYPE),
    ],
)
def test_fr_doc_01_routes_by_purpose_and_content_type(purpose: str, content_type: str, expected: Route) -> None:
    assert route(purpose, content_type) is expected


def test_fr_doc_04_confidence_is_the_weighted_mean_and_routes_at_0_70() -> None:
    assert result.confidence(1, 1, 1) == 1.0
    assert result.confidence(0.5, 1, 0.5) == 0.7
    assert result.status_for(0.7) == "COMPLETED"
    assert result.status_for(0.6999) == "REVIEW_REQUIRED"
    with pytest.raises(ValueError, match="between 0 and 1"):
        result.confidence(1.1, 0, 0)


def test_fr_doc_04_a_text_only_result_never_claims_a_completed_extraction() -> None:
    extraction = result.text_only_extraction("x" * 5000, 1.0)
    assert (extraction.status, extraction.confidence, extraction.event_type_guess) == ("REVIEW_REQUIRED", 0.2, "OTHER")
    summary = extraction.summary()
    assert len(summary["textExcerpt"]) == 2000  # FR-DOC-06: an excerpt, never the full text
    assert (summary["mentionedEntities"], summary["redFlags"]) == ([], [])
    assert result.text_only_extraction("", 0.0).confidence == 0.0
    assert result.text_only_extraction("partly read", 0.5).confidence == 0.1
