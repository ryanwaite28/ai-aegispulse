package io.aegispulse.cases.domain;

import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Audit-chain HMAC keys (ADR-0019): every key ever used (so old entries verify) and the current
 * one. Parsed from {@code kid:base64key[,kid:base64key...]}; a key must be at least 32 bytes. Pure.
 */
public final class AuditKeys {
  private final Map<String, byte[]> keys;
  private final String currentId;

  private AuditKeys(Map<String, byte[]> keys, String currentId) {
    this.keys = keys;
    this.currentId = currentId;
  }

  public static AuditKeys parse(String spec, String currentId) {
    Map<String, byte[]> keys = new HashMap<>();
    for (String part : spec.split(",", -1)) { // an empty entry is malformed, not skipped
      String p = part.strip();
      int colon = p.indexOf(':');
      if (colon <= 0) {
        throw new IllegalArgumentException("AUDIT_HMAC_KEYS: expected kid:base64key entries");
      }
      String kid = p.substring(0, colon);
      byte[] key = Base64.getDecoder().decode(p.substring(colon + 1));
      if (key.length < 32) {
        throw new IllegalArgumentException(
            "AUDIT_HMAC_KEYS: key " + kid + " is shorter than 32 bytes");
      }
      if (keys.put(kid, key) != null) {
        throw new IllegalArgumentException("AUDIT_HMAC_KEYS: duplicate key id " + kid);
      }
    }
    if (!keys.containsKey(currentId)) {
      throw new IllegalArgumentException(
          "AUDIT_HMAC_KEY_ID " + currentId + " is not in AUDIT_HMAC_KEYS");
    }
    return new AuditKeys(Map.copyOf(keys), currentId);
  }

  public String currentId() {
    return currentId;
  }

  public byte[] current() {
    return java.util.Objects.requireNonNull(keys.get(currentId));
  }

  /**
   * Null for an unknown key id (verification then fails: an entry under an unknown key is a break).
   */
  public byte @Nullable [] key(String id) {
    return keys.get(id);
  }
}
