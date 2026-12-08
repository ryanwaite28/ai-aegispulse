# Spec — FR-TXN-02 — Transaction batch files (slice 11d)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/doc-extraction` (reads the file, chunks, artifacts); `services/ingestion` (`submitTransactionBatch`: validation, rows, outbox); `services/files` (no document event for a batch file) |
| Status | **DEV-VERIFIED (pipeline 182, 2026-12-08; [evidence](../evidence/phase-11d.md))**. UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-08): Ingestion against real PostgreSQL 18 (10,000 rows with 3% invalid: 9,700 accepted, 300 rejected, the same again on reprocessing with no new row or event; both passes in 8.8 s; a chunk of 500 rows under 0.5 s), Files against PostgreSQL, Redis and the object store, and the doc-extraction unit suite. Open: the compose run and the prod smoke |
| Related NFRs | NFR-02 (redelivery and replay), NFR-10 (dependency calls) |
| Related ADRs | ADR-0004 (outbox), ADR-0009 (pointers on the broker), ADR-0010 (SERVICE tokens) |
| Builds on | [11a](FR-DOC-01-05-extraction-consumer-artifacts.md) (consumer, download, artifacts, budget); [FR-TXN-01/06](FR-TXN-01-06-transaction-intake.md) (the single-transaction rules) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-TXN-02**: Batch intake: a file uploaded with `purpose = TRANSACTION_BATCH` (CSV with header matching FR-TXN-01 fields, or JSON array; ≤ 50,000 rows) is parsed by Doc Extraction, which calls `submitTransactionBatch` in chunks of 500; row idempotency key = `{fileId}:{rowNumber}`. Invalid rows are reported in a row-error artifact; the file is `PROCESSED` with `rowsAccepted/rowsRejected` counts.

## 2. Behavior
1. **Routing.** `doc.file.ready` with `purpose = TRANSACTION_BATCH` goes to the batch path (until now such files were left `VALIDATED`). `markProcessing`, the download and the hash check are those of 11a.
2. **Reading the file (doc-extraction).** The file is read in memory, at most 32 MiB.
   - `text/csv`: UTF-8 (a byte-order mark is dropped), RFC 4180 quoting. The first record is the header. It must contain every required FR-TXN-01 field (`accountId`, `counterpartyId`, `counterpartyName`, `amount`, `currency`, `country`, `channel`, `occurredAt`) and may contain `metadata` (a JSON object in the cell) and `idempotencyKey`; no other column and no column twice. An empty optional cell means the field is absent. Row 1 is the first record after the header.
   - `application/json`: one array. Row 1 is its first element.
   - Doc-extraction does not judge a row. It passes each row on as it was read, and Ingestion, the owner of the FR-TXN-01 rules, validates it. There is one set of rules, in one place.
