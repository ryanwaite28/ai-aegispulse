package io.aegispulse.platform.outbox;

import io.aegispulse.contracts.envelope.CanonicalEnvelope;
import io.aegispulse.platform.db.SqlIdentifiers;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

/**
 * Transactional outbox (PROJECT.md §6.6, §7.0, ADR-0004). {@link #enqueue} joins the caller's
 * transaction, so the event commits atomically with the state change; the relay claims rows with
 * {@code FOR UPDATE SKIP LOCKED}.
 */
public final class OutboxRepository {
  public static final int MAX_ATTEMPTS = 20;
  public static final int MAX_BACKOFF_SECONDS = 300;

  private static final TypeReference<Map<String, String>> TRACE_CONTEXT = new TypeReference<>() {};

  /**
   * A claimed PENDING row; {@code traceContext} is the enqueuing transaction's W3C trace context
   * (NFR-07), null for rows written before it was stored or by untraced callers.
   */
  public record Row(
      UUID id,
      UUID eventId,
      @Nullable UUID tenantId,
      OutboxMessage message,
      int attempts,
      @Nullable Map<String, String> traceContext) {
    public Row(
        UUID id, UUID eventId, @Nullable UUID tenantId, OutboxMessage message, int attempts) {
      this(id, eventId, tenantId, message, attempts, null);
    }
  }

  private final JdbcClient jdbc;
  private final JsonMapper json;
  private final String table;
  private final String claimSql;

  public OutboxRepository(JdbcClient jdbc, JsonMapper json, String schema) {
    this.jdbc = jdbc;
    this.json = json;
    this.table = SqlIdentifiers.table(schema, "outbox_events");
    // Built once from the validated identifier; nothing request-derived reaches the SQL text.
    this.claimSql =
        "SELECT id, event_id, tenant_id, exchange, routing_key, envelope::text AS envelope, attempts,"
            + " trace_context::text AS trace_context FROM "
            + table
            + " WHERE status = 'PENDING' AND available_at <= now() ORDER BY available_at LIMIT ?"
            + " FOR UPDATE SKIP LOCKED";
  }

  public static int backoffSeconds(int attempts) {
    return attempts >= 9 ? MAX_BACKOFF_SECONDS : Math.min(1 << attempts, MAX_BACKOFF_SECONDS);
  }

  /**
   * Inserts a PENDING row in the current transaction; a duplicate eventId is a no-op. Returns true
   * if inserted.
   */
  public boolean enqueue(OutboxMessage message) {
    CanonicalEnvelope e = message.envelope();
    int rows =
        jdbc.sql(
                "INSERT INTO "
                    + table
                    + " (tenant_id, event_id, exchange, routing_key, envelope, trace_context)"
                    + " VALUES (:tenant::uuid, :event::uuid, :exchange, :routingKey, :envelope::jsonb,"
                    + " :traceContext::jsonb)"
                    + " ON CONFLICT (event_id) DO NOTHING")
            .param("tenant", e.tenantId())
            .param("event", e.eventId())
            .param("exchange", message.exchange())
            .param("routingKey", message.routingKey())
            .param("envelope", json.writeValueAsString(e))
            .param("traceContext", traceContextJson())
            .update();
    return rows == 1;
  }

  public List<Row> claimBatch(int limit) {
    return jdbc.sql(claimSql)
        .param(limit)
        .query((rs, n) ->
            new Row(
                rs.getObject("id", UUID.class),
                rs.getObject("event_id", UUID.class),
                rs.getObject("tenant_id", UUID.class),
                new OutboxMessage(
                    rs.getString("exchange"),
                    rs.getString("routing_key"),
                    json.readValue(rs.getString("envelope"), CanonicalEnvelope.class)),
                rs.getInt("attempts"),
                traceContext(rs.getString("trace_context"))))
        .list();
  }

  private @Nullable String traceContextJson() {
    Map<String, String> captured = OutboxTrace.capture();
    return captured == null ? null : json.writeValueAsString(captured);
  }

  private @Nullable Map<String, String> traceContext(@Nullable String raw) {
    return raw == null ? null : json.readValue(raw, TRACE_CONTEXT);
  }

  public void markSent(List<UUID> ids) {
    if (ids.isEmpty()) {
      return;
    }
    jdbc.sql(
            "UPDATE "
                + table
                + " SET status = 'SENT', sent_at = now(), last_error = NULL WHERE id = ANY(?)")
        .param(ids.toArray(UUID[]::new))
        .update();
  }

  /**
   * Records a failed publish: backs off 2^attempts s (cap 5 min), FAILED after 20 attempts. Returns
   * the new status.
   */
  public String markFailed(Row row, String error) {
    int attempts = row.attempts() + 1;
    String status = attempts >= MAX_ATTEMPTS ? "FAILED" : "PENDING";
    jdbc.sql(
            "UPDATE "
                + table
                + " SET attempts = ?, status = ?, last_error = ?, available_at = now() + make_interval(secs => ?)"
                + " WHERE id = ?")
        .params(
            attempts,
            status,
            error.length() > 1000 ? error.substring(0, 1000) : error,
            backoffSeconds(attempts),
            row.id())
        .update();
    return status;
  }

  public int purgeSent(int days) {
    return jdbc.sql(
            "DELETE FROM "
                + table
                + " WHERE status = 'SENT' AND sent_at < now() - make_interval(days => ?)")
        .param(days)
        .update();
  }

  /** Age in seconds of the oldest PENDING row (0 when none). */
  public double lagSeconds() {
    Double lag =
        jdbc.sql(
                "SELECT EXTRACT(EPOCH FROM (now() - min(created_at)))::float8 FROM "
                    + table
                    + " WHERE status = 'PENDING'")
            .query(Double.class)
            .optional()
            .orElse(null);
    return lag == null ? 0 : Math.max(0, lag);
  }
}
