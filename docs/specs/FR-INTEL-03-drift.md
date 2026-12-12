# Spec — FR-INTEL-03 — Drift detection

| | |
|---|---|
| Phase | 16 — Data Intelligence & Evaluation (`PROJECT.md` §11); slice 16c |
| Owner runtime(s) | `services/data-intel` (`dataIntel.runDriftChecks`), `workers/scheduler-trigger` (job `intel-drift-nightly`); N-07 delivered by the orchestrator's notification dispatch (FR-NOTIF-01) |
| Status | IMPLEMENTED, verified locally (2026-12-12): 10 unit tests, 1 integration test (breach rows, `intel.drift.detected` and N-07 in the outbox, silent rerun) against PostgreSQL with the real migrations. On the compose stack the job ran through scheduler-trigger with 0 failures and recorded no metric: the local facts span about two days, below every window's minimum observations. A breach delivered as an ntfy push is open for the dev stage (needs 35 days of facts or a seeded tenant, and MB-28) |
| Related | FR-INTEL-01 (facts), FR-INTEL-05 (`GET /v1/intel/drift`, slice 16d), FR-NOTIF-02 N-07, §7.5 `drift_metrics` |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-INTEL-03**: Drift: weekly-window PSI of risk scores vs. a 28-day baseline per tenant (PSI > 0.2 → MEDIUM, > 0.3 → HIGH); extraction confidence mean drop > 10% vs. 7-day baseline; publisher-vs-algorithm disagreement rate > 35% per source. Breaches persist `drift_metrics` and emit `intel.drift.detected` + `notification.requested` (N-07).

Checklist: PSI (10 fixed bins), confidence drop, disagreement rate; thresholds config; `intel.drift.detected` + N-07; test: synthetic shifted distribution → PSI > 0.3 → HIGH.

## 2. Behavior
- **Trigger:** `dataIntel.runDriftChecks {}` nightly at 02:15 UTC (CronJob `aegispulse-cron-drift-nightly`, after the 02:00 rollups, as §4.4.6 orders them). Scheduler-trigger only.
- **Windows (decision):** every window ends at the start of the run's UTC day, so a rerun the same day computes the same windows.

| Metric (`drift_metrics.metric`) | Scope | Current window | Baseline | Value | Severity |
|---|---|---|---|---|---|
| `RISK_SCORE_PSI` | model version | last 7 days | the 28 days before | PSI over 10 fixed bins (0–9 … 90–100); empty bins as 0.0001 | > 0.2 MEDIUM, > 0.3 HIGH |
| `EXTRACTION_CONFIDENCE_DROP` | extractor version | last day | the 7 days before | (baseline mean − current mean) / baseline mean | > 0.10 MEDIUM |
| `SEVERITY_DISAGREEMENT_RATE` | source | last 7 days | — | disagreeing / events with a publisher-stated severity (each classified event once, its latest automated fact) | > 0.35 MEDIUM |

- **Minimum observations (decision):** a metric is recorded only with ≥ 30 scores in each PSI window, ≥ 10 extractions in each confidence window and ≥ 20 publisher-stated events, so a quiet tenant raises no alarm. FR-INTEL-03 gives one threshold for confidence and disagreement, so their breaches are MEDIUM.
- **Thresholds:** constants in `domain/drift.py`, versioned with the code (the checklist's "thresholds config"; no environment variable is added).
- **Persistence:** every recorded metric is a `drift_metrics` row (also `NONE`), unique per tenant, metric, scope and window end. A rerun inserts nothing.
- **Breach:** with the row, in the same transaction, the outbox gets `intel.drift.detected` (`metric, scope, value, threshold, window, severity`) and `notification.requested` (N-07, `vars = {metric, value, threshold, scope}`, `notificationKey = drift:{tenant}:{metric}:{scope}:{window end}`, same correlation, caused by the drift event). No events on a rerun.
- **Tenants:** those with facts in the 35 days before the window end (`fact_tenants`), each in its own transaction; a failing tenant is counted (`failedCount`) and the others continue. `processedCount` = metric rows recorded.
- **Logs:** `intel.drift.detected` (warning, per breach), `intel.drift.failed`.

## 3. Data & migrations
`V7__drift_metrics.sql`: the §7.5 table and indexes as specified, RLS enabled and forced (`tenant_id = current_tenant()`; platform-wide rows, `tenant_id` null, are not produced yet). Readiness requires analytics ≥ V7.

## 4. Contracts
`dataIntel.runDriftChecks` (`RunDriftChecksInput {}` → `JobRunSummary`), `intel.drift.detected` v1 and `notification.requested` v1 unchanged; data-intel already holds the broker grant for both (topology). §5.1 amended with the CronJob.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/data-intel/src/aegis_intel/domain/drift.py`; shared envelopes `domain/envelopes.py` |
| Store | `src/aegis_intel/db/drift.py` (`PostgresDriftStore`) |
| Service | `src/aegis_intel/service/run_drift_checks.py` |
| HTTP adapter | `src/aegis_intel/adapters/http/drift.py` |
| Scheduler | `workers/scheduler-trigger/src/jobs.ts`, `deploy/k8s/base/cronjobs/resources.yaml` |

## 8. Test plan
- Unit (`tests/unit/test_drift.py`): windows; bins; identical distributions → 0; shifted → PSI > 0.3 → HIGH; a moderate shift (0.2078) → MEDIUM; minimum observations; confidence and disagreement thresholds; thin scopes skipped; breach events (N-07 variables only, one correlation, causation).
- Integration (`tests/integration/test_drift_integration.py`, PostgreSQL, `svc_analytics`): seeded baseline and shifted week → HIGH PSI row; 10 of 25 disagreeing → 0.4 MEDIUM; two drift events and two N-07 requests in the outbox; a rerun adds none.
- Scheduler (`jobs.test.ts`): `intel-drift-nightly` → `dataIntel.runDriftChecks`, on the allowlist.
