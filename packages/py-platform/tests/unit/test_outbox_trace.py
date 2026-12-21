"""NFR-07: an outbox row carries the enqueuing transaction's trace context; the relay publishes it in a PRODUCER span
continuing that trace, so consumers join the request's trace tree."""

import asyncio
import uuid

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, Tracer

from aegis_platform import outbox
from aegis_platform.envelope import event_id
from aegis_platform.outbox import OutboxMessage, OutboxRow, capture_trace_context, publish_in_trace
from aegis_platform.telemetry import inject_trace_headers
from tests.fixtures import envelope

EXPORTER = InMemorySpanExporter()
_PROVIDER = TracerProvider()
_PROVIDER.add_span_processor(SimpleSpanProcessor(EXPORTER))
TRACER: Tracer = _PROVIDER.get_tracer("test")


@pytest.fixture
def spans(monkeypatch: pytest.MonkeyPatch) -> InMemorySpanExporter:
    """The kit's tracer, replaced by a local provider whose finished spans the test can read."""
    monkeypatch.setattr(outbox, "tracer", lambda: TRACER)
    EXPORTER.clear()
    return EXPORTER


def _row(trace_context: dict[str, str] | None) -> OutboxRow:
    e = envelope("classification.finalized")
    message = OutboxMessage("aegispulse.enrichment", e.eventType, e)
    return OutboxRow(uuid.uuid4(), uuid.UUID(event_id(e)), message, 0, trace_context)


def _trace_id(traceparent: str) -> str:
    return traceparent.split("-")[1]


def test_nfr_07_capture_needs_an_active_span(spans: InMemorySpanExporter) -> None:
    assert capture_trace_context() is None
    with TRACER.start_as_current_span("request") as span:
        captured = capture_trace_context()
    assert captured is not None
    assert _trace_id(captured["traceparent"]) == format(span.get_span_context().trace_id, "032x")


def test_nfr_07_relay_publishes_in_a_producer_span_continuing_the_enqueuing_trace(
    spans: InMemorySpanExporter,
) -> None:
    with TRACER.start_as_current_span("POST /v1/intel/eval-runs") as request:
        stored = capture_trace_context()
    spans.clear()
    published: dict[str, str] = {}

    async def publish(_: OutboxMessage) -> None:
        inject_trace_headers(published)

    asyncio.run(publish_in_trace(_row(stored), publish))

    (producer,) = spans.get_finished_spans()
    request_ctx = request.get_span_context()
    assert producer.kind == SpanKind.PRODUCER
    assert producer.name == "classification.finalized publish"
    assert producer.context is not None
    assert producer.parent is not None
    assert producer.context.trace_id == request_ctx.trace_id
    assert producer.parent.span_id == request_ctx.span_id
    assert published["traceparent"].split("-")[2] == format(producer.context.span_id, "016x")


def test_nfr_07_row_without_context_gets_a_trace_of_its_own(spans: InMemorySpanExporter) -> None:
    published: dict[str, str] = {}

    async def publish(_: OutboxMessage) -> None:
        inject_trace_headers(published)

    asyncio.run(publish_in_trace(_row(None), publish))

    (producer,) = spans.get_finished_spans()
    assert producer.parent is None
    assert producer.context is not None
    assert _trace_id(published["traceparent"]) == format(producer.context.trace_id, "032x")
