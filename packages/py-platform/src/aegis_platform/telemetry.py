"""OpenTelemetry (NFR-07): OTLP/HTTP traces, metrics and logs (endpoint/headers from the standard
OTEL_EXPORTER_OTLP_* env), W3C trace context propagated in AMQP headers via the helpers below."""

import time
from collections.abc import Callable, Iterator, Mapping, MutableMapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from functools import cache
from typing import Any

from opentelemetry import _logs, metrics, propagate, trace
from opentelemetry._logs import SeverityNumber
from opentelemetry.context import Context
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from aegis_platform.logging import log_attributes, set_log_forwarder

SCOPE = "aegis_platform"
_SEVERITY = {
    "debug": SeverityNumber.DEBUG,
    "info": SeverityNumber.INFO,
    "warning": SeverityNumber.WARN,
    "warn": SeverityNumber.WARN,
    "error": SeverityNumber.ERROR,
    "critical": SeverityNumber.FATAL,
}


@dataclass(frozen=True)
class OtlpLog:
    """A redacted log event as an OTLP record: msg is the body, level the severity, the other fields attributes."""

    body: str
    severity_text: str
    severity_number: SeverityNumber
    timestamp_ns: int
    attributes: dict[str, str | int | float | bool]


def log_record(event: Mapping[str, Any]) -> OtlpLog:
    level = str(event.get("level", "info")).lower()
    try:
        ts = datetime.fromisoformat(str(event["ts"]))
        timestamp_ns = int(ts.timestamp() * 1_000_000_000)
    except (KeyError, ValueError):
        timestamp_ns = time.time_ns()
    return OtlpLog(
        body=str(event.get("msg", "")),
        severity_text=level.upper(),
        severity_number=_SEVERITY.get(level, SeverityNumber.UNSPECIFIED),
        timestamp_ns=timestamp_ns,
        attributes=log_attributes(event),
    )


@dataclass
class TelemetryHandle:
    """Flush and stop exporters on shutdown (NFR-11)."""

    tracer_provider: TracerProvider | None
    meter_provider: MeterProvider | None
    logger_provider: LoggerProvider | None = None

    def shutdown(self) -> None:
        if self.logger_provider is not None:
            set_log_forwarder(None)
            self.logger_provider.shutdown()
        if self.tracer_provider is not None:
            self.tracer_provider.shutdown()
        if self.meter_provider is not None:
            self.meter_provider.shutdown()


def start_telemetry(
    *, service: str, version: str, env: str, namespace: str = "aegispulse", export_enabled: bool = True
) -> TelemetryHandle:
    """Install the W3C propagator and (unless disabled) OTLP exporters. Call once at startup."""
    propagate.set_global_textmap(TraceContextTextMapPropagator())
    resource = Resource.create(
        {
            "service.name": service,
            "service.version": version,
            "service.namespace": namespace,
            "deployment.environment.name": env,
        }
    )
    tracer_provider = TracerProvider(resource=resource)
    meter_provider: MeterProvider | None = None
    logger_provider: LoggerProvider | None = None
    if export_enabled:
        tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        meter_provider = MeterProvider(
            resource=resource, metric_readers=[PeriodicExportingMetricReader(OTLPMetricExporter())]
        )
        metrics.set_meter_provider(meter_provider)
        logger_provider = LoggerProvider(resource=resource)
        logger_provider.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
        _logs.set_logger_provider(logger_provider)
        set_log_forwarder(_emitter(logger_provider.get_logger(SCOPE)))
    trace.set_tracer_provider(tracer_provider)
    return TelemetryHandle(tracer_provider, meter_provider, logger_provider)


def _emitter(otel_logger: _logs.Logger) -> Callable[[Mapping[str, Any]], None]:
    def emit(event: Mapping[str, Any]) -> None:
        r = log_record(event)
        otel_logger.emit(
            timestamp=r.timestamp_ns,
            severity_text=r.severity_text,
            severity_number=r.severity_number,
            body=r.body,
            attributes=r.attributes,
        )

    return emit


def tracer() -> trace.Tracer:
    return trace.get_tracer(SCOPE)


def meter() -> metrics.Meter:
    return metrics.get_meter(SCOPE)


@cache
def _inference_duration() -> metrics.Histogram:
    return meter().create_histogram(
        "aegispulse_inference_duration", unit="s", description="Model inference time by model version (NFR-07)"
    )


@contextmanager
def timed_inference(model: str) -> Iterator[None]:
    """Records ``aegispulse_inference_duration{model}`` for the enclosed call, whether it returns or raises."""
    started = time.perf_counter()
    try:
        yield
    finally:
        _inference_duration().record(time.perf_counter() - started, {"model": model})


def inject_trace_headers(headers: MutableMapping[str, Any]) -> None:
    """Write traceparent/tracestate of the current context into message headers."""
    carrier: dict[str, str] = {}
    propagate.inject(carrier)
    headers.update(carrier)


def extract_trace_context(headers: Mapping[str, Any] | None) -> Context:
    """Read traceparent/tracestate from message headers (bytes or str values)."""
    carrier: dict[str, str] = {}
    for key, value in (headers or {}).items():
        if isinstance(value, bytes):
            carrier[key] = value.decode("utf-8", "replace")
        elif isinstance(value, str):
            carrier[key] = value
    return propagate.extract(carrier)
