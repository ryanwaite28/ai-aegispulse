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

  @Test
  void aDateTimeIsAnRfc3339StringNeverANumber() {
    for (String to :
        new String[] {
          "\"0.5\"",
          "\"1734220800\"",
          "0.5",
          "1734220800",
          "\"2026-12-15\"",
          "\"2026-12-15T10:00Z\"",
          "\"2026-12-15T10:00:00\"",
          "\"2026-02-30T10:00:00Z\"",
          "\"2026-12-15T10:00:00+19:00\"",
          "true"
        }) {
      assertThatThrownBy(() -> json.readValue("{\"to\":" + to + "}", Window.class))
          .as(to)
          .isInstanceOf(MismatchedInputException.class);
    }
  }

  @Test
  void rfc3339DateTimesRead() {
    for (String[] c :
        new String[][] {
          {"2026-12-15T10:00:00Z", "2026-12-15T10:00:00Z"},
          {"2026-12-15t10:00:00z", "2026-12-15T10:00:00Z"},
          {"2026-12-15T10:00:00.600587Z", "2026-12-15T10:00:00.600587Z"},
          {"2026-12-15T11:00:00+01:00", "2026-12-15T11:00:00+01:00"},
          {"2026-12-15T10:00:00-18:00", "2026-12-15T10:00:00-18:00"}
        }) {
      Window w = json.readValue("{\"to\":\"" + c[0] + "\"}", Window.class);
      assertThat(w.to()).as(c[0]).isEqualTo(OffsetDateTime.parse(c[1]));
    }
    assertThat(json.readValue("{\"to\":null}", Window.class).to()).isNull();
  }
}
