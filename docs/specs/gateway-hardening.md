# Spec — Gateway hardening (Phase 17 workstream; FR-AUTH-06, NFR-08)

| | |
|---|---|
| Phase | 17 — Gateway Completion & SSE (`PROJECT.md` §11), workstream "Gateway hardening"; slice 17c1 (headers, CORS, rate limit, limits, error map), 17c2 (OpenAPI examples + Schemathesis, controller lint rule), ZAP on dev |
| Owner runtime(s) | `gateway/nest-http` (transport) |
| Status | 17c1 UNIT-VERIFIED locally (2026-12-14); 17c2a controller rule enforced (2026-12-14); 17c2b Schemathesis harness + first fixes done locally (2026-12-14); 17c2c the remaining findings and examples PENDING |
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

## Schemathesis fuzz run (17c2b)
- **Harness:** `tests/security/api-fuzz.spec.ts` (opt-in `FUZZ=1`; `FUZZ_EXAMPLES`, default 25), Schemathesis 4.35.3 through `uvx`, config `tests/security/schemathesis.toml`. It runs every operation of `/v1/openapi.json` with a synthetic E2E tenant's TENANT_ADMIN token, which reaches Schemathesis only through the environment. It uses `--checks all` and deterministic generation, and writes JUnit and NDJSON to `ci-out/fuzz/`. Excluded: `GET /v1/stream` (it never ends) and `POST /webhooks/{sourceKey}` (the golden adversarial suite covers it). The Schemathesis cache (`.schemathesis/`) is git-ignored: it holds request samples.
- **Bundled spec:** `make contracts` now writes `packages/contracts/generated/openapi/gateway.public.json` (`redocly bundle`). The gateway serves it at `/v1/openapi.json`. Before this, it served the YAML with 1,020 references into the internal contracts, which no client, Schemathesis or ZAP could resolve. A gateway test asserts that no reference leaves the document.
- **First run (compose, 5 examples per operation): 78 of 80 operations had a finding.** Fixed in 17c2b:
  | Finding | Cause | Fix |
  |---|---|---|
  | Response violates schema (107) | §8.2 `details[]` items are `{field, issue}` (Java kit, contract). The TS and Python kits sent `{field, message}`, so one public envelope came out two ways | TS `wireDetails()` at the envelope; Python `issue`. Internal detail objects unchanged |
  | Undocumented 422 (18 operations) | the gateway validates path ids and `X-Aegis-Tenant`; the contract did not say so | 422 `ValidationError` declared on every operation that takes input (24) |
  | Undeclared method → 404/400 (28) | Fastify answers 404 for a method a path does not define | `common/method-not-allowed.ts`: a path known to the generated route table → 405 `METHOD_NOT_ALLOWED` + `Allow` (new §8.4 code) |
  | Malformed `Content-Type` → 500 | Nest wraps Fastify's 415 in an `HttpException` the filter did not map | 415 → `BAD_REQUEST` (400, §8.4); any other 4xx `HttpException` → `BAD_REQUEST`, never 500 |
  | `/readyz` and JWKS schema | the contract described `{status}` and `application/json` | `ReadinessStatus {ready, phase, checks[]}` for 200/503; `application/jwk-set+json` (RFC 7517) |
  | `Idempotency-Key` rejected | the contract lacked the gateway's 1–128 printable ASCII rule | pattern added |
  | `?cursor=` accepted | `pageQuery` dropped empty query values | empty values go to the owning service's validation |
  | eval-runs accepted a malformed `X-Aegis-Tenant` | the header was not read there | validated |
