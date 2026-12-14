// Web security of the public API (NFR-08 "Web"): security headers on every answer and strict CORS for the console origin
// only (PUBLIC_CONSOLE_URL). HSTS is set at Cloudflare (NFR-08). Transport only.
import type { HttpServer } from "@aegispulse/ts-platform/http";

/**
 * The API answers JSON or an event stream, never a document: nothing may load or frame it (stricter than the console's
 * `default-src 'self'`, which applies to the HTML it serves).
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-site",
};

export const CORS_METHODS = "GET, POST, PUT, PATCH, DELETE";
export const CORS_REQUEST_HEADERS =
  "authorization, content-type, idempotency-key, x-aegis-tenant, x-correlation-id, x-request-id, last-event-id";
export const CORS_EXPOSED_HEADERS = "x-request-id, x-correlation-id, retry-after";
const CORS_MAX_AGE_S = "600";

/** The console origin (scheme://host[:port]) from PUBLIC_CONSOLE_URL. */
export function consoleOrigin(publicConsoleUrl: string): string {
  return new URL(publicConsoleUrl).origin;
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Headers are set when the request arrives, on the reply: Nest's @Sse writer copies the reply's headers into the
 * stream's head, which an onSend hook would never see.
 */
export function installWebSecurity(app: HttpServer, allowedOrigin: string): void {
  app.addHook("onRequest", async (request, reply) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) void reply.header(name, value);
    void reply.header("cache-control", "no-store"); // an SSE answer replaces it with its own no-cache set
    const origin = single(request.headers["origin"]);
    const allowed = origin === allowedOrigin;
    if (
      request.method === "OPTIONS" &&
      origin !== undefined &&
      request.headers["access-control-request-method"] !== undefined
    ) {
      // A CORS preflight is answered before routing (no route has OPTIONS); another origin gets 403, no CORS headers.
      if (!allowed) {
        await reply.code(403).send({ error: { code: "FORBIDDEN", message: "origin not allowed", details: [] } });
        return;
      }
      await reply
        .code(204)
        .header("access-control-allow-origin", allowedOrigin)
        .header("access-control-allow-methods", CORS_METHODS)
        .header("access-control-allow-headers", CORS_REQUEST_HEADERS)
        .header("access-control-max-age", CORS_MAX_AGE_S)
        .header("vary", "origin")
        .send();
      return;
    }
    void reply.header("vary", "origin");
    if (allowed) {
      void reply
        .header("access-control-allow-origin", allowedOrigin)
        .header("access-control-expose-headers", CORS_EXPOSED_HEADERS);
    }
  });
}
