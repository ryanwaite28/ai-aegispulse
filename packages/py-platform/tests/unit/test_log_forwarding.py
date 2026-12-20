"""NFR-07: what reaches OpenObserve as an OTLP log is the event stdout gets, after redaction."""

import io
import json
from collections.abc import Iterator, Mapping
from typing import Any

import pytest
from opentelemetry._logs import SeverityNumber

from aegis_platform.logging import REDACTED, configure_logging, get_logger, set_log_forwarder
from aegis_platform.telemetry import log_record


@pytest.fixture(autouse=True)
def _no_forwarder() -> Iterator[None]:
    yield
    set_log_forwarder(None)


def test_nfr_07_forwards_the_redacted_event_and_nothing_once_forwarding_stops() -> None:
    out = io.StringIO()
    configure_logging(service="data-intel", version="abc1234", env="local", stream=out)
    forwarded: list[Mapping[str, Any]] = []
    set_log_forwarder(forwarded.append)
    get_logger().warning("fact.rejected", password="hunter2", nested={"token": "t", "size": 3})
    set_log_forwarder(None)
    get_logger().info("after forwarding stopped")

    lines = [json.loads(line) for line in out.getvalue().splitlines()]
    assert len(lines) == 2
    assert forwarded == [lines[0]]
    assert "hunter2" not in json.dumps(forwarded)
    assert forwarded[0]["password"] == REDACTED
    assert forwarded[0]["nested"] == {"token": REDACTED, "size": 3}


def test_nfr_07_keeps_stdout_working_when_the_forwarder_fails() -> None:
    out = io.StringIO()
    configure_logging(service="data-intel", version="abc1234", env="local", stream=out)

    def broken(_: Mapping[str, Any]) -> None:
        raise RuntimeError("exporter down")

    set_log_forwarder(broken)
    get_logger().info("still written")
    assert len(out.getvalue().splitlines()) == 1


def test_nfr_07_maps_an_event_to_an_otlp_record() -> None:
    record = log_record(
        {
            "ts": "2026-12-17T10:00:00Z",
            "level": "error",
            "msg": "audit.chain.broken",
            "service": "data-intel",
            "env": "dev",
            "count": 2,
            "ok": False,
            "nested": {"a": 1},
            "gone": None,
        }
    )
    assert record.body == "audit.chain.broken"
    assert record.severity_text == "ERROR"
    assert record.severity_number == SeverityNumber.ERROR
    assert record.timestamp_ns == 1_797_501_600_000_000_000
    assert record.attributes == {"service": "data-intel", "env": "dev", "count": 2, "ok": False, "nested": '{"a": 1}'}
