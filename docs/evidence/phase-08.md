# Phase 08 — Transactions, Scoring & Risk Cases (MVP slice) — Exit Evidence

| | |
|---|---|
| Commit SHA | `c9095e6` + the clean-state fixes below (in the same commit as this file) |
| Date (UTC) | 2026-11-30 01:49 |
| Environment(s) | local compose stack: every volume deleted first, then every runtime image built from this tree. Testcontainers suites (PostgreSQL 18, RabbitMQ 4.4.1, MongoDB 8, Redis 8) |
| Pipeline | GitLab `apps/aegispulse` pipeline #51 on `feature/project` at `6f6c1da`: success (gitleaks, contract, lint java/python/node/shell, guardrails, test java/python/node), verified read-only 2026-11-30. Earlier: #47–#50 success; #46 (`dad811b`) failed at `contract` on stale generated types, fixed in `2469ed0` |
| Verified by | Claude Code (Opus 5.5). Every command below was run by Claude Code |
| Resulting status | `COMPLETE`: gate items 1–7 and 9 met. Item 1 reads "green pipeline on `feature/project`" under the owner's branching rule (2026-11-30); `main` is merged by the owner when the system is in a tested state |

Slice evidence: [8a](phase-08a.md) · [8b](phase-08b.md) · [8c](phase-08c.md) · [8d](phase-08d.md) · [8e](phase-08e.md) · [8f](phase-08f.md) · [8g](phase-08g.md). Later slices (no separate evidence files; each commit lists its verification): 8h review fixes `dad811b`, `524db99`, `2469ed0`, `77ea716`; 8i `33390ef`; 8j `c9095e6`.

## FR coverage
| FR | Spec | Tests (names carry the FR ids) | Status |
|---|---|---|---|
| FR-TXN-01, FR-TXN-06 | [intake](../specs/FR-TXN-01-06-transaction-intake.md) | ingestion `transactions.integration`, gateway `files.test`, E2E `transactions.e2e` | RUNTIME-VERIFIED locally (`FAILED` status carried to Phase 17) |
| FR-TXN-03 | [saga](../specs/FR-TXN-03-score-transaction-saga.md) | orchestrator `score-transaction.saga.test`, E2E `saga.e2e` | RUNTIME-VERIFIED locally |
| FR-TXN-04 | [scoring](../specs/FR-TXN-04-risk-scoring.md) | risk-scoring unit + `test_features_integration` (incl. parallel burst) | RUNTIME-VERIFIED locally (exercised by the saga and `demo-mvp`) |
| FR-TXN-05, FR-CASE-01..03 | [cases core](../specs/FR-TXN-05-CASE-01-03-cases-core.md) | `CasesIT`, `CaseStateMachineTest`, E2E `cases.e2e` | RUNTIME-VERIFIED locally |
| FR-CASE-02 timers, FR-CASE-04 | [policy + sweeps](../specs/FR-CASE-02-04-policy-sweeps.md) | `PolicyV1Test`, `CasesIT`, `make trigger` | RUNTIME-VERIFIED locally |
| FR-CASE-05..08 | [case work](../specs/FR-CASE-05-08-case-work.md) | `CasesIT` (incl. four-eyes race, idempotency-key scoping) | RUNTIME-VERIFIED locally |
| FR-AUD-01..03 | [audit log](../specs/FR-AUD-01-03-audit-log.md) | `AuditHashTest`, `AuditKeysTest`, `AuditSubjectsTest`, `CasesIT` (forgery as the `svc_cases` role, full re-verification), E2E `audit.e2e` | RUNTIME-VERIFIED locally |

## Runtime Completion Gate (PROJECT.md §11.0)
- [x] **1. Green pipeline on `feature/project`; contracts regenerated with no diff.** Pipeline #51 (`6f6c1da`) success, including the `contract` drift job. Per the owner's branching rule, `main` is not merged per phase.
- [x] **2. Clean-state startup.** `make reset && make up && make migrate` (below); `/readyz` 200 for all 11 runtimes.
- [x] **3. Real dependencies.** All integration suites use Testcontainers (no broker, DB or cache mocks), and E2E runs against the compose stack.
- [x] **4. Async.** Outbox publication (ingestion lag 0 s). Every captured message was replayed 3× with zero new rows (`demo-mvp`). Retry → DLQ → replay ran through the kits' 1 s / 5 s / 30 s tiers (`demo-dlq`). The consumers survive concurrent duplicates (archive fix in `524db99`).
- [x] **5. Security.** Architecture and security reviews, plus a security re-review of ADR-0018. All findings were fixed or recorded with an owner (see below). Covered by the role matrix in E2E (367 tests incl. cross-tenant cases), a refused producer forgery and a refused audit-log forgery (integration).
- [x] **6. Operations.** The saga's trace spans orchestrator → registry → risk-scoring → cases in OpenObserve. The structured logs carry trace and correlation ids. The scheduler jobs fail non-zero on partial failure (`failedCount`).
- [x] **7. UI.** None in this phase.
- [x] **9. Evidence.** This file.

