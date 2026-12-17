# Phase 17 — Gateway Completion & SSE — Exit Evidence

| | |
|---|---|
| Commit SHA | `02691d8` (dev: pipeline 225); security-review fixes and the data-intel latency fix after it, in the commit that adds this file |
| Date (UTC) | 2026-12-17 |
| Environment(s) | local (compose, clean state; Testcontainers) · dev (pipelines 223, 224, 225) · prod: not deployed (no release yet, §9.8) |
| Pipeline | 225 (02691d8): every job green, including `verify:dev:smoke`, `verify:dev:zap`, `verify:dev:netpol`, `record:dev:release`; manual `verify:dev:fuzz` (job 5624) green |
| Verified by | Claude (agent): local suites, compose, read-only cluster and pipeline reads. Review: `security-reviewer` (see "Reviews"). Fuzz runs started with the owner's go-ahead each time |
| Resulting status | All §11 Phase 17 items checked and dev-verified. Gate 6 open on dev (OpenObserve refuses spans, platform); prod at the next release |

## FR coverage
| FR / item | Spec | Tests (names carry the FR id) | Status |
|---|---|---|---|
| FR-SSE-01 streaming (per-pod exclusive queue, tenant/role filter, projections, heartbeats, drain) | [sse](../specs/FR-SSE-01-02-streaming.md) | gateway `streams.test.ts`, `stream.controller` tests; kit `amqp/feed` integration (RabbitMQ 4); `tests/e2e/stream.e2e.test.ts` | compose; dev smoke 2/2 through Cloudflare (pipelines 223, 225) |
| FR-SSE-02 limits (6th stream → 429) | same | `FR-SSE-02 the sixth concurrent stream answers 429 STREAM_LIMIT` | compose; dev |
| FR-TXN-06 `FAILED` (Phase 8 carry-over) | [gateway-hardening](../specs/gateway-hardening.md) | events integration (SERVICE caller, `eventId` filter), gateway unit | local; dev smoke |
| Gateway hardening: headers, CORS, rate limit, body limits, §8.4 map | [gateway-hardening](../specs/gateway-hardening.md) | gateway unit; ZAP | local; ZAP on dev 0 High |
| Public OpenAPI with examples + Schemathesis | same, §17c2b–c | `tests/security/api-fuzz.spec.ts`; `make contracts` example validation (111) | fuzz run 8 green on dev |
| HTTP idempotency on every mutation | same | `idempotent-actions.test.ts` (unit), events/files integration, `replay.e2e.test.ts` | local; dev smoke |
| Controller lint rule | same | `ci/lib/gateway-controller-calls.mts`, `ci/tests/run.sh` | CI (`lint:node`) |
| FR-AUTH-06 actingAs on reads (Phase 16 carry-over) | same, "PLATFORM_ADMIN actingAs trace" | kit `http.test.ts` (2), `dead-letter-scope.test.ts` (3), `TenantAccessTraceTest` (2), `TenantForTraceTest` (2) | local; dev log lines (pipeline 225) |
| ZAP API scan clean | same, "ZAP scope guard" | `ci/lib/test_zap_openapi.py` (13) | pipeline 224: 0 High, dev host only |

