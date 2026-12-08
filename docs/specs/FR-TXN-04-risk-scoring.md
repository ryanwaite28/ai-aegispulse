# Spec — FR-TXN-04 — Risk scoring (heuristic v1)

| | |
|---|---|
| Phase | 08 — slice 8b (`PROJECT.md` §11) |
| Owner runtime(s) | `services/risk-scoring` (Python/FastAPI) |
| Status | Heuristic: RUNTIME-VERIFIED locally (saga path, `demo-mvp` burst, parallel-burst integration test) — [phase-08](../evidence/phase-08.md). Anomaly model (part 2, Phase 12 slice 12c, §6 below): UNIT-VERIFIED on the workstation (2026-12-08); not switched on in any environment |
| Related | §1.4.4, §7.7 (`feat:*`), FR-TEN-08 (settings supplied by the caller) |

## 1. Requirement (verbatim)
> **FR-TXN-04**: Risk Scoring `score` (`POST /internal/v1/score`) computes features and the score per §1.4.4, returning `{score, band, factors[{name, value, contribution}], modelVersion, featureVersion, computedAt}`. Feature updates (velocity, counterparty history) are idempotent by `eventId` (Redis `SET NX feat:seen:{tenantId}:{eventId}` TTL 48 h) so redelivery does not inflate velocity.

## 2. Behavior
- **Authorization:** a SERVICE token whose `act[]` includes `riskScoring.score` (orchestrator). User and integration tokens get 403.
  - Authentication runs before body validation, so an unauthenticated caller learns nothing about the schema.
- **Request:** the contract `ScoreRequest`, a Pydantic model generated from `risk-scoring.internal.yaml` by `make contracts`. The orchestrator supplies `watchlistHit` (from `checkWatchlists`) and `tenantSettings` (from `getTenantSettings`, cached ≤ 60 s).
- **Amount:** converted to USD with `fx-static-v1`. A currency outside the table gets 422.
- **High-risk countries:** an empty tenant list falls back to `HIGH_RISK_COUNTRIES_DEFAULT`.
- **Features** (`RedisFeatureStore`; the ACL has no scripting and no MULTI):
  1. Record, then count, the velocity: `ZADD feat:txn1h:{t}:{account} {occurredAt} {eventId}` (a no-op for a member already present), then `ZCOUNT` over `[occurredAt − 1 h, occurredAt]`. The transaction itself counts once. Recording first means two transactions of one burst scored in parallel can't both miss each other (Redis commands are linearizable), so a parallel burst is never scored as isolated transactions.
  2. Read the counterparty's last-seen time: `HGET feat:cp:{t}:{account} {counterparty}`.
  3. Claim the event with `SET NX feat:seen:{t}:{eventId} <snapshot> EX 48h`. A loser (redelivery or concurrent duplicate) returns the stored snapshot, so the score is stable and velocity is not inflated.
  4. Apply idempotent updates: `ZADD` by eventId again (repairs a crash between steps); trim entries 2 h older than this transaction (by `occurredAt`, so backdated history survives); move `HSET` last-seen forward only; TTLs 2 h and 30 d.
- **Score:** `risk-heuristic-v1.0.0`.
  - Factors: `amount`, `velocity`, `geo`, `watchlist`, `new_counterparty`, and `demo_override` (only with `demoMode` and `metadata.demoScenario = FORCE_CRITICAL`).
  - The score is `min(100, round-half-up(sum))`; bands are LOW < 40, MEDIUM 40–69, HIGH 70–84, CRITICAL ≥ 85.
  - A threshold of 0 means any positive amount scores the full 40.
- **Versions:** `modelVersion risk-heuristic-v1.0.0`, `featureVersion features-v1+fx-static-v1`.

## 3. Platform additions
- `aegis_platform.web`: §8.2 envelopes for FastAPI (`install_http`, `success`, `parse_model`), and request/correlation ids in the log context and response headers.
- `make contracts` also generates Pydantic models for the Python-owned internal APIs, in `aegis_contracts.openapi.{risk_scoring,sensitivity_scanner,data_intel}`.

## 4. Layer placement
| Piece | File |
|---|---|
| Domain | `aegis_risk/domain/heuristic_v1.py`, `aegis_risk/domain/fx.py` |
| Service | `aegis_risk/service/scoring.py` (`FeatureStore` port) |
| Redis feature store | `aegis_risk/storage/features.py` |
| HTTP adapter | `aegis_risk/adapters/http/score.py` |
| Config | `aegis_risk/config.py` (+ JWT verify settings, `RISK_MODEL`, `HIGH_RISK_COUNTRIES_DEFAULT`) |

## 5. Tests
| Level | Test | Proves |
|---|---|---|
| Unit | `tests/unit/test_heuristic_v1.py` | factor table (each factor, caps, sum cap 100, HIGH at 70), demo override only in demo mode, bands, rounding, zero threshold, 30-day window, FX |
| Unit | `tests/unit/test_score_route.py` | contract response shape; default high-risk list; redelivery stable (velocity 1 after 5 deliveries); 403 user token / missing act; 401 before validation; 422 amount/currency |
| Integration | `tests/integration/test_features_integration.py` (Redis 8, compose ACL `risk_scoring`) | velocity over the hour; redelivery returns the first snapshot; 8 concurrent duplicates agree and count once; a parallel burst of 6 distinct transactions on one account: the one counted last sees all 6 (none is scored in isolation); 48 h TTL; ACL confines the user to `feat:*` |

FR-TEN-08 propagation (a settings change reaches scoring within 60 s) depends on the caller's settings cache, so it is tested with the saga in 8e.