- **Expected 422s a schema cannot express** (config, GET operations only, only the "schema-valid request accepted" check): opaque list cursors, and the intel `tenantId` = X-Aegis-Tenant rule.
- **Second run (25 examples, rebuilt stack):** 0 response-schema violations, 0 undeclared methods, 0 content-type failures. **Remaining, slice 17c2c:**
  1. 409s on create from repeated random data (duplicate names and keys, `IDEMPOTENCY_KEY_REUSED`, `FILE_NOT_DOWNLOADABLE`): correct, documented answers. Add 409 to the expected statuses.
  2. Contract lengths and formats the services enforce: `refreshToken` and `clientId` sizes, `rationale` (≥ 20), `reason`, `justification` (≤ 2000), `filter.eventType` (≥ 1), connector `mapping` values (≥ 1), `allowedAttachmentHosts` (bare hostnames), `currency` (the FX table), `aliases` (a letter or digit).
  3. Defects: `POST /v1/entities` with a NUL in an alias answers 503, where it should be 422 (PostgreSQL refuses NUL in text). Repeated query parameters (`limit=null&limit=null`) are ignored, where they should be 422. Cases answers 400 with no details on `POST /v1/cases/{id}/assign` and on `GET /v1/audit` for some valid inputs. `PATCH /v1/connectors/{id}` answers 409 `IDEMPOTENCY_KEY_REUSED` without declaring it. `POST /v1/auth/logout` accepts the nil UUID as `X-Aegis-Tenant`.
  4. One `POST /v1/service-accounts` timed out after 15 s (the password hash under workstation load); cause not established.
  5. Examples for every route (§11 "with examples").

## 17c2c progress (2026-12-14)
- **Fixed:**
  - The gateway refuses U+0000 in a JSON body as 422 and names the field. PostgreSQL refuses NUL in text, and the registry used to answer 503.
  - A repeated query parameter is 422 ("must be given once"); it used to be ignored silently.
- **Contract:**
  - Lengths the services enforce: refresh tokens ≤ 512, `clientId` ≤ 100, `clientSecret` ≤ 512, tenant-status `reason` ≤ 500, `rationale` ≤ 4000, reevaluation `reason` ≤ 2000, `justification` ≤ 2000, replay `eventType` 1–200, connector `mapping` keys 1–64 and values 1–200, webhook-source `displayName` ≤ 200.
  - The attachment-host pattern; `currency` is the FX table's 20 codes.
  - `expectedVersion` is an int64 (0 to 2⁶³−1).
  - `IsoDateTime` offsets are Z or within ±18:00, the range Java's OffsetDateTime accepts.
  - 409 `IDEMPOTENCY_KEY_REUSED` is declared on the 14 operations that take `Idempotency-Key` and lacked it.
  - Logout no longer lists `X-Aegis-Tenant`, which it never reads.
- **Fuzz config:**
  - 409 and 429 are expected answers to schema-valid data (repeated generated names and keys; the documented throttles).
  - NUL is not generated as valid data.
  - The business rules on replay filters, connector URL hosts and entity names may answer 422 on those five operations.
- **Fourth run** (25 examples, 6,568 cases): 8 unique findings, down from 78 operations in the first run. Open:
  1. `GET /v1/entities?cursor=0&q=0&watchlistId=…` answered 503 `DEPENDENCY_UNAVAILABLE` with no details. The registry logged no error, and that answer is what the gateway gives when the registry misses its 3 s budget. With the `rotate-secret` timeout below, this points to the registry slowed by password hashing under fuzz load, not a query defect. Not established: rerun it alone.
  2. ~~`POST /v1/cases/{id}/assign` answers 400 with no details for some valid bodies.~~ **Fixed (part 2):** `expectedVersion` 9223372036854775806 is a valid int64, but the gateway carries JSON numbers as JavaScript numbers, exact only to 2⁵³−1. The rounded value passed Java's `long` range and Jackson refused it with a bare 400. The contract's maximum is now 9007199254740991. **Correction (part 3, fuzz run 5):** that cause was wrong. The cases service binds `expectedVersion` as a Java `Integer`, matching §7 `cases.cases.version INT`, so any value above 2³¹−1 overflowed: 9007199254740990 still answered 400. Jackson raises `InputCoercionException` for that, which the kit mapped to a bare 400. Fixed: the contract states int32 (maximum 2147483647), and the kit answers an out-of-range number with 422 naming the field.
  3. **Part 2:** a number is no longer read as a Java enum's position (`spring.jackson.datatype.enum.fail-on-numbers-for-enums`, registry and cases), so `GET /v1/service-accounts?status=0` is refused. The Java kit now answers a well-formed body with a wrong value (`MismatchedInputException`: wrong type, enum, unknown property) with 422 `VALIDATION_ERROR` and the field path, as the TS and Python runtimes do; only unparsable JSON stays 400. Still lenient: `GET /v1/audit?to=` (empty), `GET /v1/service-accounts?status=0`, and the logout and connector-run bodies Schemathesis marks invalid are accepted.
  4. `GET /v1/events/replay` matches `GET /v1/events/{eventId}`, so it answers 404 and Schemathesis expects 405. The overlap is in the contract's templates; decide whether to accept it or rename.
  5. One `rotate-secret` took more than 15 s under fuzz load; cause not established.
  6. Examples for every route.

