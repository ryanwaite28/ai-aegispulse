import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { DomainError, TransientError } from "../errors/index.js";
import { HealthRegistry } from "../health/index.js";
import { tenantAccess, type Principal } from "../auth/index.js";
import { createLogger, getContext } from "../logging/index.js";
import { createHttpServer, registerHealthRoutes } from "./index.js";

const logger = createLogger({
  service: "t",
  version: "v",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

function app(): ReturnType<typeof createHttpServer> {
  const server = createHttpServer({ logger, bodyLimit: 64 });
  server.get("/ctx", async () => getContext());
  server.post("/echo", async (req) => req.body);
  server.get("/domain", async () => {
    throw new DomainError("NOT_FOUND", "no such case");
  });
  server.get("/transient", async () => {
    throw new TransientError("DEPENDENCY_UNAVAILABLE", "scanner down");
  });
  server.get("/boom", async () => {
    throw new Error("secret internal detail");
  });
  return server;
}

describe("createHttpServer (§8.2, NFR-07)", () => {
  it("keeps well-formed request/correlation ids, mints others, and binds them to the log context", async () => {
    const server = app();
    const good = "corr-0b6e1e6c-6a7d-4c35-9d3b-7f1d4f3b2a10";
    const res = await server.inject({ url: "/ctx", headers: { "x-correlation-id": good, "x-request-id": "req_1" } });
    expect(res.json()).toEqual({ correlationId: good, requestId: "req_1", trace: {} });
    expect(res.headers["x-correlation-id"]).toBe(good);
    const minted = await server.inject({ url: "/ctx", headers: { "x-correlation-id": "<script>" } });
    expect(minted.headers["x-correlation-id"]).toMatch(/^corr-[0-9a-f-]{36}$/);
    expect(minted.headers["x-request-id"]).toMatch(/^req_/);
  });

  it("maps errors to §8.2 envelopes without leaking internals", async () => {
    const server = app();
    const domain = await server.inject({ url: "/domain" });
    expect(domain.statusCode).toBe(404);
    expect(domain.json()).toMatchObject({
      error: { code: "NOT_FOUND", message: "no such case" },
      meta: { correlationId: expect.any(String) },
    });
    expect((await server.inject({ url: "/transient" })).statusCode).toBe(503);
    const boom = await server.inject({ url: "/boom" });
    expect(boom.statusCode).toBe(500);
    expect(boom.json().error).toEqual({ code: "INTERNAL_ERROR", message: "internal error", details: [] });
    expect(boom.body).not.toContain("secret internal detail");
    const tooBig = await server.inject({ method: "POST", url: "/echo", payload: { x: "y".repeat(200) } });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json().error.code).toBe("PAYLOAD_TOO_LARGE");
    const missing = await server.inject({ url: "/nope" });
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("serves probes: livez always, readyz 503 until running and healthy (NFR-11)", async () => {
    const server = createHttpServer({ logger });
    const health = new HealthRegistry().addCheck("db", async () => undefined);
    registerHealthRoutes(server, health);
    expect((await server.inject({ url: "/livez" })).json()).toEqual({ status: "ok" });
    expect((await server.inject({ url: "/readyz" })).statusCode).toBe(503);
    health.markRunning();
    expect((await server.inject({ url: "/readyz" })).statusCode).toBe(200);
    expect((await server.inject({ url: "/healthz" })).json()).toMatchObject({
      ready: true,
      checks: [{ name: "db", status: "up" }],
    });
  });
});

describe("FR-AUTH-06 actingAs trace", () => {
  const T = "22222222-2222-4222-8222-222222222222";
  const principal = (roles: string[]): Principal => ({
    kind: "user",
    userId: "11111111-1111-4111-8111-111111111111",
    tenantId: "00000000-0000-0000-0000-000000000001",
    tenantSlug: "platform",
    roles,
    tokenId: "x",
  });

  function traced(): { server: ReturnType<typeof createHttpServer>; lines: Record<string, unknown>[] } {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger({
      service: "t",
      version: "v",
      env: "local",
      destination: new Writable({
        write: (chunk: Buffer, _e, cb) => {
          lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
          cb();
        },
      }),
    });
    const server = createHttpServer({ logger: log });
    server.get<{ Querystring: { role: string; tenant?: string } }>("/v1/things/:id", async (req) => {
      const access = tenantAccess(principal([req.query.role]), req.query.tenant, ["ANALYST", "PLATFORM_ADMIN"]);
      return { tenantId: access.tenantId };
    });
    return { server, lines };
  }

  it("FR-AUTH-06 a PLATFORM_ADMIN read of another tenant leaves one platform_admin.acting line", async () => {
    const { server, lines } = traced();
    const res = await server.inject({ url: `/v1/things/abc?role=PLATFORM_ADMIN&tenant=${T}` });
    expect(res.statusCode).toBe(200);
    const acting = lines.filter((l) => l["msg"] === "platform_admin.acting");
    expect(acting).toHaveLength(1);
    expect(acting[0]).toMatchObject({
      actingAs: "PLATFORM_ADMIN",
      actor: "user:11111111-1111-4111-8111-111111111111",
      tenantId: T,
      method: "GET",
      route: "/v1/things/:id",
      status: 200,
    });
    // The route template, not the URL (a bare "abc" also matched random hex ids, pipeline 242).
    expect(JSON.stringify(acting[0])).not.toContain("/v1/things/abc");
  });

  it("FR-AUTH-06 a tenant role on its own tenant leaves no actingAs line", async () => {
    const { server, lines } = traced();
    await server.inject({ url: "/v1/things/abc?role=ANALYST" });
    expect(lines.filter((l) => l["msg"] === "platform_admin.acting")).toHaveLength(0);
  });
});

describe("§8.4 error code statuses", () => {
  it("maps every code in PROJECT.md §8.4 to its documented status (no silent 409 default)", async () => {
    const { readFileSync } = await import("node:fs");
    const { STATUS_BY_CODE, toErrorResponse } = await import("./index.js");
    const { DomainError } = await import("../errors/index.js");
    const project = readFileSync(new URL("../../../../PROJECT.md", import.meta.url), "utf8");
    const section = project.slice(project.indexOf("### 8.4 Error Codes"), project.indexOf("## 9."));
    const documented = [...section.matchAll(/^\| `([A-Z_]+)` \| (\d{3}) \|/gm)].map(
      (m) => [m[1], Number(m[2])] as const,
    );
    expect(documented.length).toBeGreaterThan(40);
    expect(Object.fromEntries(documented)).toEqual(STATUS_BY_CODE);
    expect(toErrorResponse(new DomainError("WEBHOOK_SOURCE_NOT_FOUND", "x")).status).toBe(404);
    expect(toErrorResponse(new DomainError("WEBHOOK_SIGNATURE_INVALID", "x")).status).toBe(401);
    expect(toErrorResponse(new DomainError("TENANT_SUSPENDED", "x")).status).toBe(403);
  });
});
