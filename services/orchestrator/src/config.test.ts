import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "@aegispulse/ts-platform/config";
import { configSchema, PORT } from "./config.js";

const valid = {
  AEGIS_ENV: "local",
  AMQP_URL: "amqp://svc_orchestrator:pw@rabbitmq:5672/aegispulse-local",
  REGISTRY_URL: "http://registry:8084",
  JWT_ISSUER: "aegispulse-registry",
  JWT_AUDIENCE: "aegispulse",
  SERVICE_CLIENT_ID: "svc-orchestrator",
  SERVICE_CLIENT_SECRET: "x".repeat(32),
  PUBLIC_CONSOLE_URL: "http://localhost:5173",
  EVENTS_URL: "http://events:8083",
};

describe("orchestrator config (§6.9, §10.4, NFR-11)", () => {
  it("accepts the documented variables and uses the §5.4 port", () => {
    expect(loadConfig(configSchema, valid).AEGIS_ENV).toBe("local");
    expect(PORT).toBe(8090);
  });

  it("refuses to start with missing configuration, naming every key and no values", () => {
    let caught: unknown;
    try {
      loadConfig(configSchema, { AEGIS_ENV: "staging", AMQP_URL: "http://svc:topsecret@x" });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const keys = (caught as ConfigError).issues.map((i) => i.key);
    expect(keys).toContain("AEGIS_ENV");
    expect(keys).toContain("AMQP_URL");
    expect(JSON.stringify((caught as ConfigError).issues)).not.toContain("topsecret");
  });

  it("FR-NOTIF-01 the push service is optional; its topic and the console link are checked", () => {
    const quiet = loadConfig(configSchema, valid);
    expect([quiet.NTFY_URL, quiet.NTFY_TOKEN, quiet.NTFY_TOPIC]).toEqual([
      undefined,
      undefined,
      "aegispulse-alerts-local",
    ]);
    // An empty variable is an unset one (compose passes NTFY_URL= when the environment has none).
    expect(loadConfig(configSchema, { ...valid, NTFY_URL: "", NTFY_TOKEN: "" }).NTFY_URL).toBeUndefined();
    const set = loadConfig(configSchema, {
      ...valid,
      NTFY_URL: "https://ntfy.example.org",
      NTFY_TOPIC: "aegispulse-alerts-dev",
      NTFY_TOKEN: "tk_test",
    });
    expect([set.NTFY_URL, set.NTFY_TOPIC]).toEqual(["https://ntfy.example.org", "aegispulse-alerts-dev"]);
    const keys = (env: Record<string, string>): string[] => {
      try {
        loadConfig(configSchema, env);
      } catch (error: unknown) {
        return (error as ConfigError).issues.map((i) => i.key);
      }
      return [];
    };
    expect(keys({ ...valid, NTFY_TOPIC: "has spaces/and slashes" })).toEqual(["NTFY_TOPIC"]);
    expect(keys({ ...valid, NTFY_URL: "not a url" })).toEqual(["NTFY_URL"]);
    const withoutConsole = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "PUBLIC_CONSOLE_URL"));
    expect(keys(withoutConsole)).toEqual(["PUBLIC_CONSOLE_URL"]);
  });
});
