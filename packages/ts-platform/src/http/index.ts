// Fastify transport adapter for Node services (PROJECT.md §6.1 internal adapters, §8.2, NFR-07, NFR-11).
// Transport only: request/correlation ids into the log context, body limits, §8.2 error envelopes, and the
// /livez /readyz /healthz probes. Services register their internal routes on the returned instance.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { HttpRateLimitedError, HttpStatusError } from "../http-client/index.js";
import { DomainError, PermanentError, PoisonMessageError, TransientError, describeError } from "../errors/index.js";
import type { HealthRegistry } from "../health/index.js";
import { getContext, runWithContext, type Logger, type RequestTrace } from "../logging/index.js";
import { context, trace } from "@opentelemetry/api";
import { getRPCMetadata, RPCType } from "@opentelemetry/core";

const CORRELATION = /^corr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** §8.4 code → HTTP status for DomainError (codes not listed default to 409). */
/** Every §8.4 error code with its HTTP status (kept in sync with PROJECT.md by http.test.ts). */
export const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  VALIDATION_ERROR: 422,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  METHOD_NOT_ALLOWED: 405,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  DEPENDENCY_UNAVAILABLE: 503,
  AUTH_INVALID_CREDENTIALS: 401,
  AUTH_RATE_LIMITED: 429,
  AUTH_REFRESH_INVALID: 401,
  AUTH_PASSWORD_POLICY: 422,
  TENANT_SUSPENDED: 403,
  TENANT_SLUG_TAKEN: 409,
  LAST_TENANT_ADMIN: 409,
  USER_EMAIL_TAKEN: 409,
  ENTITY_DUPLICATE: 409,
  WATCHLIST_NAME_TAKEN: 409,
  WEBHOOK_SOURCE_NOT_FOUND: 404,
  WEBHOOK_SIGNATURE_INVALID: 401,
  WEBHOOK_TIMESTAMP_SKEW: 401,
  WEBHOOK_REPLAY_DETECTED: 409,
  WEBHOOK_SOURCE_KEY_TAKEN: 409,
  CONNECTOR_RUN_THROTTLED: 429,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_KEY_REQUIRED: 422,
  FILE_TYPE_NOT_ALLOWED: 422,
  FILE_TOO_LARGE: 413,
  UPLOAD_RATE_LIMITED: 429,
  STORAGE_QUOTA_EXCEEDED: 413,
  UPLOAD_SESSION_EXPIRED: 409,
  UPLOAD_NOT_FOUND_IN_STORAGE: 409,
  UPLOAD_SIZE_MISMATCH: 409,
  FILE_NOT_DOWNLOADABLE: 409,
  FILE_QUARANTINED: 403,
  EVENT_NOT_FOUND: 404,
  CLASSIFICATION_JUSTIFICATION_REQUIRED: 422,
  REPLAY_FILTER_INVALID: 422,
  REPLAY_TARGET_NOT_ALLOWED: 422,
  REPLAY_JOB_NOT_CANCELLABLE: 409,
  CASE_NOT_FOUND: 404,
  CASE_INVALID_TRANSITION: 409,
  CASE_CONFLICT: 409,
  CASE_FOUR_EYES_REQUIRED: 409,
  CASE_NOTE_LOCKED: 409,
  DEAD_LETTER_NOT_FOUND: 404,
  DEAD_LETTER_ALREADY_RESOLVED: 409,
  STREAM_LIMIT: 429,
};

export interface ErrorEnvelope {
  readonly error: { readonly code: string; readonly message: string; readonly details: readonly unknown[] };
  readonly meta: { readonly requestId?: string; readonly correlationId?: string; readonly traceId?: string };
}

/**
 * §8.2 `details[]` items are `{ field?, issue }` (as the Java kit and the public contract's ErrorDetail). The TS kit's
 * DomainError details carry the text as `message`; it is renamed here, at the wire, so every runtime answers alike
 * (found by the Schemathesis run, Phase 17). Upstream details that already say `issue` pass through.
 */
export function wireDetails(details: readonly unknown[]): unknown[] {
  return details.map((d) => {
    if (typeof d !== "object" || d === null) return { issue: String(d) };
    const { field, issue, message } = d as { field?: unknown; issue?: unknown; message?: unknown };
    let text = "";
    if (typeof issue === "string") text = issue;
    else if (typeof message === "string") text = message;
    return { ...(typeof field === "string" ? { field } : {}), issue: text };
  });
}

function envelope(code: string, message: string, details: readonly unknown[] = []): ErrorEnvelope {
  const ctx = getContext();
  const span = trace.getActiveSpan()?.spanContext();
  return {
    error: { code, message, details: wireDetails(details) },
    meta: {
      ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
      ...(span === undefined ? {} : { traceId: span.traceId }),
    },
  };
}

