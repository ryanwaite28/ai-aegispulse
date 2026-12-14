# Spec — FR-EVAL-01..04 — Evaluation harness and CI gate

| | |
|---|---|
| Phase | 16 — Data Intelligence & Evaluation (`PROJECT.md` §11); slice 16e1 (dataset, runner, gate, CI job, suites); slice 16e2 (`eval_runs`, `recordEvalRun`, `listEvalRuns`, `GET /v1/intel/eval-runs`) |
| Owner runtime(s) | `eval/runner` (workstation and CI tooling, no service); the FR-EVAL-04 suites in `tests/security`, `tests/e2e`; data-intel for 16e2 |
| Status | 16e1 IMPLEMENTED (2026-12-14): 14 unit tests; `make eval` passes all five components on compose (47/47 adversarial cases, 2/2 idempotency checks); pipeline 199 green with `eval:models` (gate passed on the runner) and the suites in dev smoke (48/48, 2/2); `eval:models` blocking since. 16e2 IMPLEMENTED, verified locally (2026-12-14): V8 `eval_runs`, `recordEvalRun`/`listEvalRuns`, gateway `GET`/`POST /v1/intel/eval-runs`, `eval/runner/post.py`; unit, integration (PostgreSQL) and compose E2E. Open: posting from CI to dev (dev stage) |
| Related | FR-WHK-02/03 (webhook checks), FR-DOC-03/04 (extraction), FR-CLS-03..06 (scanner), FR-TXN-04 (scoring), FR-INTEL-05 (`/v1/intel/eval-runs`), §7.5 `eval_runs` |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-EVAL-01**: Golden dataset in `eval/golden/` (versioned, synthetic): ≥ 40 regulatory texts, ≥ 20 IPO notices, ≥ 20 M&A announcements, ≥ 20 ad-hoc filings (PDF/HTML/CSV), ≥ 30 adversarial/malformed webhook payloads, ≥ 500 labeled transactions; each item has expected labels in `labels.jsonl`.
> - **FR-EVAL-02**: `make eval` runs extraction, scanner, and scoring against the golden set and writes `eval/reports/{timestamp}.json` with entity extraction precision/recall, sensitivity macro-F1, severity accuracy, publisher-vs-algorithm comparison, schema compliance rate, and latency p50/p95. Results are posted to data-intel `recordEvalRun`.
> - **FR-EVAL-03**: CI gate (Python service changes): entity precision ≥ 0.85, sensitivity macro-F1 ≥ 0.80, schema compliance = 100%, no metric regresses > 3 points vs. the committed baseline `eval/baseline.json`.
> - **FR-EVAL-04**: Adversarial webhook suite asserts 100% rejection of bad signatures, stale timestamps, replayed delivery ids, oversize bodies, and malformed JSON; duplicate-event suite asserts exactly one archive record and zero duplicate case transitions.

## 2. Behavior

### 2.1 Golden dataset (FR-EVAL-01)
| Kind | Count | Where | Generator |
|---|---|---|---|
| Regulatory texts / IPO notices / M&A announcements | 40 / 20 / 20 | `eval/golden/extraction/v1/documents.jsonl` (with 20 ad-hoc disclosures and 20 others) | `eval/runner/synth_filings.py` (Phase 11) |
| Ad-hoc filings as PDF, HTML and CSV | 20 (7 / 7 / 6) | `eval/golden/filings/v1/` | `eval/runner/render_filings.py` |
| Adversarial and malformed webhook deliveries | 47 | `eval/golden/webhooks/adversarial/v1/cases.jsonl` | `eval/runner/synth_webhooks.py` |
| Labelled transactions | 600 (500 ordinary, 100 anomalous) | `eval/golden/transactions/v1/transactions.jsonl` | `eval/runner/synth_transactions.py` (Phase 12) |
| Scanner events | 350 | `eval/golden/scanner/v1/events.jsonl` | `eval/runner/synth_events.py` (Phase 12) |

- **Ad-hoc filings (decision):** the 20 `COMPLIANCE_DISCLOSURE` documents of the extraction set, rendered in turn as a one-page PDF with a text layer, an HTML page (with navigation and a script the parser must drop) and a CSV of numbered sentences. Their expected labels are the source document's, so the filings measure parsing and extraction together. No OCR: a scanned PDF is covered by doc-extraction's own tests (Phase 11), and the runner does not need Tesseract.
- **Adversarial cases:** declarative, one change to a correctly signed delivery per case (two for the ordering cases), with the answer the receiver must give in its order of checks (size → source → tenant → header shape → signature → skew → replay → JSON → schema). Oversize checks the status only: an ingress may answer 413 itself.
- **`labels.jsonl`:** one line per item of every set (1,137): id, set, input path, expected labels. Built from the sets by `eval/runner/build_labels.py`; the runner reads expected values only from here.
- **Publisher-stated severity (decision):** the scanner items carry `publisherStatedSeverity`, what a synthetic publisher stated: about 30 % one level lower than the expected severity, about 15 % one level higher, the rest equal, from seed 20261122. It is an input of the publisher-vs-algorithm comparison.
- **Version:** `eval/golden/VERSION` (`golden-v2`); the runner reports `golden-v2+{12 hex of the SHA-256 over labels.jsonl and every input file}`, so any change to a golden file changes the reported version.
- Every generator has `--check`; a unit test fails when a committed file differs from its generator.

