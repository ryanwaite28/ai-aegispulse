package io.aegispulse.platform.logging;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.LoggingEvent;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.logs.Severity;
import io.opentelemetry.sdk.logs.SdkLoggerProvider;
import io.opentelemetry.sdk.logs.data.LogRecordData;
import io.opentelemetry.sdk.logs.export.SimpleLogRecordProcessor;
import io.opentelemetry.sdk.testing.exporter.InMemoryLogRecordExporter;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.slf4j.event.KeyValuePair;
import org.springframework.mock.env.MockEnvironment;

/** NFR-07: what goes over OTLP is the redacted line stdout gets, never the raw event. */
class OtlpLogForwarderTest {
  private final InMemoryLogRecordExporter exporter = InMemoryLogRecordExporter.create();
  private final SdkLoggerProvider provider =
      SdkLoggerProvider.builder()
          .addLogRecordProcessor(SimpleLogRecordProcessor.create(exporter))
          .build();
  private final OtlpLogForwarder forwarder =
      new OtlpLogForwarder(
          new AegisJsonFormatter(
              new MockEnvironment()
                  .withProperty("aegis.service", "cases")
                  .withProperty("aegis.version", "abc1234")
                  .withProperty("aegis.env", "dev")),
          provider);

  private static LoggingEvent event(Level level, String message) {
    LoggingEvent e = new LoggingEvent();
    e.setLoggerContext(new LoggerContext());
    e.setLoggerName("io.aegispulse.cases.AuditLogService");
    e.setLevel(level);
    e.setMessage(message);
    e.setTimeStamp(1_763_000_000_000L);
    e.setMDCPropertyMap(Map.of("tenantId", "t-1", "authorization", "Bearer abc"));
    return e;
  }

  @Test
  void forwardsTheRedactedFieldsWithMsgAsBodyAndLevelAsSeverity() {
    LoggingEvent e = event(Level.ERROR, "audit.chain.broken");
    e.setKeyValuePairs(
        List.of(new KeyValuePair("password", "hunter2"), new KeyValuePair("brokenAtSeq", 7)));
    forwarder.start();
    forwarder.doAppend(e);

    List<LogRecordData> records = exporter.getFinishedLogRecordItems();
    assertThat(records).hasSize(1);
    LogRecordData r = records.getFirst();
    assertThat(r.getBodyValue()).isNotNull();
    assertThat(r.getBodyValue().asString()).isEqualTo("audit.chain.broken");
    assertThat(r.getSeverity()).isEqualTo(Severity.ERROR);
    assertThat(r.getTimestampEpochNanos()).isEqualTo(1_763_000_000_000_000_000L);
    assertThat(r.getAttributes().get(AttributeKey.stringKey("env"))).isEqualTo("dev");
    assertThat(r.getAttributes().get(AttributeKey.stringKey("tenantId"))).isEqualTo("t-1");
    assertThat(r.getAttributes().get(AttributeKey.stringKey("brokenAtSeq"))).isEqualTo("7");
    assertThat(r.getAttributes().get(AttributeKey.stringKey("password")))
        .isEqualTo(AegisJsonFormatter.REDACTED);
    assertThat(r.getAttributes().get(AttributeKey.stringKey("authorization")))
        .isEqualTo(AegisJsonFormatter.REDACTED);
    assertThat(r.getAttributes().toString()).doesNotContain("hunter2").doesNotContain("Bearer");
    assertThat(r.getAttributes().get(AttributeKey.stringKey("msg"))).isNull();
  }

  @Test
  void aStoppedForwarderSendsNothing() {
    forwarder.doAppend(event(Level.INFO, "not started"));
    assertThat(exporter.getFinishedLogRecordItems()).isEmpty();
  }

  @Test
  void mapsEveryLevelToItsSeverity() {
    assertThat(OtlpLogForwarder.severity(Level.ERROR)).isEqualTo(Severity.ERROR);
    assertThat(OtlpLogForwarder.severity(Level.WARN)).isEqualTo(Severity.WARN);
    assertThat(OtlpLogForwarder.severity(Level.INFO)).isEqualTo(Severity.INFO);
    assertThat(OtlpLogForwarder.severity(Level.DEBUG)).isEqualTo(Severity.DEBUG);
    assertThat(OtlpLogForwarder.severity(Level.TRACE)).isEqualTo(Severity.TRACE);
    assertThat(OtlpLogForwarder.severity(Level.OFF)).isEqualTo(Severity.UNDEFINED_SEVERITY_NUMBER);
  }

  @Test
  void aFailingBridgeNeverBreaksLogging() {
    io.opentelemetry.api.logs.LoggerProvider failing =
        name -> {
          throw new IllegalStateException("bridge down");
        };
    OtlpLogForwarder broken =
        new OtlpLogForwarder(new AegisJsonFormatter(new MockEnvironment()), failing);
    broken.setContext(new LoggerContext());
    broken.start();
    broken.doAppend(event(Level.WARN, "still logged"));
    assertThat(broken.isStarted()).isTrue();
  }

  @Test
  void attachesToTheRootLoggerOnceAndDetaches() {
    ch.qos.logback.classic.Logger root =
        ((LoggerContext) org.slf4j.LoggerFactory.getILoggerFactory())
            .getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
    OtlpLogForwarder first = forwarder.attach();
    OtlpLogForwarder second =
        new OtlpLogForwarder(new AegisJsonFormatter(new MockEnvironment()), provider).attach();
    try {
      assertThat(root.getAppender(OtlpLogForwarder.APPENDER_NAME)).isSameAs(second);
      assertThat(first).isSameAs(forwarder);
      org.slf4j.LoggerFactory.getLogger("io.aegispulse.test").info("through the root logger");
      assertThat(exporter.getFinishedLogRecordItems())
          .anySatisfy(
              r -> assertThat(r.getBodyValue().asString()).isEqualTo("through the root logger"));
    } finally {
      second.detach();
      forwarder.stop();
    }
    assertThat(root.getAppender(OtlpLogForwarder.APPENDER_NAME)).isNull();
    assertThat(second.isStarted()).isFalse();
  }
}
