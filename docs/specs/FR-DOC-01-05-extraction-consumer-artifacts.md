# Spec — FR-DOC-01 / FR-DOC-05 — Extraction consumer and artifacts (slice 11a)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/doc-extraction` (consumer adapter, service, domain, storage) |
| Status | PENDING |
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
2. `files.markProcessing(fileId, extractorVersion)` (idempotent: a file already `PROCESSING` for this version is accepted).
3. `files.getInternalDownloadUrl(fileId)`, then a streamed download with a size cap (the file's validated size limit, 512 MiB) into a temporary file that is removed afterwards. The sha256 of the downloaded bytes must equal the payload's `sha256`; a mismatch is a permanent failure.
4. Route by `purpose`: `TRANSACTION_BATCH` goes to the batch use case (slice 11d; until then a permanent failure `UNSUPPORTED_PURPOSE`, never silently skipped). Every other purpose goes to the document path.
5. Document path in this slice: text from `text/plain`, `text/csv` and `application/json` (preview as text); other content types are a permanent failure `UNSUPPORTED_CONTENT_TYPE` until slice 11b. The result carries event type `OTHER`, no entities, no red flags, and a confidence below the review threshold, so it is recorded as `REVIEW_REQUIRED`: this slice never claims an extraction it did not do.
6. Artifacts are written to `artifacts/{tenantId}/{fileId}/{extractorVersion}/text.txt`, `chunks.jsonl` and `extraction.json`. Content is a pure function of the input bytes and the extractor version (no timestamps, sorted keys), so a redelivery writes identical objects.
7. `files.recordExtractionResult(...)` with the artifact keys. Files persists the artifact row and emits `doc.extraction.completed` or `doc.extraction.review_required` through its outbox (it owns the event; doc-extraction publishes nothing).

Alternate and forbidden paths:
- **Redelivery and replay (NFR-02):** steps 2, 6 and 7 are idempotent by `(fileId, extractorVersion)`. A redelivered message produces the same artifacts and Files emits a single completion event (its own idempotency; proven there in Phase 5, re-proven here from this side).
- **Budget:** the whole use case runs under a 120 s deadline. Exceeding it cancels the work and raises a retryable failure; the kit's retry chain (5 s / 30 s / 30 s) and then the DLQ apply. `recordProcessingFailure(retryable=true)` is not called for a timeout that will be retried by the queue; it is called with `retryable=false` when the failure is permanent.
- **Permanent failures** (hash mismatch, unsupported purpose or content type, file not in a processable state, tenant mismatch between envelope and file): `files.recordProcessingFailure(fileId, reason, retryable=false)`, then the message is acknowledged. The reason is a stable code, never file content.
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
| Unit | `test_fr_doc_01_routes_by_purpose_and_content_type` | routing table, unsupported cases are permanent failures |
| Unit | `test_fr_doc_01_process_file_calls_files_in_order` | markProcessing → download → artifacts → recordExtractionResult, with fakes |
| Unit | `test_fr_doc_01_hash_mismatch_is_permanent` | a tampered download is recorded as a failure, no artifacts |
| Unit | `test_fr_doc_05_budget_exceeded_is_retryable` | the deadline cancels the work and classifies it retryable |
| Integration (Testcontainers) | `test_fr_doc_01_redelivery_writes_identical_artifacts` | RabbitMQ + object store: the same message twice, identical object bytes, one result recorded |
| E2E / runtime | `FR-DOC-01: an uploaded text file reaches PROCESSED with artifacts` | compose stack: upload → validation → `doc.file.ready` → artifacts → the Files status and the archived completion event |

## 8. Acceptance (runtime evidence required)
- [ ] Unit and integration suites green with the FR ids visible.
- [ ] Compose: upload a text file, the file reaches `PROCESSED`, the three artifacts exist under the deterministic prefix, and one `doc.extraction.review_required` is archived.
- [ ] Dev: the same journey in `verify:dev:smoke` after the pipeline deploys the slice.
