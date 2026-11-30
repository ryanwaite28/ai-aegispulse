package io.aegispulse.platform.amqp;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Broker-authenticated producers (ADR-0018, PROJECT.md §5.7.3/§6.5), the same rule as the TS and
 * Python kits, read from the topology contract's {@code principals}.
 *
 * <ul>
 *   <li>Publishers stamp AMQP {@code user_id} with their connection user; RabbitMQ rejects a {@code
 *       user_id} that is not the authenticated user (no runtime has the impersonator tag).
 *   <li>The effective producer is {@code user_id}, unless the consumer itself (its own retry) or a
 *       replaying principal republished the message and it carries {@code x-aegis-producer}; then
 *       it is that header, which every republisher overwrites with the producer it verified.
 *   <li>Names compare by base principal ({@code svc_cases-dev} → {@code svc_cases}).
 * </ul>
 */
public final class ProducerPolicy {
  public static final String PRODUCER_HEADER = "x-aegis-producer";

  /** The dead letter a replay resolves (FR-MSG-03, ADR-0018 re-review M-1). */
  public static final String REPLAY_OF_HEADER = "x-aegis-replay-of";

  private static final Pattern BASE = Pattern.compile("^(svc_[a-z_]+)(-[a-z0-9]+)?$");
  private static final String RESOURCE = "/aegispulse/contracts/topology/aegispulse.topology.json";

  private final Map<String, Set<String>> allowed;
  private final Set<String> replayers;

  ProducerPolicy(Map<String, Set<String>> allowed, Set<String> replayers) {
    this.allowed = allowed;
    this.replayers = replayers;
  }

  /** The policy from the contract resource packaged with java-platform. */
  public static ProducerPolicy fromContract(JsonMapper json) {
    try (InputStream in = ProducerPolicy.class.getResourceAsStream(RESOURCE)) {
      if (in == null) {
        throw new IllegalStateException("topology contract resource missing: " + RESOURCE);
      }
      JsonNode topology = json.readTree(in);
      Map<String, Set<String>> allowed = new HashMap<>();
      Set<String> replayers = new HashSet<>();
      for (JsonNode p : topology.path("principals")) {
        String name = p.path("name").asString();
        if (p.path("replays").asBoolean(false)) {
          replayers.add(name);
        }
        for (JsonNode route : p.path("publishes")) {
          for (JsonNode key : route.path("routingKeys")) {
            allowed.computeIfAbsent(key.asString(), k -> new HashSet<>()).add(name);
          }
        }
      }
      return new ProducerPolicy(allowed, replayers);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  /** {@code svc_cases-dev} → {@code svc_cases}; any other name is returned unchanged. */
  public static String basePrincipal(String user) {
    Matcher m = BASE.matcher(user);
    return m.matches() ? Objects.requireNonNull(m.group(1)) : user;
  }

  /** The principal a delivery is attributable to, or "" when it carries no broker identity. */
  public String effectiveProducer(String self, @Nullable String userId, @Nullable Object header) {
    return effectiveProducer(self, userId, header, null);
  }

  /**
   * As above; a replayer vouching for another producer must also name the dead letter it replays
   * ({@code x-aegis-replay-of}), else the delivery is attributable to no one.
   */
  public String effectiveProducer(
      String self, @Nullable String userId, @Nullable Object header, @Nullable Object replayOf) {
    if (userId == null || userId.isEmpty()) {
      return "";
    }
    String sender = basePrincipal(userId);
    boolean isSelf = sender.equals(basePrincipal(self));
    boolean carrier = isSelf || replayers.contains(sender);
    String origin = header == null ? "" : header.toString();
    if (!carrier || origin.isEmpty()) {
      return sender;
    }
    String vouched = basePrincipal(origin);
    boolean proven = replayOf != null && !replayOf.toString().isEmpty();
    return !isSelf && !vouched.equals(sender) && !proven ? "" : vouched;
  }

  /** The contract's producers of an event type (empty when none). */
  public Set<String> producersOf(String eventType) {
    return Set.copyOf(allowed.getOrDefault(eventType, Set.of()));
  }

  private static final Set<String> EVENT_EXCHANGES =
      Set.of(
          "aegispulse.ingress",
          "aegispulse.enrichment",
          "aegispulse.domain",
          "aegispulse.intelligence");

  /**
   * Routing key = eventType for deliveries straight from an event exchange (§6.7, security review
   * L-2); retry and replay copies arrive via the default exchange.
   */
  public static boolean routingMatches(
      @Nullable String exchange, @Nullable String routingKey, String eventType) {
    return exchange == null || !EVENT_EXCHANGES.contains(exchange) || eventType.equals(routingKey);
  }

  public boolean allowed(String producer, String eventType) {
    Set<String> producers = allowed.get(eventType);
    return !producer.isEmpty() && producers != null && producers.contains(producer);
  }
}
