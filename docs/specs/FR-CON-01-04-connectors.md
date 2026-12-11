# Spec — FR-CON-01 / FR-CON-02 / FR-CON-03 / FR-CON-04 — Connectors

| | |
|---|---|
| Phase | 13 — Connectors (`PROJECT.md` §11); slices 13a (FR-CON-01), 13b (FR-CON-02/03), 13c (FR-CON-04) |
| Owner runtime(s) | `services/ingestion` (+ gateway `/v1/connectors*`, `workers/scheduler-trigger` `connectors-run-due`) |
| Status | **13a** RUNTIME-VERIFIED on the compose stack (2026-12-08): 14 unit tests, 5 integration tests against PostgreSQL 18, its E2E journeys in two runs (see §8). **13b**, **13c** INTEGRATION-VERIFIED on the workstation (2026-12-08): 20 more unit tests, 11 integration tests against PostgreSQL 18; compose run in §8. A successful fetch of a real public feed has not been run anywhere (see §8) |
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

### 2.2 Polling and normalization (slice 13b, FR-CON-02/03)
- **Poll:** `runDueConnectors` (SERVICE token of scheduler-trigger, CronJob `aegispulse-cron-connectors`, every 15 minutes) lists the due connectors of all tenants through a definer function that returns ids only, and runs them one after the other, at most 60 a call. The rest are still due at the next call.
- **One run is one tenant transaction:** advisory lock → the connector, if `ACTIVE`, not deleted and due → fetch → parse and normalize → per item a `connector_items` row and, when that row is new, the envelope in the outbox → validators, cursor and schedule. Items, events and cursor commit together, so the cursor never runs ahead of what was stored; a failure while storing rolls all of it back and the connector is still due.
- **Advisory lock:** `pg_try_advisory_xact_lock` on the connector id. A second replica (or a manual run) gets `locked` at once and does nothing; the lock goes with the transaction, so a crashed process leaves none behind. The transaction stays open during the fetch, for at most the fetch timeout, one connector at a time.
- **Fetch (the FR-FILE-11 guard, reused):** the guard moved from `services/files` into the kit (`@aegispulse/ts-platform/remote-fetch`: the rules and `GuardedHttpsClient`); files and ingestion now use the same code. https on port 443 to the connector's allowlisted host only, every resolved address public, the connection pinned to the checked address and re-checked on connect, at most 3 redirects inside the allowlist. One deadline for the whole exchange (`CONNECTOR_FETCH_TIMEOUT_MS`, 10 s), body cap 5 MiB (declared or while reading). No credentials or cookies; the only caller headers are `Accept` and the two validators.
- **Conditional requests:** the `ETag` and `Last-Modified` of the last successful fetch go back as `If-None-Match` and `If-Modified-Since`. `304` is a successful run with nothing new. A validator longer than 512 characters or not printable ASCII is not kept.
- **Tenant status:** a suspended or deactivated tenant's connectors are passed by, without a failure count.
- **Normalization** (pure, `domain/feed.ts`): RSS 2.0 (`guid`, `title`, `description`, `pubDate` or `dc:date`, `link`), Atom (`id`, `title`, `summary` or `content`, `updated` or `published`, the alternate link), SEC EDGAR Atom (Atom, with the accession number as the id and "Form 8-K." leading the summary), JSON through the mapping.
  - `externalId` is the item's guid or id, else the SHA-256 of its link; an id over 128 characters is hashed.
  - HTML is stripped from titles and summaries; the title is cut to 500 and the summary to 4,000 characters; a link that is not https is dropped, the item kept.
  - An item without an id and link, without a title or without a usable date is skipped and counted. The same id twice in a document is one item. At most 200 items of one document are read.
  - Every event passes the same `marketEventV1` schema as a webhook's payload.
- **XML safety:** a document with a `DOCTYPE` is refused before parsing, so no entity a feed defines is ever expanded; only the five predefined entities are decoded. JSON paths read own members only (never `constructor` or `__proto__`).
- **Envelope (the FR-WHK-05 path):** the same event types, exchange (`aegispulse.ingress`) and outbox as a webhook; `source = connector:{connectorKey}`, `idempotencyKey = connector:{connectorKey}:{externalId}:v1`, payload with `connectorId` instead of the delivery pointers, `source_trust_level` from the connector. A feed states no severity.
- **Cursor (a decision of this slice):** `last_item_published_at` is the newest item seen and never moves backwards. It is not used to drop items: the `connector_items` table decides what is new, so an item a publisher adds late with an old date is still ingested.
- **The raw feed document is not stored.** §7 defines a raw object key for webhooks only; an event carries its fields and the connector id.