/** Maps any thrown value to (status, §8.2 envelope); never leaks stacks or internal messages for 5xx. */
export function toErrorResponse(error: unknown): { status: number; body: ErrorEnvelope } {
  if (error instanceof DomainError) {
    return { status: STATUS_BY_CODE[error.code] ?? 409, body: envelope(error.code, error.message, error.details) };
  }
  if (error instanceof HttpStatusError)
    return { status: error.status, body: envelope(error.code, error.message, error.details) };
  if (error instanceof HttpRateLimitedError) return { status: 429, body: envelope(error.code, error.message) };
  if (error instanceof TransientError)
    return { status: 503, body: envelope("DEPENDENCY_UNAVAILABLE", "dependency unavailable") };
  if (error instanceof PermanentError || error instanceof PoisonMessageError) {
    return { status: 422, body: envelope(error.code, error.message) };
  }
  const fastifyError = error as Partial<FastifyError>;
  if (fastifyError.code === "FST_ERR_CTP_BODY_TOO_LARGE")
    return { status: 413, body: envelope("PAYLOAD_TOO_LARGE", "body too large") };
  if (fastifyError.validation !== undefined)
    return { status: 422, body: envelope("VALIDATION_ERROR", "request failed validation") };
  if (typeof fastifyError.statusCode === "number" && fastifyError.statusCode >= 400 && fastifyError.statusCode < 500) {
    return {
      status: fastifyError.statusCode,
      body: envelope("BAD_REQUEST", "malformed request or unsupported content type"),
    };
  }
  return { status: 500, body: envelope("INTERNAL_ERROR", "internal error") };
}

/** A Fastify instance logging through the platform pino logger. */
export type HttpServer = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>;

export interface HttpServerOptions {
  readonly logger: Logger;
  /** JSON APIs 256 KiB (NFR-08); webhook ingestion raises it to 1 MiB on its own route. */
  readonly bodyLimit?: number;
  /** The NestJS gateway sets true: Nest installs its own 404 and error handling (its envelope filter maps both). */
  readonly nestManaged?: boolean;
}

export function createHttpServer(options: HttpServerOptions): HttpServer {
  const app = Fastify({
    loggerInstance: options.logger,
    disableRequestLogging: true,
    bodyLimit: options.bodyLimit ?? 256 * 1024,
    genReqId: (req) => {
      const inbound = req.headers["x-request-id"];
      return typeof inbound === "string" && REQUEST_ID.test(inbound) ? inbound : `req_${randomUUID()}`;
    },
    requestIdHeader: false,
  });

  const traces = new WeakMap<object, RequestTrace>();
  app.addHook("onRequest", (request, reply, done) => {
    // NFR-07: the route template (not the path) becomes http.route on the server span and on http_server_duration.
    const rpc = getRPCMetadata(context.active());
    const route = request.routeOptions.url;
    if (rpc?.type === RPCType.HTTP && route !== undefined) rpc.route = route;
    const inbound = request.headers["x-correlation-id"];
    const correlationId = typeof inbound === "string" && CORRELATION.test(inbound) ? inbound : `corr-${randomUUID()}`;
    void reply.header("x-correlation-id", correlationId).header("x-request-id", request.id);
    const requestTrace: RequestTrace = {};
    traces.set(request, requestTrace);
    runWithContext({ correlationId, requestId: request.id, trace: requestTrace }, done);
  });

  // FR-AUTH-06: a PLATFORM_ADMIN request on another tenant (reads included) leaves one actingAs line, also when the
  // client goes away before the answer (status "aborted"). The entry is removed once logged: never two lines.
  const logActing = (request: FastifyRequest, status: number | "aborted"): void => {
    const acting = traces.get(request)?.actingAs;
    traces.delete(request);
    if (acting === undefined) return;
    options.logger.info(
      {
        actingAs: "PLATFORM_ADMIN",
        actor: acting.actor,
        tenantId: acting.tenantId,
        method: request.method,
        route: request.routeOptions.url,
        status,
        requestId: request.id,
      },
      "platform_admin.acting",
    );
  };
  app.addHook("onResponse", (request, reply, done) => {
    logActing(request, reply.statusCode);
    done();
  });
  app.addHook("onRequestAbort", (request, done) => {
    logActing(request, "aborted");
    done();
  });

  if (options.nestManaged !== true) {
    app.setErrorHandler((error, _request, reply) => {
      const { status, body } = toErrorResponse(error);
      if (status >= 500) options.logger.error({ err: describeError(error) }, "request failed");
      void reply.status(status).send(body);
    });
  }

  if (options.nestManaged !== true) {
    app.setNotFoundHandler((_request, reply) => {
      void reply.status(404).send(envelope("NOT_FOUND", "route not found"));
    });
  }

  return app;
}

/** /livez (never checks dependencies), /readyz (503 until ready), /healthz (same report, traced). */
export function registerHealthRoutes(app: HttpServer, health: HealthRegistry): void {
  app.get("/livez", async () => health.livez());
  const report = async (_request: unknown, reply: FastifyReply): Promise<FastifyReply> => {
    const r = await health.readyz();
    return reply.status(r.ready ? 200 : 503).send(r);
  };
  app.get("/readyz", report);
  app.get("/healthz", report);
}
