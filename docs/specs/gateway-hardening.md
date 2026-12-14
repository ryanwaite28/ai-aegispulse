# Spec — Gateway hardening (Phase 17 workstream; FR-AUTH-06, NFR-08)

| | |
|---|---|
| Phase | 17 — Gateway Completion & SSE (`PROJECT.md` §11), workstream "Gateway hardening"; slice 17c1 (headers, CORS, rate limit, limits, error map), 17c2 (OpenAPI examples + Schemathesis, controller lint rule), ZAP on dev |
| Owner runtime(s) | `gateway/nest-http` (transport) |
| Status | 17c1 UNIT-VERIFIED locally (2026-12-14); 17c2a controller rule enforced (2026-12-14); 17c2b OpenAPI examples + Schemathesis PENDING |
| Related NFRs | NFR-08 (Web, Input handling, Rate limits), NFR-09 |
| Related ADRs | ADR-0013 |

## 1. Requirement (PROJECT.md §11 Phase 17, NFR-08)
> - Complete public OpenAPI (every route in §8.3) with examples; Schemathesis fuzz run green
> - Security headers, CORS (console origin), per-pod rate limit, body limits per route, error mapping table tests for every §8.4 code
> - Typed service clients for every action used by controllers; controller lint rule: one service-client call per controller method, no `*.service.ts` files in the gateway, no datastore imports (except documented compositions: `GET /v1/transactions/{id}`)
> - ZAP API scan clean (no High)
>
> NFR-08 Web: strict CORS (console origin only), security headers (CSP `default-src 'self'`, HSTS at Cloudflare, `X-Content-Type-Options`, `Referrer-Policy: no-referrer`), no cookies for auth.

## 2. Behavior (17c1)
- **Security headers** on every answer, set in an `onRequest` hook on the reply (so the `@Sse` head gets them too; Nest copies the reply's headers there): `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-site`, `Cache-Control: no-store` (an SSE answer replaces it with its own no-cache set). **Clarification:** the API answers JSON or an event stream, never a document, so its CSP is `default-src 'none'` (stricter than the console's `default-src 'self'`, which is the HTML policy NFR-08 names and which `apps/console/nginx.conf` sends). HSTS stays at Cloudflare.
- **CORS:** the only allowed origin is the origin of `PUBLIC_CONSOLE_URL` (§10.4, now also read by the gateway). A request from it gets `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers: x-request-id, x-correlation-id, retry-after`; every answer has `Vary: origin`. A preflight (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) from it gets 204 with the allowed methods and request headers (`authorization`, `content-type`, `idempotency-key`, `x-aegis-tenant`, `x-correlation-id`, `x-request-id`, `last-event-id`), max-age 600; from any other origin 403 `FORBIDDEN` without CORS headers. No credentials mode (Bearer tokens, no cookies).
- **Per-pod rate limit** (`@nestjs/throttler` 6.8.0, in memory, defense only): 1,200 requests per minute per authenticated principal (tenant + user or integration client) and pod → then 429 `RATE_LIMITED`. **Clarification (numbers and key):** PROJECT.md names the library but no limit; 20/s on average equals the ingress's per-IP rate (§5.9). Unauthenticated requests are not counted: behind the ingress every request has the same peer address, and those routes have their own limits (FR-AUTH-01 login throttling, webhook HMAC, the ingress per-IP limit).
- **Body limits** (unchanged, already tested): JSON 256 KiB, `/webhooks/*` 1 MiB raw, 413 beyond; `/v1/stream` at most 1 KiB at the ingress.
- **Error map:** every §8.4 code maps to its documented status in the kit (`packages/ts-platform/src/http/http.test.ts` "maps every code in PROJECT.md §8.4"); the gateway uses that mapping through its error filter.

## 5. Layer placement
| Piece | File |
|---|---|
| Headers + CORS hook | `gateway/nest-http/src/common/web-security.ts` |
| Rate-limit guard | `gateway/nest-http/src/common/guards/principal-throttler.guard.ts` (after `JwtAuthGuard`) |
| Config | `PUBLIC_CONSOLE_URL` in `gateway/nest-http/src/config.ts`, compose, the overlays' shared env ConfigMap |

## 7. Test plan (17c1)
| Level | Test | Proves |
|---|---|---|
| Unit (gateway) | `src/common/web-security.test.ts` | headers on 200/401/404; CORS for the console origin only; preflight 204 / 403 |
| Unit (gateway) | `src/modules/stream.test.ts` | the headers reach the SSE head |
| Unit (gateway) | `src/common/guards/principal-throttler.test.ts` | 1,201st request of a principal → 429 `RATE_LIMITED`; another principal and `/livez` unaffected |
| Unit (gateway) | `src/modules/webhooks.test.ts` | body limits |
| Unit (kit) | `packages/ts-platform/src/http/http.test.ts` | §8.4 map |

## Controller rule (17c2a)
- `ci/lib/gateway-controller-calls.mts` parses every `*.controller.ts` with the TypeScript compiler: in each `@Controller` class, a typed client is a constructor parameter typed `…Client`; a call is `this.<client>.<method>(…)`. The count is the worst single execution path: the branches of `if`/`else` and `?:` are alternatives, so a route that picks one of two backing actions by its oneOf body (PATCH /v1/tenants/{id}) makes one call.
- Documented compositions with their limit: `TransactionsController.get` = 3 (FR-TXN-06: ingestion, cases, events). Any other method above one call fails `lint:node`.
- **Defect found while building it:** a first version stopped walking after the first child of every node (`ts.forEachChild` stops at a truthy callback result) and passed everything; the self-tests now include a failing fixture.

