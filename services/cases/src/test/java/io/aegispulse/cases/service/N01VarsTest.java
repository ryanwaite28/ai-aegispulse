package io.aegispulse.cases.service;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class N01VarsTest {
  private static final UUID CASE = UUID.fromString("1c9e0f4a-7a33-4b44-9c6d-7e8f9a0b1c2d");

  @Test
  void FR_NOTIF_02_theFirstPrimaryEntityGoesAsItsIdNeverAsAName() {
    var vars =
        PolicyEvaluationService.n01Vars(
            CASE,
            "AP-2026-000001",
            "TRANSACTION_RISK",
            List.of("5d2a8c1e-3f4b-4c6d-8e9f-0a1b2c3d4e5f", "6e3b9d2f-4a5c-4d7e-9f0a-1b2c3d4e5f60"),
            85);
    assertThat(vars)
        .containsEntry("entityId", "5d2a8c1e-3f4b-4c6d-8e9f-0a1b2c3d4e5f")
        .containsEntry("caseId", CASE.toString())
        .containsEntry("policyScore", 85)
        .doesNotContainKey("entityName");
  }

  @Test
  void FR_NOTIF_02_aCaseWithoutAnEntitySaysSo() {
    var vars =
        PolicyEvaluationService.n01Vars(CASE, "AP-2026-000002", "DOCUMENT_RISK", List.of(), 90);
    assertThat(vars).containsEntry("entityName", "no entity").doesNotContainKey("entityId");
  }
}
