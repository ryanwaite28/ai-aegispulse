# Phase 11 (slices 11a, 11b, 11c1, 11c2) — Interim Evidence

| | |
|---|---|
| Commit SHA | `bb73e89` (pipeline 180) |
| Date (UTC) | 2026-12-08 11:00 |
| Environment(s) | dev (homelab k3s, namespace `aegispulse-dev`); workstation for unit suites and single-image runs |
| Pipelines | 177 (slice 11a proven), 178 (SonarQube gate, 4 issues), 179 (`test:python`, 3 tests), 180 (green through `verify:dev:smoke`; ZAP and the promotion record were still running when this was written) |
| Verified by | agent (GitLab API, read-only cluster checks) |
| Resulting status | Phase 11 IN PROGRESS. FR-DOC-01..06 are RUNTIME-VERIFIED on dev. Not done: the compose run (the workstation cannot hold the stack), FR-TXN-02 on dev (slice 11d, committed after this pipeline), FR-FILE-11 on dev and FR-WHK-06 (slice 11e), the prod smoke (final release) |

## FR coverage
| FR | Spec | Dev proof (smoke test name) | Status |
|---|---|---|---|
| FR-DOC-01, FR-DOC-05 | [11a](../specs/FR-DOC-01-05-extraction-consumer-artifacts.md) | `FR-DOC-01 / FR-DOC-04 / FR-DOC-05 a text file is extracted: VALIDATED → PROCESSED with one artifact record and one review case` | dev-verified (pipelines 177, 180) |
| FR-DOC-02 | [11b](../specs/FR-DOC-02-parsing-normalization.md) | `FR-DOC-02 / FR-DOC-03 a text PDF, a scanned PDF (OCR), an HTML page and a damaged PDF all reach PROCESSED with their event type` | dev-verified (pipeline 180) |
| FR-DOC-04 (review routing) | [11c1](../specs/FR-DOC-04-extraction-review-saga.md) | the first journey above asserts one `EXTRACTION_REVIEW` case with `triggerFileId` | dev-verified (pipeline 180) |
| FR-DOC-03, FR-DOC-04, FR-DOC-06 | [11c2](../specs/FR-DOC-03-04-06-extraction-validation.md) | `FR-DOC-03 / FR-DOC-04 a filing that names an entity the tenant tracks is extracted and completes` | dev-verified (pipeline 180) |

## What pipeline 180 proved
```text
pipeline 180: bb73e89
  test:python                  success   382s     (the three tests that failed in 179)
  test:integration:python      success   561s
  sonarqube                    success   245s     (the gate that failed in 178)
  build:images                 15 success         (doc-extraction with spaCy and Tesseract: layer check passed)
  sign:images                  success
  deploy:dev                   success   681s
  verify:dev:netpol            success   161s
  verify:dev:smoke             success   454s
```
Smoke (`verify:dev:smoke`, job 3208), against `aegispulse-api.rmwhs-dev.space`:
```text
 ✓ FR-DOC-01 / FR-DOC-04 / FR-DOC-05 a text file is extracted: VALIDATED → PROCESSED with one artifact record and one review case 14278ms
 ✓ FR-DOC-02 / FR-DOC-03 a text PDF, a scanned PDF (OCR), an HTML page and a damaged PDF all reach PROCESSED with their event type 5739ms
 ✓ FR-DOC-03 / FR-DOC-04 a filing that names an entity the tenant tracks is extracted and completes 4227ms
 Test Files  11 passed (11)
      Tests  370 passed (370)
```
The extraction service's own log for the 30 minutes around the smoke run (counts of `file extracted`, by parser, status, event type, source of the event type, OCR pages, confidence, skip reason):
```text
extracted 9
1 ('html', 'REVIEW_REQUIRED', 'REGULATION_PUBLISHED', 'rules', 0, 0.56, None)
1 ('pdf', 'REVIEW_REQUIRED', 'ACQUISITION_ANNOUNCED', 'rules', 0, 0.56, None)
1 ('pdf', 'REVIEW_REQUIRED', 'COMPLIANCE_DISCLOSURE', 'rules', 2, 0.56, None)      <- the scanned PDF: Tesseract read both pages
3 ('pdf', 'REVIEW_REQUIRED', 'OTHER', 'none', 0, 0.0, 'DOCUMENT_UNREADABLE')       <- damaged PDFs go to review, not to FAILED
1 ('text', 'COMPLETED', 'ACQUISITION_ANNOUNCED', 'rules', 0, 0.96, None)           <- exact ticker match: 0.4 + 0.36 + 0.2
2 ('text', 'REVIEW_REQUIRED', 'OTHER', 'classifier', 0, 0.2, None)
```
- **OCR against the 120 s budget (FR-DOC-05):** the journey with the scanned PDF uploads four files and waits for all four; it took 5.7 s in total, so the scanned PDF took less than that on dev.
- **Memory:** `kubectl top pod` after the run: doc-extraction 180 Mi (limit 1536 Mi), with spaCy and the classifier loaded.
- **Review saga:** the orchestrator logged `extraction review case open` 25 times in the 45 minutes after the deploy: the new files of this run and the `doc.extraction.review_required` messages that had waited in `orchestrator.review.q` since slice 11a (dev tenants of earlier smoke runs).