## 17c2c part 3 (2026-12-15)
- **Item 3, measured on registry and cases images rebuilt with part 2:**
  - Refused with 422 and the field path: an unknown property in the logout body, and `status=0` / `status=x` on service accounts.
  - Still accepted: `"refreshToken": 5` (Jackson coerced the number to text) and `GET /v1/audit?to=` / `?from=`. The gateway passes the empty value on as `"to": ""`, and Jackson read it as null, meaning no bound.
  - **Fixed** in the Java kit (`StrictJsonCoercion`, a `JsonMapperBuilderCustomizer`). An empty string is never a date, number, UUID, enum or object; for a text field it stays a string, judged by its own length rules. A number or boolean is never text. Both answer 422 through `ErrorEnvelopeAdvice`.
  - The rule applies to the whole shared mapper, including the AMQP envelope codec, because the contracts type those payloads the same way.
  - The connector-run finding was a malformed `Idempotency-Key` on an unknown connector. The 404 comes first, which is the documented order.
- **Item 4, fixed:** the overlap is intentional. `redocly.yaml` already notes that OpenAPI matches the literal segment first. The gateway's 405 hook now follows that rule: of the templates that match a path, only the most specific counts, with a literal beating a parameter segment by segment. `GET /v1/events/replay` therefore answers 405 with `Allow: POST`; it used to fall through to `/v1/events/{eventId}`.
- **Item 6, examples:**
  - `make contracts` fails when a public operation lacks an example for its JSON request body or for any 2xx JSON response (`validate.ts`), or when an example does not match its schema (`no-invalid-media-type-examples: error`).
  - The examples come from recorded E2E traffic on the compose stack (`E2E_RECORD_EXAMPLES`, written outside the repository). `packages/contracts/scripts/openapi-examples.ts` replaces every token, secret, password and presigned signature with a fixed placeholder, then inserts the examples. Routes the suite does not reach are written by hand.

- **Fifth fuzz run (local, 25 examples, 6,818 cases): 4 unique findings**, down from 8. All fixed:
  1. `GET /v1/audit?to=0.5` was accepted, because Jackson read the numeric string as an epoch time. `StrictJsonCoercion` now reads `OffsetDateTime` only as RFC 3339 with seconds and an offset.
  2. Assign with `expectedVersion` 9007199254740990 answered a bare 400. The field is an int32 (see the correction to part 2 above). The contract now says int32, and the kit answers an out-of-range number with 422 naming the field.
  3. `runConnectorNow` accepted a malformed `Idempotency-Key`. The gateway now validates the key there and on `createReplayJob`, `cancelReplayJob` and `deleteFile`. `src/modules/idempotency-coverage.test.ts` fails when an operation that declares the header does not validate it.
  4. `completeUpload` refuses `parts` on a single-part upload (FR-FILE-13), with 422. This is now an expected answer in the fuzz config.
- **Found while fixing 3:** the services behind the key. Events has no HTTP idempotency store, and files' `deleteFile` ignores the key, although §3 says every mutation accepts one. This is a §11 checklist item; events needs a §7.6 amendment.
- **Sixth fuzz run (local, rebuilt registry, cases and gateway, 2026-12-15): green.** Schemathesis 4.35.3 reported no failures on 78 of 80 operations. The two excluded are the stream and the webhook receiver; the golden suite covers the receiver.