### 2.3 Failure handling and manual run (slice 13c, FR-CON-04)
- **A failed run:** an HTTP status other than 200 or 304, a timeout, a guard refusal, a body over the cap, or a document that is not the expected kind. It adds one to `consecutive_failures`, stores a fixed reason code in `last_error` (`HTTP_503`, `TIMEOUT`, `TOO_LARGE`, `BLOCKED_ADDRESS_NOT_PUBLIC`, `PARSE_NOT_A_FEED`, `FETCH_FAILED`, …; never the URL or the server's text), keeps cursor and validators, and schedules the next run one interval later. A successful run sets the count to 0.
- **Auto-pause:** the fifth failure in a row sets `PAUSED_ERROR` in the same statement and, in the same transaction, requests `notification.requested` with template N-05 (`connectorKey`, `failures`; severity `MEDIUM`; one per pause, keyed by the connector and the time of that run). A paused connector is not polled and cannot be run by hand; a TENANT_ADMIN resumes it by setting `ACTIVE` (FR-CON-01), which clears the count.
- **The job's result:** a feed that fails is that connector's state, so it counts as processed. `failedCount` (which makes the scheduler exit non-zero) counts only runs that could not be carried out at all.
- **Manual run:** `POST /v1/connectors/{id}/run` (TENANT_ADMIN) runs an `ACTIVE` connector at once, whether due or not, and answers the connector after the run. A failing feed shows in `lastError` and `consecutiveFailures`, not as an error of the call.
  - **1 per minute per connector (a decision of this slice):** refused with `CONNECTOR_RUN_THROTTLED` (429) when the connector's last run of any kind started less than 60 s ago, or when another run holds it right now. The limit reads `last_run_at` in PostgreSQL: it holds across replicas and needs no Redis key (§7.7 defines none for it).
  - Not `ACTIVE`: `CONFLICT` (409). Another tenant's or a deleted connector: `NOT_FOUND`.

## 3. Data & migrations
- `V9__connector_runs.sql`: definer function `ingestion.due_connectors(now, limit)` (owner `ingestion_platform`, EXECUTE for `svc_ingestion` only), returning connector and tenant ids. No table change.
- `V8__connectors.sql`: `ingestion.connectors`, `ingestion.connector_items` as in §7.2, plus `ix_connectors_tenant_created` for the list and the `updated_at` trigger. §11 names the file `V5__connectors.sql`; V5 to V7 were taken.
- Both tables: RLS enabled and forced, policy `tenant_isolation`. DML for `svc_ingestion` through default privileges.

## 4. Contracts
- Internal: `ingestion.createConnector`, `listConnectors`, `updateConnector`, `deleteConnector`, `runConnectorNow`, `runDueConnectors` (`ingestion.internal.yaml`, unchanged).
- Public: `GET/POST /v1/connectors`, `PATCH/DELETE /v1/connectors/{id}`, `POST /v1/connectors/{id}/run` (🔒 TENANT_ADMIN). Errors: `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `IDEMPOTENCY_KEY_REUSED`, `CONNECTOR_RUN_THROTTLED`.
- Events: `ops.audit.source_trust_changed`, the five `external.*` events with `connectorId`, `notification.requested` (N-05). All existing schemas; ingestion's broker principal already publishes these keys.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/ingestion/src/domain/connector.ts` |
| Repository | `src/db/connectors.repository.ts` |
| Service | `src/service/connectors.service.ts` |
| Adapter | `src/adapters/http/connectors.routes.ts` |
| Gateway | `gateway/nest-http/src/modules/connectors/connectors.controller.ts` |
| Migration | `services/ingestion/db/migrations/V8__connectors.sql`, `V9__connector_runs.sql` |
| Kit (13b) | `packages/ts-platform/src/remote-fetch/` (`rules.ts`, `client.ts`); `services/files/src/domain/remote-fetch.ts` re-exports the rules |
| Domain, feeds (pure) | `src/domain/feed.ts`, `src/domain/envelope-builder.ts` (`buildConnectorEnvelope`) |
| Run repository | `src/db/connector-runs.repository.ts` |
| Use case | `src/service/orchestrators/run-connector.usecase.ts` (`runDue`, `run`, `runNow`); ports in `src/service/ports.ts` |
| Outbound adapter | `src/storage/feed-fetcher.ts` |
| Scheduler | `workers/scheduler-trigger/src/jobs.ts` (`connectors-run-due`), `deploy/k8s/base/cronjobs/resources.yaml` (`aegispulse-cron-connectors`, minutes 3, 18, 33, 48) |
| Config | `CONNECTOR_FETCH_TIMEOUT_MS` (ingestion, default 10000) |

## 6. Security & observability
- The URL rules refuse the obvious SSRF targets at registration; the fetch-time guard is the control that counts (13b).
- Log lines `connector.created`, `.updated`, `.trust_changed`, `.deleted` with ids and the host, never the full URL's query string.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-CON-01 …` in `connector.test.ts` (14) | https and host rules (9 refused URLs), interval bounds, mapping rules per kind, the JSONPath subset, rescheduling |
| Integration (PostgreSQL 18) | `connectors.integration.test.ts` (5) | defaults; http URL, interval bounds and missing mapping refused and the table's own checks; role and tenant isolation, key conflict; resume, new URL, trust audit in the outbox; idempotency, soft delete, keyset paging |
| Unit (13b) | `FR-CON-03 …` in `feed.test.ts` (8) | the four kinds on fixture documents; ids, dates, HTML, skipped items; mapping paths read own members only; wrong kind and DOCTYPE refused; caps; the envelope |
| Unit (13b) | `FR-CON-02 …`, `FR-CON-04 …` in `feed-fetcher.test.ts` (12) | through the kit client against a local server: validators and 304; each bad status its code; size cap both ways; the deadline; redirects inside the allowlist and at most three; a private resolution never contacted; no URL in a failure |
| Unit (files) | the existing 16 guard tests, unchanged in substance | the guard after its move to the kit |
| Integration (PostgreSQL 18) | `connector-runs.integration.test.ts` (11) | a due connector end to end; 304; duplicates publish nothing; all four kinds; failures counted with cursor kept; the advisory lock under two concurrent runs; only ACTIVE, due connectors of active tenants; rollback leaves no item, event or cursor; five 500s → `PAUSED_ERROR` + N-05; run now, its limit and who may |
| E2E | `tests/e2e/connectors.e2e.test.ts` (3), role matrix (5 routes × 6 roles) | the journeys through the gateway; refusals with their codes; run now against a name that never resolves, then 429 |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR ids visible (workstation).
- [x] E2E on the compose stack (2026-12-08): both connector journeys and the 24 role-matrix cases pass in two full runs. Each run was 398 of 400 with one timing failure in a different, unrelated test (run 1: a settings change reached scoring after 234 s while the orchestrator logged 15 failed registry calls; run 2: OCR of a scanned PDF passed its 150 s limit), with the workstation at a load of about 14 on 10 cores. No clean full run was obtained.
- [x] 13b, 13c on the compose stack (2026-12-08): `make trigger JOB=connectors-run-due` called `ingestion.runDueConnectors` with the scheduler's SERVICE token, 10 due connectors were run, each failure recorded, exit 0 (`processedCount` 10, `failedCount` 0). The three connector E2E journeys passed, among them run now → recorded failure → 429.
- [x] 13c role matrix for `runConnectorNow` on the compose stack: passed 2026-12-11 (the role-matrix file alone, with events and saga: 373 of 373). Before that, not run: In the one full E2E run after 13c the platform-admin login of that file answered 503 and its 367 cases were skipped; three unrelated tests timed out in the same run. The workstation was at a load of 22 to 28 on 10 cores, with other applications using about three cores besides the stack.
- [ ] **A successful fetch of a real feed.** The phase exit asks for "a fixture feed served in compose". The guard refuses every address a compose service has (private) and every scheme but https on 443, and no test seam bypasses it, so the fetch is proven against a local server in the unit tests and the run against PostgreSQL with a fake feed port. The journey with a real public feed belongs to the dev stage (a static fixture feed on the console's public host, as the attachment journey does).
- [ ] Dev (after the last phase, owner decision 2026-12-08).

## 9. Defects found
- **Keyset paging repeated a row (fixed):** the cursor carries `created_at` as an ISO string with milliseconds, the column has microseconds, so the last row of a page compared greater than its own cursor and came back first on the next page. The webhook-source list (Phase 4) had the same flaw and no paging test. Both lists now compare at millisecond precision; a paging test covers each.