## Runtime Completion Gate (PROJECT.md §11.0)
- [x] 1. Source pushed to `feature/project`; pipeline 225 green on 02691d8. `make contracts`: `contract: OK`, no diff in `packages/contracts` (2026-12-17). The review-fix commit 624fca7: pipeline 226 green (every job, including deploy, smoke, ZAP and netpol; the manual fuzz and rollback drill were not run).
- [x] 2. Clean state on compose: `make reset` (volumes removed), `make up`, `make migrate` (Flyway, migrate-mongo, topology, broker grants). Every runtime `/readyz` 200 from inside the compose network (gateway, ingestion, files, events, registry, cases, risk-scoring, sensitivity-scanner, doc-extraction, data-intel, orchestrator). Two local findings: `make migrate`'s final wait timed out only because files had no host port in this session's override (port 8082 is held by an editor helper). clamd was OOM-killed in the Docker VM during the image rebuild (`OOMKilled=true`) while its healthcheck still said healthy; files answered 503 until clamav was restarted, then 200 within 20 s. Dev: every pod Running on 02691d88, `verify:dev:smoke` green.
- [x] 3. Real dependencies: integration suites against real services: registry 36/36 (PostgreSQL, RabbitMQ), ingestion 37/37, events dead letters 15/15 (Mongo, RabbitMQ), data-intel facts 5/5 (PostgreSQL). E2E on the clean compose stack: 485 passed, 2 skipped (opt-in fuzz; dev-only SSRF fixture), 0 failed.
- [x] 4. Async: the gateway's SSE feed is a per-pod exclusive auto-delete queue (`gateway.sse.aegispulse-gateway-6b4547755d-jbw2f`, exclusive, auto-delete, 1 consumer, 0 messages on dev). It acks on receipt and has no side effects, so redelivery cannot duplicate anything (FR-SSE-01 spec). Retry → DLQ seen on dev: 6 `classification.finalized` facts dead-lettered with `INTERNAL_ERROR` (`NumericValueOutOfRange`) during fuzz runs 7 and 8, recorded in `dead_letters` with the failure. That was a real defect, fixed: see "Defects found and fixed". Phase 17 adds no other consumer.
- [x] 5. Security:
  - ZAP on dev with the scope guard: pipeline 224, 0 High, 0 FAIL, dev host only. The guard was hardened after the review: nested `servers`/`callbacks`/`webhooks` refused, ZAP global exclusion of every other host, report check fails closed.
  - Schemathesis fuzz run 8 on dev: 79 operations, 0 failures.
  - `verify:dev:netpol` green (pipeline 225).
  - Security review: approve with fixes. Both majors and five of six minors are fixed.
- [ ] 6. Observability on dev: structured logs carry the NFR-07 fields and the new `platform_admin.acting` lines (read with `kubectl logs`). **Open:** OpenObserve answers 503 `MemoryTableOverflowError` to span exports from registry (469 warnings in 3 h) and data-intel (2,671). The standalone pod uses 839 Mi of its 1 Gi limit. It is shared platform infrastructure outside AegisPulse: an owner decision (memory limit or memtable settings), and part of Phase 18.
  - **2026-12-17, owner:** the OpenObserve memory limit was raised to 4 Gi. Read-only check afterwards: the pod Ready at 323 Mi; over 4 minutes, 0 span-export failures in the dev logs of registry, data-intel, cases and events, and 0 `MemoryTableOverflowError` in OpenObserve's log. Still open: a positive query showing one trace tree per correlation id in OpenObserve. The agent holds no OpenObserve read credential, and that check is the Phase 18 item "Trace completeness check".
- [x] 7. UI flows: none in this phase. The console's live SSE dashboard is FR-FE-02 (Phase 19). The SSE demo for this phase is the stream E2E through the public dev hostname.
- [x] 8. Dev verification green on 02691d8 (pipeline 225). Prod promotion and prod smoke at the next release (§9.8). MB-29's prod steps (Infisical `/gateway/AMQP_URL`, topic grants) are open for that release.

## Commands & output
```text
pipeline 225 (02691d8): success; verify:dev:smoke job: stream.e2e.test.ts 2/2
pipeline 223 (959971b), verify:dev:smoke (job 5542):
 ✓ e2e/stream.e2e.test.ts (2 tests)
   ✓ FR-SSE-01 two tenants streaming concurrently see only their own events 2073ms
   ✓ FR-SSE-02 the sixth concurrent stream answers 429 STREAM_LIMIT 474ms
 Test Files  19 passed | 1 skipped (20)
      Tests  486 passed | 1 skipped (487)

$ kubectl -n aegispulse-dev get ingress aegispulse-api-stream (annotations)
nginx.ingress.kubernetes.io/proxy-buffering = off
nginx.ingress.kubernetes.io/proxy-read-timeout = 3600
nginx.ingress.kubernetes.io/proxy-send-timeout = 3600
nginx.ingress.kubernetes.io/limit-rps = 20

verify:dev:zap, pipeline 224 (job 5570):
zap: OpenAPI document pinned to https://aegispulse-api.rmwhs-dev.space (66 paths)
Number of Imported URLs: 89            (pipeline 223, unpinned: 178 = dev + prod)
FAIL-NEW: 0  WARN-NEW: 3  PASS: 117
zap: alerts by risk: Info 10, Low 8, Medium 1

verify:dev:zap, pipeline 226 (job 5684, 624fca7: hardened pin + ZAP global exclusion + fail-closed check):
zap: OpenAPI document pinned to https://aegispulse-api.rmwhs-dev.space (66 paths)
Number of Imported URLs: 89
FAIL-NEW: 0  WARN-NEW: 3  PASS: 117
zap: alerts by risk: Info 10, Low 8, Medium 1       (report check: no out-of-scope site; job success)

verify:dev:fuzz, run 8 (pipeline 225, job 5624): junit-20261217T010632Z.xml
tests="79" failures="0" errors="0" time="817.6"

$ rabbitmqctl list_queues -p aegispulse-dev name exclusive auto_delete consumers messages
gateway.sse.aegispulse-gateway-6b4547755d-jbw2f  true  true  1  0

dev logs, 4 h after pipeline 225's smoke: platform_admin.acting lines
registry 50 · files 6 · events 5 · cases 3 · ingestion 1 · gateway 0 · orchestrator 0
{"service":"events","version":"02691d88","actingAs":"PLATFORM_ADMIN","actor":"user:648dfcb9-…","tenantId":"65b0e71a-…",
 "method":"POST","route":"/internal/v1/cancelReplayJob","status":404,"msg":"platform_admin.acting"}

compose clean state, 2026-12-17:
$ make reset && make up && make migrate     (stack rebuilt for the changed runtimes)
/readyz: 11 runtimes 200 (files after the clamav restart)
$ make test-e2e-brief            (after registry-bootstrap; first attempt: 401 → 429, no platform admin before the bootstrap)
 Test Files  19 passed | 1 skipped (20)
      Tests  485 passed | 2 skipped (487)   (skipped: the fuzz run, opt-in; the SSRF public-fixture test, dev only)

local suites, 2026-12-17:
make lint 0 · make typecheck 0 · make test-unit-brief: pass
registry integrationTest 36/36 · ingestion test:integration 37/37 · events dead-letters 15/15 · data-intel facts 5/5
```

