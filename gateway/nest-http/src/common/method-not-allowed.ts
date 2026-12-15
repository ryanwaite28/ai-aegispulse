// 405 for a method the contract does not define on an existing path (§8.4 METHOD_NOT_ALLOWED, Phase 17; found by the
// Schemathesis run: TRACE answered 404, as if the path did not exist). The path templates come from the generated route
// table of gateway.public.yaml, so the answer never drifts from the contract. Transport only.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { toErrorResponse, type HttpServer } from "@aegispulse/ts-platform/http";

interface Route {
  readonly method: string;
  readonly path: string;
}

export interface RouteMatcher {
  readonly pattern: RegExp;
  readonly methods: Set<string>;
  /** One character per segment, `1` literal, `0` parameter: a larger value is the more specific template. */
  readonly specificity: string;
}

/** Path template (`/v1/cases/{caseId}`) → its methods, as matchers over a request path. */
export function routeMatchers(routes: readonly Route[]): RouteMatcher[] {
  const byPath = new Map<string, Set<string>>();
  for (const r of routes) {
    const methods = byPath.get(r.path) ?? new Set<string>();
    methods.add(r.method.toUpperCase());
    byPath.set(r.path, methods);
  }
  return [...byPath].map(([path, methods]) => {
    if (methods.has("GET")) methods.add("HEAD");
    const specificity = path
      .split("/")
      .map((s) => (isParameter(s) ? "0" : "1"))
      .join("");
    return { pattern: templatePattern(path), methods, specificity };
  });
}

/**
 * The methods of the path a request addresses. OpenAPI matches a concrete path before a templated one, so
 * `GET /v1/events/replay` addresses `/v1/events/replay` (POST only → 405), not `/v1/events/{eventId}`. Templates
 * that match one path have the same number of segments; the first literal where they differ decides.
 */
export function allowedMethods(matchers: readonly RouteMatcher[], path: string): Set<string> {
  const matching = matchers.filter((m) => m.pattern.test(path));
  const best = matching.reduce((top, m) => (m.specificity > top ? m.specificity : top), "");
  return new Set(matching.filter((m) => m.specificity === best).flatMap((m) => [...m.methods]));
}

const isParameter = (segment: string): boolean => segment.startsWith("{") && segment.endsWith("}");

/**
 * `/v1/cases/{caseId}` → `^/v1/cases/[^/]+/?$`, segment by segment (no backtracking patterns). A literal character
 * that is special in a pattern is matched as a one-character class (`.` → `[.]`); contract paths use letters, digits,
 * `-`, `_`, `.` and `/` only, so `\`, `]` and `^` (unsafe in a class) are refused.
 */
function templatePattern(path: string): RegExp {
  const literal = (c: string): string => {
    if (String.raw`\]^`.includes(c)) throw new TypeError(`unexpected character ${c} in route ${path}`);
    return /[A-Za-z0-9_-]/.test(c) ? c : `[${c}]`;
  };
  const segments = path
    .split("/")
    .map((segment) => (isParameter(segment) ? "[^/]+" : [...segment].map(literal).join("")));
  return new RegExp(`^${segments.join("/")}/?$`);
}

function contractRoutes(): Route[] {
  const table = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@aegispulse/contracts/gateway-routes")), "utf8"),
  ) as Record<string, Route>;
  return Object.values(table);
}

export function installMethodNotAllowed(app: HttpServer, routes: readonly Route[] = contractRoutes()): void {
  const matchers = routeMatchers(routes);
  app.addHook("onRequest", async (request, reply) => {
    if (request.method === "OPTIONS") return; // CORS preflights are answered by the web-security hook
    const path = request.url.split("?")[0] ?? request.url;
    const allowed = allowedMethods(matchers, path);
    if (allowed.size === 0 || allowed.has(request.method)) return; // unknown path → 404 as before; known → route
    const { status, body } = toErrorResponse(
      new DomainError("METHOD_NOT_ALLOWED", `${request.method} is not allowed on this path`),
    );
    await reply
      .code(status)
      .header("allow", [...allowed].sort((a, b) => a.localeCompare(b)).join(", "))
      .send(body);
  });
}
