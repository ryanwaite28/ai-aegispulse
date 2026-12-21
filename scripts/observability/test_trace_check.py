"""NFR-07 trace completeness check: the tree rule against a fake OpenObserve (no network)."""

import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("trace_check", Path(__file__).with_name("trace_check.py"))
assert _spec is not None
assert _spec.loader is not None
tc = importlib.util.module_from_spec(_spec)
sys.modules["trace_check"] = tc
_spec.loader.exec_module(tc)

SERVER, CONSUMER, CLIENT = "2", "5", "3"


def span(span_id: str, parent: str | None, service: str, op: str, kind: str) -> dict[str, Any]:
    return {"span_id": span_id, "parent": parent, "service_name": service, "operation_name": op, "span_kind": kind}


def fake(logs: list[str], traces: dict[str, list[dict[str, Any]]]) -> Any:
    def search(_auth: str, kind: str, sql: str, _minutes: int, size: int = 1000) -> list[dict[str, Any]]:
        if kind == "logs":
            return [{"t": t} for t in logs]
        trace_id = sql.split("trace_id = '")[1].split("'")[0]
        return traces.get(trace_id, [])

    return search


def test_nfr_07_one_request_tree_across_runtimes_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    trace = [
        span("a", None, "aegispulse-gateway", "POST /webhooks/:sourceKey", SERVER),
        span("b", "a", "aegispulse-ingestion", "POST /internal/v1/ingest", SERVER),
        span("c", "b", "aegispulse-ingestion", "external.regulatory.published publish", "4"),
        span("d", "c", "aegispulse-events", "events.archive.q process", CONSUMER),
    ]
    monkeypatch.setattr(tc, "search", fake(["t1"], {"t1": trace}))
    result = tc.check("auth", "corr-1", 60)
    assert result.ok
    assert result.trees[0].services == ["aegispulse-gateway", "aegispulse-ingestion", "aegispulse-events"]


def test_nfr_07_a_trace_rooted_in_a_consumer_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    request = [span("a", None, "aegispulse-gateway", "POST /webhooks/:sourceKey", SERVER)]
    split = [span("x", None, "aegispulse-events", "events.archive.q process", CONSUMER)]
    monkeypatch.setattr(tc, "search", fake(["t1", "t2"], {"t1": request, "t2": split}))
    result = tc.check("auth", "corr-1", 60)
    assert not result.ok
    assert [t.ok for t in result.trees] == [True, False]
    assert "!! t2" in result.line()


def test_nfr_07_several_request_trees_for_one_correlation_id_pass(monkeypatch: pytest.MonkeyPatch) -> None:
    init = [span("a", None, "aegispulse-gateway", "POST /v1/files/uploads/init", SERVER)]
    complete = [
        span("b", None, "aegispulse-gateway", "POST /v1/files/uploads/:fileId/complete", SERVER),
        span("c", "b", "aegispulse-files", "files.validation.q process", CONSUMER),
    ]
    monkeypatch.setattr(tc, "search", fake(["t1", "t2"], {"t1": init, "t2": complete}))
    assert tc.check("auth", "corr-1", 60).ok


def test_nfr_07_an_orphan_or_a_missing_trace_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    orphaned = [
        span("a", None, "aegispulse-gateway", "GET /v1/cases", SERVER),
        span("b", "gone", "aegispulse-cases", "SELECT cases.cases", CLIENT),
    ]
    monkeypatch.setattr(tc, "search", fake(["t1"], {"t1": orphaned}))
    assert not tc.check("auth", "corr-1", 60).ok
    monkeypatch.setattr(tc, "search", fake([], {}))
    assert not tc.check("auth", "corr-2", 60).ok


def test_nfr_07_ids_with_unexpected_characters_are_refused() -> None:
    with pytest.raises(ValueError, match="unexpected characters"):
        tc.quote("x' OR '1'='1")
