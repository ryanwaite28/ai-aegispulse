// NFR-08 "Web": security headers on every answer (JSON, errors, 404) and strict CORS for the console origin only.
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { HealthRegistry } from "@aegispulse/ts-platform/health";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../config.js";
import { createGateway } from "../main.js";
import { SECURITY_HEADERS } from "./web-security.js";

const CONSOLE = "https://aegispulse.example.test";
let app: Awaited<ReturnType<typeof createGateway>>;

beforeAll(async () => {
  const config = {
    AEGIS_ENV: "local",
    LOG_LEVEL: "info",
    OTEL_SERVICE_NAMESPACE: "aegispulse",
    REGISTRY_URL: "http://127.0.0.1:9",
    INGESTION_URL: "http://127.0.0.1:9",
    FILES_URL: "http://127.0.0.1:9",
    EVENTS_URL: "http://127.0.0.1:9",
    CASES_URL: "http://127.0.0.1:9",
    DATA_INTEL_URL: "http://127.0.0.1:9",
    PUBLIC_CONSOLE_URL: `${CONSOLE}/`,
    AMQP_URL: "amqp://unused",
    JWT_ISSUER: "aegispulse-registry",
    JWT_AUDIENCE: "aegispulse",
    SERVICE_CLIENT_ID: "svc-gateway",
    SERVICE_CLIENT_SECRET: randomBytes(16).toString("hex"),
  } as Config;
  const { publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const logger = createLogger({
    service: "gateway",
    version: "test",
    env: "local",
    level: "fatal",
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  app = await createGateway(
    config,
    new JwtVerifier({ jwks, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE }),
    new HealthRegistry(),
    logger,
  );
});

afterAll(async () => {
  await app.close();
});

const inject = (
  method: "GET" | "POST" | "OPTIONS",
  url: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: Record<string, unknown> }> =>
  app.getHttpAdapter().getInstance().inject({ method, url, headers });

describe("web security (NFR-08)", () => {
  it("a malformed Content-Type is the client's error (400 BAD_REQUEST), never a 500", async () => {
    const r = await app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: "POST", url: "/v1/auth/login", headers: { "content-type": ";" }, payload: "{}" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("a NUL character in a JSON body is a validation error (422), never a 5xx from the store", async () => {
    const r = await app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: "POST",
        url: "/v1/auth/login",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ tenantSlug: "acme", email: "a@b.c", password: "x\u0000y" }),
      });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toMatchObject({
      error: {
        code: "VALIDATION_ERROR",
        details: [{ field: "body.password", issue: "must not contain a NUL character" }],
      },
    });
  });

  it("§8.4 METHOD_NOT_ALLOWED: an existing path with an undefined method answers 405 with Allow", async () => {
    const r = await app.getHttpAdapter().getInstance().inject({ method: "PUT", url: "/v1/auth/login" });
    expect(r.statusCode).toBe(405);
    expect(r.headers["allow"]).toBe("POST");
    expect(r.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });
    expect((await inject("GET", "/v1/no-such-route")).statusCode).toBe(404);
    const trace = await app.getHttpAdapter().getInstance().inject({ method: "TRACE", url: "/v1/cases/abc" });
    expect(trace.statusCode).toBe(405);
    expect(String(trace.headers["allow"])).toContain("GET");
  });

  it("NFR-08 every answer carries the security headers: success, 401, 404", async () => {
    for (const [url, status] of [
      ["/livez", 200],
      ["/v1/cases", 401],
      ["/v1/no-such-route", 404],
    ] as const) {
      const r = await inject("GET", url);
      expect(r.statusCode, url).toBe(status);
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        expect(r.headers[name], `${url} ${name}`).toBe(value);
      expect(r.headers["cache-control"]).toBe("no-store");
    }
  });

  it("NFR-08 CORS allows the console origin only", async () => {
    const own = await inject("GET", "/livez", { origin: CONSOLE });
    expect(own.headers["access-control-allow-origin"]).toBe(CONSOLE);
    expect(own.headers["access-control-expose-headers"]).toContain("x-request-id");
    const other = await inject("GET", "/livez", { origin: "https://evil.example" });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    expect(other.headers["vary"]).toContain("origin");
  });

  it("NFR-08 a preflight from the console gets 204 with the allowed methods and headers; others get 403", async () => {
    const pre = await inject("OPTIONS", "/v1/cases", {
      origin: CONSOLE,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe(CONSOLE);
    expect(String(pre.headers["access-control-allow-headers"])).toContain("authorization");
    expect(String(pre.headers["access-control-allow-methods"])).toContain("POST");
    const evil = await inject("OPTIONS", "/v1/cases", {
      origin: "https://evil.example",
      "access-control-request-method": "POST",
    });
    expect(evil.statusCode).toBe(403);
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
