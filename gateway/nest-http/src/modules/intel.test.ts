// /v1/intel/* (FR-INTEL-04, FR-INTEL-05): transport only. The gateway checks the contract roles, forwards the caller's
// token and X-Aegis-Tenant, passes query values through (limit as a number) and returns data-intel's nextCursor.
// /v1/intel/eval-runs (FR-EVAL-02): POST is PLATFORM_ADMIN only and keeps data-intel's 201 (new) / 200 (recorded).
import "reflect-metadata";
import { randomBytes } from "node:crypto";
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
let fake: Server;
let app: Awaited<ReturnType<typeof createGateway>>;
let analyst: string;
let viewer: string;
let platformAdmin: string;
let seen: { path: string; auth?: string | undefined; tenant?: string | undefined; body: Record<string, unknown> }[] =
  [];

async function sign(key: CryptoKey, config: Config, roles: string[]): Promise<string> {
  return new SignJWT({ typ: "user", tid: TENANT, tslug: "acme", roles })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(config.JWT_ISSUER)
    .setAudience(config.JWT_AUDIENCE)
    .setSubject("u-1")
    .setJti(`j-${roles.join("-")}`)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);
}

beforeAll(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const h = (n: string): string | undefined => (typeof req.headers[n] === "string" ? req.headers[n] : undefined);
      seen.push({
        path: req.url ?? "",
        ...(h("authorization") === undefined ? {} : { auth: h("authorization") }),
        ...(h("x-aegis-tenant") === undefined ? {} : { tenant: h("x-aegis-tenant") }),
        body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
      });
      const list = req.url !== "/internal/v1/getIntelSummary" && req.url !== "/internal/v1/recordEvalRun";
      const created = req.url === "/internal/v1/recordEvalRun" && raw.includes('"new"');
      res.writeHead(created ? 201 : 200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: list ? [{ source: "s" }] : { eventCount: 3 }, meta: list ? { nextCursor: "abc" } : {} }),
      );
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
    JWT_ISSUER: "aegispulse-registry",
    JWT_AUDIENCE: "aegispulse",
    SERVICE_CLIENT_ID: "svc-gateway",
    SERVICE_CLIENT_SECRET: randomBytes(16).toString("hex"),
  } as Config;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const verifier = new JwtVerifier({ jwks, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE });
  analyst = await sign(privateKey, config, ["ANALYST"]);
  viewer = await sign(privateKey, config, ["VIEWER"]);
  platformAdmin = await sign(privateKey, config, ["PLATFORM_ADMIN"]);
  const logger = createLogger({
    service: "gateway",
    version: "test",
    env: "local",
    level: "fatal",
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  app = await createGateway(config, verifier, new HealthRegistry(), logger);
});

afterAll(async () => {
  await app.close();
  fake.closeAllConnections();
  await new Promise<void>((resolve) => fake.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
});

function get(
  url: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; json: () => unknown }> {
  return app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: "GET", url, headers: { authorization: `Bearer ${token}`, ...headers } });
}

describe("intel routes (FR-INTEL-04, FR-INTEL-05)", () => {
  it("map each route to its action with the token, the tenant header and the query", async () => {
    const routes: [string, string][] = [
      ["/v1/intel/summary?from=2026-12-01T00:00:00Z", "/internal/v1/getIntelSummary"],
      ["/v1/intel/drift?limit=10&cursor=abc", "/internal/v1/getDrift"],
      ["/v1/intel/disagreement", "/internal/v1/getDisagreement"],
      ["/v1/intel/latency", "/internal/v1/getLatency"],
      ["/v1/intel/precision", "/internal/v1/getPrecision"],
    ];
    for (const [url] of routes) {
      expect((await get(url, analyst, { "x-aegis-tenant": TENANT })).statusCode).toBe(200);
    }
    expect(seen.map((s) => s.path)).toEqual(routes.map(([, action]) => action));
    expect(seen.every((s) => s.auth === `Bearer ${analyst}` && s.tenant === TENANT)).toBe(true);
    expect(seen[0]?.body).toEqual({ from: "2026-12-01T00:00:00Z" });
    expect(seen[1]?.body).toEqual({ limit: 10, cursor: "abc" });
  });

  it("return data-intel's nextCursor on lists", async () => {
    const r = await get("/v1/intel/latency", analyst);
    expect(r.json()).toMatchObject({ data: [{ source: "s" }], meta: { nextCursor: "abc" } });
  });

  it("refuse a repeated or empty-but-invalid query parameter with 422 before or at data-intel", async () => {
    const repeated = await get("/v1/intel/drift?limit=1&limit=2", analyst);
    expect(repeated.statusCode).toBe(422);
    expect(repeated.json()).toMatchObject({ error: { details: [{ field: "limit", issue: "must be given once" }] } });
    expect(seen).toHaveLength(0);
    await get("/v1/intel/drift?cursor=", analyst);
    expect(seen[0]?.body).toEqual({ cursor: "" }); // passed on: data-intel refuses it (contract pattern)
  });

  it("refuse a role outside the contract before calling data-intel", async () => {
    expect((await get("/v1/intel/drift", viewer)).statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

function post(url: string, token: string, body: unknown): Promise<{ statusCode: number; json: () => unknown }> {
  return app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload: body as object });
}

describe("evaluation runs (FR-EVAL-02, FR-INTEL-05)", () => {
  it("FR-INTEL-05 GET /v1/intel/eval-runs lists with the caller's token and the page query", async () => {
    const r = await get("/v1/intel/eval-runs?limit=5", analyst);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ meta: { nextCursor: "abc" } });
    expect(seen).toEqual([{ path: "/internal/v1/listEvalRuns", auth: `Bearer ${analyst}`, body: { limit: 5 } }]);
  });

  it("FR-EVAL-02 POST /v1/intel/eval-runs keeps data-intel's 201 for a new run and 200 for a recorded one", async () => {
    const first = await post("/v1/intel/eval-runs", platformAdmin, { runKey: "new" });
    const again = await post("/v1/intel/eval-runs", platformAdmin, { runKey: "recorded" });
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(seen.map((s) => [s.path, s.auth])).toEqual([
      ["/internal/v1/recordEvalRun", `Bearer ${platformAdmin}`],
      ["/internal/v1/recordEvalRun", `Bearer ${platformAdmin}`],
    ]);
    expect(seen[0]?.body).toEqual({ runKey: "new" });
  });

  it("FR-EVAL-02 only a PLATFORM_ADMIN may record a run, and the body must be an object", async () => {
    expect((await post("/v1/intel/eval-runs", analyst, { runKey: "new" })).statusCode).toBe(403);
    expect((await post("/v1/intel/eval-runs", platformAdmin, [1])).statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });
});
