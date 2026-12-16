package io.aegispulse.cases.service;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import io.aegispulse.platform.security.AegisPrincipal;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

/**
 * FR-AUTH-06: every PLATFORM_ADMIN action on a tenant, reads included, leaves an actingAs trace.
 */
class TenantForTraceTest {
  private static final String USER = "11111111-1111-4111-8111-111111111111";
  private static final UUID TENANT = UUID.fromString("22222222-2222-4222-8222-222222222222");
  private final Logger logger = (Logger) LoggerFactory.getLogger(RiskEvaluationService.class);
  private final ListAppender<ILoggingEvent> appender = new ListAppender<>();

  @BeforeEach
  void attach() {
    appender.start();
    logger.addAppender(appender);
  }

  @AfterEach
  void detach() {
    logger.detachAppender(appender);
  }

  private static AegisPrincipal user(String tenant, String role) {
    return new AegisPrincipal.User(USER, tenant, "t", List.of(role), "tok");
  }

  @Test
  void fr_auth_06_platform_admin_read_of_a_tenant_is_traced() {
    UUID resolved =
        RiskEvaluationService.tenantFor(
            user("00000000-0000-0000-0000-000000000001", "PLATFORM_ADMIN"), TENANT, "readCases");
    assertThat(resolved).isEqualTo(TENANT);
    assertThat(appender.list).hasSize(1);
    ILoggingEvent e = appender.list.getFirst();
    assertThat(e.getMessage()).isEqualTo("platform_admin.acting");
    assertThat(e.getKeyValuePairs())
        .extracting(kv -> kv.key + "=" + kv.value)
        .containsExactly(
            "action=readCases",
            "actor=user:" + USER,
            "actingAs=PLATFORM_ADMIN",
            "tenantId=" + TENANT);
  }

  @Test
  void fr_auth_06_a_tenant_role_on_its_own_tenant_is_not_traced() {
    RiskEvaluationService.tenantFor(user(TENANT.toString(), "TENANT_ADMIN"), null, "readCases");
    assertThat(appender.list).isEmpty();
  }
}