3. **Submitting.** Rows go to `ingestion.submitTransactionBatch` in chunks of 500, in order, with `tenantId`, `fileId` and `startRow` (the number of the chunk's first row).
4. **Ingestion, per chunk.** The caller must be a SERVICE principal. The tenant must be active (`TENANT_SUSPENDED` otherwise). Each row is checked against the same shape and rules as `POST /v1/transactions` (shape, FX currency, future skew, metadata size); a row's own `idempotencyKey` is ignored, the key is `{fileId}:{rowNumber}`. Valid rows are inserted with `source_file_id`, `source_row` and `submitted_by = service:{clientId}`, each with its `txn.submitted` outbox row, all in one tenant transaction per chunk. The answer is `rowsAccepted`, `rowsRejected` and `rowErrors[{rowNumber, field, issue}]` (at most five per row).
   - A row too large to be a transaction (over 8 KiB as JSON) is not sent: its place in the chunk is kept by an empty placeholder and it is reported as `the row is larger than 8 KiB`.
   - A row whose key already exists with the same content counts as accepted and emits nothing (redelivery). With different content it is rejected (`already submitted with different content`); a file's bytes are fixed by its hash, so this is a guard, not an expected path.
5. **Result.** `row-errors.csv` (`rowNumber,field,issue`, in row order) is written when at least one row was rejected. `extraction.json` holds the batch summary (`kind: "transaction-batch"`, format, row count, accepted, rejected). `recordExtractionResult` gets `status = COMPLETED`, `confidence = 1` (the file was read as a batch; the number says nothing about the rows), `rowsAccepted`, `rowsRejected`, the artifact keys and an empty document summary. The file becomes `PROCESSED`, also when every row was rejected: the counts say so.
6. **Files emits no `doc.extraction.*` event for a batch file.** `file.status.changed` is emitted as for every file.
   Product decision: no document event for a batch — because §4.4 shows none on that branch and each accepted row already has its own `txn.submitted`; a document event without text would be archived, classified and correlated as an empty market signal (value hierarchy 1 and 3); alternative "emit it as for documents" rejected for that noise.

Alternate and forbidden paths:
- **A file that cannot be read as a batch** is `FAILED` through `recordProcessingFailure`, with a stable reason, and nothing is submitted: `BATCH_CONTENT_TYPE_UNSUPPORTED` (not CSV or JSON), `BATCH_TOO_LARGE` (over 32 MiB), `BATCH_UNREADABLE` (not UTF-8 CSV, not valid JSON, not an array), `BATCH_HEADER_INVALID`, `BATCH_EMPTY` (no row), `BATCH_ROW_LIMIT_EXCEEDED` (more than 50,000 rows).
  Product decision: over the row limit the whole file fails and no row is taken — because a file that is partly ingested without the submitter choosing which part is a silent loss of the rest (value hierarchy 1), and the fix is the submitter's (split the file); alternative "take the first 50,000" rejected.
  Product decision: `FAILED`, not `PROCESSED` with zero rows — because nothing in the file could be attributed to a row, so there is no row to report; the reason is on the file (integration ergonomics).
- **Tenant suspended while the file is processed:** the file is `FAILED` with `TENANT_SUSPENDED`. Chunks accepted before the suspension stay (they were valid when submitted).
- **Ingestion unavailable, or the 120 s budget exceeded (FR-DOC-05):** transient; the queue retries the whole file. Chunks already taken are answered as accepted duplicates, so the counts and the artifacts of a retry are those of an uninterrupted run (NFR-02).
- **Replay:** Files answers `PROCESSED` to `markProcessing`; nothing is submitted again.
- **Determinism.** `occurredAt` more than 24 h in the future is judged at submission time, so a row near that edge can change between two runs; a row accepted once stays accepted (its key exists).
- **Never logged:** row contents, account or counterparty identifiers. Logs carry counts.
- **Extractor version** stays `extract-1.2.0`: nothing changes for documents, and no batch file has a result under it.

## 3. Data & migrations
None. `ingestion.transaction_submissions.source_file_id` / `source_row` and `files.file_artifacts.row_errors_key` / `rows_accepted` / `rows_rejected` exist since their baselines.

## 4. Contracts
- `packages/contracts/openapi/ingestion.internal.yaml`, `SubmitTransactionBatchInput`: gains the required `tenantId` (a SERVICE token names no tenant, and Ingestion cannot read the file's owner), and `rows` items become free-form (validated per row; an invalid row is answered in `rowErrors` and does not fail the chunk).
- `PROJECT.md` §6.2 (the `submitTransactionBatch` payload), §10.4 (`INGESTION_URL` is also read by doc-extraction), §4.4 unchanged.
- **Open, not built here:** no public route returns `row-errors.csv`. The counts are in `GET /v1/files/{id}`; the artifact is in the tenant's artifact prefix. A download route needs an FR (proposed to the owner).

## 5. Layer placement
| Piece | File |
|---|---|
| Ingestion domain (pure) | `src/domain/transaction.ts` (the FR-TXN-01 shape, shared by both intakes), `src/domain/transaction-batch.ts` (row numbering, keys, row verdicts) |
| Ingestion service | `src/service/transaction-batch.service.ts` |
| Ingestion repository | `src/db/transactions.repository.ts` (`insertBatch`, `findByIdempotencyKeys`) |
| Ingestion adapter | `src/adapters/http/transactions.routes.ts` (`/internal/v1/submitTransactionBatch`, body limit 4 MiB) |
| Files service | `src/service/file-processing.service.ts` (no `doc.extraction.*` for `TRANSACTION_BATCH`) |
| Doc-extraction domain (pure) | `domain/batch.py` (CSV and JSON reading, limits, chunks, `row-errors.csv`, summary) |
| Doc-extraction service | `service/process_batch.py` (use case), `service/process_file.py` (routes to it) |
| Doc-extraction client | `storage/ingestion_client.py` |
| Config | `INGESTION_URL` for doc-extraction (compose, k8s base). The network policy already allows doc-extraction → ingestion:8081 |

## 6. Security & observability
- `submitTransactionBatch` is in doc-extraction's `act[]` only (§5.7.4); a user or integration token is refused in the service layer.
- Rows are untrusted input: CSV cells are never evaluated, the JSON depth and size are bounded by the 32 MiB limit, and every value passes the FR-TXN-01 shape before it reaches SQL (parameters only).
- `row-errors.csv` carries row numbers, field names and fixed messages, never cell values (a value can be personal data), and no cell starts with a formula character.
- Metrics: the files-by-outcome counter; logs with rows, accepted, rejected, chunks, duration.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit (ingestion) | `FR-TXN-02 a row is judged by the FR-TXN-01 rules and keyed {fileId}:{rowNumber}` | verdicts, keys, at most five errors per row |
| Unit (doc-extraction) | `test_fr_txn_02_csv_header_must_match_the_transaction_fields`, `..._json_must_be_an_array`, `..._rows_are_numbered_from_one_and_chunked_by_500`, `..._more_than_50000_rows_fails_the_file` | reading, limits, chunks |
| Unit (doc-extraction) | `test_fr_txn_02_a_batch_is_submitted_in_chunks_and_recorded_with_counts`, `..._a_10000_row_csv_with_3_percent_invalid_rows_has_exact_counts_and_reprocesses_identically`, `..._row_errors_are_written_without_formulas_and_bounded`, `..._an_unreadable_batch_fails_the_file_and_submits_nothing`, `..._a_suspended_tenant_fails_the_file`, `..._ingestion_down_is_transient_and_other_rejections_stay_permanent`, `..._the_client_sends_one_chunk_and_reads_the_verdict` | the use case and the client |
| Integration (ingestion, real PostgreSQL) | `FR-TXN-02 submitTransactionBatch: rows and outbox commit together, invalid rows are reported, a repeat is idempotent, a user token is refused`, `FR-TXN-02 10,000 rows with 3% invalid rows → exact accepted/rejected counts; reprocessing creates no duplicates`, `FR-TXN-02 a full chunk of 500 rows is one transaction: a failing event leaves no row` | atomicity, idempotency, RLS, authorization, the §11 test of the checklist |
| Integration (files) | `FR-TXN-02 a batch result records the counts and emits no doc.extraction event` | the Files rule |
| E2E / runtime | `FR-TXN-02 a CSV batch with a bad row is PROCESSED with counts, a JSON batch too, and a wrong header fails the file` | compose and dev: upload through the gateway → `PROCESSED`, `rowsAccepted`/`rowsRejected`; a JSON batch; a wrong header → `FAILED` with `BATCH_HEADER_INVALID`; no review case. Not asserted end to end: the scoring of the rows (no public route lists transactions by file; the saga suites cover `txn.submitted`) |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR id visible (workstation; figures in the status line).
- [x] Dev: the journey above (pipeline 182).
