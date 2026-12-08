# Spec — FR-DOC-02 — Parsing and normalization (slice 11b)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/doc-extraction` (domain, service, parsing adapters, image) |
| Status | UNIT-VERIFIED and image-verified (2026-12-08): 82 unit tests in the service; in the built image (non-root, read-only root, 1536 Mi) the parser child read the scanned golden PDF with Tesseract 5.5.0 (2 pages, 2.3 s) and reproduced both golden text hashes. Open: the compose run (compose cannot run on the workstation, as in slice 11a). **Dev-verified 2026-12-08 (pipeline 180, `bb73e89`; [evidence](../evidence/phase-11abc.md)).** |
| Related NFRs | NFR-02 (identical artifacts on redelivery), NFR-11 (shutdown), NFR-15 (image hardening) |
| Related ADRs | ADR-0009 (pointers on the broker), ADR-0017 (service secrets) |
| Builds on | [slice 11a](FR-DOC-01-05-extraction-consumer-artifacts.md): consumer, download, artifacts, budget |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-DOC-02**: Parsing: PDF text via `pdfplumber`; scanned PDFs (text yield < 50 chars/page) via Tesseract OCR (Phase 11, max 50 pages); HTML via `selectolax` with script/style stripped; CSV/JSON preview to text; Unicode NFKC normalization, whitespace collapsing, de-hyphenation. Chunking: 1,000-token windows, 100-token overlap, chunk ids `{fileId}:{n}`.

## 2. Behavior
Slice 11a already delivers the CSV and JSON preview, NFKC, whitespace collapsing and the chunker. This slice adds PDF, OCR, HTML and de-hyphenation, and routes `application/pdf` and `text/html` to the document path.

