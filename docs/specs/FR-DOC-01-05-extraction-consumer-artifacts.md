# Spec — FR-DOC-01 / FR-DOC-05 — Extraction consumer and artifacts (slice 11a)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/doc-extraction` (consumer adapter, service, domain, storage) |
| Status | UNIT-VERIFIED (2026-12-08); first dev run in pipeline 176: 15 files extracted and recorded `PROCESSED`, 28 without an extractor left untouched, no error (service and Files logs). The integration test passes locally (real RabbitMQ and object store). Dev: pipeline 177's `verify:dev:smoke` passed 368 of 368 with `FR-DOC-01 / FR-DOC-05 a text file is extracted: VALIDATED → PROCESSED with one artifact record` (1.6 s). Open: the compose run (compose could not be run on the workstation: Docker's 8 GB is shared with the local k3d cluster and the data stores did not stay up; dev verification through the pipeline is the first runtime proof) |
| Related NFRs | NFR-02 (idempotency under redelivery and replay), NFR-07 (observability), NFR-11 (startup and shutdown) |
| Related ADRs | ADR-0004 (outbox), ADR-0009 (pointers on the broker), ADR-0010 (SERVICE tokens), ADR-0017 (service secrets) |

**Phase 11 slices** (each verifiable alone; order follows the dependencies):

| Slice | FRs | Delivers |
|---|---|---|
| 11a (this spec) | FR-DOC-01, FR-DOC-05 | the consumer, the Files client, the artifact store, the 120 s budget, and a minimal text path (plain text, CSV and JSON preview) so the flow runs end to end |
| 11b | FR-DOC-02 | PDF (pdfplumber), OCR fallback, HTML, normalization, chunking; the image with Tesseract |
| 11c | FR-DOC-03, FR-DOC-04, FR-DOC-06 | entities, tickers, event type, clauses, `ExtractionResultV1`, confidence and review routing, the orchestrator's `ExtractionReviewSaga` |
| 11d | FR-TXN-02 | transaction batch files |
| 11e | FR-WHK-06, FR-FILE-11 | remote attachments with the SSRF guard |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-DOC-01**: Consumer `doc.extraction.q` (on `doc.file.ready`, prefetch 2) calls `markProcessing`, downloads the object via the Files service's internal presigned URL (no shared bucket credentials), and routes by `purpose`: `TRANSACTION_BATCH` → FR-TXN-02; others → FR-DOC-02..05.
> - **FR-DOC-05**: Artifacts written to `artifacts/{tenantId}/{fileId}/{extractorVersion}/` (`text.txt`, `chunks.jsonl`, `extraction.json`); keys are deterministic so redelivery overwrites identically. Max processing time 120 s per file; exceeded → retryable failure.

## 2. Behavior
Happy path (`process_file`, one service use case per delivery):
1. The consumer adapter validates the canonical envelope and the `doc.file.ready` payload, then calls `process_file(envelope)`. Nothing else happens in the adapter.
2. Route by `purpose` and content type, from the message, before anything is changed: `TRANSACTION_BATCH` belongs to the batch use case (slice 11d) and PDF and HTML to slice 11b. Until those slices exist such a file is **skipped and left `VALIDATED`** (logged and counted): failing a valid file because its extractor is not built yet would be wrong, and it stays downloadable.
3. `files.markProcessing(fileId, extractorVersion)` (idempotent: a file already `PROCESSING` for this version is accepted; one already `PROCESSED` ends the use case as a duplicate).
4. `files.getInternalDownloadUrl(fileId)`, then a streamed download with a size cap (512 MiB, the largest object Files accepts). The SHA-256 covers every byte and must equal the payload's `sha256`; only the leading 8 MiB are kept in memory as text (a larger file is recorded as truncated). A mismatch is a permanent failure.
5. Document path in this slice: text from `text/plain`, `text/csv` and `application/json` (preview as text). The result carries event type `OTHER`, no entities, no red flags, and a confidence below the review threshold, so it is recorded as `REVIEW_REQUIRED`: this slice never claims an extraction it did not do.
6. Artifacts are written to `artifacts/{tenantId}/{fileId}/{extractorVersion}/text.txt`, `chunks.jsonl` and `extraction.json`. Content is a pure function of the input bytes and the extractor version (no timestamps, sorted keys), so a redelivery writes identical objects.
7. `files.recordExtractionResult(...)` with the artifact keys. Files persists the artifact row and emits `doc.extraction.completed` or `doc.extraction.review_required` through its outbox (it owns the event; doc-extraction publishes nothing).

