package io.aegispulse.platform.logging;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.AppenderBase;
import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.common.AttributesBuilder;
import io.opentelemetry.api.logs.LogRecordBuilder;
import io.opentelemetry.api.logs.LoggerProvider;
import io.opentelemetry.api.logs.Severity;
import java.time.Instant;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import org.slf4j.LoggerFactory;

/**
 * Forwards each log line over OTLP (NFR-07) as the {@link AegisJsonFormatter} writes it to stdout:
 * the redacted fields, never the raw event. msg is the body, level the severity, the other fields
 * attributes. Records go to the OpenTelemetry Java agent's logs bridge; without the agent the
 * bridge is a no-op. The agent's own Logback capture stays off ({@code
 * OTEL_INSTRUMENTATION_LOGBACK_APPENDER_ENABLED=false}): it would read unredacted events.
 */
public final class OtlpLogForwarder extends AppenderBase<ILoggingEvent> {
  static final String APPENDER_NAME = "aegis-otlp-forwarder";
  private static final Set<String> NOT_ATTRIBUTES = Set.of("ts", "level", "msg");

  private final AegisJsonFormatter formatter;
  private final LoggerProvider logs;

  public OtlpLogForwarder(AegisJsonFormatter formatter, LoggerProvider logs) {
    this.formatter = formatter;
    this.logs = logs;
    setName(APPENDER_NAME);
  }

  public static OtlpLogForwarder withGlobalBridge(AegisJsonFormatter formatter) {
    return new OtlpLogForwarder(formatter, GlobalOpenTelemetry.get().getLogsBridge());
  }

  /** Attaches to the root logger (once); returns the attached forwarder. */
  public OtlpLogForwarder attach() {
    LoggerContext context = (LoggerContext) LoggerFactory.getILoggerFactory();
    Logger root = context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
    root.detachAppender(APPENDER_NAME);
    setContext(context);
    start();
    root.addAppender(this);
    return this;
  }

  public void detach() {
    LoggerContext context = (LoggerContext) LoggerFactory.getILoggerFactory();
    context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME).detachAppender(this);
    stop();
  }

  @Override
  protected void append(ILoggingEvent event) {
    try {
      Map<String, @Nullable Object> fields = formatter.fields(event);
      AttributesBuilder attributes = Attributes.builder();
      for (Map.Entry<String, @Nullable Object> e : fields.entrySet()) {
        Object value = e.getValue();
        if (value != null && !NOT_ATTRIBUTES.contains(e.getKey())) {
          attributes.put(e.getKey(), String.valueOf(value));
        }
      }
      Object msg = fields.get("msg");
      LogRecordBuilder builder =
          logs.get("io.aegispulse.platform")
              .logRecordBuilder()
              .setTimestamp(Instant.ofEpochMilli(event.getTimeStamp()))
              .setSeverity(severity(event.getLevel()))
              .setSeverityText(event.getLevel().toString())
              .setBody(msg == null ? "" : msg.toString())
              .setAllAttributes(attributes.build());
      builder.emit();
    } catch (RuntimeException e) {
      // A forwarding failure must never break the service or its stdout log.
      addWarn("log forwarding failed: " + e.getClass().getSimpleName());
    }
  }

  static Severity severity(Level level) {
    return switch (level.toInt()) {
      case Level.ERROR_INT -> Severity.ERROR;
      case Level.WARN_INT -> Severity.WARN;
      case Level.INFO_INT -> Severity.INFO;
      case Level.DEBUG_INT -> Severity.DEBUG;
      case Level.TRACE_INT -> Severity.TRACE;
      default -> Severity.UNDEFINED_SEVERITY_NUMBER;
    };
  }
}