### 2.2 Runner (FR-EVAL-02)
`uv run python -m eval.runner.evaluate` (`make eval`) runs the shipped code and writes `eval/reports/{yyyymmddThhmmssZ}.json` (git-ignored; CI keeps it as an artifact):

| Component | Version reported | Metrics |
|---|---|---|
| EXTRACTION | `extract-1.2.0/{spaCy model}/{event-type model}` | `entity_precision`, `entity_recall` (organisations, people, places by normalized name), `event_type_accuracy`, `schema_compliance` (results that build and validate as `ExtractionResultV1`), latency p50/p95 |
| SCANNER | the classifier version | `sensitivity_macro_f1`, `severity_accuracy`, `publisher_severity_accuracy`, `final_severity_accuracy` (elevate-only: the higher of publisher and algorithm, §1.4.3), `publisher_algorithm_agreement`, `algorithm_elevated_share`, latency |
| SCORING | `{heuristic}+{anomaly model}` | `auc_heuristic` (the shipped `RISK_MODEL`), `auc_combined`, `recall_at_70_*`, `false_open_rate_*` (ordinary rows reaching the case threshold), latency |
| WEBHOOK_ADVERSARIAL | `system-tests` | `rejection_rate`, `cases` (from `--suite-report`) |
| IDEMPOTENCY | `system-tests` | `pass_rate`, `checks` (from `--suite-report`) |

- The Registry is not consulted during extraction (a port answering nothing): entity matching is the Registry's, not what the golden set measures.
- The report holds `generatedAt`, `gitSha`, `datasetVersion`, `runKey = {gitSha}:{datasetVersion}`, `degraded`, `passed` and each component's metrics, `passed` and failures.
- **Posting to `recordEvalRun`:** `--post-url GATEWAY --token-file FILE` (or `make eval POST_URL= TOKEN_FILE=`; alone: `python -m eval.runner.post REPORT`), §2.6.

### 2.3 Gate (FR-EVAL-03)
- Absolute: entity precision ≥ 0.85, sensitivity macro-F1 ≥ 0.80, schema compliance = 1.0; adversarial `rejection_rate` = 1.0 with ≥ 30 cases; idempotency `pass_rate` = 1.0 with ≥ 1 check.
- Regression: against `eval/baseline.json` (gated metrics of the model components), no metric falls more than 0.03; for a false-alarm rate, no rise of more than 0.03. Latencies and counts are reported, never gated (machine-dependent). A baseline metric the run does not produce fails.
- Exit 1 when any component fails. `--write-baseline` records a run's metrics; refused together with `--degrade`.
- **Self-test:** `--degrade EXTRACTION|SCANNER|SCORING` evaluates a deliberately broken model (organisations and people swapped by the NER; every sensitivity head answering "no" with the lexicon off; a constant score). Each fails the gate; a unit test asserts it, and the shipped models pass.

### 2.4 FR-EVAL-04 suites
- `tests/security/webhooks-golden.spec.ts`: every golden case through the gateway to a fresh source; tests named `FR-EVAL-04 adversarial {id}: {attack}`.
- `tests/e2e/idempotency.e2e.test.ts`: one webhook event under three delivery ids is archived once; one transaction submitted three times at once is one transaction, one archived `txn.submitted`, one case, no transition repeated with the same trigger and no repeated case version. Tests named `FR-EVAL-04 idempotency: …`. Redelivery of each message type inside the services stays with the integration suites (§2.20).
- Both run wherever the E2E suites run (compose, and dev in `verify:dev:smoke`). `make eval-suites` writes a vitest JSON report that `make eval SUITE_REPORT=eval/reports/suites.json` turns into the two components.

### 2.5 CI (`eval:models`, §9)
Stage `test`, on full runs and on changes to the three Python model services or `eval/`; `ci/eval.sh` runs the model components and exits with the gate; report in `ci-out/eval/`. Starts as `allow_failure` and becomes blocking in the slice that sees it green on a pipeline (project rule for new CI jobs).

