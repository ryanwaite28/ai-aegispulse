package io.aegispulse.cases.it;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import io.aegispulse.cases.db.AuditRepository;
import io.aegispulse.cases.domain.AuditHash;
import io.aegispulse.cases.domain.CaseStatus;
import io.aegispulse.cases.service.Actor;
import io.aegispulse.cases.service.AuditService;
import io.aegispulse.cases.service.CaseService;
import io.aegispulse.platform.db.TenantScope;
import io.aegispulse.platform.errors.DomainException;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * FR-TXN-05/06, FR-CASE-01/02/03/07, FR-AUD-01 against real PostgreSQL 18 (svc_cases: RLS, no
 * UPDATE/DELETE on history, append-only audit log) through the internal HTTP actions.
 */
@Tag("integration")
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = "AEGIS_ENV=local")
class CasesIT {
  static final JsonMapper JSON = JsonMapper.builder().build();
  static final HttpClient HTTP = HttpClient.newHttpClient();
  static final HttpServer JWKS;
  static final String SAGA =
      Tokens.service("svc-orchestrator", "cases.recordRiskEvaluation", "cases.openCase");

  static {
    try {
      JWKS =
          HttpServer.create(new InetSocketAddress(java.net.InetAddress.getLoopbackAddress(), 0), 0);
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
    byte[] body = Tokens.publicJwks().toString().getBytes(StandardCharsets.UTF_8);
    JWKS.createContext(
        "/.well-known/jwks.json",
        exchange -> {
          exchange.getResponseHeaders().add("content-type", "application/json");
          exchange.sendResponseHeaders(200, body.length);
          exchange.getResponseBody().write(body);
          exchange.close();
        });
    JWKS.start();
  }

  static final String IT_KEY =
      java.util.Base64.getEncoder()
          .encodeToString(java.security.SecureRandom.getSeed(32)); // test-only key, never persisted
  static final String IT_OLD_KEY =
      java.util.Base64.getEncoder().encodeToString(java.security.SecureRandom.getSeed(32));

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry r) {
    r.add("PG_HOST", Infra.POSTGRES::getHost);
    r.add("PG_PORT", () -> Infra.POSTGRES.getMappedPort(5432));
    r.add("PG_DATABASE", () -> "aegispulse");
    r.add("PG_USER", () -> "svc_cases");
    r.add("PG_PASSWORD", Infra::svcPassword);
    r.add(
        "AMQP_URL",
        () ->
            "amqp://"
                + Infra.RUNTIME_USER
                + ":"
                + Infra.RUNTIME_PASSWORD
                + "@"
                + Infra.RABBIT.getHost()
                + ":"
                + Infra.RABBIT.getAmqpPort());
    r.add("REGISTRY_URL", () -> "http://127.0.0.1:" + JWKS.getAddress().getPort());
    r.add("JWT_ISSUER", () -> Tokens.ISSUER);
    r.add("JWT_AUDIENCE", () -> "aegispulse");
    r.add("AUDIT_HMAC_KEYS", () -> "it-old:" + IT_OLD_KEY + ",it-1:" + IT_KEY);
    r.add("AUDIT_HMAC_KEY_ID", () -> "it-1");
    r.add("aegis.outbox.poll-interval", () -> "1h"); // outbox rows are asserted in the DB
  }

  @AfterAll
  static void stop() {
    JWKS.stop(0);
  }

  @LocalServerPort int port;
  @Autowired JdbcClient jdbc;
  @Autowired PlatformTransactionManager tx;
  @Autowired TenantScope scope;
  @Autowired CaseService cases;
  @Autowired MeterRegistry meters;
  @Autowired AuditService audit;
  @Autowired AuditRepository auditRepo;
  @Autowired io.aegispulse.cases.service.AuditLogService auditLog;

  record Reply(int status, JsonNode body) {
    JsonNode data() {
      return body.get("data");
    }

    String code() {
      return body.path("error").path("code").asString();
    }
  }

  Reply post(String action, String token, Object body) throws IOException, InterruptedException {
    return post(action, token, body, null);
  }

  Reply post(String action, String token, Object body, String acting)
      throws IOException, InterruptedException {
    return post(action, token, body, acting, null);
  }