## Endpoints / messages exercised
| Interface | Request / routing key | Result |
|---|---|---|
| `GET /v1/stream` | two tenants concurrently; 6th stream | own events only; 429 `STREAM_LIMIT` (compose, dev) |
| all 79 public operations | Schemathesis run 8 (dev, through Cloudflare) | within contract, no 5xx |
| `POST /v1/webhook-sources` | duplicate `allowedAttachmentHosts` | 201 in run 7, now 422 (unit) |
| registry `createTenant` | duplicate `highRiskCountries` | 422 (`TenantIT`) |
| PLATFORM_ADMIN reads with `X-Aegis-Tenant` | events, files, ingestion, registry, cases | one `platform_admin.acting` line each (dev) |
| `classification.finalized` → `intel.facts.q` | `subjectOccurredAt` in 1876 | dead-lettered on dev; now recorded with unknown latency (unit) |

## Defects found and fixed
- **ZAP reached the prod hostname (pipeline 223).** The OpenAPI `servers` list includes prod, and ZAP sent 80 unauthenticated requests there. Prod has no workloads, so every answer was the ingress 404. Fixed by the three-layer scope guard.
- **`uniqueItems` not enforced** (fuzz run 7): webhook-source hosts, registry countries, roles and aliases. These now answer 422.
- **Data-intel INT latency overflow** (found reading the dev dead letters during this evidence): a gap over ~24.8 days is recorded as unknown. The 6 dev dead letters are OPEN and can be replayed from `/v1/ops/dead-letters`.
- **Security review findings:** M-1 dead-letter actingAs, M-2 ZAP prevention, m-1, m-3, m-4, m-5, m-6 (see the spec).

## Reviews
- **security-reviewer** (diff `959971b..HEAD`): approve with fixes, no blockers.
  - M-1 (events dead letters left no actingAs trace): fixed.
  - M-2 (the ZAP pin covered only root servers; the check detected contact only afterwards): fixed with nested-server refusal and a ZAP global exclusion.
  - Minors m-1, m-3, m-4, m-5 and m-6: fixed.
  - m-2 (a post-scan host list from ZAP's API): not done; the exclusion prevents contact and the report check detects it.

## Known gaps / follow-ups
- Gate 6: OpenObserve `MemoryTableOverflowError`: limit raised to 4 Gi by the owner (2026-12-17), export failures gone; the positive trace query is in Phase 18.
- Prod: release promotion and prod smoke; MB-29 prod steps.
- The 6 OPEN `intel.facts.q` dead letters on dev can be replayed now that the fix is deployed (next pipeline).
- Old `events.archive.q` dead letters on dev (18, from the 2026-12-07 registry outage) are still OPEN; unrelated to this phase.
- Local only: the compose clamav healthcheck reported healthy while clamd was dead (OOM).
