// GET /v1/stream (FR-SSE-01/02) over a listening gateway: authentication, contract roles, the tenant rule, SSE headers
// and the first frame, a projection from the feed, and 429 STREAM_LIMIT for a user's sixth concurrent stream.
import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { HealthRegistry } from "@aegispulse/ts-platform/health";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../config.js";
import { createGateway } from "../main.js";
import { StreamHub } from "../stream/streams.js";

const TENANT = "8a92269a-91aa-4d80-b6fd-093a350304fe";
const OTHER = "1b0a7a43-1f7e-4b4e-9a53-5f1c4c2f6e01";
let app: Awaited<ReturnType<typeof createGateway>>;
let base: string;
let hub: StreamHub;
let feedUp = true;
const tokens: Record<string, string> = {};

beforeAll(async () => {
  const config = {
    AEGIS_ENV: "local",
    LOG_LEVEL: "info",
    OTEL_SERVICE_NAMESPACE: "aegispulse",
    REGISTRY_URL: "http://127.0.0.1:9",
    INGESTION_URL: "http://127.0.0.1:9",
    CASES_URL: "http://127.0.0.1:9",
    FILES_URL: "http://127.0.0.1:9",
    EVENTS_URL: "http://127.0.0.1:9",
    DATA_INTEL_URL: "http://127.0.0.1:9",
    PUBLIC_CONSOLE_URL: "http://localhost:8091",
    AMQP_URL: "amqp://unused",
    JWT_ISSUER: "aegispulse-registry",
    JWT_AUDIENCE: "aegispulse",
    SERVICE_CLIENT_ID: "svc-gateway",
    SERVICE_CLIENT_SECRET: randomBytes(16).toString("hex"),
  } as Config;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const verifier = new JwtVerifier({ jwks, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE });
  const sign = (sub: string, roles: string[], typ = "user"): Promise<string> =>
    new SignJWT({ typ, tid: TENANT, tslug: "acme", roles, ...(typ === "integration" ? { cid: sub } : {}) })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(config.JWT_ISSUER)
      .setAudience(config.JWT_AUDIENCE)
      .setSubject(sub)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
  tokens["viewer"] = await sign("u-viewer", ["VIEWER"]);
  tokens["analyst"] = await sign("u-analyst", ["ANALYST"]);
  tokens["admin"] = await sign("u-admin", ["PLATFORM_ADMIN"]);
  tokens["auditor"] = await sign("u-auditor", ["AUDITOR"]);
  const logger = createLogger({
    service: "gateway",
    version: "test",
    env: "local",
    level: "fatal",
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  hub = new StreamHub(logger, () => feedUp);
  const none = undefined as never;
  app = await createGateway(config, verifier, new HealthRegistry(), logger, none, none, none, none, none, none, hub);
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${String((app.getHttpServer().address() as AddressInfo).port)}`;
});

afterAll(async () => {
  hub.shutdown();
  await app.close();
});

interface Opened {
  status: number;
  headers: Headers;
  read: (until: string) => Promise<string>;
  close: () => void;
  json: () => Promise<unknown>;
}

async function open(token: string | undefined, headers: Record<string, string> = {}): Promise<Opened> {
  const abort = new AbortController();
  const res = await fetch(`${base}/v1/stream`, {
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
    signal: abort.signal,
  });
  let text = "";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return {
    status: res.status,
    headers: res.headers,
    json: () => res.json() as Promise<unknown>,
    close: () => abort.abort(),
    read: async (until) => {
      const deadline = Date.now() + 5_000;
      reader ??= res.body?.getReader();
      while (!text.includes(until) && Date.now() < deadline && reader !== undefined) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString("utf8");
      }
      return text;
    },
  };
}

function caseEvent(tenantId: string): CanonicalEnvelope {
  return {
    eventId: randomUUID(),
    correlationId: `corr-${randomUUID()}`,
    causationId: null,
    tenantId,
    schemaVersion: "1.0.0",
    eventType: "case.opened",
    source: "service:cases",
    producer: "aegispulse-cases@abc1234",
    occurredAt: "2026-12-14T12:00:00Z",
    ingestedAt: "2026-12-14T12:00:00Z",
    idempotencyKey: `k-${randomUUID()}`,
    classification: { sensitivity: "CONFIDENTIAL", status: "INGESTED" },
    payload: { caseId: "c-1", caseNumber: "AP-2026-000007", type: "TRANSACTION_RISK", to: "OPEN", severity: "HIGH" },
  } as CanonicalEnvelope;
}

describe("GET /v1/stream (FR-SSE-01, FR-SSE-02)", () => {
  it("FR-SSE-01 authorization: token, contract roles and the tenant rule are checked before any frame", async () => {
    const cases: [string | undefined, Record<string, string>, number][] = [
      [undefined, {}, 401],
      [tokens["auditor"], {}, 403],
      [tokens["analyst"], { "x-aegis-tenant": OTHER }, 403],
      [tokens["admin"], {}, 403],
      [tokens["admin"], { "x-aegis-tenant": "not-a-uuid" }, 422],
    ];
    for (const [token, headers, status] of cases) {
      const r = await open(token, headers);
      expect(r.status, JSON.stringify(headers)).toBe(status);
      expect(r.headers.get("content-type")).toContain("application/json");
      r.close();
    }
  });

  it("FR-SSE-01 streams SSE frames: connected comment, retry, then this tenant's projections only", async () => {
    const s = await open(tokens["viewer"]);
    expect(s.status).toBe(200);
    expect(s.headers.get("content-type")).toContain("text/event-stream");
    expect(s.headers.get("x-accel-buffering")).toBe("no");
    expect(s.headers.get("x-content-type-options")).toBe("nosniff"); // NFR-08 headers reach the stream's head too
    expect(s.headers.get("cache-control")).toContain("no-cache");
    expect(await s.read("connected")).toContain("retry: 3000");
    const mine = caseEvent(TENANT);
    hub.publish(caseEvent(OTHER));
    hub.publish(mine);
    const text = await s.read(mine.eventId);
    expect(text).toContain(`id: ${mine.eventId}`);
    expect(text).toContain("event: case.opened");
    expect(text).toContain('"caseNumber":"AP-2026-000007"');
    expect(text.match(/^id: [0-9a-f-]{36}$/gm)).toEqual([`id: ${mine.eventId}`]); // the only event id
    expect(text).toMatch(/^id: $/m); // the connected frame keeps the client's (empty) last id
    s.close();
  });

  it("FR-SSE-02 the sixth concurrent stream of a user answers 429 STREAM_LIMIT", async () => {
    const streams = await Promise.all(Array.from({ length: 5 }, () => open(tokens["analyst"])));
    expect(streams.map((s) => s.status)).toEqual([200, 200, 200, 200, 200]);
    const sixth = await open(tokens["analyst"]);
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toMatchObject({ error: { code: "STREAM_LIMIT" } });
    for (const s of streams) s.close();
    // The slots are released once the server sees the disconnects.
    for (let i = 0; i < 50 && hub.openStreams() > 0; i++) await new Promise((r) => setTimeout(r, 50));
    const again = await open(tokens["analyst"]);
    expect(again.status).toBe(200);
    again.close();
  });

  it("FR-SSE-02 Last-Event-ID is accepted and echoed on the connected frame, never replaced by a counter", async () => {
    const s = await open(tokens["viewer"], { "last-event-id": "0193b6c8-aaaa-7bbb-8ccc-0123456789ab" });
    expect(s.status).toBe(200);
    expect(await s.read("connected")).toContain("id: 0193b6c8-aaaa-7bbb-8ccc-0123456789ab");
    s.close();
  });

  it("FR-SSE-01 answers 503 while the feed is down", async () => {
    feedUp = false;
    const r = await open(tokens["viewer"]);
    feedUp = true;
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "DEPENDENCY_UNAVAILABLE" } });
  });
});