  Reply post(
      String action, String token, Object body, @Nullable String acting, @Nullable String idem)
      throws IOException, InterruptedException {
    HttpRequest.Builder b =
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/internal/v1/" + action))
            .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
            .header("content-type", "application/json")
            .header("authorization", "Bearer " + token);
    if (acting != null) {
      b.header("X-Aegis-Tenant", acting);
    }
    if (idem != null) {
      b.header("Idempotency-Key", idem);
    }
    HttpResponse<String> r = HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString());
    return new Reply(r.statusCode(), JSON.readTree(r.body()));
  }

  static Map<String, Object> evaluation(
      UUID tenant, UUID eventId, UUID txn, int score, String status) {
    Map<String, Object> m = new java.util.LinkedHashMap<>();
    m.put("tenantId", tenant.toString());
    m.put("idempotencyKey", "risk-eval:" + eventId);
    m.put("transactionEventId", eventId.toString());
    m.put("transactionId", txn.toString());
    m.put("accountId", "acc-1");
    m.put("counterpartyId", "cp-1");
    m.put("score", score);
    m.put("band", score >= 85 ? "CRITICAL" : score >= 70 ? "HIGH" : score >= 40 ? "MEDIUM" : "LOW");
    m.put(
        "factors",
        List.of(
            Map.of("name", "amount", "value", 250000.5, "contribution", 40),
            Map.of("name", "watchlist", "value", 1, "contribution", 20)));
    m.put("modelVersion", "risk-heuristic-v1.0.0");
    m.put("featureVersion", "features-v1+fx-static-v1");
    m.put(
        "watchlistHits",
        List.of(
            Map.of(
                "watchlistId", UUID.randomUUID().toString(),
                "watchlistName", "Sanctions Watch",
                "severityFloor", "HIGH",
                "entityId", UUID.randomUUID().toString(),
                "counterpartyId", "cp-1")));
    m.put("tenantStatus", status == null ? "ACTIVE" : status);
    return m;
  }

  <T> T inTenant(UUID tenant, Callable<T> work) {
    return Objects.requireNonNull(
        new TransactionTemplate(tx)
            .execute(s -> {
              scope.apply(tenant);
              try {
                return work.call();
              } catch (Exception e) {
                throw e instanceof RuntimeException re ? re : new IllegalStateException(e);
              }
            }));
  }

  double transitionsTo(String status) {
    Counter counter = meters.find("aegispulse_case_transitions_total").tag("to", status).counter();
    return counter == null ? 0 : counter.count();
  }

  long count(UUID tenant, String sql, Object... params) {
    return inTenant(tenant, () -> jdbc.sql(sql).params(params).query(Long.class).single());
  }

  /**
   * Recomputes every hash of the tenant's chain (the FR-AUD-03 verification, used here as an
   * oracle).
   */
  void assertChainValid(UUID tenant) {
    List<AuditRepository.Row> rows =
        inTenant(
            tenant,
            () ->
                jdbc.sql(
                        "SELECT tenant_id, seq, occurred_at, actor_type, actor_id, acting_as, action, subject_type,"
                            + " subject_id, trigger_event_id, trigger_file_id, model_version, rule_version,"
                            + " before_state::text AS b, after_state::text AS a, source_event_id, prev_hash, hash,"
                            + " hash_alg, hash_key_id"
                            + " FROM cases.audit_log WHERE tenant_id = ? ORDER BY seq")
                    .param(tenant)
                    .query((rs, i) ->
                        new AuditRepository.Row(
                            rs.getObject("tenant_id", UUID.class),
                            rs.getLong("seq"),
                            rs.getObject("occurred_at", OffsetDateTime.class),
                            rs.getString("actor_type"),
                            rs.getString("actor_id"),
                            rs.getString("acting_as"),
                            rs.getString("action"),
                            rs.getString("subject_type"),
                            rs.getString("subject_id"),
                            rs.getObject("trigger_event_id", UUID.class),
                            rs.getObject("trigger_file_id", UUID.class),
                            rs.getString("model_version"),
                            rs.getString("rule_version"),
                            rs.getString("b"),
                            rs.getString("a"),
                            rs.getObject("source_event_id", UUID.class),
                            rs.getString("prev_hash"),
                            rs.getString("hash"),
                            rs.getString("hash_alg"),
                            rs.getString("hash_key_id")))
                    .list());
    String prev = AuditHash.GENESIS;
    long seq = 1;
    for (AuditRepository.Row r : rows) {
      assertThat(r.seq()).isEqualTo(seq++);
      assertThat(r.prevHash()).isEqualTo(prev);
      assertThat(r.hashAlg())
          .as("seq " + r.seq() + " keyed (ADR-0019)")
          .isEqualTo(AuditHash.HMAC_SHA256);
      assertThat(audit.expectedHash(r, prev)).as("hash of seq " + r.seq()).isEqualTo(r.hash());
      prev = r.hash();
    }
  }

  @Test
  void scoreAtOrAbove70OpensAnEnrichingCaseWithEvidenceAuditAndEvents_FR_TXN_05_FR_CASE_01()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID event = UUID.randomUUID();
    UUID txn = UUID.randomUUID();
    Reply r = post("recordRiskEvaluation", SAGA, evaluation(tenant, event, txn, 82, null));
    assertThat(r.status()).isEqualTo(200);
    UUID caseId = UUID.fromString(r.data().get("caseId").asString());
    assertThat(r.data().get("suppressedReason").isNull()).isTrue();

    Map<String, Object> c =
        inTenant(
            tenant,
            () ->
                jdbc.sql(
                        "SELECT case_number, case_type, status, severity, version, policy_score, policy_version, enrichment_deadline IS NOT NULL AS d FROM cases.cases WHERE id = ?")
                    .param(caseId)
                    .query()
                    .singleRow());
    assertThat(c)
        .containsEntry("case_type", "TRANSACTION_RISK")
        .containsEntry("status", "ESCALATED") // policy ran at open: base 82 ≥ 75 (FR-CASE-04)
        .containsEntry("severity", "HIGH")
        .containsEntry("version", 3)
        .containsEntry("policy_score", 82)
        .containsEntry("policy_version", "policy-v1.0.0")
        .containsEntry("d", false);
    assertThat((String) c.get("case_number")).matches("AP-\\d{4}-000001");
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql(
                            "SELECT transition_key FROM cases.case_transitions WHERE case_id = ? ORDER BY created_at, case_version")
                        .param(caseId)
                        .query(String.class)
                        .list()))
        .containsExactly("open", "enrich:open", "policy:1", "outcome:1");
    assertThat(count(tenant, "SELECT count(*) FROM cases.case_evidence WHERE case_id = ?", caseId))
        .isEqualTo(2);
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql("SELECT action FROM cases.audit_log WHERE tenant_id = ? ORDER BY seq")
                        .param(tenant)
                        .query(String.class)
                        .list()))
        .containsExactly(
            "CASE_OPENED",
            "CASE_TRANSITION",
            "CASE_TRANSITION",
            "CASE_TRANSITION",
            "RISK_EVALUATION_RECORDED");
    assertChainValid(tenant);
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql(
                            "SELECT routing_key FROM cases.outbox_events WHERE tenant_id = ? ORDER BY event_id")
                        .param(tenant)
                        .query(String.class)
                        .list()))
        // the same transaction: event ids share a millisecond, so compare the set, not the order
        .containsExactlyInAnyOrder(
            "case.opened",
            "case.transitioned",
            "case.transitioned",
            "case.transitioned",
            "case.escalated",
            "correlation.requested",
            "risk.evaluation.recorded");
    // FR-INTEL-02: the event names the transaction's registry entities (its watchlist hits).
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'risk.evaluation.recorded'"
                    + " AND jsonb_array_length(envelope->'payload'->'entityIds') = 1"
                    + " AND envelope->'payload'->'entityIds'->>0 = (SELECT watchlist_hits->0->>'entityId'"
                    + " FROM cases.risk_evaluations WHERE tenant_id = ?)",
                tenant,
                tenant))
        .isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.policy_evaluations WHERE case_id = ? AND revision = 1 AND outcome = 'ESCALATED'"
                    + " AND (factors->'base_score'->>'contribution')::int = 82",
                caseId))
        .isEqualTo(1);
  }

  @Test
  void duplicatesAndRacesProduceOneEvaluationOneCaseNoExtraAuditOrEvents_FR_CASE_07()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID event = UUID.randomUUID();
    Map<String, Object> body = evaluation(tenant, event, UUID.randomUUID(), 90, null);
    ExecutorService pool = Executors.newFixedThreadPool(5);
    List<Future<Reply>> futures = new ArrayList<>();
    for (int i = 0; i < 5; i++) {
      futures.add(pool.submit(() -> post("recordRiskEvaluation", SAGA, body)));
    }
    List<String> ids = new ArrayList<>();
    for (Future<Reply> f : futures) {
      Reply r = f.get();
      assertThat(r.status()).as(r.body().toString()).isEqualTo(200);
      ids.add(r.data().get("id").asString());
    }
    pool.shutdown();
    Reply again = post("recordRiskEvaluation", SAGA, body);
    ids.add(again.data().get("id").asString());
    assertThat(ids).containsOnly(ids.getFirst());
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.risk_evaluations WHERE tenant_id = ?", tenant))
        .isEqualTo(1);
    assertThat(count(tenant, "SELECT count(*) FROM cases.cases WHERE tenant_id = ?", tenant))
        .isEqualTo(1);
    assertThat(count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant))
        .isEqualTo(5);
    // opened, 3 × transitioned, escalated, correlation.requested, N-01 (CRITICAL),
    // risk.evaluation.recorded
    assertThat(
            count(tenant, "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ?", tenant))
        .isEqualTo(8);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'notification.requested'"
                    + " AND envelope->'payload'->>'templateId' = 'N-01'",
                tenant))
        .isEqualTo(1);
    // FR-NOTIF-02: the entity goes as its id; the dispatcher looks up a name a push may carry.
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ?"
                    + " AND envelope->'payload'->>'templateId' = 'N-01'"
                    + " AND jsonb_exists(envelope->'payload'->'vars', 'entityId')"
                    + " AND NOT jsonb_exists(envelope->'payload'->'vars', 'entityName')",
                tenant))
        .isEqualTo(1);
    assertThat(again.data().get("severity")).isNull(); // the evaluation view, not a case view
    // A losing racer must not leave its own evidence behind: one RISK_EVALUATION row, and it points
    // at the
    // evaluation that was actually stored (not at an id a loser generated).
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.case_evidence WHERE tenant_id = ? AND evidence_type = 'RISK_EVALUATION'",
                tenant))
        .isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.case_evidence WHERE tenant_id = ? AND evidence_type = 'RISK_EVALUATION'"
                    + " AND evidence_ref = ?",
                tenant,
                ids.getFirst()))
        .isEqualTo(1);
    assertChainValid(tenant);
  }

  @Test
  void aMissingTenantStatusIsRejectedNotTreatedAsActive_FR_TXN_05() throws Exception {
    UUID tenant = UUID.randomUUID();
    Map<String, Object> body =
        new java.util.LinkedHashMap<>(
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 90, null));
    body.remove("tenantStatus");
    Reply r = post("recordRiskEvaluation", SAGA, body);
    assertThat(r.status()).as(r.body().toString()).isEqualTo(422);
    assertThat(count(tenant, "SELECT count(*) FROM cases.cases WHERE tenant_id = ?", tenant))
        .isZero();
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.risk_evaluations WHERE tenant_id = ?", tenant))
        .isZero();
  }

  @Test
  void belowThresholdNoCaseAndSuspendedTenantSuppressed_FR_TXN_05() throws Exception {
    UUID tenant = UUID.randomUUID();
    Reply low =
        post(
            "recordRiskEvaluation",
            SAGA,
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 65, null));
    assertThat(low.data().get("caseId").isNull()).isTrue();
    Reply suspended =
        post(
            "recordRiskEvaluation",
            SAGA,
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 95, "SUSPENDED"));
    assertThat(suspended.data().get("caseId").isNull()).isTrue();
    assertThat(suspended.data().get("suppressedReason").asString()).isEqualTo("TENANT_SUSPENDED");
    assertThat(count(tenant, "SELECT count(*) FROM cases.cases WHERE tenant_id = ?", tenant))
        .isZero();
    assertChainValid(tenant);
  }

  @Test
  void transitionsFollowTheTableAndDuplicateKeysAreNoOps_FR_CASE_02_FR_CASE_03() throws Exception {
    UUID tenant = UUID.randomUUID();
    Reply r =
        post(
            "recordRiskEvaluation",
            SAGA,
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 75, null));
    UUID caseId = UUID.fromString(r.data().get("caseId").asString());
    assertThatThrownBy(() ->
            inTenant(
                tenant,
                () ->
                    cases.transition(
                        tenant, caseId, CaseStatus.POLICY_EVALUATED, "bad", Actor.SYSTEM, null)))
        .isInstanceOfSatisfying(
            DomainException.class, e -> assertThat(e.code()).isEqualTo("CASE_INVALID_TRANSITION"));
    // NFR-07: aegispulse_case_transitions_total{to} counts a transition once its transaction
    // commits: a rolled-back one and a duplicate key count nothing.
    double enrichingBefore = transitionsTo("ENRICHING");
    new TransactionTemplate(tx)
        .executeWithoutResult(s -> {
          scope.apply(tenant);
          cases.transition(
              tenant, caseId, CaseStatus.ENRICHING, "reeval:rolled-back", Actor.SYSTEM, null);
          s.setRollbackOnly();
        });
    assertThat(transitionsTo("ENRICHING")).isEqualTo(enrichingBefore);
    var reopened =
        inTenant(
            tenant,
            () ->
                cases.transition(
                    tenant, caseId, CaseStatus.ENRICHING, "reeval:1", Actor.SYSTEM, null));
    var again =
        inTenant(
            tenant,
            () ->
                cases.transition(
                    tenant, caseId, CaseStatus.ENRICHING, "reeval:1", Actor.SYSTEM, null));
    assertThat(again.version()).isEqualTo(reopened.version()).isEqualTo(4);
    assertThat(transitionsTo("ENRICHING")).isEqualTo(enrichingBefore + 1);
    assertThat(transitionsTo("OPEN")).isPositive();
    assertThat(count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant))
        .isEqualTo(6);
    assertChainValid(tenant);
  }

  @Test
  void policyClearsBelow75WithoutCorrelationAndSweepsEvaluateTimeoutsAndAutoResolve_FR_CASE_02_04()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    Reply cleared =
        post(
            "recordRiskEvaluation",
            SAGA,
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 72, null));
    UUID clearedId = UUID.fromString(cleared.data().get("caseId").asString());
    Map<String, Object> c =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT status, severity, policy_score FROM cases.cases WHERE id = ?")
                    .param(clearedId)
                    .query()
                    .singleRow());
    assertThat(c)
        .containsEntry("status", "CLEARED")
        .containsEntry("severity", "HIGH")
        .containsEntry("policy_score", 72);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'correlation.requested'",
                tenant))
        .isZero();

    // A case opened without its enrichment stays ENRICHING until the 10-min deadline; the sweep
    // evaluates it.
    Reply opened =
        post(
            "openCase",
            SAGA,
            Map.of(
                "tenantId",
                tenant.toString(),
                "caseType",
                "DOCUMENT_RISK",
                "severity",
                "HIGH",
                "triggerEventId",
                UUID.randomUUID().toString(),
                "openIdempotencyKey",
                "doc-risk:" + UUID.randomUUID()));
    assertThat(opened.status()).as(opened.body().toString()).isEqualTo(200);
    UUID docCase = UUID.fromString(opened.data().get("id").asString());
    assertThat(opened.data().get("status").asString()).isEqualTo("ENRICHING");
    String scheduler =
        Tokens.service(
            "svc-scheduler-trigger", "cases.runEnrichmentTimeouts", "cases.autoResolveCleared");
    assertThat(
            post("runEnrichmentTimeouts", scheduler, Map.of()).data().get("processedCount").asInt())
        .isGreaterThanOrEqualTo(0);
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql("SELECT status FROM cases.cases WHERE id = ?")
                        .param(docCase)
                        .query(String.class)
                        .single()))
        .isEqualTo("ENRICHING"); // deadline not reached
    inTenant(
        tenant,
        () ->
            jdbc.sql(
                    "UPDATE cases.cases SET enrichment_deadline = now() - interval '1 minute' WHERE id = ?")
                .param(docCase)
                .update());
    Reply swept = post("runEnrichmentTimeouts", scheduler, Map.of());
    assertThat(swept.data().get("processedCount").asInt()).isGreaterThanOrEqualTo(1);
    Map<String, Object> d =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT status, severity, policy_score FROM cases.cases WHERE id = ?")
                    .param(docCase)
                    .query()
                    .singleRow());
    assertThat(d)
        .containsEntry("status", "CLEARED")
        .containsEntry("severity", "MEDIUM")
        .containsEntry("policy_score", 50);
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql(
                            "SELECT trigger_type FROM cases.case_transitions WHERE case_id = ? AND transition_key = 'policy:1'")
                        .param(docCase)
                        .query(String.class)
                        .single()))
        .isEqualTo("TIMER");

    // Auto-resolve: CLEARED for 7 days with no new evidence (backdated as the superuser, bypassing
    // the updated_at trigger).
    try (Connection admin =
        DriverManager.getConnection(
            Infra.POSTGRES.getJdbcUrl(),
            Infra.POSTGRES.getUsername(),
            Infra.POSTGRES.getPassword())) {
      admin
          .createStatement()
          .execute("ALTER TABLE cases.cases DISABLE TRIGGER trg_cases_updated_at");
      admin
          .createStatement()
          .executeUpdate(
              "UPDATE cases.cases SET updated_at = now() - interval '8 days' WHERE id = '"
                  + docCase
                  + "'");
      admin
          .createStatement()
          .execute("ALTER TABLE cases.cases ENABLE TRIGGER trg_cases_updated_at");
    }
    assertThat(post("autoResolveCleared", scheduler, Map.of()).data().get("processedCount").asInt())
        .isGreaterThanOrEqualTo(1);
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql("SELECT status FROM cases.cases WHERE id = ?")
                        .param(docCase)
                        .query(String.class)
                        .single()))
        .isEqualTo("RESOLVED");
    assertThat(
            inTenant(
                tenant,
                () ->
                    jdbc.sql("SELECT status FROM cases.cases WHERE id = ?")
                        .param(clearedId)
                        .query(String.class)
                        .single()))
        .isEqualTo("CLEARED"); // recent: untouched
    assertThat(post("runEnrichmentTimeouts", SAGA, Map.of()).status()).isEqualTo(403);
    assertChainValid(tenant);
  }

  @Test
  void getTransactionEvaluationIsTenantScopedAndRoleChecked_FR_TXN_06() throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID txn = UUID.randomUUID();
    post("recordRiskEvaluation", SAGA, evaluation(tenant, UUID.randomUUID(), txn, 40, null));
    Map<String, String> q = Map.of("transactionId", txn.toString());
    String viewer = Tokens.user(UUID.randomUUID(), tenant, "t", "VIEWER");
    Reply own = post("getTransactionEvaluation", viewer, q);
    assertThat(own.status()).isEqualTo(200);
    assertThat(own.data().get("score").asInt()).isEqualTo(40);
    Reply other =
        post(
            "getTransactionEvaluation",
            Tokens.user(UUID.randomUUID(), UUID.randomUUID(), "o", "ANALYST"),
            q);
    assertThat(other.status()).isEqualTo(404);
    Reply auditor =
        post(
            "getTransactionEvaluation",
            Tokens.user(UUID.randomUUID(), tenant, "t", "COMPLIANCE_AUDITOR"),
            q);
    assertThat(auditor.status()).isEqualTo(403);
    Reply pa =
        post(
            "getTransactionEvaluation",
            Tokens.user(UUID.randomUUID(), UUID.randomUUID(), "platform", "PLATFORM_ADMIN"),
            q,
            tenant.toString());
    assertThat(pa.status()).isEqualTo(200);
    Reply saga = post("getTransactionEvaluation", SAGA, q);
    assertThat(saga.status()).isEqualTo(403);
    Reply userRecords =
        post("recordRiskEvaluation", viewer, evaluation(tenant, UUID.randomUUID(), txn, 99, null));
    assertThat(userRecords.status()).isEqualTo(403);
  }

  @Test
  void auditLogRejectsUpdateDeleteForTheRoleAndTheTrigger_FR_AUD_01() throws Exception {
    UUID tenant = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 10, null));
    assertThatThrownBy(() ->
            inTenant(
                tenant,
                () ->
                    jdbc.sql("UPDATE cases.audit_log SET action = 'X' WHERE tenant_id = ?")
                        .param(tenant)
                        .update()))
        .rootCause()
        .hasMessageContaining("permission denied");
    assertThatThrownBy(() ->
            inTenant(
                tenant,
                () ->
                    jdbc.sql("DELETE FROM cases.audit_log WHERE tenant_id = ?")
                        .param(tenant)
                        .update()))
        .rootCause()
        .hasMessageContaining("permission denied");
    // Even the superuser hits the append-only trigger.
    try (Connection admin =
        DriverManager.getConnection(
            Infra.POSTGRES.getJdbcUrl(),
            Infra.POSTGRES.getUsername(),
            Infra.POSTGRES.getPassword())) {
      assertThatThrownBy(() ->
              admin.createStatement().executeUpdate("UPDATE cases.audit_log SET action = 'X'"))
          .isInstanceOf(SQLException.class)
          .hasMessageContaining("append-only");
      assertThatThrownBy(() -> admin.createStatement().executeUpdate("TRUNCATE cases.audit_log"))
          .hasMessageContaining("append-only");
    }
  }

  // ── FR-AUD-02/03: ingest, list, verify ───────────────────────────────────────────────────────

  static String envelope(UUID eventId, String eventType, UUID tenant, Map<String, Object> payload) {
    Map<String, Object> e = new java.util.LinkedHashMap<>();
    e.put("eventId", eventId.toString());
    e.put("correlationId", "corr-" + UUID.randomUUID());
    e.put("causationId", null);
    e.put("tenantId", tenant == null ? null : tenant.toString());
    e.put("schemaVersion", "1.0.0");
    e.put("eventType", eventType);
    e.put("source", "service:registry");
    e.put("producer", "aegispulse-registry@abc1234");
    e.put("occurredAt", java.time.Instant.now().toString());
    e.put("ingestedAt", java.time.Instant.now().toString());
    e.put("idempotencyKey", eventType + ":" + eventId);
    e.put("classification", Map.of("sensitivity", "INTERNAL", "status", "INGESTED"));
    e.put("payload", payload);
    return JSON.writeValueAsString(e);
  }

  static final io.aegispulse.platform.amqp.ProducerPolicy PRODUCERS =
      io.aegispulse.platform.amqp.ProducerPolicy.fromContract(JSON);

  /** As the contract's producer of the routing key (the admin impersonates it, ADR-0018). */
  static void publish(String exchange, String routingKey, String body) throws Exception {
    publish(
        exchange,
        routingKey,
        body,
        PRODUCERS.producersOf(routingKey).stream().findFirst().orElse(null));
  }

  static void publish(String exchange, String routingKey, String body, @Nullable String userId)
      throws Exception {
    publish(exchange, routingKey, body, userId, Map.of());
  }

  static void publish(
      String exchange,
      String routingKey,
      String body,
      @Nullable String userId,
      Map<String, Object> headers)
      throws Exception {
    try (com.rabbitmq.client.Connection c = Infra.adminConnection();
        com.rabbitmq.client.Channel ch = c.createChannel()) {
      ch.confirmSelect();
      ch.basicPublish(
          exchange,
          routingKey,
          new com.rabbitmq.client.AMQP.BasicProperties.Builder()
              .contentType("application/json")
              .deliveryMode(2)
              .userId(userId)
              .headers(headers)
              .build(),
          body.getBytes(StandardCharsets.UTF_8));
      ch.waitForConfirmsOrDie(
          30_000); // as PlatformIntegrationTest: slow CI broker confirms (pipeline 206)
    }
  }

  void await(java.util.function.BooleanSupplier condition) throws InterruptedException {
    long deadline = System.nanoTime() + java.time.Duration.ofSeconds(15).toNanos();
    while (!condition.getAsBoolean()) {
      if (System.nanoTime() > deadline) {
        throw new AssertionError("condition not met within 15 s");
      }
      Thread.sleep(50);
    }
  }

  @Test
  void auditIngestChainsOtherServicesEventsOnceEachIncludingPlatformEvents_FR_AUD_02()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID userChanged = UUID.randomUUID();
    String body =
        envelope(
            userChanged,
            "registry.user.changed",
            tenant,
            Map.of(
                "userId",
                UUID.randomUUID().toString(),
                "changedFields",
                List.of("roles"),
                "email",
                "jane.doe@example.com")); // a PII field a producer might add later (M-4)
    publish("aegispulse.domain", "registry.user.changed", body);
    publish("aegispulse.domain", "registry.user.changed", body); // redelivery of the same event
    UUID actor = UUID.randomUUID();
    publish(
        "aegispulse.intelligence",
        "ops.audit.file_deleted",
        envelope(
            UUID.randomUUID(),
            "ops.audit.file_deleted",
            tenant,
            Map.of("fileId", UUID.randomUUID().toString(), "actorId", actor.toString())));
    await(() ->
        count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant) == 2);
    Thread.sleep(500); // the duplicate has had time to arrive
    List<Map<String, Object>> rows =
        inTenant(
            tenant,
            () ->
                jdbc.sql(
                        "SELECT action, actor_type, actor_id, subject_type, source_event_id FROM cases.audit_log WHERE tenant_id = ? ORDER BY seq")
                    .param(tenant)
                    .query()
                    .listOfRows());
    assertThat(rows).hasSize(2);
    String stored =
        inTenant(
            tenant,
            () ->
                jdbc.sql(
                        "SELECT after_state::text FROM cases.audit_log WHERE tenant_id = ? AND action = 'REGISTRY_USER_CHANGED'")
                    .param(tenant)
                    .query(String.class)
                    .single());
    assertThat(stored).doesNotContain("jane.doe").contains("\"omittedFields\": [\"email\"]");
    assertThat(rows.get(0))
        .containsEntry("action", "REGISTRY_USER_CHANGED")
        .containsEntry("actor_type", "SERVICE")
        .containsEntry("actor_id", "aegispulse-registry")
        .containsEntry("subject_type", "USER");
    assertThat(rows.get(1))
        .containsEntry("action", "OPS_AUDIT_FILE_DELETED")
        .containsEntry("actor_type", "USER")
        .containsEntry("actor_id", actor.toString());
    assertChainValid(tenant);

    UUID platform = UUID.fromString("00000000-0000-0000-0000-000000000001");
    UUID platformEvent = UUID.randomUUID();
    publish(
        "aegispulse.intelligence",
        "ops.audit.dead_letter_resolved",
        envelope(
            platformEvent,
            "ops.audit.dead_letter_resolved",
            null,
            Map.of(
                "deadLetterId",
                "abc",
                "queue",
                "q",
                "action",
                "DISCARDED",
                "actorId",
                actor.toString())));
    await(() ->
        count(
                platform,
                "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ? AND source_event_id = ?",
                platform,
                platformEvent)
            == 1);
  }

  @Test
  void anAuditEventFromTheWrongProducerIsRefusedAndNeverChained_FR_AUD_02_ADR_0018()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    String forged =
        envelope(
            UUID.randomUUID(),
            "registry.user.changed",
            tenant,
            Map.of("userId", UUID.randomUUID().toString(), "changedFields", List.of("roles")));
    // Another runtime's credentials (files) claiming a registry event: the broker verifies user_id,
    // and the contract allows registry.* only from svc_registry.
    publish("aegispulse.domain", "registry.user.changed", forged, "svc_files");
    String real =
        envelope(
            UUID.randomUUID(),
            "registry.user.changed",
            tenant,
            Map.of("userId", UUID.randomUUID().toString(), "changedFields", List.of("status")));
    publish("aegispulse.domain", "registry.user.changed", real); // as svc_registry
    await(() ->
        count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant) == 1);
    Thread.sleep(500);
    assertThat(count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant))
        .isEqualTo(1); // only the real one
    try (com.rabbitmq.client.Connection c = Infra.adminConnection();
        com.rabbitmq.client.Channel ch = c.createChannel()) {
      com.rabbitmq.client.GetResponse dead = null;
      for (int i = 0; i < 50 && dead == null; i++) {
        dead = ch.basicGet("cases.audit-ingest.q.dlq", true);
        if (dead == null) {
          Thread.sleep(100);
        }
      }
      assertThat(dead).isNotNull();
      assertThat(dead.getProps().getHeaders().get("x-aegis-error-code").toString())
          .isEqualTo("PRODUCER_NOT_ALLOWED");
    }
    assertChainValid(tenant);
  }

  @Test
  void aReplayedAuditEventChainsItsDeadLetterIdAndAnUnprovenOneIsRefused_FR_AUD_02_ADR_0018()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    String unproven =
        envelope(
            UUID.randomUUID(),
            "registry.user.changed",
            tenant,
            Map.of("userId", UUID.randomUUID().toString(), "changedFields", List.of("roles")));
    // The replayer vouches for svc_registry without naming a dead letter: refused.
    publish(
        "aegispulse.domain",
        "registry.user.changed",
        unproven,
        "svc_events",
        Map.of("x-aegis-producer", "svc_registry"));
    String replayed =
        envelope(
            UUID.randomUUID(),
            "registry.user.changed",
            tenant,
            Map.of("userId", UUID.randomUUID().toString(), "changedFields", List.of("status")));
    publish(
        "aegispulse.domain",
        "registry.user.changed",
        replayed,
        "svc_events",
        Map.of(
            "x-aegis-producer", "svc_registry", "x-aegis-replay-of", "6b0c6c84f14ba0ae25a327de"));
    await(() ->
        count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant) == 1);
    Thread.sleep(500);
    assertThat(count(tenant, "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ?", tenant))
        .isEqualTo(1);
    String after =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT after_state->>'replayOf' FROM cases.audit_log WHERE tenant_id = ?")
                    .param(tenant)
                    .query(String.class)
                    .single());
    assertThat(after).isEqualTo("6b0c6c84f14ba0ae25a327de"); // hashed into the chain
    assertChainValid(tenant);
  }

  @Test
  void listAndVerifyOverHttpDetectTamperingAndTheNightlyJobRaisesN06_FR_AUD_03() throws Exception {
    UUID tenant = UUID.randomUUID();
    for (int i = 0; i < 3; i++) {
      post(
          "recordRiskEvaluation",
          SAGA,
          evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), 10 + i, null));
    }
    String auditor = Tokens.user(UUID.randomUUID(), tenant, "t", "COMPLIANCE_AUDITOR");
    Reply all = post("listAuditEntries", auditor, Map.of("limit", 2));
    assertThat(all.status()).isEqualTo(200);
    assertThat(all.data()).hasSize(2);
    assertThat(all.data().get(0).get("seq").asLong()).isEqualTo(3);
    String cursor = all.body().path("meta").path("nextCursor").asString();
    Reply next = post("listAuditEntries", auditor, Map.of("limit", 2, "cursor", cursor));
    assertThat(next.data()).hasSize(1);
    assertThat(next.data().get(0).get("seq").asLong()).isEqualTo(1);
    Reply filtered =
        post(
            "listAuditEntries",
            Tokens.user(UUID.randomUUID(), tenant, "t", "TENANT_ADMIN"),
            Map.of("action", "RISK_EVALUATION_RECORDED"));
    assertThat(filtered.data()).hasSize(3);
    assertThat(
            post(
                    "listAuditEntries",
                    Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST"),
                    Map.of())
                .status())
        .isEqualTo(403);
    assertThat(
            post(
                    "verifyAuditChain",
                    Tokens.user(UUID.randomUUID(), tenant, "t", "TENANT_ADMIN"),
                    Map.of())
                .status())
        .isEqualTo(403);

    Reply valid = post("verifyAuditChain", auditor, Map.of());
    assertThat(valid.data().get("valid").asBoolean()).isTrue();
    assertThat(valid.data().get("checked").asLong()).isEqualTo(3);

    // Tamper with seq 2 the only way possible: as the superuser, with the append-only trigger
    // disabled.
    try (Connection admin =
        DriverManager.getConnection(
            Infra.POSTGRES.getJdbcUrl(),
            Infra.POSTGRES.getUsername(),
            Infra.POSTGRES.getPassword())) {
      admin
          .createStatement()
          .execute("ALTER TABLE cases.audit_log DISABLE TRIGGER trg_audit_no_update");
      admin
          .createStatement()
          .executeUpdate(
              "UPDATE cases.audit_log SET after_state = jsonb_set(after_state, '{score}', '99') WHERE tenant_id = '"
                  + tenant
                  + "' AND seq = 2");
      admin
          .createStatement()
          .execute("ALTER TABLE cases.audit_log ENABLE TRIGGER trg_audit_no_update");
    }
    Reply broken = post("verifyAuditChain", auditor, Map.of());
    assertThat(broken.status()).isEqualTo(200);
    assertThat(broken.data().get("valid").asBoolean()).isFalse();
    assertThat(broken.data().get("firstBrokenSeq").asLong()).isEqualTo(2);
    assertThat(broken.data().get("code").asString()).isEqualTo("AUDIT_CHAIN_BROKEN");
    assertThat(
            post("verifyAuditChain", auditor, Map.of("fromSeq", 3)).data().get("valid").asBoolean())
        .isTrue();

    // Nightly job (SERVICE, no tenantId): every pending chain; the broken one raises N-06 and stays
    // unverified.
    String job = Tokens.service("svc-scheduler-trigger", "cases.verifyAuditChain");
    Reply nightly = post("verifyAuditChain", job, Map.of());
    assertThat(nightly.status()).as(nightly.body().toString()).isEqualTo(200);
    assertThat(nightly.data().get("valid").asBoolean()).isFalse();
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'notification.requested' AND envelope->'payload'->>'templateId' = 'N-06'",
                tenant))
        .isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT verified_seq FROM cases.audit_chain_heads WHERE tenant_id = ?",
                tenant))
        .isZero();
    UUID healthy = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(healthy, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    post("verifyAuditChain", job, Map.of());
    assertThat(
            count(
                healthy,
                "SELECT verified_seq FROM cases.audit_chain_heads WHERE tenant_id = ?",
                healthy))
        .isEqualTo(1);
  }

  void superuser(String sql) throws Exception {
    try (Connection admin =
        DriverManager.getConnection(
            Infra.POSTGRES.getJdbcUrl(),
            Infra.POSTGRES.getUsername(),
            Infra.POSTGRES.getPassword())) {
      admin.createStatement().execute(sql);
    }
  }

  @Test
  void fullReverificationFindsEditsToVerifiedRowsAndAForgedHeadHash_FR_AUD_03_M3()
      throws Exception {
    assertThat(
            io.aegispulse.cases.service.AuditLogService.fullVerificationDue(
                java.time.LocalDate.of(2026, 11, 29)))
        .isTrue(); // a Sunday
    assertThat(
            io.aegispulse.cases.service.AuditLogService.fullVerificationDue(
                java.time.LocalDate.of(2026, 11, 30)))
        .isFalse();
    UUID edited = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(edited, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    auditLog.verifyAll(false); // seq 1 becomes verified
    assertThat(
            count(
                edited,
                "SELECT verified_seq FROM cases.audit_chain_heads WHERE tenant_id = ?",
                edited))
        .isEqualTo(1);
    // An insider edits the already-verified row (trigger disabled, as only the superuser can).
    superuser("ALTER TABLE cases.audit_log DISABLE TRIGGER trg_audit_no_update");
    superuser(
        "UPDATE cases.audit_log SET after_state = jsonb_set(after_state, '{score}', '1') WHERE tenant_id = '"
            + edited
            + "' AND seq = 1");
    superuser("ALTER TABLE cases.audit_log ENABLE TRIGGER trg_audit_no_update");
    String n06 =
        "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND envelope->'payload'->>'templateId' = 'N-06'";
    auditLog.verifyAll(false);
    // Other tests leave deliberately broken chains, so judge this tenant only: the incremental run
    // never looks back at its verified entry ...
    assertThat(count(edited, n06, edited)).isZero();
    auditLog.verifyAll(true); // ... the weekly full run does
    assertThat(
            count(
                edited,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND envelope->'payload'->>'templateId' = 'N-06'",
                edited))
        .isGreaterThanOrEqualTo(1);

    // A rewritten head hash (rows intact) is a break at the head.
    UUID head = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(head, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    superuser(
        "UPDATE cases.audit_chain_heads SET last_hash = repeat('0', 64) WHERE tenant_id = '"
            + head
            + "'");
    Reply r =
        post(
            "verifyAuditChain",
            Tokens.user(UUID.randomUUID(), head, "t", "COMPLIANCE_AUDITOR"),
            Map.of());
    assertThat(r.data().get("valid").asBoolean()).as(r.body().toString()).isFalse();
    assertThat(r.data().get("firstBrokenSeq").asLong()).isEqualTo(1);
  }

  /** A forged entry at the head of the tenant's chain, inserted as the svc_cases DB role itself. */
  void forgeAtHead(UUID tenant, String alg, @Nullable String keyId, byte[] guessedKey) {
    inTenant(
        tenant,
        () -> {
          AuditRepository.Head head = auditRepo.head(tenant).orElseThrow();
          AuditRepository.Row draft =
              new AuditRepository.Row(
                  tenant,
                  head.lastSeq() + 1,
                  OffsetDateTime.now(java.time.ZoneOffset.UTC)
                      .truncatedTo(java.time.temporal.ChronoUnit.MICROS),
                  "USER",
                  UUID.randomUUID().toString(),
                  null,
                  "CASE_DISPOSITION_RECORDED",
                  "CASE",
                  UUID.randomUUID().toString(),
                  null,
                  null,
                  null,
                  null,
                  null,
                  "{\"disposition\":\"FALSE_POSITIVE\"}",
                  null,
                  head.lastHash(),
                  "",
                  alg,
                  keyId);
          String hash =
              AuditHash.SHA256.equals(alg)
                  ? AuditHash.hash(audit.hashedFields(draft), head.lastHash())
                  : AuditHash.hmac(audit.hashedFields(draft), head.lastHash(), guessedKey);
          auditRepo.insert(
              new AuditRepository.Row(
                  draft.tenantId(),
                  draft.seq(),
                  draft.occurredAt(),
                  draft.actorType(),
                  draft.actorId(),
                  null,
                  draft.action(),
                  draft.subjectType(),
                  draft.subjectId(),
                  null,
                  null,
                  null,
                  null,
                  null,
                  draft.afterJson(),
                  null,
                  head.lastHash(),
                  hash,
                  alg,
                  keyId));
          return true;
        });
  }

  @Test
  void theDbRoleCannotForgeAWellFormedEntryAndLegacyEntriesStillVerify_FR_AUD_01_ADR_0019()
      throws Exception {
    String auditorOf = "COMPLIANCE_AUDITOR";
    // 1. Unkeyed forgery: a correctly SHA-256-hashed entry appended by the svc_cases role.
    UUID plain = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(plain, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    forgeAtHead(plain, AuditHash.SHA256, null, new byte[0]);
    Reply r1 =
        post("verifyAuditChain", Tokens.user(UUID.randomUUID(), plain, "t", auditorOf), Map.of());
    assertThat(r1.data().get("valid").asBoolean()).as(r1.body().toString()).isFalse();
    assertThat(r1.data().get("firstBrokenSeq").asLong()).isEqualTo(2);

    // 2. Keyed forgery under the current key id without the key.
    UUID keyed = UUID.randomUUID();
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(keyed, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    forgeAtHead(keyed, AuditHash.HMAC_SHA256, "it-1", new byte[32]);
    Reply r2 =
        post("verifyAuditChain", Tokens.user(UUID.randomUUID(), keyed, "t", auditorOf), Map.of());
    assertThat(r2.data().get("valid").asBoolean()).isFalse();
    assertThat(r2.data().get("firstBrokenSeq").asLong()).isEqualTo(2);

    // 3. A chain from before the cutover: its unkeyed entry verifies, keyed entries follow, and an
    //    unkeyed entry above the cutover is refused.
    UUID legacy = UUID.randomUUID();
    inTenant(
        legacy,
        () -> {
          AuditRepository.Row draft =
              new AuditRepository.Row(
                  legacy,
                  1,
                  OffsetDateTime.parse("2026-11-20T10:00:00Z"),
                  "SYSTEM",
                  "aegispulse-cases",
                  null,
                  "CASE_OPENED",
                  "CASE",
                  UUID.randomUUID().toString(),
                  null,
                  null,
                  null,
                  null,
                  null,
                  "{\"status\":\"OPEN\"}",
                  null,
                  AuditHash.GENESIS,
                  "",
                  AuditHash.SHA256,
                  null);
          String hash = AuditHash.hash(audit.hashedFields(draft), AuditHash.GENESIS);
          auditRepo.insert(
              new AuditRepository.Row(
                  legacy,
                  1,
                  draft.occurredAt(),
                  "SYSTEM",
                  "aegispulse-cases",
                  null,
                  "CASE_OPENED",
                  "CASE",
                  draft.subjectId(),
                  null,
                  null,
                  null,
                  null,
                  null,
                  draft.afterJson(),
                  null,
                  AuditHash.GENESIS,
                  hash,
                  AuditHash.SHA256,
                  null));
          return true;
        });
    superuser(
        "INSERT INTO cases.audit_chain_cutover (tenant_id, last_unkeyed_seq) VALUES ('"
            + legacy
            + "', 1)");
    post(
        "recordRiskEvaluation",
        SAGA,
        evaluation(legacy, UUID.randomUUID(), UUID.randomUUID(), 5, null));
    String auditor = Tokens.user(UUID.randomUUID(), legacy, "t", auditorOf);
    Reply ok = post("verifyAuditChain", auditor, Map.of());
    assertThat(ok.data().get("valid").asBoolean()).as(ok.body().toString()).isTrue();
    assertThat(ok.data().get("checked").asLong()).isEqualTo(2);
    forgeAtHead(legacy, AuditHash.SHA256, null, new byte[0]);
    Reply bad = post("verifyAuditChain", auditor, Map.of());
    assertThat(bad.data().get("valid").asBoolean()).isFalse();
    assertThat(bad.data().get("firstBrokenSeq").asLong()).isEqualTo(3);
    // The service role cannot move the cutover.
    assertThat(
            org.assertj.core.api.Assertions.catchThrowable(() ->
                inTenant(
                    legacy,
                    () ->
                        jdbc.sql(
                                "UPDATE cases.audit_chain_cutover SET last_unkeyed_seq = 99 WHERE tenant_id = ?")
                            .param(legacy)
                            .update())))
        .isNotNull();
  }

  // ── FR-CASE-05..08: case work ────────────────────────────────────────────────────────────────

  UUID caseFor(UUID tenant, int score) throws Exception {
    Reply r =
        post(
            "recordRiskEvaluation",
            SAGA,
            evaluation(tenant, UUID.randomUUID(), UUID.randomUUID(), score, null));
    return UUID.fromString(r.data().get("caseId").asString());
  }

  @Test
  void listGetTimelineAssignAndNotesAreTenantScopedAndVersioned_FR_CASE_05_FR_CASE_07()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID escalated = caseFor(tenant, 80);
    UUID cleared = caseFor(tenant, 71);
    String viewer = Tokens.user(UUID.randomUUID(), tenant, "t", "VIEWER");
    String analyst = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    Reply all = post("listCases", viewer, Map.of());
    assertThat(all.data()).hasSize(2);
    Reply onlyCleared = post("listCases", viewer, Map.of("status", "CLEARED"));
    assertThat(onlyCleared.data()).hasSize(1);
    assertThat(onlyCleared.data().get(0).get("id").asString()).isEqualTo(cleared.toString());
    Reply paged = post("listCases", viewer, Map.of("limit", 1));
    Reply page2 =
        post(
            "listCases",
            viewer,
            Map.of("limit", 1, "cursor", paged.body().path("meta").path("nextCursor").asString()));
    assertThat(page2.data().get(0).get("id").asString())
        .isNotEqualTo(paged.data().get(0).get("id").asString());

    Reply detail = post("getCase", viewer, Map.of("caseId", escalated.toString()));
    assertThat(detail.data().get("status").asString()).isEqualTo("ESCALATED");
    assertThat(detail.data().get("latestPolicyEvaluation").get("policyScore").asInt())
        .isEqualTo(80);
    assertThat(detail.data().get("latestPolicyEvaluation").get("factors")).isNotEmpty();
    Reply timeline = post("getCaseTimeline", viewer, Map.of("caseId", escalated.toString()));
    assertThat(timeline.data().get("transitions")).hasSize(4);
    assertThat(timeline.data().get("evidence")).hasSize(2);
    Reply foreign =
        post(
            "getCase",
            Tokens.user(UUID.randomUUID(), UUID.randomUUID(), "o", "VIEWER"),
            Map.of("caseId", escalated.toString()));
    assertThat((Object) foreign.status()).isEqualTo(404);
    assertThat(foreign.code()).isEqualTo("CASE_NOT_FOUND");

    int version = detail.data().get("version").asInt();
    UUID assignee = UUID.randomUUID();
    Reply stale =
        post(
            "assignCase",
            analyst,
            Map.of(
                "caseId",
                escalated.toString(),
                "assigneeUserId",
                assignee.toString(),
                "expectedVersion",
                version - 1));
    assertThat(stale.code()).isEqualTo("CASE_CONFLICT");
    Reply assigned =
        post(
            "assignCase",
            analyst,
            Map.of(
                "caseId",
                escalated.toString(),
                "assigneeUserId",
                assignee.toString(),
                "expectedVersion",
                version));
    assertThat(assigned.data().get("assigneeUserId").asString()).isEqualTo(assignee.toString());
    assertThat(assigned.data().get("version").asInt()).isEqualTo(version + 1);
    assertThat(
            post(
                    "assignCase",
                    viewer,
                    Map.of(
                        "caseId",
                        escalated.toString(),
                        "assigneeUserId",
                        assignee.toString(),
                        "expectedVersion",
                        version + 1))
                .status())
        .isEqualTo(403);

    Reply note =
        post(
            "addCaseNote",
            analyst,
            Map.of(
                "caseId",
                escalated.toString(),
                "body",
                "Counterparty matches the sanctions list alias."));
    assertThat(note.status()).isEqualTo(201);
    assertThat(
            java.time.Duration.between(
                    java.time.Instant.parse(note.data().get("createdAt").asString()),
                    java.time.Instant.parse(note.data().get("lockedAt").asString()))
                .toMinutes())
        .isEqualTo(15);
    assertThat(
            post(
                    "addCaseNote",
                    analyst,
                    Map.of("caseId", escalated.toString(), "body", "x".repeat(4001)))
                .status())
        .isEqualTo(422);
    assertThat(
            post(
                    "listCases",
                    Tokens.user(UUID.randomUUID(), tenant, "t", "COMPLIANCE_AUDITOR"),
                    Map.of())
                .status())
        .isEqualTo(403);
    assertChainValid(tenant);
  }

  @Test
  void dispositionsEnforceFourEyesAreIdempotentAndResolve_FR_CASE_06() throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID caseId = caseFor(tenant, 88);
    UUID a = UUID.randomUUID();
    String analystA = Tokens.user(a, tenant, "t", "ANALYST");
    String analystB = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    String rationale = "Counterparty confirmed on the OFAC list; wire to a sanctioned bank.";
    assertThat(
            post(
                    "recordDisposition",
                    analystA,
                    Map.of(
                        "caseId",
                        caseId.toString(),
                        "disposition",
                        "TRUE_POSITIVE",
                        "rationale",
                        "too short"))
                .status())
        .isEqualTo(422);
    Reply review =
        post(
            "recordDisposition",
            analystA,
            Map.of(
                "caseId",
                caseId.toString(),
                "disposition",
                "NEEDS_REVIEW",
                "rationale",
                rationale));
    assertThat(review.status()).isEqualTo(201);
    assertThat(review.data().get("case").get("status").asString()).isEqualTo("ESCALATED");
    assertThat(review.data().get("case").get("pendingDisposition").asString())
        .isEqualTo("NEEDS_REVIEW");
    Reply self =
        post(
            "recordDisposition",
            analystA,
            Map.of(
                "caseId",
                caseId.toString(),
                "disposition",
                "TRUE_POSITIVE",
                "rationale",
                rationale));
    assertThat(self.code()).isEqualTo("CASE_FOUR_EYES_REQUIRED");
    Map<String, Object> body =
        Map.of(
            "caseId",
            caseId.toString(),
            "disposition",
            "TRUE_POSITIVE",
            "rationale",
            rationale + " Second review.");
    Reply finalB = post("recordDisposition", analystB, body);
    assertThat(finalB.status()).isEqualTo(201);
    assertThat(finalB.data().get("case").get("status").asString()).isEqualTo("RESOLVED");
    assertThat(finalB.data().get("case").get("pendingDisposition").isNull()).isTrue();
    assertThat(finalB.data().get("disposition").get("modelVersions").get(0).asString())
        .isEqualTo("risk-heuristic-v1.0.0");
    assertThat(finalB.data().get("disposition").get("ruleVersions").get(0).asString())
        .isEqualTo("policy-v1.0.0");
    Reply repeat = post("recordDisposition", analystB, body);
    assertThat(repeat.data().get("disposition").get("id").asString())
        .isEqualTo(finalB.data().get("disposition").get("id").asString());
    assertThat(
            count(tenant, "SELECT count(*) FROM cases.case_dispositions WHERE case_id = ?", caseId))
        .isEqualTo(2);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'case.disposition.recorded'",
                tenant))
        .isEqualTo(2);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.outbox_events WHERE tenant_id = ? AND routing_key = 'case.resolved'",
                tenant))
        .isEqualTo(1);
    assertChainValid(tenant);
  }

  @Test
  void anIdempotencyKeyIsScopedToTheAnalystAndCaseAndRejectsADifferentBody_FR_CASE_06()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID caseX = caseFor(tenant, 88);
    UUID caseY = caseFor(tenant, 88);
    String analystA = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    String analystB = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    String key = UUID.randomUUID().toString();
    String rationaleA = "Analyst A: counterparty needs a second look before closing.";
    String rationaleB = "Analyst B: unrelated case, independent review requested here.";
    Reply a =
        post(
            "recordDisposition",
            analystA,
            Map.of(
                "caseId", caseX.toString(), "disposition", "NEEDS_REVIEW", "rationale", rationaleA),
            null,
            key);
    assertThat(a.status()).as(a.body().toString()).isEqualTo(201);
    // Same client key, other analyst, other case: a separate disposition, never A's.
    Reply b =
        post(
            "recordDisposition",
            analystB,
            Map.of(
                "caseId", caseY.toString(), "disposition", "NEEDS_REVIEW", "rationale", rationaleB),
            null,
            key);
    assertThat(b.status()).as(b.body().toString()).isEqualTo(201);
    assertThat(b.data().get("disposition").get("id").asString())
        .isNotEqualTo(a.data().get("disposition").get("id").asString());
    assertThat(b.data().get("disposition").get("caseId").asString()).isEqualTo(caseY.toString());
    assertThat(b.data().get("disposition").get("rationale").asString()).isEqualTo(rationaleB);
    // Same analyst, same key, different body: refused, nothing recorded.
    Reply reused =
        post(
            "recordDisposition",
            analystA,
            Map.of(
                "caseId",
                caseX.toString(),
                "disposition",
                "NEEDS_REVIEW",
                "rationale",
                rationaleA + " Edited."),
            null,
            key);
    assertThat(reused.status()).isEqualTo(409);
    assertThat(reused.code()).isEqualTo("IDEMPOTENCY_KEY_REUSED");
    // Exact repeat: the original disposition.
    Reply repeat =
        post(
            "recordDisposition",
            analystA,
            Map.of(
                "caseId", caseX.toString(), "disposition", "NEEDS_REVIEW", "rationale", rationaleA),
            null,
            key);
    assertThat(repeat.data().get("disposition").get("id").asString())
        .isEqualTo(a.data().get("disposition").get("id").asString());
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.case_dispositions WHERE tenant_id = ?", tenant))
        .isEqualTo(2);
    assertChainValid(tenant);
  }

  @Test
  void oneAnalystCannotBothFlagAndFinalizeConcurrently_FR_CASE_06_four_eyes() throws Exception {
    // Security review M-2: NEEDS_REVIEW and a final disposition from the same analyst, at once.
    // Whichever
    // commits first, the other must be refused (four-eyes, or the case is no longer open for it).
    UUID tenant = UUID.randomUUID();
    String analyst = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    String rationale = "Counterparty matches a sanctions alias; needs a second reviewer.";
    ExecutorService pool = Executors.newFixedThreadPool(2);
    try {
      for (int round = 0; round < 8; round++) {
        UUID caseId = caseFor(tenant, 88);
        java.util.concurrent.CountDownLatch go = new java.util.concurrent.CountDownLatch(1);
        List<Future<Reply>> fs = new ArrayList<>();
        for (String d : List.of("NEEDS_REVIEW", "TRUE_POSITIVE")) {
          fs.add(
              pool.submit(() -> {
                go.await();
                return post(
                    "recordDisposition",
                    analyst,
                    Map.of("caseId", caseId.toString(), "disposition", d, "rationale", rationale));
              }));
        }
        go.countDown();
        List<Integer> statuses = new ArrayList<>();
        for (Future<Reply> f : fs) {
          statuses.add(f.get().status());
        }
        assertThat(statuses).as("round %d", round).containsExactlyInAnyOrder(201, 409);
        // Never RESOLVED by one analyst alone after flagging it for review.
        long resolvedWithPendingReview =
            count(
                tenant,
                "SELECT count(*) FROM cases.cases WHERE id = ? AND status = 'RESOLVED'"
                    + " AND EXISTS (SELECT 1 FROM cases.case_dispositions WHERE case_id = ? AND disposition = 'NEEDS_REVIEW')",
                caseId,
                caseId);
        assertThat(resolvedWithPendingReview).as("round %d", round).isZero();
      }
    } finally {
      pool.shutdown();
    }
    assertChainValid(tenant);
  }

  @Test
  void concurrentFinalDispositionsOneWinsNoDuplicateAudit_FR_CASE_07() throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID caseId = caseFor(tenant, 85);
    ExecutorService pool = Executors.newFixedThreadPool(2);
    List<Future<Reply>> fs = new ArrayList<>();
    for (int i = 0; i < 2; i++) {
      String token = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
      fs.add(
          pool.submit(() ->
              post(
                  "recordDisposition",
                  token,
                  Map.of(
                      "caseId",
                      caseId.toString(),
                      "disposition",
                      "FALSE_POSITIVE",
                      "rationale",
                      "Known payroll counterparty; benign pattern."))));
    }
    List<Integer> statuses = new ArrayList<>();
    for (Future<Reply> f : fs) {
      statuses.add(f.get().status());
    }
    pool.shutdown();
    assertThat(statuses).containsExactlyInAnyOrder(201, 409);
    assertThat(
            count(tenant, "SELECT count(*) FROM cases.case_dispositions WHERE case_id = ?", caseId))
        .isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.audit_log WHERE tenant_id = ? AND action = 'CASE_DISPOSITION_RECORDED'",
                tenant))
        .isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.case_transitions WHERE case_id = ? AND to_status = 'RESOLVED'",
                caseId))
        .isEqualTo(1);
    assertChainValid(tenant);
  }

  @Test
  void reevaluationAndEvidenceRerunPolicyAndResolvedCasesSpawnCorrelated_FR_CASE_08()
      throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID caseId = caseFor(tenant, 72); // CLEARED HIGH
    String analyst = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    Reply re =
        post(
            "requestReevaluation",
            analyst,
            Map.of("caseId", caseId.toString(), "reason", "new information from the RM"));
    assertThat(re.data().get("status").asString()).isEqualTo("CLEARED");
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.policy_evaluations WHERE case_id = ?", caseId))
        .isEqualTo(2);

    String saga = Tokens.service("svc-orchestrator", "cases.attachEvidence");
    String critical = UUID.randomUUID().toString();
    Map<String, Object> attach =
        Map.of(
            "tenantId",
            tenant.toString(),
            "caseId",
            caseId.toString(),
            "items",
            List.of(
                Map.of(
                    "evidenceType",
                    "EVENT",
                    "evidenceRef",
                    critical,
                    "finalSeverity",
                    "CRITICAL")));
    Reply first = post("attachEvidence", saga, attach);
    assertThat(first.data().get("attached").asInt()).isEqualTo(1);
    assertThat(first.data().get("reevaluationTriggered").asBoolean()).isTrue();
    Map<String, Object> after =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT status, severity, policy_score FROM cases.cases WHERE id = ?")
                    .param(caseId)
                    .query()
                    .singleRow());
    assertThat(after)
        .containsEntry("status", "ESCALATED")
        .containsEntry("severity", "CRITICAL")
        .containsEntry("policy_score", 97);
    Reply dup = post("attachEvidence", saga, attach);
    assertThat(dup.data().get("duplicates").asInt()).isEqualTo(1);
    assertThat(dup.data().get("reevaluationTriggered").asBoolean()).isFalse();

    String b = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    post(
        "recordDisposition",
        b,
        Map.of(
            "caseId",
            caseId.toString(),
            "disposition",
            "TRUE_POSITIVE",
            "rationale",
            "Confirmed against the regulator's notice."));
    Reply onResolved =
        post(
            "attachEvidence",
            saga,
            Map.of(
                "tenantId",
                tenant.toString(),
                "caseId",
                caseId.toString(),
                "items",
                List.of(
                    Map.of(
                        "evidenceType",
                        "EVENT",
                        "evidenceRef",
                        UUID.randomUUID().toString(),
                        "finalSeverity",
                        "HIGH"))));
    UUID correlated = UUID.fromString(onResolved.data().get("newCaseId").asString());
    Map<String, Object> c =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT case_type, previous_case_id, status FROM cases.cases WHERE id = ?")
                    .param(correlated)
                    .query()
                    .singleRow());
    assertThat(c)
        .containsEntry("case_type", "CORRELATED")
        .containsEntry("previous_case_id", caseId);
    assertThat(c.get("status")).isIn("CLEARED", "ESCALATED");
    assertThat(post("attachEvidence", analyst, attach).status()).isEqualTo(403);
    assertChainValid(tenant);
  }

  @Test
  void frCor02ReevaluateOpenCasesAttachesTheTriggerAndReevaluatesOncePerEvent() throws Exception {
    UUID tenant = UUID.randomUUID();
    UUID watched = UUID.randomUUID();
    UUID other = UUID.randomUUID();
    String opener = Tokens.service("svc-orchestrator", "cases.openCase");
    UUID docCase =
        UUID.fromString(
            post(
                    "openCase",
                    opener,
                    Map.of(
                        "tenantId",
                        tenant.toString(),
                        "caseType",
                        "DOCUMENT_RISK",
                        "severity",
                        "HIGH",
                        "triggerEventId",
                        UUID.randomUUID().toString(),
                        "primaryEntityIds",
                        List.of(watched.toString()),
                        "openIdempotencyKey",
                        "doc-risk:" + UUID.randomUUID()))
                .data()
                .get("id")
                .asString());
    // Settle it to CLEARED the way the enrichment deadline would, so a re-evaluation has to move
    // it.
    inTenant(
        tenant,
        () ->
            jdbc.sql("UPDATE cases.cases SET status = 'CLEARED' WHERE id = ?")
                .param(docCase)
                .update());
    String saga = Tokens.service("svc-orchestrator", "cases.reevaluateOpenCases");
    UUID trigger = UUID.randomUUID();
    Map<String, Object> body =
        Map.of(
            "tenantId", tenant.toString(),
            "entityIds", List.of(watched.toString(), other.toString()),
            "triggerEventId", trigger.toString(),
            "triggerFinalSeverity", "CRITICAL");
    Reply first = post("reevaluateOpenCases", saga, body);
    assertThat(first.status()).as(first.body().toString()).isEqualTo(200);
    assertThat(first.data().get("matchedCases").asInt()).isEqualTo(1);
    assertThat(first.data().get("reevaluatedCases").asInt()).isEqualTo(1);
    assertThat(first.data().get("truncated").asBoolean()).isFalse();
    assertThat(first.data().get("entitiesWithOpenCases").get(0).asString())
        .isEqualTo(watched.toString());
    assertThat(first.data().get("entitiesWithOpenCases").size()).isEqualTo(1);
    assertThat(
            count(
                tenant,
                "SELECT count(*) FROM cases.case_evidence WHERE case_id = ? AND evidence_type = 'EVENT'"
                    + " AND final_severity = 'CRITICAL'",
                docCase))
        .isEqualTo(1);
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.policy_evaluations WHERE case_id = ?", docCase))
        .isEqualTo(1);
    String status =
        inTenant(
            tenant,
            () ->
                jdbc.sql("SELECT status FROM cases.cases WHERE id = ?")
                    .param(docCase)
                    .query(String.class)
                    .single());
    assertThat(status).isIn("CLEARED", "ESCALATED");

    // A redelivery of the same trigger changes nothing.
    Reply again = post("reevaluateOpenCases", saga, body);
    assertThat(again.data().get("reevaluatedCases").asInt()).isZero();
    assertThat(
            count(
                tenant, "SELECT count(*) FROM cases.policy_evaluations WHERE case_id = ?", docCase))
        .isEqualTo(1);
    // Only entities of open cases count; another tenant sees none of them; users may not call it.
    Reply none =
        post(
            "reevaluateOpenCases",
            saga,
            Map.of(
                "tenantId", UUID.randomUUID().toString(),
                "entityIds", List.of(watched.toString()),
                "triggerEventId", trigger.toString(),
                "triggerFinalSeverity", "HIGH"));
    assertThat(none.data().get("matchedCases").asInt()).isZero();
    assertThat(none.data().get("entitiesWithOpenCases").size()).isZero();
    String analyst = Tokens.user(UUID.randomUUID(), tenant, "t", "ANALYST");
    assertThat(post("reevaluateOpenCases", analyst, body).status()).isEqualTo(403);
    Map<String, Object> medium = new java.util.HashMap<>(body);
    medium.put("triggerFinalSeverity", "MEDIUM");
    assertThat(post("reevaluateOpenCases", saga, medium).status()).isEqualTo(422);
    assertChainValid(tenant);
  }
}
