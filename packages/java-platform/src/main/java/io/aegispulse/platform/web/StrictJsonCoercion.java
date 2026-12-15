package io.aegispulse.platform.web;

import tools.jackson.databind.cfg.CoercionAction;
import tools.jackson.databind.cfg.CoercionInputShape;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.type.LogicalType;

/**
 * JSON values are read as the contract types them (Phase 17, Schemathesis run 4): Jackson's default
 * coercions accepted what the contracts refuse, so a wrong value passed as a different, valid one.
 *
 * <ul>
 *   <li>An empty string is never a date, number, UUID, enum or object ({@code "to": ""} read as "no
 *       bound" on {@code GET /v1/audit?to=}); for a text field it is just a string, which its own
 *       length rules judge.
 *   <li>A number or boolean is never text ({@code "refreshToken": 5} read as {@code "5"} on
 *       logout).
 * </ul>
 *
 * Both answer 422 {@code VALIDATION_ERROR} with the field path ({@link ErrorEnvelopeAdvice}).
 */
public final class StrictJsonCoercion {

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
                    .setCoercion(CoercionInputShape.Boolean, CoercionAction.Fail));
  }
}