## Commands & output

### Clean state (gate item 2), sha `c9095e6` + fixes, 2026-11-30 01:39–01:49 UTC
```text
make reset             exit 0 (4 s)    docker volume ls: 0 aegispulse_* volumes
make up                exit 0 (20 s)   (first attempt exit 2: defect 1 below)
make migrate           exit 0 (22 s)   Flyway (cases at V11) · migrate-mongo · topology 6 exchanges / 58 queues / 71 bindings
                                       · rabbitmq init: done (22 topic permissions applied)
registry-bootstrap     exit 0 (7 s)
make seed              exit 0 (2 s)    (first attempt exit 2: defect 2 below)
  seed: tenant-acme-capital (2f76119f-…) entities=5 watchlist="Sanctions Watch" ← Globex Clearing
  seed: tenant-globex-bank (7bff1806-…) entities=5 watchlist="Sanctions Watch" ← Globex Clearing
/readyz                8080=200 8081=200 8082=200 8083=200 8084=200 8085=200 8086=200 8087=200 8088=200 8089=200 8090=200
make test-e2e          exit 0 (232 s)  Test Files 11 passed (11) · Tests 367 passed (367)
make trigger JOB=cases-audit-verify | cases-enrichment-timeouts | cases-auto-resolve   all exit 0
rabbitmqctl list_topic_permissions -p aegispulse-local → 22 entries
```

### Exit item: signed webhook archived and classified (Stage 1) — `make demo-webhook`
```text
demo-webhook: POST /webhooks/demo-market-feed → 202 {"data":{"deliveryId":"…","eventId":"…","duplicate":false},…}
demo-webhook: archived: status=RULE_SCANNED sensitivity=CONFIDENTIAL severity publisher=HIGH → algorithm=MEDIUM → final=MEDIUM (rules-v1.0.0)
```
The untrusted publisher's HIGH does not count (§1.4.3 elevate-only); Stage 2 arrives in Phase 12.

### Exit items: burst → ESCALATED → audit verified; zero duplicates after 3× replay; trace across runtimes — `make demo-mvp`
```text
demo-mvp:    score  75 HIGH   CASE_OPENED → case AP-2026-000002 ESCALATED HIGH (policy 75)
demo-mvp:    score  80 HIGH   CASE_OPENED → case AP-2026-000003 ESCALATED HIGH (policy 80)
demo-mvp: 2. timeline of AP-2026-000002: OPEN → ENRICHING → POLICY_EVALUATED → ESCALATED
demo-mvp: 3. audit chains: {"processedCount": 223, "valid": true}
demo-mvp:    duplicates created: none
demo-mvp: 7. audit chains after replay: {"processedCount": 0, "valid": true}
demo-mvp: 8. trace 9bf7dd0c8e54456f86b2c926f7aa7ffe: 68 spans across aegispulse-orchestrator → aegispulse-registry → aegispulse-risk-scoring → aegispulse-cases
```
- Replays keep their original AMQP `user_id`, as broker redelivery would (the local admin has `impersonator`, ADR-0018).
- Zero `PRODUCER_NOT_ALLOWED` across the consumers: the replayed copies were accepted and then deduplicated, not refused.
- Scores depend on the order of parallel scoring. The transaction counted last always sees the whole burst (record-then-count, FR-TXN-04).

### Dead-letter replay under ADR-0018 — `make demo-dlq`
```text
demo-dlq:    status=REPLAYED resolvedBy=user:783ad521-…
demo-dlq: 6. file status after replay: VALIDATED
```
The replay is carried by `svc_events` with `x-aegis-replay-of`. Its copy stays in `files.validation.q.dlq` (1 message) as the parking copy; the registry is the record.

