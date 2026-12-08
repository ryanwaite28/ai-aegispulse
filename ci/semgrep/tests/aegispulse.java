// Fixtures for ci/semgrep/aegispulse.yaml (`semgrep --test`).
package fixtures;

import java.security.MessageDigest;
import java.util.Arrays;

class Fixtures {
  private static final String COLUMNS = "id, tenant_id";
  private JdbcClient jdbc;
  private final String table = "cases.processed_messages";

  boolean compare(String signature, String expectedSignature, byte[] macBytes, byte[] other, String hashAlg) {
    // ok: aegispulse.secret-compare-not-constant-time-java
    if ("HMAC".equals(hashAlg)) return false;
    // ruleid: aegispulse.secret-compare-not-constant-time-java
    if (signature.equals(expectedSignature)) return true;
    // ruleid: aegispulse.secret-compare-not-constant-time-java
    if (Arrays.equals(macBytes, other)) return true;
    // ok: aegispulse.secret-compare-not-constant-time-java
    return MessageDigest.isEqual(macBytes, other);
  }

  Object sql(String tenantId, String name) {
    // ok: aegispulse.sql-built-from-strings-java
    jdbc.sql("SELECT " + COLUMNS + " FROM cases.cases WHERE tenant_id = ?").param(tenantId);
    // ok: aegispulse.sql-built-from-strings-java
    jdbc.sql("SELECT id FROM cases.cases WHERE tenant_id = ?").param(tenantId);
    // ok: aegispulse.sql-built-from-strings-java
    jdbc.sql("DELETE FROM " + table + " WHERE tenant_id = ?").param(tenantId);
    StringBuilder sql = new StringBuilder("SELECT " + COLUMNS + " FROM cases.cases WHERE tenant_id = ?");
    if (name != null) {
      // ok: aegispulse.sql-built-from-strings-java
      sql.append(" AND name = ?");
      // ruleid: aegispulse.sql-built-from-strings-java
      sql.append(" AND owner = '" + name + "'");
      // ruleid: aegispulse.sql-built-from-strings-java
      sql.append(name);
    }
    // ok: aegispulse.sql-built-from-strings-java
    jdbc.sql(sql.toString()).param(tenantId);
    // ruleid: aegispulse.sql-built-from-strings-java
    return jdbc.sql("SELECT id FROM cases.cases WHERE name = '" + name + "'");
  }
}
