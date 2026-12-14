// Request body handling for the gateway (NFR-08, FR-WHK-02). Webhook bodies stay raw bytes up to 1 MiB: the HMAC is
// computed over them and malformed JSON must surface as 422 only *after* signature verification, so the gateway never
// parses them. Every other JSON route is parsed strictly here (malformed → 400) with the 256 KiB limit.
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { HttpServer } from "@aegispulse/ts-platform/http";

export const WEBHOOK_PREFIX = "/webhooks/";
export const WEBHOOK_BODY_LIMIT = 1024 * 1024;

export function installBodyParsing(app: HttpServer): void {
  app.addHook("onRoute", (route) => {
    if (route.url.startsWith(WEBHOOK_PREFIX)) route.bodyLimit = WEBHOOK_BODY_LIMIT;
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
