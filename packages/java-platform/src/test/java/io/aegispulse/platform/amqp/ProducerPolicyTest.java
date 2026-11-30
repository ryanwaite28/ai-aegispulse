package io.aegispulse.platform.amqp;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

/** ADR-0018: the same producer rule as the TS and Python kits. */
class ProducerPolicyTest {
  private final ProducerPolicy policy =
      new ProducerPolicy(
          Map.of(
              "registry.user.changed", Set.of("svc_registry"),
              "case.opened", Set.of("svc_cases")),
          Set.of("svc_events"));

  @Test
  void basePrincipalStripsEnvironmentSuffixes() {
    assertThat(ProducerPolicy.basePrincipal("svc_cases-dev")).isEqualTo("svc_cases");
    assertThat(ProducerPolicy.basePrincipal("svc_data_intel")).isEqualTo("svc_data_intel");
    assertThat(ProducerPolicy.basePrincipal("guest")).isEqualTo("guest");
  }

  @Test
  void originalDeliveriesAreAttributedToUserIdAndIgnoreTheHeader() {
    assertThat(policy.effectiveProducer("svc_cases", "svc_registry", "svc_events"))
        .isEqualTo("svc_registry");
    assertThat(policy.effectiveProducer("svc_cases", "svc_files", "svc_registry"))
        .isEqualTo("svc_files");
  }

  @Test
  void theHeaderIsTrustedOnlyFromSelfOrAReplayer() {
    assertThat(policy.effectiveProducer("svc_cases", "svc_cases", "svc_registry"))
        .isEqualTo("svc_registry");
    assertThat(policy.effectiveProducer("svc_cases-dev", "svc_cases-dev", "svc_registry-dev"))
        .isEqualTo("svc_registry");
    assertThat(policy.effectiveProducer("svc_cases", "svc_events", "svc_registry", "dl-1"))
        .isEqualTo("svc_registry");
    // M-1: the replayer vouching for someone else without naming the dead letter is nobody.
    assertThat(policy.effectiveProducer("svc_cases", "svc_events", "svc_registry")).isEmpty();
    assertThat(policy.effectiveProducer("svc_cases", "svc_cases", null)).isEqualTo("svc_cases");
  }

  @Test
  void noUserIdIsNoProducerAndOnlyTheContractsProducersAreAllowed() {
    assertThat(policy.effectiveProducer("svc_cases", null, "svc_registry")).isEmpty();
    assertThat(policy.allowed("", "registry.user.changed")).isFalse();
    assertThat(policy.allowed("svc_registry", "registry.user.changed")).isTrue();
    assertThat(policy.allowed("svc_cases", "registry.user.changed")).isFalse();
    assertThat(policy.allowed("svc_registry", "unknown.event")).isFalse();
  }

  @Test
  void routingKeyMustEqualEventTypeOnEventExchanges() {
    assertThat(
            ProducerPolicy.routingMatches(
                "aegispulse.domain", "registry.user.changed", "registry.user.changed"))
        .isTrue();
    assertThat(
            ProducerPolicy.routingMatches(
                "aegispulse.intelligence", "ops.audit.file_deleted", "doc.file.ready"))
        .isFalse();
    assertThat(ProducerPolicy.routingMatches("", "cases.audit-ingest.q", "registry.user.changed"))
        .isTrue();
  }

  @Test
  void loadsTheRealContract() {
    ProducerPolicy real = ProducerPolicy.fromContract(JsonMapper.builder().build());
    assertThat(real.producersOf("txn.submitted")).containsExactly("svc_ingestion");
    assertThat(real.producersOf("registry.user.changed")).containsExactly("svc_registry");
    assertThat(real.effectiveProducer("svc_cases", "svc_events", "svc_registry", "dl-1"))
        .isEqualTo("svc_registry");
  }
}