### 2.6 Evaluation runs (FR-EVAL-02, FR-INTEL-05; slice 16e2)
- **Product decision (who posts):** the runner posts each component of a report through the gateway, `POST /v1/intel/eval-runs` (PLATFORM_ADMIN), which forwards the caller's token to `dataIntel.recordEvalRun`. Reasons: external traffic enters only through the gateway (§12 rule 1); a SERVICE principal is per runtime and the runner is not one; an INTEGRATION account is tenant-scoped, while runs are platform-level; and CI cannot reach data-intel's internal API. One route (an amendment of §8) instead of a new principal. The token comes from a file and is never printed.
- **Never posted:** a degraded self-test run, and a run without a real commit (`gitSha` placeholder `0000000`).
- **Idempotency:** by (runKey, component), the §7.5 unique index. A new run → 201 and `intel.eval.completed` in the same transaction (outbox); a recorded one → 200 with the stored run (the first record wins, also under concurrent posts). `runKey` must equal `{gitSha}:{datasetVersion}` (422 otherwise), so a key cannot hide a different measurement.
- **Platform-level (Clarification):** `eval_runs` has no tenant: the golden set is synthetic and holds no tenant data. Every ANALYST, TENANT_ADMIN or PLATFORM_ADMIN lists the same history (newest first, keyset cursor); X-Aegis-Tenant is not needed. No RLS on the table, like the outbox.
- **Append-only:** V8 revokes UPDATE, DELETE and TRUNCATE on `eval_runs` from `svc_analytics`.
- **`intel.eval.completed` (decision):** the shared intel body: `metric = eval_{component}`, `scope` = component version, `value` 1 passed / 0 failed, `threshold` 1, `window` = dataset version; plus `evalRunId`, `runKey`, `gitSha`, `component`, `passed`. Envelope tenant null. Idempotency key `intel.eval.completed:{runKey}:{component}`.
- **Contract bounds (Clarification):** `gitSha` 7–40 hex; `runKey` ≤ 256, `datasetVersion` ≤ 128, `componentVersion` ≤ 256, `reportKey` ≤ 1024 characters; `metrics` at most 64 flat values (number, boolean, string ≤ 256 or null), no nesting.
- **CI:** `eval:models` writes the report as an artifact; it has no PLATFORM_ADMIN login (only the dev-scoped smoke variables have one, MB-21). Posting CI reports to dev is part of the dev-stage verification, after the full implementation.

## 3. Data & migrations
16e1: none. 16e2: V8 `analytics.eval_runs` as §7.5, plus `ix_eval_runs_created (created_at DESC, id DESC)` for the list and the append-only revoke.

## 4. Contracts
- `ingestion.internal.yaml` `WebhookHeaders`: the three signature headers are bounded only by the HTTP server's 16 KiB header limit (`maxLength: 16384`), no longer 128/32/1024 characters. Found by golden case adv-026: a 129-character delivery id was answered 422 `VALIDATION_ERROR` by ingestion's transport schema before the use case could answer 401 `WEBHOOK_SIGNATURE_INVALID`, against FR-WHK-03 and the schema's own description. The domain's checks (delivery id 1–128 printable ASCII, timestamp up to 12 digits, at most five `v1=` signatures) are unchanged.
- 16e2: `recordEvalRun` (callers: gateway; bounds above), `listEvalRuns`; `gateway.public.yaml` adds `POST /v1/intel/eval-runs` (PLATFORM_ADMIN, backing `dataIntel.recordEvalRun`). The TS kit's `InternalServiceClient.invokeWithStatus` returns the service's 2xx status, so the gateway keeps 201/200.

## 5. Layer placement
- `eval/runner/` is tooling, imported by no service: it calls the services' domain functions and model loaders directly (as their unit tests do), never their HTTP adapters.
- The ingestion change is in the transport adapter's input schema only.

## 8. Test plan
- Unit (`eval/tests/test_eval_runner.py`): golden files = generators; FR-EVAL-01 minimums, labels on every item, three filing formats; dataset version; metrics; gate bars and regression; baseline holds gated metrics only; shipped models pass and each degraded one fails; the CLI exits 1 on a degraded run and writes its report; a degraded run is never a baseline; suite components from tagged tests, and none when nothing ran.
- Unit (`services/ingestion/src/adapters/http/webhook-delivery.routes.test.ts`): malformed and overlong headers pass the transport schema; the 16 KiB bound and unknown headers are still refused.
- System (compose, then dev smoke): the golden adversarial spec (48 tests) and the idempotency suite (2 tests).
- 16e2 unit: `services/data-intel/tests/unit/test_eval_runs.py` (run-key rule, event, first record wins, paging, roles with signed tokens, 201/200, bounds); `eval/tests/test_eval_post.py` (one body per component, 201/200, never degraded or unattributed, refusal fails, token from a file); gateway `src/modules/intel.test.ts` (list, 201/200 kept, PLATFORM_ADMIN only).
- 16e2 integration (PostgreSQL 18, real V8): first record wins with one event; five concurrent records → one row, one event; UPDATE/DELETE refused for `svc_analytics`; newest-first paging.
- 16e2 E2E (`tests/e2e/intel.e2e.test.ts`): PLATFORM_ADMIN records (201, then 200 with the stored run), ANALYST is refused 403, a wrong run key 422, ANALYST lists it, VIEWER 403. The probe's dataset version starts with `e2e-probe+`.

## 9. Notes
The golden data is synthetic and template-built, so the figures show that the code works as built. They predict nothing about real filings, events or transactions.
