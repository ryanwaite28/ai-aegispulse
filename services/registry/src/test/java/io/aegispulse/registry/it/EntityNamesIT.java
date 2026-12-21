package io.aegispulse.registry.it;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** FR-NOTIF-02: getEntityNames gives the dispatcher names a push may carry, and nothing else. */
class EntityNamesIT extends RegistryIt {
  static final String SVC = Tokens.service("svc-orchestrator", "registry.getEntityNames");

  @Test
  void FR_NOTIF_02_namesOfOneTenantNeverAPersonOrCounterparty() {
    Team t = team("names-it");
    Team other = team("names-it-other");
    String org = entity(t, "ACME Holdings, Inc.", "ORGANIZATION");
    String agency = entity(t, "Securities Regulator", "AGENCY");
    String person = entity(t, "Jane Example", "PERSON");
    String counterparty = entity(t, "Globex Clearing S.A.", "COUNTERPARTY");
    String foreign = entity(other, "Other Tenant Corp", "ORGANIZATION");
    String unknown = UUID.randomUUID().toString();

    Map<String, Object> body =
        Map.of(
            "tenantId",
            t.tenantId(),
            "entityIds",
            List.of(org, agency, person, counterparty, foreign, unknown));
    Reply r = post("getEntityNames", SVC, body);
    assertThat(r.status()).isEqualTo(200);
    Map<String, JsonNode> byId = new HashMap<>();
    for (JsonNode n : r.data().get("names")) {
      byId.put(n.get("entityId").asString(), n.get("displayName"));
    }
    // The other tenant's entity and an unknown id are left out.
    assertThat(byId.keySet()).containsExactlyInAnyOrder(org, agency, person, counterparty);
    assertThat(byId.get(org).asString()).isEqualTo("ACME Holdings, Inc.");
    assertThat(byId.get(agency).asString()).isEqualTo("Securities Regulator");
    assertThat(byId.get(person).isNull()).isTrue();
    assertThat(byId.get(counterparty).isNull()).isTrue();
    assertThat(r.body().toString()).doesNotContain("Jane Example").doesNotContain("Globex");
  }

  @Test
  void FR_NOTIF_02_onlyTheOrchestratorsServiceTokenMayAsk() {
    Team t = team("names-it-authz");
    String org = entity(t, "Initech Securities", "ORGANIZATION");
    Map<String, Object> body = Map.of("tenantId", t.tenantId(), "entityIds", List.of(org));
    assertThat(post("getEntityNames", t.ta(), body).status()).isEqualTo(403); // a user token
    assertThat(
            post("getEntityNames", Tokens.service("svc-files", "registry.getTenantSettings"), body)
                .status())
        .isEqualTo(403); // a service without the act[] entry
    Map<String, Object> tooMany =
        Map.of(
            "tenantId",
            t.tenantId(),
            "entityIds",
            java.util.stream.IntStream.range(0, 51)
                .mapToObj(i -> UUID.randomUUID().toString())
                .toList());
    assertThat(post("getEntityNames", SVC, tooMany).status()).isEqualTo(422);
  }

  private String entity(Team t, String name, String type) {
    return post("createEntity", t.analyst(), Map.of("name", name, "entityType", type))
        .data()
        .get("id")
        .asString();
  }
}
