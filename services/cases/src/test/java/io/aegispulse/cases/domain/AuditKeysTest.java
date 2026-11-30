package io.aegispulse.cases.domain;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/** ADR-0019 keyed audit chain: key parsing and the HMAC. */
class AuditKeysTest {
  private static String key(int fill) {
    byte[] k = new byte[32];
    java.util.Arrays.fill(k, (byte) fill);
    return Base64.getEncoder().encodeToString(k);
  }

  @Test
  void parsesSeveralKeysAndTheCurrentOne_FR_AUD_01() {
    AuditKeys keys = AuditKeys.parse("k0:" + key(1) + ", k1:" + key(2), "k1");
    assertThat(keys.currentId()).isEqualTo("k1");
    assertThat(keys.key("k0")).isNotNull();
    assertThat(keys.key("nope")).isNull();
  }

  @Test
  void refusesShortDuplicateMalformedAndMissingCurrentKeys_FR_AUD_01() {
    String shortKey = Base64.getEncoder().encodeToString(new byte[16]);
    assertThatThrownBy(() -> AuditKeys.parse("k:" + shortKey, "k"))
        .hasMessageContaining("32 bytes");
    assertThatThrownBy(() -> AuditKeys.parse("k:" + key(1) + ",k:" + key(2), "k"))
        .hasMessageContaining("duplicate");
    assertThatThrownBy(() -> AuditKeys.parse(key(1), "k")).hasMessageContaining("kid:base64key");
    assertThatThrownBy(() -> AuditKeys.parse("k:" + key(1), "other"))
        .hasMessageContaining("not in AUDIT_HMAC_KEYS");
  }

  @Test
  void hmacDependsOnTheKeyAndDiffersFromThePlainHash_FR_AUD_01() {
    Map<String, @Nullable Object> entry = new LinkedHashMap<>();
    entry.put("seq", 1);
    entry.put("action", "CASE_OPENED");
    byte[] a = Base64.getDecoder().decode(key(1));
    byte[] b = Base64.getDecoder().decode(key(2));
    String h = AuditHash.hmac(entry, AuditHash.GENESIS, a);
    assertThat(h).hasSize(64).isEqualTo(AuditHash.hmac(entry, AuditHash.GENESIS, a));
    assertThat(h).isNotEqualTo(AuditHash.hmac(entry, AuditHash.GENESIS, b));
    assertThat(h).isNotEqualTo(AuditHash.hash(entry, AuditHash.GENESIS));
  }
}