## Runtime Completion Gate (PROJECT.md §11.0), for these slices
- [x] 1. Source and contracts on `feature/project`; `make contracts` shows no diff (pipeline `contract` job rules; `make lint` on the workstation).
- [ ] 2. Clean-state compose start. **Not run:** the workstation's Docker has 8 GB shared with a local cluster and cannot hold the stack. Dev is the runtime proof.
- [x] 3. Real dependencies: `test:integration:python` (RabbitMQ and the object store, redelivery writes identical artifacts) and the dev stack.
- [x] 4. Async: redelivery and replay in the integration suite (`test_fr_doc_01_redelivery_writes_identical_artifacts`); the review saga drained a backlog of waiting messages into one case each.
- [x] 5. Security for these slices: the parser runs in a child without credentials and with an address-space limit (unit tests, the Linux-only one in CI); image scan and SAST jobs green; network policy job green.
- [ ] 6. Observability: logs are shown above. Traces and metrics were not captured for this file (OpenObserve refuses part of dev's telemetry with a memory-table overflow; owner's platform namespace).
- [ ] 7. UI: none in these slices.

## Defects found and fixed on the way
| Pipeline | What failed | Cause (measured) | Fix |
|---|---|---|---|
| 176 | every `/v1/files/*` call 503 | clamd `OOMKilled` during the signature update's database test | `TestDatabases no` (proof pending the next update without a restart; the pod has run 3 h 20 min since) |
| 178 | SonarQube gate | four new style issues in slice 11b | fixed in `a6c2aef` |
| 179 | two `MemoryError`s in `test:python` | a unit test applied the parser child's 1 GiB address-space limit to the pytest process (Linux enforces it) | the test replaces the limit; a Linux-only test checks it in a child |
| 179 | classifier not reproduced | scikit-learn breaks frequency ties with an unstable sort that differs between processors | the trainer picks the vocabulary itself; retraining on Linux x86-64 gives the committed artifact exactly |

## Known gaps / follow-ups
- `test:integration:node` did not run in pipeline 180 (no Node path changed). In 178 and 179 it and the Python job lost container starts to the 180 s limit while image builds ran. The namespace's events were recorded during 180 and show nothing but an image pull, because nothing failed. The cause is still not measured.
- The golden extraction figures (precision 0.9965, recall 0.9948, event type 1.0) are on synthetic documents: they show the pipeline works as built, not accuracy on real filings (Phase 16).
- `doc.extraction.completed` being archived and classified downstream is covered by the Files and Events suites, not asserted end to end here.