## 6. Part 2: the anomaly model `risk-iforest-v1.0.0` (Phase 12 slice 12c)
> **Requirement (PROJECT.md §1.4.4):** Phase 12 adds an IsolationForest anomaly model (`risk-iforest-vN`); final score = `max(heuristic, round(100 × anomaly_score))`, both factor sets returned for explainability.
> **Checklist (§11):** IsolationForest `risk-iforest-v1` trained on synthetic transactions; `RISK_MODEL=iforest`; combined factors in response. Tests: eval harness AUC ≥ 0.85 on labeled synthetic set; explainability factors present.

### 6.1 Behavior
- **Switch:** `RISK_MODEL=heuristic` (the default everywhere) answers exactly as before. `RISK_MODEL=iforest` loads the model at start and answers the higher of the two scores, under `modelVersion` `risk-iforest-v1.0.0`. The contract is unchanged: factor names and the model version are strings.
- **Features:** the five quantities the heuristic already reads (`features-v1`, unchanged): the amount relative to the tenant's high-value threshold as `log10(1 + 100 × ratio)` with the ratio capped at 100, the account's count in the last hour capped at 20, and high-risk country, watchlist hit and new counterparty as 0 or 1. No time of day or other feature the service does not already hold.
- **Model:** an isolation forest of 100 trees over samples of 256, stored as JSON (per node: feature, threshold, children; points at a leaf) with a manifest that pins its SHA-256. The service walks the trees itself: no pickle and no scikit-learn in the image. The raw score is `2 ** (−mean path length / c(256))`; a unit test holds it equal to scikit-learn's on the golden set (difference below 1e-9; measured 3e-16).
- **Anomaly score (a decision of this slice):** the raw score of an ordinary transaction is about 0.41, so `round(100 × raw)` would put every transaction in the MEDIUM band. The artifact therefore carries calibration points taken from the ordinary rows of the training set: the median raw score is 0, the raw score 1 in 100 ordinary rows pass is 0.40 (the MEDIUM limit), the one 1 in 1000 pass is 0.70 (the case threshold), a raw score of 1 is 1; straight lines between. So the model alone opens a case for about one ordinary transaction in a thousand.
- **Factors:** the heuristic's, unchanged and first; then `anomaly_score` (value: the score from 0 to 1; contribution: its points) and one factor per feature (`anomaly_amount`, `anomaly_velocity`, `anomaly_geo`, `anomaly_watchlist`, `anomaly_new_counterparty`; value: the feature; contribution: the points the anomaly score loses when that feature takes its usual value, the training median). These contributions explain and do not add up to the score.
- **Start:** an artifact that does not match its manifest, names another version or was trained on other features stops the start.
- **The demo override** stays the heuristic's 100-point factor and wins the maximum.

### 6.2 Training and the golden set
- `eval/runner/synth_transactions.py` (`synth-transactions-v1`, `random.Random` only): ordinary rows from one distribution and five kinds of anomalous behaviour (a large amount to a new counterparty; a burst; a high-risk country with a new counterparty; a watchlist hit; payments just under the threshold in quick succession).
- `eval/runner/train_risk.py`: 19,800 ordinary and 200 anomalous rows, unlabelled for the forest; seed 97; `--check` reproduces the committed artifact (the trees node for node, numbers within 1e-6).
- Golden set `eval/golden/transactions/v1/transactions.jsonl`: 600 labelled rows (500 ordinary, 100 anomalous) from another seed (FR-EVAL-01 asks for at least 500).
- **Measured on the golden set (workstation, 2026-12-08):** AUC 0.9990 for the anomaly model, 0.9999 for the heuristic, 0.9990 for the combination. At the case threshold (70 or above): the heuristic alone reaches 6 of the 100 anomalous rows, the combination 68; 0 of the 500 ordinary rows reach it.
- **What the figures do not say:** the set is synthetic and its anomalies are the generator's five kinds, which the heuristic's factors also rank well. The figures show that the model works as built. They predict nothing about real transactions, and the model has not been run in any environment.

### 6.3 Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `src/aegis_risk/domain/iforest_v1.py` (features, path length, calibration, explanation, combination) |
| Model | `src/aegis_risk/models/` (`risk-iforest-v1.0.0.json`, `manifest.json`, loader with hash check) |
| Service | `service/scoring.py` (one more step when a model is configured) |
| Composition | `main.py` (loads the model when `RISK_MODEL=iforest`) |
| Training, corpus | `eval/runner/train_risk.py`, `eval/runner/synth_transactions.py` |

### 6.4 Tests
| Level | Test | Proves |
|---|---|---|
| Unit | `tests/unit/test_iforest_v1.py` (13) | manifest hash, other features, other version and broken shapes refused; reproduced by training; arithmetic equal to scikit-learn's; features and caps; calibration points and monotonicity; an ordinary transaction keeps its heuristic score with zero anomaly points; payments just under the threshold go from MEDIUM (46) to HIGH (73) with amount and velocity named; never below the heuristic; demo override; the golden file is the generator's; AUC ≥ 0.85 |
| Unit | `test_fr_txn_04_with_the_anomaly_model_…` in `test_score_route.py` | through the route: same contract shape, model version, both factor sets in order, a redelivery answers the same |

### 6.5 Open
- [ ] Switching it on in dev (`RISK_MODEL=iforest` in the dev overlay) and the saga journey with it. The E2E and demo journeys assert heuristic scores, so this needs those expectations reviewed first; it is not part of this slice.
- [ ] The eval report JSON of the phase exit (`make eval` is Phase 16; the figures above come from the unit test's output).