1. **Routing.** `application/pdf` → PDF parser; `text/html` → HTML parser; `text/plain`, `text/csv`, `application/json` as before. `TRANSACTION_BATCH` stays skipped until slice 11d.
2. **Download.** A PDF or HTML object is streamed to a file under `/tmp` (the pod's only writable path) while its SHA-256 is computed over every byte, as in 11a. A document larger than the parse limit (PDF 64 MiB, HTML 8 MiB) is hashed to the end but no file is kept for it, and it is recorded as too large (below). The pod's `/tmp` holds 256 Mi and two files are processed at a time. The file is removed when the use case ends, on every path.
3. **Parsing runs in a child process**, one per file (`python -m aegis_extract.parsing.worker`). The parsers read untrusted documents with native code (PDFium, Tesseract, the HTML parser), and a thread cannot be stopped at the deadline. The child gets an address-space limit and is killed, with its own children, when the 120 s budget ends. It receives a file path and writes one JSON result file; it has no credentials (its environment is emptied) and makes no network call.
4. **PDF.** `pdfplumber` extracts text page by page. A page that yields fewer than 50 characters is rendered (200 dpi, at most 25 megapixels) and read by Tesseract (`eng`), for at most 50 pages per document; later low-yield pages keep their extracted text and are counted as `ocrPagesSkipped`.
5. **HTML.** `selectolax`: `script`, `style`, `noscript`, `template` and comments are removed, block elements end a line, and the document's text is returned. Markup is never kept.
6. **Normalization** (all types): NFKC, line endings, whitespace collapsing as in 11a, then de-hyphenation: a line ending in a letter and a hyphen followed by a line starting with a lowercase letter is joined without the hyphen (`exam-`/`ple` → `example`); `well-`/`Known` and `2026-`/`12` are left alone.
7. **Text limit.** The normalized text is cut at 8 MiB (the 11a limit) and the result says `truncated`.
8. **Result.** As in 11a, this slice extracts no entities or event type, so the result is recorded as `REVIEW_REQUIRED`. `extraction.json` gains a `parse` object: `parser` (`text|json|pdf|html`), `pages`, `ocrPages`, `ocrPagesSkipped`, and `quality` (0..1: share of pages that produced text; 1 for the text types), which slice 11c uses as the parse-quality term of FR-DOC-04.

Alternate and forbidden paths:
- **A document that cannot be parsed** (larger than the parse limit, encrypted, damaged, or the parser exits abnormally or exceeds its memory limit) is **not** failed: its bytes are intact and it stays downloadable. It is recorded as `REVIEW_REQUIRED` with empty text, `parse.quality = 0` and `parse.skipped` set to a stable code (`DOCUMENT_TOO_LARGE`, `DOCUMENT_ENCRYPTED`, `DOCUMENT_UNREADABLE`, `PARSER_FAILED`).
  Product decision: review instead of `FAILED` — because FR-DOC-04 makes review the path for anything extraction cannot vouch for, and an analyst can still open the file (value hierarchy 1 and 3); alternative `recordProcessingFailure` rejected because `FAILED` says the file is bad, which is not known.
- **Budget (FR-DOC-05):** unchanged. Exceeding 120 s kills the child and raises the retryable failure; the retry chain and the DLQ apply.
- **Redelivery (NFR-02):** parsing is a pure function of the bytes, the extractor version and the pinned parser and Tesseract versions in the image, so artifacts are identical. The extractor version becomes `extract-1.1.0`: a file processed by 1.0.0 is not reprocessed by a redelivery (Files answers by `(fileId, extractorVersion)`), and PDF and HTML files skipped by 1.0.0 are picked up only by a new `doc.file.ready` (a replay), not automatically.
- **Never logged:** text, excerpts, file names. Logs carry counts (`pages`, `ocrPages`, sizes, durations) and the skip code.

## 3. Data & migrations
None. Artifact keys are those of 11a under the new extractor version.

## 4. Contracts
- No contract change: `recordExtractionResult` already carries what this slice records, and `extraction.json` is this service's own artifact.
- `PROJECT.md`: none expected. The parse limits and the child process are implementation choices inside FR-DOC-02 and FR-DOC-05; they are recorded here.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `domain/text.py` (`dehyphenate`, text limit), `domain/routing.py` (PDF and HTML routes), `domain/parsing.py` (`ParsedDocument`, quality, skip codes) |
| Service / use case | `service/process_file.py` (parser port, spool lifetime, the `parse` object) |
| Parsing adapters (libraries, no transport) | `parsing/pdf.py` (pdfplumber, OCR fallback), `parsing/html.py` (selectolax), `parsing/worker.py` (child entry point), `parsing/runner.py` (spawn, limits, kill, result) |
| Download | `storage/download.py` (spool to a file with a limit) |
| Image | `deploy/docker/python-service.Dockerfile` (`OCR=1` adds Tesseract 5 and `eng`), `ci/images.tsv`, compose |

## 6. Security & observability
- Untrusted input: child process with `RLIMIT_AS`, no inherited secrets, killed as a process group at the deadline; render size bound (decompression bombs); Pillow's pixel limit stays on; no shell is used to start Tesseract arguments from document content.
- The image stays non-root with a read-only root file system; Tesseract writes only under `/tmp`.
- Metrics: the existing files-by-outcome counter; parse duration and OCR page count histograms.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `test_fr_doc_02_dehyphenation_joins_only_broken_words` | the joining rule and its exceptions |
| Unit | `test_fr_doc_01_routes_by_purpose_and_content_type`, `test_fr_doc_02_every_accepted_content_type_has_a_parser` | routing and the parse limits |
| Unit | `test_fr_doc_02_golden_documents_have_the_expected_text_hash` | committed golden PDF and HTML → SHA-256 of the normalized text |
| Unit | `test_fr_doc_02_a_scanned_pdf_triggers_the_ocr_path`, `test_fr_doc_02_ocr_stops_at_fifty_pages_and_counts_the_rest` | low-yield pages go to the OCR engine (fake engine), at most 50, the rest counted as skipped |
| Unit | `test_fr_doc_02_html_drops_script_and_style` | no script, style or markup in the text |
| Unit | `test_fr_doc_02_an_unparseable_document_goes_to_review`, `test_fr_doc_02_an_unparseable_pdf_is_reported_not_raised`, `test_fr_doc_02_a_failing_parser_child_is_reported_as_parser_failed` | encrypted, damaged, too large, parser crash or kill → `REVIEW_REQUIRED`, `parse.skipped`, no failure recorded |
| Unit | `test_fr_doc_05_the_parser_child_is_killed_at_the_deadline`, `test_fr_doc_05_a_parser_over_budget_is_retryable_and_leaves_no_file`, `test_fr_doc_02_the_runner_parses_in_a_child_process` | a child that hangs is killed with its own child, the failure is retryable, no file is left, and no credential reaches the child |
| Image | `test_fr_doc_02_tesseract_reads_the_scanned_golden_pdf` (runs where the `tesseract` binary exists: the service image) | the real OCR path |
| E2E / runtime | `FR-DOC-02 a text PDF, a scanned PDF (OCR), an HTML page and a damaged PDF all reach PROCESSED` | compose and dev: the journey through the gateway. The public view shows the confidence, which is 0.2 × parse quality in this slice: 0.2 for the scanned PDF proves OCR produced text on every page, 0 for the damaged one |

## 8. Acceptance (runtime evidence required)
- [x] Unit suites green with the FR ids visible; golden hashes recorded (`filing-text.pdf` `0c896d90…1217`, `notice.html` `406fa783…690e`).
- [x] Image: largest compressed layers 61.3 MB (the application) and 41.5 MB (Tesseract), under 95 MB; the parser child read the scanned golden PDF inside the built image (local build; the pipeline's `build:images` check is the authoritative one).
- [x] Dev (pipeline 180): a text PDF, a scanned PDF and an HTML file uploaded through the gateway reach `PROCESSED`; the service's log shows the parser and 2 OCR pages for the scanned PDF; the four-file journey took 5.7 s in total against the 120 s budget. `extraction.json` itself was not read on dev (no route returns it; the unit and integration suites cover its content).
