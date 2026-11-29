package io.aegispulse.cases.domain;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeSet;
import org.jspecify.annotations.Nullable;

/**
 * FR-AUD-02: how an audit-worthy event from another service becomes an audit entry: the action
 * (event type in upper snake case), the subject (type + id field per event family) and the actor
 * (payload actorId when present, otherwise the producing service). Pure.
 */
public final class AuditSubjects {
  /**
   * Event type (or family prefix ending in '.') → subject type and the payload field holding its
   * id.
   */
  private static final Map<String, String[]> SUBJECTS =
      Map.ofEntries(
          Map.entry("registry.user.", new String[] {"USER", "userId"}),
          Map.entry("registry.auth.", new String[] {"USER", "userId"}),
          Map.entry("registry.tenant.", new String[] {"TENANT", "tenantId"}),
          Map.entry(
              "registry.service_account.", new String[] {"SERVICE_ACCOUNT", "serviceAccountId"}),
          Map.entry("registry.watchlist.", new String[] {"WATCHLIST", "watchlistId"}),
          Map.entry("registry.entity.", new String[] {"ENTITY", "entityId"}),
          Map.entry("classification.overridden", new String[] {"EVENT", "eventId"}),
          Map.entry("ops.audit.file_deleted", new String[] {"FILE", "fileId"}),
          Map.entry("ops.audit.quarantine_download", new String[] {"FILE", "fileId"}),
          Map.entry("ops.audit.dead_letter_resolved", new String[] {"DEAD_LETTER", "deadLetterId"}),
          Map.entry("ops.audit.source_trust_changed", new String[] {"WEBHOOK_SOURCE", "sourceId"}),
          Map.entry("ops.replay.", new String[] {"REPLAY_JOB", "jobId"}));

  /**
   * Fields an ingested event may carry into the immutable audit log (security review M-4, NFR-08):
   * identifiers, enums, counters and field-name lists of the audited families. Everything else is
   * dropped (event schemas allow additional properties), so PII added to a payload later can never
   * become unerasable here.
   */
  private static final Set<String> KEEP =
      Set.of(
          "eventId",
          "actorId",
          "deadLetterId",
          "queue",
          "action",
          "originalEventId",
          "fileId",
          "sourceId",
          "sourceKey",
          "jobId",
          "requestedBy",
          "dryRun",
          "generation",
          "publishedCount",
          "matchedCount",
          "status",
          "userId",
          "familyId",
          "entityId",
          "changedFields",
          "serviceAccountId",
          "clientId",
          "tenantId",
          "slug",
          "watchlistId");

  /** Free text: only its length is kept ({@code reasonLength}), never the words. */
  private static final Set<String> TEXT = Set.of("reason", "justification", "target");

  /** Enum-valued keys kept inside before/after (classification lineage, source trust level). */
  private static final Set<String> STATE_KEYS =
      Set.of("sensitivity", "final_severity", "trustLevel", "source_trust_level", "status");

  private AuditSubjects() {}

  /** The payload as stored in {@code after_state}: allowlisted, free text reduced to lengths. */
  public static Map<String, @Nullable Object> afterState(Map<String, @Nullable Object> payload) {
    Map<String, @Nullable Object> out = new LinkedHashMap<>();
    Set<String> omitted = new TreeSet<>();
    for (Map.Entry<String, @Nullable Object> e : payload.entrySet()) {
      String k = e.getKey();
      Object v = e.getValue();
      if (KEEP.contains(k)) {
        out.put(k, v);
      } else if (TEXT.contains(k)) {
        out.put(k + "Length", v == null ? 0 : v.toString().length());
      } else if ("before".equals(k) || "after".equals(k)) {
        out.put(k, state(v));
      } else {
        omitted.add(k);
      }
    }
    if (!omitted.isEmpty()) {
      out.put("omittedFields", List.copyOf(omitted)); // names only, for the reviewer
    }
    return out;
  }

  private static @Nullable Object state(@Nullable Object v) {
    if (v instanceof Map<?, ?> m) {
      Map<String, @Nullable Object> kept = new LinkedHashMap<>();
      for (Map.Entry<?, ?> e : m.entrySet()) {
        if (e.getKey() instanceof String key && STATE_KEYS.contains(key)) {
          Object value = e.getValue();
          kept.put(key, value instanceof Map<?, ?> || value instanceof List<?> ? null : value);
        }
      }
      return kept;
    }
    if (v instanceof String s && s.length() <= 40) {
      return s; // enum-valued (e.g. source trust level)
    }
    return null;
  }

  public record Mapped(
      String action, String subjectType, String subjectId, String actorType, String actorId) {}

  /** Empty when the event is not audit-worthy (the queue's bindings should not deliver those). */
  public static Optional<Mapped> map(
      String eventType, Map<String, @Nullable Object> payload, String producer) {
    String[] subject = null;
    for (Map.Entry<String, String[]> e : SUBJECTS.entrySet()) {
      String key = e.getKey();
      if (key.endsWith(".") ? eventType.startsWith(key) : eventType.equals(key)) {
        subject = e.getValue();
        break;
      }
    }
    if (subject == null) {
      return Optional.empty();
    }
    Object id = payload.get(subject[1]);
    Object actor = payload.get("actorId");
    String service =
        producer.contains("@") ? producer.substring(0, producer.indexOf('@')) : producer;
    return Optional.of(
        new Mapped(
            eventType.replace('.', '_').toUpperCase(Locale.ROOT),
            subject[0],
            id == null ? "unknown" : id.toString(),
            actor == null ? "SERVICE" : "USER",
            actor == null ? service : actor.toString()));
  }
}
