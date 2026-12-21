package io.aegispulse.platform.outbox;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import io.opentelemetry.context.propagation.TextMapGetter;
import java.util.LinkedHashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * NFR-07: the outbox carries the W3C trace context of the transaction that enqueued a row ({@code
 * trace_context}), and the relay publishes the row inside a PRODUCER span with that parent.
 * Consumers then continue the request's trace instead of the relay's (unsampled) poll context.
 */
final class OutboxTrace {
  private static final String SCOPE = "io.aegispulse.platform";

  private static final TextMapGetter<Map<String, String>> GETTER =
      new TextMapGetter<>() {

        @Override
        public @Nullable String get(@Nullable Map<String, String> carrier, String key) {
          return carrier == null ? null : carrier.get(key);
        }
      };

  private OutboxTrace() {}

  private static OpenTelemetry otel() {
    return GlobalOpenTelemetry.get();
  }

  /** The current context as stored headers, or null when there is no valid span to continue. */
  static @Nullable Map<String, String> capture() {
    return capture(otel());
  }

  static @Nullable Map<String, String> capture(OpenTelemetry otel) {
    if (!Span.current().getSpanContext().isValid()) {
      return null;
    }
    Map<String, String> headers = new LinkedHashMap<>();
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
    return headers.containsKey("traceparent") ? headers : null;
  }

  /**
   * Runs {@code publish} in a PRODUCER span continuing {@code traceContext}; without one it runs in
   * the caller's context unchanged.
   */
  static void publishInTrace(
      String routingKey,
      String eventId,
      @Nullable Map<String, String> traceContext,
      Runnable publish) {
    publishInTrace(otel(), routingKey, eventId, traceContext, publish);
  }

  static void publishInTrace(
      OpenTelemetry otel,
      String routingKey,
      String eventId,
      @Nullable Map<String, String> traceContext,
      Runnable publish) {
    if (traceContext == null) {
      publish.run();
      return;
    }
    Context parent =
        otel.getPropagators().getTextMapPropagator().extract(Context.root(), traceContext, GETTER);
    Span span =
        otel.getTracer(SCOPE)
            .spanBuilder(routingKey + " publish")
            .setParent(parent)
            .setSpanKind(SpanKind.PRODUCER)
            .setAttribute("messaging.system", "rabbitmq")
            .setAttribute("messaging.message.id", eventId)
            .startSpan();
    try (Scope ignored = span.makeCurrent()) {
      publish.run();
    } catch (RuntimeException e) {
      span.recordException(e);
      span.setStatus(StatusCode.ERROR);
      throw e;
    } finally {
      span.end();
    }
  }
}
