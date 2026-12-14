# Phase 16 — Data Intelligence & Evaluation — Exit Evidence

| | |
|---|---|
| Commit SHA | `a3df539` (slices 16a–16e2); dev evidence from pipeline 199 on `dd4f10b` (16a–16e1) |
| Date (UTC) | 2026-12-14 |
| Environment(s) | local (compose, Testcontainers) · dev (pipelines 197–199, through 16e1) |
| Pipeline | 199 (dd4f10b): success. The pipeline for a3df539 (16e2) is recorded in the CHANGELOG when it finishes |
| Verified by | Claude (agent): local suites, compose, pipeline reads. Review agents: see "Reviews" |
| Resulting status | `COMPLETE (local)`, dev items open (owner decision 2026-12-08: dev verification after the full implementation) |

## FR coverage
| FR | Spec | Tests (names carry the FR id) | Status |
|---|---|---|---|
| FR-INTEL-01 fact ingestion | [facts](../specs/FR-INTEL-01-facts.md) | `services/data-intel/tests/unit/test_facts.py`, `tests/integration/test_facts_integration.py` | local; consuming on dev since pipeline 197 |
| FR-INTEL-02 rollups | [rollups](../specs/FR-INTEL-02-rollups.md) | `test_rollups.py`, `test_rollups_integration.py` | local; CronJob runs on dev (07:00 run: 10 tenants) |
| FR-INTEL-03 drift | [drift](../specs/FR-INTEL-03-drift.md) | `test_drift.py`, `test_drift_integration.py` (HIGH PSI, 40 % disagreement, N-07 in the outbox, silent rerun) | local; ntfy delivery open (dev stage, MB-28) |
| FR-INTEL-04/05 precision and reads | [reads](../specs/FR-INTEL-04-05-read-apis.md) | `test_intel_read.py`, `test_intel_read_integration.py`, gateway `intel.test.ts`, `tests/e2e/intel.e2e.test.ts` | local; dev smoke 2/2 (pipeline 199) |
| FR-INTEL-06 Parquet export | [rollups §export](../specs/FR-INTEL-02-rollups.md#export-fr-intel-06) | `test_export.py`, `test_export_integration.py` | local |
| FR-EVAL-01 golden set | [eval](../specs/FR-EVAL-01-04-evaluation.md) | `eval/tests/test_eval_runner.py` (files = generators, minimums, labels, dataset version) | local + CI |
| FR-EVAL-02 runner, report, `recordEvalRun` | [eval §2.2, §2.6](../specs/FR-EVAL-01-04-evaluation.md) | `test_eval_runner.py`, `eval/tests/test_eval_post.py`, `test_eval_runs.py`, `test_eval_runs_integration.py`, E2E `intel.e2e.test.ts` (record/list) | local; `eval:models` green in pipeline 199 |
| FR-EVAL-03 CI gate | [eval §2.3](../specs/FR-EVAL-01-04-evaluation.md) | degraded-model self-tests in `test_eval_runner.py` | `eval:models` green in pipeline 199, blocking since a3df539 |
| FR-EVAL-04 adversarial + idempotency suites | [eval §2.4](../specs/FR-EVAL-01-04-evaluation.md) | `tests/security/webhooks-golden.spec.ts` (48), `tests/e2e/idempotency.e2e.test.ts` (2) | compose 47/47 + 2/2; dev smoke 48/48 + 2/2 (pipeline 199) |

## Runtime Completion Gate (PROJECT.md §11.0)
- [x] 1. Source and migrations merged on `feature/project`; contracts regenerated (`make contracts`: `contract: OK`). Pipeline 199 green on dd4f10b. Pipeline for a3df539 pending.
- [x] 2. Startup on compose: analytics migrations V4–V8 applied (`analytics: | Versioned | 8 | eval runs | … | Success`); data-intel and gateway rebuilt and recreated and ready. data-intel readiness checks schema version 8.
- [x] 3. Real dependencies: data-intel integration suite against PostgreSQL 18 with the real migrate image (14/14); compose E2E for the reads and eval runs (3/3).
- [x] 4. Async: facts consumed idempotently by `eventId` (integration). Outbox for `intel.drift.detected`, N-07 `notification.requested` and `intel.eval.completed`: on compose, the probe run's event was relayed (outbox row `SENT`). FR-INTEL-01 retry → DLQ seen on dev (19 `SUBJECT_NOT_RECORDED` dead letters at first start, as designed; CHANGELOG pipeline 197).
- [x] 5. Security: tenant RLS on facts, rollups and drift; PLATFORM_ADMIN-only recording; eval runs append-only (integration: UPDATE/DELETE refused); FR-EVAL-04 adversarial webhooks 48/48 on dev; SAST green after the pipeline-198 fix. Review agents: see "Reviews".
- [ ] 6. Observability on dev: data-intel and scanner log OTel export `Service Unavailable` on dev (open, dev stage).
- [ ] 7. UI flows: none in this phase (console intelligence views are Phase 19).

## Commands & output
```text
$ uv run python -m eval.runner.evaluate --components SCANNER --git-sha a3df539 --out <scratch>
eval [SCANNER sensitivity-clf-v1.0.0]: PASS: sensitivity_macro_f1 1.0, severity_accuracy 1.0, publisher_severity_accuracy 0.5886, final_severity_accuracy 0.9, publisher_algorithm_agreement 0.5886, algorithm_elevated_share 0.3114, items 350.0
eval: dataset golden-v2+b8f349304044, report …/20261214T115435Z.json, gate passed            (exit 0)

$ uv run python -m eval.runner.evaluate --components SCANNER --degrade SCANNER --git-sha a3df539 --out <scratch>
eval [SCANNER sensitivity-clf-v1.0.0]: FAIL: sensitivity_macro_f1 0.1176, severity_accuracy 0.9943, …
  - sensitivity_macro_f1 0.1176 is not >= 0.8
  - sensitivity_macro_f1 0.1176 fell more than 3 points below the baseline 1.0
eval: dataset golden-v2+b8f349304044, report …/20261214T115436Z.json, gate FAILED            (exit 1)

pipeline 199, eval:models (job 4252, runner):
eval: dataset golden-v2+b8f349304044, report ci-out/eval/20261214T094843Z.json, gate passed

pipeline 199, verify:dev:smoke (job 4298):
 ✓ security/webhooks-golden.spec.ts (48 tests)
 ✓ e2e/idempotency.e2e.test.ts (2 tests)
 ✓ e2e/intel.e2e.test.ts (2 tests)
 Test Files  18 passed (18)
      Tests  482 passed (482)

compose, 2026-12-14, after slice 16e2:
$ E2E_BASE_URL=http://127.0.0.1:18090 bash scripts/dev/test-e2e.sh e2e/intel.e2e.test.ts
      Tests  3 passed (3)
analytics.outbox_events, routing_key intel.eval.completed: SENT|1
analytics.eval_runs: IDEMPOTENCY|e2e-probe+61b3785c94c2|t
```

Workstation evaluation of all three model components (slice 16e1): entity precision 0.9782, recall 0.9697, event-type accuracy 1.0, schema compliance 1.0; sensitivity macro-F1 1.0; heuristic AUC 0.9999, combined 0.999. Each `--degrade` run fails the gate (unit test).

## Endpoints / messages exercised
| Interface | Request / routing key | Result |
|---|---|---|
| `GET /v1/intel/summary`, `/drift`, `/disagreement`, `/latency`, `/precision` | ANALYST, own tenant | 200 (compose and dev) |
| same | VIEWER; ANALYST naming a tenant; PLATFORM_ADMIN without a tenant | 403 |
| `POST /v1/intel/eval-runs` | PLATFORM_ADMIN, new run / same run again | 201 / 200 with the stored run (compose) |
| same | ANALYST; wrong run key | 403; 422 |
| `GET /v1/intel/eval-runs` | ANALYST / VIEWER | 200 with the run / 403 |
| `intel.eval.completed` | outbox → `aegispulse.intelligence` | relayed (`SENT`) |
| `intel.drift.detected`, `notification.requested` (N-07) | outbox | integration (PostgreSQL); delivery to ntfy open |
| `POST /webhooks/{key}` × 47 golden cases | adversarial | documented status and code each (compose, dev) |

## Reviews
- **architecture-reviewer** (`8caa423~1..a3df539`, read-only): conforms with fixes; no blockers.
  - Two majors, both documentation drift in PROJECT.md, now fixed:
    - §6.2 `exportParquet` payload `{ date?: ISODate }` (optional since 16b2).
    - §7.5 DDL now shows V7's RLS on `drift_metrics` and V8's index and append-only revoke on `eval_runs`.
  - Minors fixed: `eval/` tooling import rule in §6.1 and `docs/steering/structure.md`; §10.4 notes that data-intel reads `REGISTRY_URL`/`JWT_ISSUER`/`JWT_AUDIENCE`.
  - Minors left as they are:
    - the gateway row of §5.7.4 already covers "all public-route actions";
    - `invokeWithStatus` is named in the CHANGELOG.
- **security-reviewer** (`8caa423~1..a3df539`, read-only): approve with fixes; no blockers.
  - **M-1, fixed.** `eval/runner/post.py` sent the PLATFORM_ADMIN token over plain http to any host and followed redirects. urllib re-sends a redirected POST as a GET with the `Authorization` header, even to another host, and the list route answers that GET 200, which read as "already recorded".
    - Now: https only (http only for localhost, 127.0.0.1, ::1 or the compose `gateway`); every 3xx refused; the answer must echo the posted run and component.
    - Tests: plain http to a remote host refused; a 301 refused, with the target never asked.
  - **m-1, fixed.** A non-UUID `X-Aegis-Tenant` from a PLATFORM_ADMIN on a direct internal call raised a 500. The Python kit's `tenant_access` now answers 422 (kit and data-intel tests).
  - **m-2, fixed for intel reads.** A PLATFORM_ADMIN cross-tenant read logs `intel.read` with `actingAs=PLATFORM_ADMIN`, the actor and the tenant (FR-AUTH-06). The reviewer notes that reads elsewhere are not audited either: a system-wide gap, carried to the Phase 17 gateway hardening workstream.
  - **m-5, fixed.** The unused `Idempotency-Key` parameter is removed from `recordEvalRun` in both contracts (idempotent by run key and component in the body).
  - **Follow-ups (availability, not confidentiality):**
    - m-3: the Python kit's JWKS fetch is synchronous inside async handlers; with the 5 s timeout a slow registry can stall the event loop. Move it to a thread or a background refresh: Phase 18 (resilience).
    - m-4: the Parquet export holds a day of every tenant's rows in memory. Stream row groups into a multipart upload: Phase 18 (capacity).

## Known gaps / follow-ups
- Dev stage (after the full implementation, owner decision 2026-12-08): drift N-07 → ntfy delivery (MB-28); posting the pipeline's eval reports to dev (`eval:models` has no PLATFORM_ADMIN login); OTel export `Service Unavailable` from data-intel and scanner on dev; 16e2 on dev (pipeline for a3df539).
- Integration jobs in CI keep failing on the CPU-saturated worker (pipelines 197–199); the cause is known and the fix is the owner's (ADR-0015, ADR-0025).
- The golden data is synthetic: the figures show that the code works as built, not how it does on real filings or transactions.
