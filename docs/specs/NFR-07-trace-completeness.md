# NFR-07: trace completeness across the outbox (Phase 18 slice 18j)

| Field | Value |
|---|---|
| FR / NFR | NFR-07 (OpenTelemetry traces), §11 Phase 18 item "Trace completeness check" |
| Owner runtime(s) | every kit (`packages/ts-platform`, `packages/java-platform`, `packages/py-platform`); events (Mongo outbox); migrations in ingestion, files, registry, cases, data-intel |
| Status | SOURCE-IMPLEMENTED; local results in §8; dev pending (the check needs an OpenObserve read credential there) |

## 1. Requirement (verbatim)
§11 Phase 18: "Trace completeness check: demo scenario produces a single trace tree per correlation id across all runtimes."

§3 NFR-07: "OpenTelemetry traces spanning gateway → service → outbox → RabbitMQ (W3C `traceparent` propagated in message headers) → consumers → downstream HTTP; exported via OTLP/HTTP to OpenObserve."

## 2. Behavior
- **Found (2026-12-21, measured):** before this slice, one signed webhook produced **5** trace ids under one correlation id.
  - Ingestion and registry shared the request's trace.
  - Events and the scanner logged under four further traces. Each was rooted in an `events.*.q process` consumer span.
  - Cause: every kit's outbox relay published from its own poll context, not the enqueuing request's. So the `traceparent` on the message belonged to a fresh trace.
  - The Java relay's poll context is deliberately unsampled, so Java-published messages also carried an unsampled parent, and their consumers' spans were dropped.
- **Enqueue:** the kit stores the active W3C context (`traceparent`, `tracestate`) with the row: `trace_context JSONB` in PostgreSQL, `traceContext` in the events Mongo outbox. There is no context outside a span; then the field stays null.
- **Relay:** each row is published in a PRODUCER span `{routingKey} publish` whose parent is the stored context, so the message's `traceparent` continues the request's trace. A row without a stored context is published exactly as before. That covers rows written before the migration, and in Java it keeps the unsampled poll context.
- **Replay and retry:** a consumer's retry or dead-letter republish already runs inside the consumer span, so it stays in the same trace. A dead-letter replay is a new operator request and starts its own trace; that is intended.
- **Check rule (clarification 2026-12-21):** a correlation id may span several client requests. For example, an upload's init and complete share the file's correlation id, and a probe's correlation id is its own. So the check does not demand exactly one trace id. It demands that every trace a correlation id appears in:
  - has exactly one root,
  - is rooted in a SERVER span (an inbound request),
  - and has no orphan span.

  A trace rooted in a consumer, producer or background span is an asynchronous hop that broke the tree, and it fails the check.

## 3. Data
New migrations; no existing file is edited:
- `services/ingestion/db/migrations/V11__outbox_trace_context.sql`
- `services/files/db/migrations/V7__outbox_trace_context.sql`
- `services/registry/src/main/resources/db/migration/V10__outbox_trace_context.sql`
- `services/cases/src/main/resources/db/migration/V13__outbox_trace_context.sql`
- `services/data-intel/db/migrations/V9__outbox_trace_context.sql`

Each runs `ALTER TABLE {schema}.outbox_events ADD COLUMN trace_context JSONB` (nullable, no default, no backfill). The table-level grants already cover the new column. The Mongo `outbox` collection has no validator, so it needs no migration. PROJECT.md §6.6 and §7.0 are amended to match.

## 4. Contracts
No contract change: the envelope, headers and topology are unchanged, and `traceparent` was already a §6.4 header.

## 5. Placement
- Kits:
  - `packages/ts-platform/src/outbox/index.ts` (`captureTraceContext`, `publishInTrace`);
  - `packages/py-platform/src/aegis_platform/outbox.py` (`capture_trace_context`, `publish_in_trace`);
  - `packages/java-platform/src/main/java/io/aegispulse/platform/outbox/OutboxTrace.java`, used by `OutboxRepository` and `OutboxRelay`.
- Events: `services/events/src/db/outbox.repository.ts` and `src/storage/mongo-outbox-relay.ts` reuse the TS kit helpers.
- Check: `scripts/observability/trace_check.py` and `make check-traces` (local).

## 6. Security and observability
- The stored context holds trace and span ids only, never payload or credentials.
- The check reads the local OpenObserve login in memory and never prints it. Ids are validated against an allowlist of characters before they are put into SQL text.

## 7. Tests
| Test | Proves |
|---|---|
| `packages/ts-platform/src/outbox/trace.test.ts` (3, NFR-07) | capture inside and outside a span; PRODUCER span parented by the stored context; the published `traceparent` continues it; no context means a trace of its own |
| `packages/py-platform/tests/unit/test_outbox_trace.py` (3, NFR-07) | the same for the Python kit |
| `packages/java-platform/.../outbox/OutboxTraceTest.java` (3, NFR-07) | the same for the Java kit; no context means the caller's context, unchanged |
| `scripts/observability/test_trace_check.py` (5, NFR-07) | the check rule: one tree passes; a consumer-rooted trace fails; several request trees pass; orphans and missing traces fail; unsafe ids are refused |
| kit and service integration suites | outbox insert and claim with the new column against real PostgreSQL, Mongo and RabbitMQ |

## 8. Runtime acceptance (local, 2026-12-21)
- **Before the fix:** the webhook demo `corr-4e2df76b-…` failed the check with 5 trees, 4 of them rooted in `events.archive.q` and `events.classification.q` consumer spans.
- **After the fix**, with the six outbox-owning images rebuilt and the five migrations applied:
  - `make demo-webhook` `corr-e3cf7d0d-…` formed one tree of 42 spans, 1 root, 0 orphans: gateway → ingestion → registry → events → sensitivity-scanner → orchestrator → data-intel.
  - `make demo-upload` plus every other correlation id logged in the window passed (`--recent 10`: 18/18).
  - The upload's lifecycle tree reached gateway → files → events → data-intel → orchestrator → doc-extraction → registry → cases (112 spans).
- **Suites (2026-12-21):** `make lint` 0, `make typecheck` 0, `make test-unit` 0. Integration: contracts 6, tests 33, ts-platform 29, orchestrator 3, ingestion 37, events 57, files 27, java-platform 16, registry 36, cases 21, Python 33, all passing. Ingestion, events and files were rerun one package at a time after the parallel run failed on testcontainers start timeouts and lock-file errors before any test ran. `make test-e2e` 486 passed, 2 skipped.
- **E2E needed a registry fix first:** logins stalled in full GCs (password4j's retained 64 MiB Argon2 template). The fix replaced it with Bouncy Castle (CHANGELOG `### Fixed`); the defect predates this slice.
- **Not yet verified:** dev. The check needs an OpenObserve read credential there, the same open item as the slice 18b dev log search.
