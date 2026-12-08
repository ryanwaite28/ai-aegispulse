# Spec — FR-CON-01 / FR-CON-02 / FR-CON-03 / FR-CON-04 — Connectors

| | |
|---|---|
| Phase | 13 — Connectors (`PROJECT.md` §11); slices 13a (FR-CON-01), 13b (FR-CON-02/03), 13c (FR-CON-04) |
| Owner runtime(s) | `services/ingestion` (+ gateway `/v1/connectors*`, `workers/scheduler-trigger` `connectors-run-due`) |
| Status | **13a** RUNTIME-VERIFIED on the compose stack (2026-12-08): 14 unit tests, 5 integration tests against PostgreSQL 18, its E2E journeys in two runs (see §8). **13b**, **13c** NOT STARTED |
| Related NFRs | NFR-02 (idempotency), NFR-04 (layering), NFR-06 (RLS) |
| Related ADRs | ADR-0016 (tenant RLS), ADR-0027 (remote attachments) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-CON-01**: `TENANT_ADMIN` registers a connector: `kind` (`RSS|ATOM|SEC_EDGAR_ATOM|JSON_FEED`), `url` (https only; host added to the connector's allowlist), `schedule` (`intervalMinutes` 15–1440), `category` default for items, `trustLevel`, `mapping` (JSONPath per canonical field for `JSON_FEED`). Enable/disable, update, delete (soft).
> - **FR-CON-02**: `runDueConnectors` (every 15 min via CronJob) fetches each due connector with conditional requests (`ETag`/`If-Modified-Since`), 10 s timeout, 5 MiB body cap, max 3 redirects within the allowlist, and DNS-rebinding/private-IP blocking (FR-FILE-11 guard reused). Advisory lock per connector prevents concurrent runs across replicas.
> - **FR-CON-03**: Each feed item is normalized into `AEGIS_MARKET_EVENT_V1` (`externalId` = item guid/id or SHA-256 of link) and flows through the exact same persistence + idempotency + outbox path as FR-WHK-05 (`source = connector:{connectorKey}`). The cursor (`last_item_published_at`, `etag`) advances only after the transaction commits.
> - **FR-CON-04**: Failures (HTTP ≥ 400, parse errors, timeouts) increment `consecutive_failures`; after 5 consecutive failures the connector is auto-paused (`PAUSED_ERROR`) and `notification.requested` (template N-05) is emitted. `POST /v1/connectors/{id}/run` triggers an immediate run (rate limited to 1/min per connector).

## 2. Behavior
### 2.1 Management (slice 13a, FR-CON-01)
- **Who:** a user with `TENANT_ADMIN`, for its own tenant. Other roles and SERVICE tokens get `FORBIDDEN`; another tenant's connector is `NOT_FOUND` (RLS).
- **Create:** stores the connector `ACTIVE`, `UNTRUSTED` unless stated, due at once (`next_run_at` = now). Idempotent by `Idempotency-Key` (a repeat returns the stored connector).
- **URL:** `https` only, no credentials, default port, and a DNS name with a dot (no IP literal, no `localhost`). The lower-cased host is the connector's whole allowlist. The fetch-time guard (13b) still resolves and checks the address; this is the first of two checks.
- **Interval:** 15 to 1440 whole minutes, checked in the adapter, the domain and the table.
- **Mapping (a decision of this slice):** required for `JSON_FEED`, refused for the XML kinds. Keys: `items` (where the array of items is), `title`, `publishedAt` (required), `externalId`, `summary`, `body`, `url` (optional). Paths are a JSONPath subset: `$`, member names (`.name`, `['name']`) and array indexes. No wildcard, filter, slice or recursive descent, so a path names one place and a feed cannot make its evaluation expensive.
- **Update:** any of url, schedule, category, trustLevel, mapping, status (`ACTIVE` or `DISABLED`).
  - Setting `ACTIVE` on a `DISABLED` or `PAUSED_ERROR` connector clears the failure count and error and makes it due at once. Changing another field does not resume a paused connector.
  - A new URL replaces the allowlist, clears the cursor and validators (`etag`, `last_modified`, `last_item_published_at`) and makes it due at once: it is another feed.
  - A new interval counts from the last run.
  - A trust-level change emits `ops.audit.source_trust_changed` through the outbox with the connector's id and key, as for a webhook source (it decides `final_severity` in the same way). The event's payload does not say which kind of source it was; the id does.
- **Delete:** soft (`deleted_at`). The key is free again (the unique index covers non-deleted rows).
- **Duplicate key in the tenant:** `CONFLICT` (409). §8.4 has no connector-specific code for it.
- **List:** keyset pages by `(created_at, id)`, compared at millisecond precision (see defect below).

### 2.2 Polling and normalization (slice 13b) — not started
### 2.3 Failure handling and manual run (slice 13c) — not started

## 3. Data & migrations
- `V8__connectors.sql`: `ingestion.connectors`, `ingestion.connector_items` as in §7.2, plus `ix_connectors_tenant_created` for the list and the `updated_at` trigger. §11 names the file `V5__connectors.sql`; V5 to V7 were taken.
- Both tables: RLS enabled and forced, policy `tenant_isolation`. DML for `svc_ingestion` through default privileges.

## 4. Contracts
- Internal: `ingestion.createConnector`, `listConnectors`, `updateConnector`, `deleteConnector` (`ingestion.internal.yaml`, unchanged). `runConnectorNow` and `runDueConnectors` come with 13c and 13b.
- Public: `GET/POST /v1/connectors`, `PATCH/DELETE /v1/connectors/{id}` (🔒 TENANT_ADMIN). Errors: `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `IDEMPOTENCY_KEY_REUSED`.
- Events: `ops.audit.source_trust_changed` (existing schema).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/ingestion/src/domain/connector.ts` |
| Repository | `src/db/connectors.repository.ts` |
| Service | `src/service/connectors.service.ts` |
| Adapter | `src/adapters/http/connectors.routes.ts` |
| Gateway | `gateway/nest-http/src/modules/connectors/connectors.controller.ts` |
| Migration | `services/ingestion/db/migrations/V8__connectors.sql` |

## 6. Security & observability
- The URL rules refuse the obvious SSRF targets at registration; the fetch-time guard is the control that counts (13b).
- Log lines `connector.created`, `.updated`, `.trust_changed`, `.deleted` with ids and the host, never the full URL's query string.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-CON-01 …` in `connector.test.ts` (14) | https and host rules (9 refused URLs), interval bounds, mapping rules per kind, the JSONPath subset, rescheduling |
| Integration (PostgreSQL 18) | `connectors.integration.test.ts` (5) | defaults; http URL, interval bounds and missing mapping refused and the table's own checks; role and tenant isolation, key conflict; resume, new URL, trust audit in the outbox; idempotency, soft delete, keyset paging |
| E2E | `tests/e2e/connectors.e2e.test.ts` (2), role matrix (4 routes × 6 roles) | the journey through the gateway; refusals with their codes |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR ids visible (workstation).
- [x] E2E on the compose stack (2026-12-08): both connector journeys and the 24 role-matrix cases pass in two full runs. Each run was 398 of 400 with one timing failure in a different, unrelated test (run 1: a settings change reached scoring after 234 s while the orchestrator logged 15 failed registry calls; run 2: OCR of a scanned PDF passed its 150 s limit), with the workstation at a load of about 14 on 10 cores. No clean full run was obtained.
- [ ] Dev (after the last phase, owner decision 2026-12-08).

## 9. Defects found
- **Keyset paging repeated a row (fixed):** the cursor carries `created_at` as an ISO string with milliseconds, the column has microseconds, so the last row of a page compared greater than its own cursor and came back first on the next page. The webhook-source list (Phase 4) had the same flaw and no paging test. Both lists now compare at millisecond precision; a paging test covers each.
