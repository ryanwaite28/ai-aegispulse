package io.aegispulse.cases.domain;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/** Security review M-4 (NFR-08): what an ingested event may leave in the immutable audit log. */
class AuditSubjectsTest {
  @Test
  void keepsIdsEnumsAndFieldListsReducesFreeTextToLengthAndDropsTheRest_FR_AUD_02() {
    Map<String, @Nullable Object> payload = new LinkedHashMap<>();
    payload.put("userId", "u-1");
    payload.put("changedFields", List.of("roles"));
    payload.put("reason", "Customer Jane Doe, acct 12345678, asked to close");
    payload.put("email", "jane@example.com"); // a field a producer added later
    payload.put("displayName", "Jane Doe");
    Map<String, @Nullable Object> after = AuditSubjects.afterState(payload);
    assertThat(after)
        .containsEntry("userId", "u-1")
        .containsEntry("changedFields", List.of("roles"))
        .containsEntry("reasonLength", 48)
        .containsEntry("omittedFields", List.of("displayName", "email"))
        .doesNotContainKeys("reason", "email", "displayName");
    assertThat(after.toString()).doesNotContain("Jane", "12345678", "example.com");
  }

  @Test
  void beforeAfterKeepOnlyEnumValuedState_FR_AUD_02() {
    Map<String, @Nullable Object> payload = new LinkedHashMap<>();
    payload.put("eventId", "e-1");
    payload.put("justification", "Analyst note naming a person");
    payload.put(
        "before", Map.of("sensitivity", "CONFIDENTIAL", "final_severity", "HIGH", "note", "x"));
    payload.put("after", Map.of("sensitivity", "INTERNAL", "final_severity", "MEDIUM"));
    Map<String, @Nullable Object> after = AuditSubjects.afterState(payload);
    assertThat(after.get("before"))
        .isEqualTo(Map.of("sensitivity", "CONFIDENTIAL", "final_severity", "HIGH"));
    assertThat(after).containsEntry("justificationLength", 28).doesNotContainKey("justification");
  }
}
