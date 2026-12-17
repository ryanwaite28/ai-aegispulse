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
- **Body limits** (unchanged, already tested): JSON 256 KiB, `/webhooks/*` 1 MiB raw, 413 beyond; `/v1/stream` at most 1 KiB at the ingress. **2026-12-17 (Phase 18, smoke on pipeline 230):** a declared body over the route's limit is read and discarded, up to 2 MiB (the API Ingress's cap), before the 413. Answering first and closing made ingress-nginx fail its write and answer 502. A larger declared body is refused without reading. Test: `webhooks.test.ts` "answers 413 to an over-limit body only after reading it" (socket level).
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

## HTTP idempotency on every mutation (2026-12-15)
Closes the finding above (§3, NFR-02).

- **Files `deleteFile`:** the key goes through the existing kit (`files.idempotency_records`, scope `deleteFile`), in the same transaction as the soft delete. A repeat with the same key and body answers 200, as the first did, where a repeat without a key is 404. The audit event is written once.
- **Events:** the §7.6 amendment adds the `idempotency_records` collection (migration `20261215000001-idempotency-records.cjs`). `src/service/idempotent-actions.ts` wraps `createReplayJob`, `cancelReplayJob`, `overrideClassification`, `replayDeadLetter` and `discardDeadLetter`.
  - Keys are scoped by tenant (lower-cased; `-` for a PLATFORM_ADMIN action across tenants) and by caller (`user:…` / `integration:…`), and are 1–128 printable ASCII characters.
  - The same key with a different body is 409 `IDEMPOTENCY_KEY_REUSED`. A request that fails stores nothing.
- **Security review (approve with fixes), all applied:**
  - **H-1:** a stored override answer could serve restricted-tier content to roles that may not read it, and copied it outside its tier. The override and dead-letter actions now store a reference (`{eventId}`, `{deadLetterId}`). A repeat re-reads it with the caller's current rights: the restricted tier is COMPLIANCE_AUDITOR-only, and dead-letter views are masked and in the caller's scope.
    - Product decision: a repeat of an override that moved the event to RESTRICTED answers `EVENT_NOT_FOUND` to a caller who cannot read that tier, as `GET /v1/events/{id}` does. Tier control wins over "the same answer".
    - Replay jobs are stored as answered; their answers hold no event content.
  - **M-1:** the whole authorization (role, tenant, and "a person" for override and dead letters) now runs before the store lookup.
  - **M-2:** the claim is kept alive (extended every 10 s) while the action runs, so a slow action is not taken over. A failed release no longer hides the original error, and an answer that could not be stored is logged (`idempotency.answer_not_stored`, `idempotency.complete_failed`).
  - **L-1 and L-2:** caller scoping and tenant lower-casing.
  - **L-3:** keys are limited to 128 characters.
  - **L-4:** solved by storing references.
- **Clarification:** Mongo has no row lock to wait on, so the first request holds a 30 s claim (heartbeat) that a concurrent repeat waits on.
  - Residual risk, documented and not fixed: the answer is not stored atomically with the action. If the process dies between the action and storing its answer, a repeat after the claim lapses runs the action again. For `createReplayJob`, that means a second job. The other four actions return the current state when repeated.
- **Contracts:** `IDEMPOTENCY_KEY_REUSED` (and a 409 where missing) is listed on these operations in `events.internal.yaml`, `files.internal.yaml` and `gateway.public.yaml`.
- **Tests:**
  - `services/events/src/service/idempotent-actions.test.ts` (8): no key, bad key, waiting for a running first request, lapsed-claim takeover, failure stores nothing plus 409, 24 h expiry, per-caller and per-tenant keys, and a reference codec.
  - Integration:
    - replay create, including a concurrent repeat that yields one job and a 403 before any stored answer, plus cancel;
    - override, including a RESTRICTED move: the store holds only `{eventId}`, a repeat by a TENANT_ADMIN is 404, and an integration client is 403;
    - dead-letter discard, including an integration client that is 403 with a used key;
    - files `deleteFile`.
  - E2E `tests/e2e/replay.e2e.test.ts`: a repeated create through the gateway, then a 409.

## PLATFORM_ADMIN actingAs trace on reads (2026-12-16)
Carried from the Phase 16 security review (m-2). FR-AUTH-06 says every PLATFORM_ADMIN action through `X-Aegis-Tenant` is audited with `actingAs`. Mutations already were: the audit log and events carry it. Reads left no trace outside data-intel.

- **Trace:** one INFO log line per action, with `actingAs: "PLATFORM_ADMIN"`, `actor` (`user:{id}`) and `tenantId` (the target tenant). No request content. Search key: `actingAs=PLATFORM_ADMIN`.
- **Node services:**
  - `tenantAccess` (`packages/ts-platform/src/auth`) calls `noteActingAs`, which writes into the request's `RequestTrace` in the log context.
  - `createHttpServer` adds the trace in `onRequest` and logs `platform_admin.acting` in `onResponse`, with `method`, `route` (the template, never the URL with ids or query) and `status`.
  - Outside an HTTP request (consumers, jobs) the note is a no-op; PLATFORM_ADMIN only arrives over HTTP.
  - This covers events, files, ingestion, orchestrator and the gateway stream, and any future route that authorizes through the kit.
