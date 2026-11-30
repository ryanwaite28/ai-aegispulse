package io.aegispulse.platform.config;

import java.util.Arrays;
import java.util.List;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.core.env.Environment;

/**
 * Startup fail-fast for required secrets and settings (PROJECT.md §6.9, NFR-11; Phase 9b). Spring
 * resolves an empty environment variable to {@code ""}, so {@code password: ${PG_PASSWORD}} starts
 * the context with a blank password and fails later, per request. This runs before any bean is
 * created and aborts startup with one structured message naming every blank or missing value.
 *
 * <p>{@code aegis-startup.required} lists {@code ENV_NAME=spring.property} entries (or a bare
 * {@code ENV_NAME}): the resolved Spring property is checked, so tests that set the property
 * directly pass, and the message names the environment variable an operator sets. Keys only, never
 * values, matching the Node and Python kits ({@code invalid configuration: KEY (required)}).
 */
public final class RequiredEnvironmentCheck implements BeanFactoryPostProcessor {

  static final String PROPERTY = "aegis-startup.required";

  private final Environment environment;

  public RequiredEnvironmentCheck(Environment environment) {
    this.environment = environment;
  }

  /** The environment-variable names whose value is missing or blank, in configuration order. */
  public List<String> missing() {
    String entries = environment.getProperty(PROPERTY, "");
    return Arrays.stream(entries.split(",", -1))
        .map(String::strip)
        .filter(entry -> !entry.isEmpty())
        .filter(
            entry -> isBlank(entry.contains("=") ? entry.substring(entry.indexOf('=') + 1) : entry))
        .map(entry -> entry.contains("=") ? entry.substring(0, entry.indexOf('=')).strip() : entry)
        .toList();
  }

  private boolean isBlank(String property) {
    try {
      return environment.getProperty(property.strip(), "").isBlank();
    } catch (IllegalArgumentException unresolvable) { // e.g. ${PG_PASSWORD} with no such variable
      return true;
    }
  }

  @Override
  public void postProcessBeanFactory(ConfigurableListableBeanFactory beanFactory) {
    List<String> missing = missing();
    if (!missing.isEmpty()) {
      throw new IllegalStateException(
          "invalid configuration: "
              + String.join(", ", missing.stream().map(name -> name + " (required)").toList()));
    }
  }
}
