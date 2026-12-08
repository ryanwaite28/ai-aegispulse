# Phase 11 (slice 11d, FR-TXN-02) — Interim Evidence

| | |
|---|---|
| Commit SHA | `ba46f1c` (pipeline 182) |
| Date (UTC) | 2026-12-08 14:45 |
| Environment(s) | dev (homelab k3s, namespace `aegispulse-dev`); workstation for unit suites and single integration suites |
| Pipelines | 181 (stopped before the deploy on `contract`, `check:sast`, `sonarqube`), 182 (green through `verify:dev:smoke` and `verify:dev:netpol`; ZAP and the promotion record were still running when this was written) |
| Verified by | agent (GitLab API, read-only cluster checks) |
| Resulting status | FR-TXN-02 is RUNTIME-VERIFIED on dev. Phase 11 stays IN PROGRESS: FR-FILE-11 is deployed but has no dev journey of its own until FR-WHK-06 (slice 11e2) is deployed; the compose run and the prod smoke are open as for the other slices |

## FR coverage
| FR | Spec | Dev proof (smoke test name) | Status |
|---|---|---|---|
| FR-TXN-02 | [11d](../specs/FR-TXN-02-transaction-batch-files.md) | `FR-TXN-02 a CSV batch with a bad row is PROCESSED with counts, a JSON batch too, and a wrong header fails the file` | dev-verified (pipeline 182) |

## What pipeline 182 proved
```text
pipeline 182: ba46f1c
  contract                     success   254s     (failed in 181)
  check:sast                   success   277s     (failed in 181)
  sonarqube                    success   267s     (failed in 181)
  test:node / test:python      success
  test:integration:python      success   502s
  test:integration:java        success    75s
  test:integration:node        failed    3319s    (allowed to fail; see gaps)
  deploy:dev                   success   658s
  verify:dev:netpol            success   146s
  verify:dev:smoke             success   545s
```
Smoke (`verify:dev:smoke`, job 3328), against the dev API host:
```text
 ✓ FR-TXN-02 a CSV batch with a bad row is PROCESSED with counts, a JSON batch too, and a wrong header fails the file 5409ms
 Test Files  11 passed (11)
      Tests  371 passed (371)
```
The extraction service's own log lines for the three files of that journey (identifiers shortened):
```text
format=csv   rows=3 rowsAccepted=2 rowsRejected=1     <- the bad row is reported, the file is PROCESSED
format=json  rows=2 rowsAccepted=2 rowsRejected=0
purpose=TRANSACTION_BATCH reason=BATCH_HEADER_INVALID  <- the file is FAILED, nothing was submitted
```
In `test:integration:node` of the same pipeline the Ingestion suite passed, with `FR-TXN-02 10,000 rows with 3% invalid rows → exact accepted/rejected counts; reprocessing creates no duplicates` against PostgreSQL in the cluster.

## Runtime Completion Gate (PROJECT.md §11.0), for this slice
- [x] 1. Source and contracts on `feature/project`; the `contract` job is green.
- [ ] 2. Clean-state compose start. **Not run** (the workstation cannot hold the stack). Dev is the runtime proof.
- [x] 3. Real dependencies: the Ingestion integration suite (PostgreSQL) on the workstation and in the pipeline; the dev stack.
- [x] 4. Async and idempotency: reprocessing 10,000 rows adds no row and no event (integration); a retried file is answered with accepted duplicates (unit).
- [x] 5. Security: `submitTransactionBatch` refuses a user token (integration); `row-errors.csv` holds no cell values and no formula cell (unit); SAST, image scans and the network-policy job are green.
- [ ] 6. Observability: logs are shown above. Traces and metrics were not captured (the extraction service logs export failures to OpenObserve; owner's platform namespace).
- [ ] 7. UI: none in this slice.

## Defects found and fixed on the way
| Pipeline | What failed | Cause (measured) | Fix |
|---|---|---|---|
| 181 | `contract` | the Alpine job synced the whole Python workspace; scikit-learn has no wheel there | the generator has its own dependency group (`ba46f1c`) |
| 181 | `check:sast` | a test server built a `Location` header from the request path | the fixture counts its own hops |
| 181 | `sonarqube` | 21 new issues | 7 fixed in code; the hardcoded-IP rule is off for the SSRF guard's range list only |

## Known gaps / follow-ups
- `test:integration:node`, pipeline 182: all nine tests of `services/files/tests/integration/uploads.integration.test.ts` ran into the 120 s test timeout; the other Files suites and the Events and Ingestion suites passed. The same file passed in pipeline 181 and passes on the workstation. No error is printed before the timeouts and no recorder ran during 182, so the cause is **not measured**.
- No public route returns `row-errors.csv` (needs an FR).
- The scoring of batch rows is not asserted end to end (no public route lists transactions by file).
