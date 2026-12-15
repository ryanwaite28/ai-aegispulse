package io.aegispulse.platform.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.OffsetDateTime;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.exc.MismatchedInputException;
import tools.jackson.databind.json.JsonMapper;

/** Phase 17 (Schemathesis run 4): values are read as the contract types them. */
class StrictJsonCoercionTest {

  record Window(OffsetDateTime to, UUID actorId, Integer limit, String reason) {}

  record Logout(String refreshToken) {}

  enum Status {
    ACTIVE
  }

  record Filter(Status status) {}

  private final JsonMapper json = StrictJsonCoercion.apply(JsonMapper.builder()).build();

  @Test
  void anEmptyStringIsNeverADateUuidNumberOrEnum() {
    for (String body :
        new String[] {
          "{\"to\":\"\"}", "{\"actorId\":\"\"}", "{\"limit\":\"\"}",
        }) {
      assertThatThrownBy(() -> json.readValue(body, Window.class))
          .as(body)
          .isInstanceOf(MismatchedInputException.class);
    }
    assertThatThrownBy(() -> json.readValue("{\"status\":\"\"}", Filter.class))
        .isInstanceOf(MismatchedInputException.class);
  }

  @Test
  void anEmptyStringIsStillAString() {
    assertThat(json.readValue("{\"reason\":\"\"}", Window.class).reason()).isEmpty();
  }

  @Test
  void aNumberOrBooleanIsNeverText() {
    for (String body :
        new String[] {
          "{\"refreshToken\":5}", "{\"refreshToken\":1.5}", "{\"refreshToken\":true}"
        }) {
      assertThatThrownBy(() -> json.readValue(body, Logout.class))
          .as(body)
          .isInstanceOf(MismatchedInputException.class);
    }
  }

  @Test
  void wellTypedValuesStillRead() {
    Window w =
        json.readValue(
            "{\"to\":\"2026-12-15T00:00:00Z\",\"actorId\":\"00000000-0000-4000-8000-000000000001\",\"limit\":5}",
            Window.class);
    assertThat(w.limit()).isEqualTo(5);
    assertThat(w.to()).isEqualTo(OffsetDateTime.parse("2026-12-15T00:00:00Z"));
  }
}