Alternate and forbidden paths:
- **Redelivery and replay (NFR-02):** steps 2, 6 and 7 are idempotent by `(fileId, extractorVersion)`. A redelivered message produces the same artifacts and Files emits a single completion event (its own idempotency; proven there in Phase 5, re-proven here from this side).
- **Budget:** the whole use case runs under a 120 s deadline. Exceeding it cancels the work and raises a retryable failure; the kit's retry chain (5 s / 30 s / 30 s) and then the DLQ apply. `recordProcessingFailure(retryable=true)` is not called for a timeout that will be retried by the queue; it is called with `retryable=false` when the failure is permanent.
- **Permanent failures** (hash mismatch, tenant mismatch between envelope and file): `files.recordProcessingFailure(fileId, reason, retryable=false)`, then the message is acknowledged. The reason is a stable code, never file content.
- **File gone or not processable** (Files answers 404 or 409 to `markProcessing`, for example a file deleted since the event): skipped and acknowledged; there is nothing to do and nothing to dead-letter.
- **Dependency failures** (Files unavailable, object store unavailable, token issuance): retryable.
- **Tenant:** the artifact prefix uses the envelope's `tenantId`; Files rejects a `fileId` of another tenant, which is a permanent failure.

## 3. Data & migrations
- No tables. doc-extraction owns no schema.
- Object store: bucket `aegispulse-{env}-artifacts`, prefix `artifacts/` (§7, owner doc-extraction, write only; raw objects are read only through Files' presigned URL).

## 4. Contracts
- Consumed event: `doc.file.ready` v1 (`packages/contracts/events/doc.file.ready.v1.schema.json`) on `doc.extraction.q` (prefetch 2; topology already declared).
- Internal actions called (already in `packages/contracts/openapi/files.internal.yaml`): `markProcessing`, `getInternalDownloadUrl`, `recordExtractionResult`, `recordProcessingFailure`. No contract change is expected; if the result shape lacks a field this slice needs, the contract is amended first.
- Service action (in-process, §6.2): `docExtraction.processFile`.
- Events emitted: none by this service.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/doc-extraction/src/aegis_extract/domain/artifacts.py` (keys, deterministic serialization), `domain/routing.py` (purpose and content-type routing), `domain/text.py` (plain, CSV and JSON preview) |
| Service / use case | `service/process_file.py` |
| Clients (typed, no business logic) | `storage/files_client.py` (Files actions with the SERVICE token), `storage/artifact_store.py` (S3 writes), `storage/download.py` (streamed, capped download) |
| Consumer adapter | `adapters/amqp/doc_extraction.py` |
| Composition | `main.py`, `config.py` |

## 6. Security & observability
- SERVICE token with `act[]` limited to the four Files actions (§5.7); issued by the registry through the kit's `ServiceTokenProvider`.
- The presigned URL is a secret: never logged. Downloads accept only the object-store host the URL was issued for, with a size cap and timeouts.
- Logs carry `fileId`, `tenantId`, `purpose`, `extractorVersion`, sizes and durations. Never file content, text excerpts or names.
- Metrics (NFR-07 names): processed files by outcome, processing duration, artifact bytes.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `test_fr_doc_05_artifact_keys_are_deterministic` | keys and serialized content depend only on input and version |
| Unit | `test_fr_doc_01_routes_by_purpose_and_content_type`, `test_fr_doc_01_a_file_without_an_extractor_yet_is_left_untouched` | routing table; a file without an extractor is not touched |
| Unit | `test_fr_doc_01_process_file_calls_files_in_order` | markProcessing → download → artifacts → recordExtractionResult, with fakes |
| Unit | `test_fr_doc_01_hash_mismatch_is_permanent` | a tampered download is recorded as a failure, no artifacts |
| Unit | `test_fr_doc_05_budget_exceeded_is_retryable` | the deadline cancels the work and classifies it retryable |
| Integration (Testcontainers) | `test_fr_doc_01_redelivery_writes_identical_artifacts` | RabbitMQ + object store with the compose identities: the first attempt cannot record its result and is retried through the 5 s queue, both attempts write the same bytes under the same keys, one result is recorded, and the message sent again is a duplicate |
| E2E / runtime | `FR-DOC-01: an uploaded text file reaches PROCESSED with artifacts` | compose stack: upload → validation → `doc.file.ready` → artifacts → the Files status and the archived completion event |

## 8. Acceptance (runtime evidence required)
- [ ] Unit and integration suites green with the FR ids visible.
- [ ] Compose: upload a text file, the file reaches `PROCESSED`, the three artifacts exist under the deterministic prefix, and one `doc.extraction.review_required` is archived.
- [x] Dev: the same journey in `verify:dev:smoke` after the pipeline deploys the slice (pipeline 177, job 3036).
