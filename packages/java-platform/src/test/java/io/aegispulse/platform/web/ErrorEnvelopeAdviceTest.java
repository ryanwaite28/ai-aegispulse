package io.aegispulse.platform.web;

import static org.assertj.core.api.Assertions.assertThat;

import io.aegispulse.platform.errors.DomainException.ErrorDetail;
import java.io.ByteArrayInputStream;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

/** Phase 17 (Schemathesis run 5): a well-formed body with a wrong value is 422 naming the field. */
class ErrorEnvelopeAdviceTest {

  record Assign(Integer expectedVersion) {}

  enum Kind {
    A
  }

  record Filter(Kind kind) {}

  private final JsonMapper json = StrictJsonCoercion.apply(JsonMapper.builder()).build();
  private final ErrorEnvelopeAdvice advice = new ErrorEnvelopeAdvice();

  private static final HttpInputMessage NO_INPUT =
      new HttpInputMessage() {
        @Override
        public java.io.InputStream getBody() {
          return new ByteArrayInputStream(new byte[0]);
        }

        @Override
        public HttpHeaders getHeaders() {
          return new HttpHeaders();
        }
      };

  private ResponseEntity<ErrorEnvelope> answer(String body, Class<?> type) {
    JacksonException failure = null;
    try {
      json.readValue(body, type);
    } catch (JacksonException e) {
      failure = e;
    }
    assertThat(failure).as(body).isNotNull();
    return advice.unreadable(new HttpMessageNotReadableException("unreadable", failure, NO_INPUT));
  }

  @Test
  void aNumberOutOfItsTypesRangeIs422NamingTheField() {
    // int32 version (§7 cases.version INT): 2^53-2 does not fit (pipeline fuzz run 5: a bare 400).
    ResponseEntity<ErrorEnvelope> r =
        answer("{\"expectedVersion\":9007199254740990}", Assign.class);
    assertThat(r.getStatusCode().value()).isEqualTo(422);
    assertThat(r.getBody().error().details())
        .containsExactly(new ErrorDetail("expectedVersion", "invalid value"));
  }

  @Test
  void aWrongValueIs422NamingTheField() {
    ResponseEntity<ErrorEnvelope> r = answer("{\"kind\":\"B\"}", Filter.class);
    assertThat(r.getStatusCode().value()).isEqualTo(422);
    assertThat(r.getBody().error().details())
        .containsExactly(new ErrorDetail("kind", "invalid value"));
  }

  @Test
  void unparsableJsonStays400() {
    ResponseEntity<ErrorEnvelope> r = answer("{\"kind\":", Filter.class);
    assertThat(r.getStatusCode().value()).isEqualTo(400);
    assertThat(r.getBody().error().code()).isEqualTo("BAD_REQUEST");
  }
}
