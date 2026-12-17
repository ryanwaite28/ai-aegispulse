// Request body handling for the gateway (NFR-08, FR-WHK-02). Webhook bodies stay raw bytes up to 1 MiB: the HMAC is
// computed over them and malformed JSON must surface as 422 only *after* signature verification, so the gateway never
// parses them. Every other JSON route is parsed strictly here (malformed → 400) with the 256 KiB limit.
import type { IncomingMessage } from "node:http";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { HttpServer } from "@aegispulse/ts-platform/http";

export const WEBHOOK_PREFIX = "/webhooks/";
export const WEBHOOK_BODY_LIMIT = 1024 * 1024;
/**
 * The most an over-limit body is read (and discarded) before the 413: the API Ingress's `proxy-body-size` (2m, §5.9),
 * so nothing larger reaches the gateway behind it. A larger declared body is refused without reading it.
 */
export const DRAIN_LIMIT = 2 * 1024 * 1024;

/** Reads and discards the rest of a request body; settles when it ends, fails or the connection closes. */
function drain(raw: IncomingMessage): Promise<void> {
  if (raw.complete) return Promise.resolve();
  return new Promise((resolve) => {
    raw.once("end", resolve).once("error", resolve).once("close", resolve);
    raw.resume();
  });
}

export function installBodyParsing(app: HttpServer): void {
  app.addHook("onRoute", (route) => {
    if (route.url.startsWith(WEBHOOK_PREFIX)) route.bodyLimit = WEBHOOK_BODY_LIMIT;
  });
  // A declared body over the route's limit is answered 413 only after it has been read. Answering first and closing
  // the socket while ingress-nginx is still writing the buffered body makes nginx fail the write (EPIPE) and answer
  // 502 itself, never forwarding the 413 (smoke, pipeline 230: `writev() failed (32: Broken pipe) while sending
  // request to upstream`). Bodies without a Content-Length keep Fastify's streaming limit.
  app.addHook("onRequest", async (request) => {
    const declared = Number(request.headers["content-length"]);
    const limit = request.routeOptions.bodyLimit;
    if (!Number.isFinite(declared) || limit === undefined || declared <= limit) return;
    if (declared <= DRAIN_LIMIT) await drain(request.raw);
    throw Object.assign(new Error("Request body is too large"), {
      statusCode: 413,
      code: "FST_ERR_CTP_BODY_TOO_LARGE",
    });
  });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const raw = body as Buffer;
    if (request.url.startsWith(WEBHOOK_PREFIX)) {
      done(null, raw);
      return;
    }
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      const error = Object.assign(new Error("malformed JSON body"), { statusCode: 400 });
      done(error, undefined);
      return;
    }
    const nul = nulPath(parsed, "body");
    if (nul !== undefined) {
      // No contract field carries U+0000, and PostgreSQL refuses it in text: it answered 503 from the registry
      // (Schemathesis, Phase 17). Refused here as a validation error, before any service sees it.
      const detail = { field: nul, message: "must not contain a NUL character" };
      done(new DomainError("VALIDATION_ERROR", "request failed validation", { details: [detail] }), undefined);
      return;
    }
    done(null, parsed);
  });
}

const NUL = "\u0000";

/** The path of the first string (key or value) containing U+0000, or undefined. */
export function nulPath(value: unknown, path: string): string | undefined {
  if (typeof value === "string") return value.includes(NUL) ? path : undefined;
  if (Array.isArray(value)) return nulInArray(value, path);
  if (typeof value === "object" && value !== null) return nulInObject(value as Record<string, unknown>, path);
  return undefined;
}

function nulInArray(items: readonly unknown[], path: string): string | undefined {
  for (const [i, item] of items.entries()) {
    const found = nulPath(item, `${path}[${String(i)}]`);
    if (found !== undefined) return found;
  }
  return undefined;
}

function nulInObject(object: Record<string, unknown>, path: string): string | undefined {
  for (const [key, item] of Object.entries(object)) {
    if (key.includes(NUL)) return `${path}.<key>`;
    const found = nulPath(item, `${path}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}
