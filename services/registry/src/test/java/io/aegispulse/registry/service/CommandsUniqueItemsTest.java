package io.aegispulse.registry.service;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.validation.Validation;
import jakarta.validation.Validator;
import jakarta.validation.ValidatorFactory;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;

/**
 * NFR-08: the registry inputs whose arrays are {@code uniqueItems} in registry.internal.yaml refuse
 * an exact duplicate (422 through the bean-validation advice) instead of folding it.
 */
class CommandsUniqueItemsTest {
  private static final ValidatorFactory FACTORY = Validation.buildDefaultValidatorFactory();
  private static final Validator VALIDATOR = FACTORY.getValidator();

  @AfterAll
  static void close() {
    FACTORY.close();
  }

  private static List<String> violations(Object command) {
    return VALIDATOR.validate(command).stream().map(v -> v.getPropertyPath().toString()).toList();
  }

  @Test
  void fr_ten_01_tenant_high_risk_countries_are_unique() {
    var dup =
        new Commands.UpdateTenantSettings(
            java.util.UUID.randomUUID(), null, List.of("IR", "IR"), null, null);
    assertThat(violations(dup)).contains("highRiskCountries");
  }

  @Test
  void fr_ten_05_user_roles_are_unique() {
    var dup = new Commands.CreateUser("a@example.com", "A", List.of("ANALYST", "ANALYST"), "pw");
    assertThat(violations(dup)).contains("roles");
    var ok = new Commands.CreateUser("a@example.com", "A", List.of("ANALYST", "VIEWER"), "pw");
    assertThat(violations(ok)).doesNotContain("roles");
  }

  @Test
  void fr_ent_01_entity_aliases_are_unique() {
    var dup =
        new Commands.CreateEntity(
            "ACME",
            io.aegispulse.registry.domain.Entity.Type.ORGANIZATION,
            null,
            null,
            null,
            List.of("Acme", "Acme"));
    assertThat(violations(dup)).contains("aliases");
  }
}
