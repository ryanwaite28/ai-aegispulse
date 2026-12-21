package io.aegispulse.platform.outbox;

import static org.assertj.core.api.Assertions.assertThat;

import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import io.opentelemetry.context.propagation.ContextPropagators;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * NFR-07: an outbox row carries the enqueuing transaction's trace context, and the relay publishes
 * it in a PRODUCER span continuing that trace, so consumers join the request's trace tree.
 */
class OutboxTraceTest {
  private InMemorySpanExporter spans;
  private OpenTelemetrySdk otel;

  @BeforeEach
  void setUp() {
    spans = InMemorySpanExporter.create();
    otel =
        OpenTelemetrySdk.builder()
            .setTracerProvider(
                SdkTracerProvider.builder()
                    .addSpanProcessor(SimpleSpanProcessor.create(spans))
                    .build())
            .setPropagators(ContextPropagators.create(W3CTraceContextPropagator.getInstance()))
            .build();
  }

  @AfterEach
  void tearDown() {
    otel.close();
  }

  /** What the AMQP publish instrumentation would write into the headers, in the current context. */
  private Map<String, String> publishedHeaders() {
    Map<String, String> headers = new HashMap<>();
    otel.getPropagators()
        .getTextMapPropagator()
        .inject(
            Context.current(),
            headers,
            (carrier, key, value) -> {
              if (carrier != null) {
                carrier.put(key, value);
              }
            });
    return headers;
  }

  @Test
  void capturesTheActiveTraceAndNothingOutsideASpan_NFR_07() {
    assertThat(OutboxTrace.capture(otel)).isNull();
    Span request = otel.getTracer("test").spanBuilder("request").startSpan();
    Map<String, String> captured;
    try (Scope ignored = request.makeCurrent()) {
      captured = OutboxTrace.capture(otel);
    } finally {
      request.end();
    }
    assertThat(captured).isNotNull();
    assertThat(captured.get("traceparent")).contains(request.getSpanContext().getTraceId());
  }

  @Test
  void publishesAStoredRowInAProducerSpanContinuingTheEnqueuingTrace_NFR_07() {
    Span request = otel.getTracer("test").spanBuilder("POST /v1/cases").startSpan();
    Map<String, String> stored;
    try (Scope ignored = request.makeCurrent()) {
      stored = OutboxTrace.capture(otel);
    } finally {
      request.end();
    }
    spans.reset();
    Map<String, String> published = new HashMap<>();

    OutboxTrace.publishInTrace(
        otel, "case.escalated", "e-1", stored, () -> published.putAll(publishedHeaders()));

    List<SpanData> finished = spans.getFinishedSpanItems();
    assertThat(finished).hasSize(1);
    SpanData producer = finished.getFirst();
    assertThat(producer.getName()).isEqualTo("case.escalated publish");
    assertThat(producer.getKind()).isEqualTo(SpanKind.PRODUCER);
    assertThat(producer.getTraceId()).isEqualTo(request.getSpanContext().getTraceId());
    assertThat(producer.getParentSpanId()).isEqualTo(request.getSpanContext().getSpanId());
    assertThat(published.get("traceparent")).contains(producer.getSpanId());
  }

  @Test
  void aRowWithoutAStoredContextRunsInTheCallersContext_NFR_07() {
    Map<String, String> published = new HashMap<>();
    OutboxTrace.publishInTrace(
        otel, "case.escalated", "e-2", null, () -> published.putAll(publishedHeaders()));
    assertThat(spans.getFinishedSpanItems()).isEmpty();
    assertThat(published).doesNotContainKey("traceparent");
  }
}