- **Registry:** `TenantAccess.forTenantAction` (the user, service-account, entity and watchlist actions) and `TenantService.authorizeTenantRead`, logging `platform_admin.acting` with the action name.
- **Cases:** `RiskEvaluationService.tenantFor`, through which every case, audit and evaluation action resolves its tenant.
- **Data-intel:** unchanged since slice 16e2 (`intel.read` with `actingAs`).
- **Security review (Phase 17 exit), fixed:**
  - M-1: the events dead-letter actions authorized PLATFORM_ADMIN in their own `scope()`, not through `tenantAccess`, so they left no line. `scope()` now notes it, with `tenantId: "*"` for the platform-wide view (no `X-Aegis-Tenant`). Test: `dead-letter-scope.test.ts` (3).
  - m-4: a Node request whose client goes away before the answer now also logs its line (`onRequestAbort`, `status: "aborted"`). The entry is removed once logged, so a request never logs two lines. Checked with a real-socket probe against the built kit: a slow GET and a hijacked SSE reply, aborted, log one line each.
  - m-6: the registry's tenant-detail read does not log for the platform tenant id, which answers 404.
- **Clarification:** "audited" for reads means this structured log line, retained with the service logs (NFR-07). It does not mean an audit-log entry: §7.4's audit log records changes, and a row per read would put platform reads into tenant audit chains.
- **Tests:** `packages/ts-platform/src/http/http.test.ts` "FR-AUTH-06 actingAs trace" (2); `TenantAccessTraceTest` (registry, 2); `TenantForTraceTest` (cases, 2).

## Fuzz run 7: first run on dev (2026-12-16)
- **Run:** `verify:dev:fuzz`, pipeline 224, job 5568, started with the owner's go-ahead after the smoke passed. It went through Cloudflare to `aegispulse-api.rmwhs-dev.space` at 15 requests/s: 3,948 generated cases, 65 unique findings. No 5xx, and no timeouts.
- **Findings 1–64: TRACE → 405 without `Allow` (ST204).** One per operation. The body is Cloudflare's HTML 405 page: the edge refuses TRACE and the request never reaches the gateway. This is outside the application and not configurable per zone. Decision: when the run goes through the edge (`FUZZ_EDGE=1`, set by `ci/fuzz-api.sh`), the harness writes a config that leaves `trace` out of `[phases.coverage] unexpected-methods`. GET, PUT, POST, DELETE, OPTIONS, PATCH and QUERY are still probed on every operation. The local run (no edge) keeps TRACE, where the gateway's own 405 with `Allow` is checked. Parsing was verified with the pinned Schemathesis 4.35.3.
- **Finding 65: schema-violating request accepted (ST201).** `POST /v1/webhook-sources` with `allowedAttachmentHosts` holding the same host twice answered 201. The contract states `uniqueItems`; ingestion's domain folded the duplicate. A code review of every `uniqueItems` input found the same in registry `CreateTenantInput` / `UpdateTenantSettingsInput.highRiskCountries`, `CreateUserInput` / `UpdateUserInput.roles` and `CreateEntityInput.aliases`.
  - **Fix:** exact duplicates are refused with `422 VALIDATION_ERROR`, as files already did for `relatedEntityIds`: zod `refine` in ingestion, `@UniqueElements` in registry. Items that differ only in case are distinct, and the domain still lower-cases and folds them (hosts).
  - **Not changed:** `OpenCaseInput.primaryEntityIds` is internal and sent by the orchestrator saga only. Cases still folds duplicates there, because refusing them would dead-letter a saga step over a harmless repeat.
  - **Tests:** `webhook-sources.routes.test.ts` (2), `CommandsUniqueItemsTest` (3), `TenantIT.FR_TEN_01_*` (now expects 422 for a duplicate country).
- **Run 8 (pipeline 225, 02691d8, job 5624):** green on dev, with 79 operations, 0 failures and 0 errors (JUnit `junit-20261217T010632Z.xml`, 818 s).

## ZAP scope guard hardening (security review, 2026-12-16)
Three layers keep the dev API scan on the dev API host (ADR-0014):
1. **The pin (`ci/lib/zap_openapi.py pin`)** replaces the root `servers`. It refuses the document if any path item or operation declares its own `servers` (these win over the root), if an operation declares `callbacks`, or if the document has top-level `webhooks`. The fetch refuses redirects, so the document comes from the target itself.
2. **ZAP's global exclusion** covers every URL that is not `https?://aegispulse-api[.]rmwhs-dev[.]space(:443)?/…`. This covers redirects and links found while attacking. The option key `globalexcludeurl.url_list.url(n)` with `regex`/`enabled` was read from the pinned image's jar. The pattern uses `[.]`, not `\.`, because `zap-api-scan.py` splits `-z` with `shlex`, which drops unquoted backslashes. Simulated against six URLs: only the dev API host is allowed.
3. **The report check (`check`)** fails the job when a report names another host. It now also fails when a report has no site list, or an empty one.

Not done: listing ZAP's contacted hosts from its API after the scan (review m-2). The exclusion is the preventive control, and the report check is the detective one.

