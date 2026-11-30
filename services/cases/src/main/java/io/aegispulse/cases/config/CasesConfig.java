package io.aegispulse.cases.config;

import java.time.Clock;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** cases wiring. No business logic. */
@Configuration
class CasesConfig {
  @Bean
  Clock clock() {
    return Clock.systemUTC();
  }

  /** Keyed audit chain (ADR-0019): startup fails without a usable current key. */
  @Bean
  io.aegispulse.cases.domain.AuditKeys auditKeys(
      @org.springframework.beans.factory.annotation.Value("${cases.audit.hmac-keys}") String keys,
      @org.springframework.beans.factory.annotation.Value("${cases.audit.hmac-key-id}")
          String current) {
    return io.aegispulse.cases.domain.AuditKeys.parse(keys, current);
  }
}
