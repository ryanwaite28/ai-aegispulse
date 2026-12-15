package io.aegispulse.platform.web;

import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.regex.Pattern;
import tools.jackson.core.JsonParser;
import tools.jackson.core.JsonToken;
import tools.jackson.databind.DeserializationContext;
import tools.jackson.databind.ValueDeserializer;
import tools.jackson.databind.cfg.CoercionAction;
import tools.jackson.databind.cfg.CoercionInputShape;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.module.SimpleModule;
import tools.jackson.databind.type.LogicalType;

/**
 * JSON values are read as the contract types them (Phase 17, Schemathesis runs 4 and 5): Jackson's
 * default coercions accepted what the contracts refuse, so a wrong value passed as a different,
 * valid one.
 *
 * <ul>
 *   <li>An empty string is never a date, number, UUID, enum or object ({@code "to": ""} read as "no
 *       bound" on {@code GET /v1/audit?to=}); for a text field it is just a string, which its own
 *       length rules judge.
 *   <li>A number or boolean is never text ({@code "refreshToken": 5} read as {@code "5"} on
 *       logout).
 *   <li>A date-time is an RFC 3339 string with seconds and an offset, as {@code IsoDateTime} in the
 *       contracts: never a number or a numeric string ({@code "to": "0.5"} was read as an epoch
 *       timestamp).
 * </ul>
 *
 * Each answers 422 {@code VALIDATION_ERROR} with the field path ({@link ErrorEnvelopeAdvice}).
 */
public final class StrictJsonCoercion {

  /** RFC 3339 date-time: the contract's {@code IsoDateTime} ({@code format: date-time}). */
  static final Pattern RFC3339 =
      Pattern.compile(
          "\\d{4}-\\d{2}-\\d{2}[Tt]\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?(Z|z|[+-]\\d{2}:\\d{2})");

  private StrictJsonCoercion() {}

  public static JsonMapper.Builder apply(JsonMapper.Builder builder) {
    return builder
        .withCoercionConfigDefaults(
            c -> c.setCoercion(CoercionInputShape.EmptyString, CoercionAction.Fail))
        .withCoercionConfig(
            LogicalType.Textual,
            c ->
                c.setCoercion(CoercionInputShape.Integer, CoercionAction.Fail)
                    .setCoercion(CoercionInputShape.Float, CoercionAction.Fail)
                    .setCoercion(CoercionInputShape.Boolean, CoercionAction.Fail))
        .addModule(
            new SimpleModule("aegis-strict-date-time")
                .addDeserializer(OffsetDateTime.class, new Rfc3339OffsetDateTime()));
  }

  static final class Rfc3339OffsetDateTime extends ValueDeserializer<OffsetDateTime> {
    @Override
    public OffsetDateTime deserialize(JsonParser p, DeserializationContext ctxt) {
      if (!p.hasToken(JsonToken.VALUE_STRING)) {
        return (OffsetDateTime) ctxt.handleUnexpectedToken(OffsetDateTime.class, p);
      }
      String text = p.getString();
      if (RFC3339.matcher(text).matches()) {
        try {
          return OffsetDateTime.parse(text);
        } catch (DateTimeParseException e) {
          // an impossible date or offset (2026-02-30, +19:00): reported below
        }
      }
      return (OffsetDateTime)
          ctxt.handleWeirdStringValue(
              OffsetDateTime.class, text, "not an RFC 3339 date-time with an offset");
    }
  }
}