### Keyed audit chain on pre-existing data (before this reset), 2026-11-29
Each tenant's chain was verified from seq 1 through the cases `verifyAuditChain` action, as the scheduler's SERVICE account:
```text
tenant a547c7bd legacy<= 156 head 192 -> 200 valid=True checked=192 broken=None
tenant d42f9537 legacy<= 26 head 26 -> 200 valid=True checked=26 broken=None   (and 3 more, all valid)
cases.audit_log: sha256 2735 · hmac-sha256 234 · audit_chain_cutover rows: 349 (after V11)
```

### Suites (last full runs, sha `c9095e6`)
```text
make lint / make typecheck / make test-unit                         exit 0
ts-platform IT 28 · events IT 32 · files IT 21 · ingestion IT 16 · tests (incl. migrations 24) 30 · contracts IT 5
java-platform IT 14 · registry IT 36 · cases IT 20 · py-platform + risk-scoring IT 18
```

## Review findings and their resolution
| Source | Finding | Resolution |
|---|---|---|
| Security H-1 | Any runtime's broker credentials could forge audit entries or cases | ADR-0018: per-principal grants and topic permissions; `user_id` verified in all kits (`2469ed0`) |
| Security M-1 | Disposition idempotency key scoped to the tenant only | Scoped to analyst + case; `IDEMPOTENCY_KEY_REUSED` (`dad811b`) |
| Security M-2 | Four-eyes race | Row lock (`77ea716`) |
| Security M-3 | Audit verification state; unkeyed chain | Head-hash check, weekly full re-verification (`77ea716`); keyed chain ADR-0019 (`33390ef`); truncation anchoring → Phase 9 |
| Security M-4 | PII and free text in the immutable log | `after_state` allowlist, `{field}Length` (`77ea716`) |
| Re-review M-1 | Replayer's header trusted without proof | `x-aegis-replay-of`, chained into the audit entry (`c9095e6`) |
| Re-review L-1, L-2, L-4, L-5 | Wording, routing key = `eventType`, contract checks, loopback ports | Fixed (`77ea716`) |
| Re-review L-3 | Gateway SSE read scope | Ships with FR-SSE-01 (Phase 17) |
| Architecture majors | Feature store layer; undeclared env vars; evaluation race | Fixed (`524db99`, `2469ed0`, `dad811b`) |
| Architecture minors | CronJobs in §5.1, sweep isolation, FK index, `tenantStatus` default, `FAILED` status, unmapped audit outcome, cross-use-case import, doc comment | Fixed or recorded as clarifications (`2469ed0`, `dad811b`, this commit) |

## Defects found and fixed during the exit
1. **`make up` failed on a fresh broker.** `rabbitmq-init` applied topic permissions before the topology existed (exit 22), and the readiness wait then reported failure. The init now defers them until the topology exists, and `make migrate` reruns it with `REQUIRE_TOPIC_PERMISSIONS=1`, where a missing exchange is fatal.
2. **The seed reused stale tenant ids after `make reset`** (`.seed-state.json` survives a reset). Every demo failed with "tenant not found". The seed now drops a remembered id whose tenant no longer exists.
3. **The init's "applied" count read a non-existent API route** and printed 0. It now counts this vhost's entries.

Earlier exit work found and fixed:
- the archive consumer's retry loop on concurrent duplicates (`524db99`);
- velocity under parallel scoring (`524db99`);
- the dead-letter replay `WriteConflict` race (`2469ed0`);
- the empty V10 cutover under FORCE RLS (V11, `33390ef`);
- Postgres pools crashing on a lost idle client (`33390ef`);
- the migration test's text `max(version)` (`c9095e6`).

## Known gaps / follow-ups
- Phase 9: MB-09 broker grants from the generated tables; MB-16 audit HMAC keys; audit chain-head anchoring next to the restore drill; CronJob manifests incl. the two case sweeps.
- Phase 14: the enrichment-timer self-message. Phase 17: FR-TXN-06 `FAILED`, ADR-0018 L-3.
- E2E settings-propagation test: in two of five full-suite runs it timed out after a stack recreate, and it passes alone and in the other runs (including this clean-state run). The run that exceeded the limit did so while ingestion and files restarted from killed DB sessions (fixed in `33390ef`). The causal link is not proven, so it stays on watch.
