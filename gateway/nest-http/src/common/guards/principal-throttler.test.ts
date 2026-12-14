// NFR-08 per-pod rate limit: 1,200 requests per minute per principal, then 429 RATE_LIMITED for that principal only;
// unauthenticated routes are not counted (their own limits apply).
import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { HealthRegistry } from "@aegispulse/ts-platform/health";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../../config.js";
import { createGateway } from "../../main.js";
import { PRINCIPAL_LIMIT } from "./principal-throttler.guard.js";

const TENANT = "8a92269a-91aa-4d80-b6fd-093a350304fe";
let app: Awaited<ReturnType<typeof createGateway>>;
let alice: string;
let bob: string;

beforeAll(async () => {
  const url = "http://127.0.0.1:9";
  const config = {
    AEGIS_ENV: "local",
    LOG_LEVEL: "info",
    OTEL_SERVICE_NAMESPACE: "aegispulse",
    REGISTRY_URL: url,
    INGESTION_URL: url,
    FILES_URL: url,
    EVENTS_URL: url,
    CASES_URL: url,
    DATA_INTEL_URL: url,
    PUBLIC_CONSOLE_URL: "http://localhost:8091",
    AMQP_URL: "amqp://unused",
    JWT_ISSUER: "aegispulse-registry",
    JWT_AUDIENCE: "aegispulse",
    SERVICE_CLIENT_ID: "svc-gateway",
    SERVICE_CLIENT_SECRET: randomBytes(16).toString("hex"),
  } as Config;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const sign = (sub: string): Promise<string> =>
    new SignJWT({ typ: "user", tid: TENANT, tslug: "acme", roles: ["VIEWER"] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(config.JWT_ISSUER)
      .setAudience(config.JWT_AUDIENCE)
      .setSubject(sub)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
  alice = await sign("u-alice");
  bob = await sign("u-bob");
  const logger = createLogger({
    service: "gateway",
    version: "test",
    env: "local",
    level: "fatal",
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const verifier = new JwtVerifier({ jwks, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE });
  app = await createGateway(config, verifier, new HealthRegistry(), logger);
});

afterAll(async () => {
  await app.close();
});

const get = async (url: string, token?: string): Promise<{ statusCode: number; json: () => unknown }> =>
  app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: "GET", url, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

describe("per-principal rate limit (NFR-08)", () => {
  it("NFR-08 the request after the per-minute limit answers 429 RATE_LIMITED for that principal only", async () => {
    // /v1/stream with the feed down answers 503 at once: every request reaches the guards, none leaves the pod.
    for (let i = 0; i < PRINCIPAL_LIMIT.limit; i++) {
      const r = await get("/v1/stream", alice);
      if (r.statusCode !== 503) throw new Error(`request ${String(i)}: ${String(r.statusCode)}`);
    }
    const over = await get("/v1/stream", alice);
    expect(over.statusCode).toBe(429);
    expect(over.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect((await get("/v1/stream", bob)).statusCode).toBe(503);
    expect((await get("/livez")).statusCode).toBe(200);
  }, 60_000);
});
