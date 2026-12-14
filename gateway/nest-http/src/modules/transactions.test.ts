// GET /v1/transactions/{id} (FR-TXN-06): the composition of ingestion (submission), cases (evaluation) and, with no
// evaluation, events (an OPEN dead letter of the txn.submitted on orchestrator.txn.q → FAILED), the last asked with the
// gateway's own SERVICE token for the authorized tenant (owner decision 2026-12-14).
import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { HealthRegistry } from "@aegispulse/ts-platform/health";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../config.js";
import { createGateway } from "../main.js";

const TENANT = "8a92269a-91aa-4d80-b6fd-093a350304fe";
const OTHER = "1b0a7a43-1f7e-4b4e-9a53-5f1c4c2f6e01";
const TXN = randomUUID();
const EVENT = randomUUID();
let fake: Server;
let app: Awaited<ReturnType<typeof createGateway>>;
let viewer: string;
let admin: string;
let evaluation: Record<string, unknown> | null = null;
let deadLetters: unknown[] = [];
let seen: { path: string; auth?: string | undefined; tenant?: string | undefined; body: Record<string, unknown> }[] =
  [];

beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const h = (n: string): string | undefined => (typeof req.headers[n] === "string" ? req.headers[n] : undefined);
      const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
      seen.push({
        path: req.url ?? "",
        ...(h("authorization") === undefined ? {} : { auth: h("authorization") }),
        ...(h("x-aegis-tenant") === undefined ? {} : { tenant: h("x-aegis-tenant") }),
        body,
      });
      const send = (status: number, data: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify(status < 300 ? { data, meta: {} } : { error: { code: "CASE_NOT_FOUND", message: "x" } }),
        );
      };
      switch (req.url) {
        case "/internal/v1/issueClientCredentialsToken":
          return send(200, { accessToken: "gw.token", tokenType: "Bearer", expiresIn: 900 });
        case "/internal/v1/getTransaction":
          return send(200, { id: TXN, eventId: EVENT, accountId: "acc" });
        case "/internal/v1/getTransactionEvaluation":
          return evaluation === null ? send(404, null) : send(200, evaluation);
        case "/internal/v1/listDeadLetters":
          return send(200, deadLetters);
        default:
          return send(500, null);
      }
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${String((fake.address() as AddressInfo).port)}`;
  const config = {
    AEGIS_ENV: "local",
    LOG_LEVEL: "info",
    OTEL_SERVICE_NAMESPACE: "aegispulse",
    REGISTRY_URL: url,
    INGESTION_URL: url,
    CASES_URL: url,
    FILES_URL: url,
    EVENTS_URL: url,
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
  const sign = (roles: string[]): Promise<string> =>
    new SignJWT({ typ: "user", tid: TENANT, tslug: "acme", roles })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(config.JWT_ISSUER)
      .setAudience(config.JWT_AUDIENCE)
      .setSubject("u-1")
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
  viewer = await sign(["VIEWER"]);
  admin = await sign(["PLATFORM_ADMIN"]);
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
  fake.closeAllConnections();
  await new Promise<void>((resolve) => fake.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  evaluation = null;
  deadLetters = [];
});

const get = (
  token: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; json: () => unknown }> =>
  app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: "GET",
      url: `/v1/transactions/${TXN}`,
      headers: { authorization: `Bearer ${token}`, ...headers },
    });

const status = (r: { json: () => unknown }): unknown =>
  (r.json() as { data: { processingStatus: string } }).data.processingStatus;

describe("GET /v1/transactions/{id} processing status (FR-TXN-06)", () => {
  it("FR-TXN-06 FAILED when not evaluated and the txn.submitted has an OPEN dead letter, for any reader", async () => {
    deadLetters = [{ id: "dead-letter-detail", errorMessage: "secret detail" }];
    const r = await get(viewer);
    expect(r.statusCode).toBe(200);
    expect(status(r)).toBe("FAILED");
    const ask = seen.find((s) => s.path === "/internal/v1/listDeadLetters");
    expect(ask).toEqual({
      path: "/internal/v1/listDeadLetters",
      auth: "Bearer gw.token", // the gateway's own SERVICE token, never the viewer's
      tenant: TENANT,
      body: { eventId: EVENT, queue: "orchestrator.txn.q", status: "OPEN", limit: 1 },
    });
    expect(JSON.stringify(r.json())).not.toMatch(/dead-letter-detail|secret detail/); // no detail reaches the caller
  });

  it("FR-TXN-06 ACCEPTED without an evaluation or a dead letter; a PLATFORM_ADMIN's named tenant is the one asked", async () => {
    expect(status(await get(viewer))).toBe("ACCEPTED");
    seen = [];
    await get(admin, { "x-aegis-tenant": OTHER });
    expect(seen.find((s) => s.path === "/internal/v1/listDeadLetters")?.tenant).toBe(OTHER);
  });

  it("FR-TXN-06 an evaluated transaction is SCORED or CASE_OPENED without asking about dead letters", async () => {
    evaluation = { evaluationId: "v", caseId: null };
    expect(status(await get(viewer))).toBe("SCORED");
    evaluation = { evaluationId: "v", caseId: "c-1" };
    expect(status(await get(viewer))).toBe("CASE_OPENED");
    expect(seen.some((s) => s.path === "/internal/v1/listDeadLetters")).toBe(false);
  });
});
