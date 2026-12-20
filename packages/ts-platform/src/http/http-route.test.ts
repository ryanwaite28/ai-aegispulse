// NFR-07: the route template, never the concrete path, is handed to the HTTP instrumentation as http.route, so
// http_server_duration can be grouped by route (p95 latency alert, webhook rejection rate) without ids in labels.
import { Writable } from "node:stream";
import type { Server } from "node:http";
import { context, INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { RPCType, setRPCMetadata, type RPCMetadata } from "@opentelemetry/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../logging/index.js";
import { createHttpServer } from "./index.js";

const logger = createLogger({
  service: "test",
  version: "t",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});
afterAll(() => {
  context.disable();
});

/**
 * Does what HttpInstrumentation does to an incoming request: emits it inside a context that carries fresh HTTP RPC
 * metadata (the instrumentation later reads `route` from it). Returns the metadata of each request, in order.
 */
function instrument(server: Server): RPCMetadata[] {
  const seen: RPCMetadata[] = [];
  const emit = server.emit.bind(server) as (event: string, ...args: unknown[]) => boolean;
  server.emit = ((event: string, ...args: unknown[]): boolean => {
    if (event !== "request") return emit(event, ...args);
    const metadata: RPCMetadata = { type: RPCType.HTTP, span: trace.wrapSpanContext(INVALID_SPAN_CONTEXT) };
    seen.push(metadata);
    return context.with(setRPCMetadata(context.active(), metadata), () => emit(event, ...args));
  }) as Server["emit"];
  return seen;
}

describe("http.route from the Fastify route (NFR-07)", () => {
  it("sets the template for matched routes and leaves unmatched requests without a route", async () => {
    const server = createHttpServer({ logger });
    server.post("/v1/webhooks/:sourceKey", (_req, reply) => reply.status(202).send({}));
    const base = await server.listen({ host: "127.0.0.1", port: 0 });
    const seen = instrument(server.server);
    try {
      const accepted = await fetch(`${base}/v1/webhooks/acme-feed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(accepted.status).toBe(202);
      expect((await fetch(`${base}/nope/123`)).status).toBe(404);
    } finally {
      await server.close();
    }
    expect(seen.map((m) => m.route)).toEqual(["/v1/webhooks/:sourceKey", undefined]);
  });
});
