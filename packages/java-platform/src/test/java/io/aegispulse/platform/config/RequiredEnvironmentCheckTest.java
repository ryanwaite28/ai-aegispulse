package io.aegispulse.platform.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.mock.env.MockEnvironment;

/** NFR-11 / §6.9: blank or missing required values abort startup, naming env keys only. */
class RequiredEnvironmentCheckTest {

  private static final String REQUIRED =
      "PG_PASSWORD=spring.datasource.password, AMQP_URL=spring.rabbitmq.addresses, AUDIT_HMAC_KEYS";

  @Test
  void passesWhenEveryRequiredValueIsSet() {
    MockEnvironment env =
        new MockEnvironment()
            .withProperty(RequiredEnvironmentCheck.PROPERTY, REQUIRED)
            .withProperty("spring.datasource.password", "s3cr3t-value")
            .withProperty("spring.rabbitmq.addresses", "amqp://u:p@h:5672/v")
            .withProperty("AUDIT_HMAC_KEYS", "local-1:abc");
    new RequiredEnvironmentCheck(env).postProcessBeanFactory(new DefaultListableBeanFactory());
  }

  @Test
  void blankUnresolvableAndMissingValuesAbortWithEnvNamesButNeverValues() {
    MockEnvironment env =
        new MockEnvironment()
            .withProperty(RequiredEnvironmentCheck.PROPERTY, REQUIRED)
            .withProperty("PG_PASSWORD", "") // the env var is set but empty
            .withProperty("spring.datasource.password", "${PG_PASSWORD}")
            .withProperty("spring.rabbitmq.addresses", "amqp://user:visible-secret@h:5672/v");
    assertThat(new RequiredEnvironmentCheck(env).missing())
        .containsExactly("PG_PASSWORD", "AUDIT_HMAC_KEYS");
    assertThatThrownBy(() ->
            new RequiredEnvironmentCheck(env)
                .postProcessBeanFactory(new DefaultListableBeanFactory()))
        .isInstanceOf(IllegalStateException.class)
        .hasMessage("invalid configuration: PG_PASSWORD (required), AUDIT_HMAC_KEYS (required)")
        .hasMessageNotContaining("visible-secret");
  }

  @Test
  void aPlaceholderWithNoVariableCountsAsMissing() {
    MockEnvironment env =
        new MockEnvironment()
            .withProperty(
                RequiredEnvironmentCheck.PROPERTY, "PG_PASSWORD=spring.datasource.password")
            .withProperty("spring.datasource.password", "${PG_PASSWORD}");
    assertThat(new RequiredEnvironmentCheck(env).missing()).containsExactly("PG_PASSWORD");
  }

  @Test
  void noRequiredListMeansNoCheck() {
    assertThat(new RequiredEnvironmentCheck(new MockEnvironment()).missing()).isEmpty();
  }
}
