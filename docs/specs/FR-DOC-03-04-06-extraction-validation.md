# Spec — FR-DOC-03 / FR-DOC-04 / FR-DOC-06 — Extraction, validation and confidence (slice 11c2)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/doc-extraction` (domain, service, models, registry client, image); `eval/runner` (training script, not in the image) |
| Status | UNIT-VERIFIED and image-verified (2026-12-08): 122 unit tests in the service, among them the golden extraction set with the real spaCy model (entity precision 0.9965, recall 0.9948, event-type accuracy 1.0 on 120 synthetic documents) and the reproduction of the committed classifier by its training script (also on Linux x86-64 in the CI image, after pipeline 179 showed the first trainer was not reproducible across processors). In the built image the models load in 1.2 s, NER of 160,000 characters takes 1.5 s at 196 MB, and the largest compressed layer is 70.0 MB. **Dev-verified 2026-12-08 (pipeline 180, `bb73e89`; [evidence](../evidence/phase-11abc.md)).** |
| Related NFRs | NFR-02 (identical artifacts on redelivery), NFR-10 (dependency calls), NFR-15 (image layers) |
| Related ADRs | ADR-0008 (deterministic rules first), ADR-0010 (SERVICE tokens) |
| Builds on | [11a](FR-DOC-01-05-extraction-consumer-artifacts.md), [11b](FR-DOC-02-parsing-normalization.md), [11c1](FR-DOC-04-extraction-review-saga.md) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-DOC-03**: Extraction: named entities (ORG, PERSON, GPE, agencies) via spaCy `en_core_web_sm`; tickers via `\$?[A-Z]{1,5}(\.[A-Z])?` validated against Registry entities; event-type classification (`REGULATION_PUBLISHED|IPO_FILED|ACQUISITION_ANNOUNCED|COMPLIANCE_DISCLOSURE|OTHER`) via rules-then-classifier; red-flag clauses per `clauses-v1` with sentence offsets.
> - **FR-DOC-04**: Output is validated by a strict Pydantic model (`ExtractionResultV1`, `extra="forbid"`); overall confidence = weighted mean (entities 0.4, event type 0.4, parse quality 0.2). `confidence ≥ 0.70` → `recordExtractionResult(status=COMPLETED)`; `< 0.70` or schema violation → `status=REVIEW_REQUIRED` and Cases opens an `EXTRACTION_REVIEW` case via the orchestrator saga.
> - **FR-DOC-06**: `doc.extraction.completed` payload carries `fileId`, `extractorVersion`, `eventTypeGuess`, `mentionedEntities[]`, `redFlags[]`, `confidence`, and `textExcerpt` (≤ 2,000 chars) — never the full text.

§1.4.5: `clauses-v1` = material weakness, going concern, restatement, consent order, cease and desist, sanctions, subpoena, wells notice, delisting, default, covenant breach, investigation.

## 2. Behavior
After parsing and normalization (11b), on the normalized text:

1. **Entities.** spaCy `en_core_web_sm` finds `ORG`, `PERSON` and `GPE`. An `ORG` whose normalized name is in the agency list (`agencies-v1`: SEC, FINRA, CFTC, OFAC, DOJ, FCA, ESMA, EBA, ECB, BaFin, MAS, FinCEN, the Federal Reserve, and their long names) is labelled `AGENCY`. Mentions are de-duplicated (case and whitespace insensitive), kept in order of first occurrence, each with its first character offsets. At most the first 200,000 characters are analysed and at most 200 distinct mentions kept (`entitiesTruncated` says when either limit applied): a bound on time, since a thread cannot be stopped at the deadline.
2. **Tickers.** Candidates match `\$?[A-Z]{1,5}(\.[A-Z])?` as whole tokens. A candidate is a ticker only when the Registry says so: `registry.resolveEntities(tenantId, mentions, tickers)` and `matchType = TICKER_EXACT`. Unvalidated candidates are dropped, so ordinary capitalised words never become tickers. At most 200 distinct candidates are sent.
3. **Entity resolution.** The same call resolves the `ORG` mentions. A resolved mention carries its `entityId` and `matchType`.
4. **Event type: rules, then classifier.**
   - `event-rules-v1`: phrase patterns per type (for example "final rule", "notice of proposed rulemaking" → `REGULATION_PUBLISHED`; "initial public offering", "Form S-1" → `IPO_FILED`; "agreement and plan of merger", "to acquire" → `ACQUISITION_ANNOUNCED`; "material weakness", "consent order", "Form 8-K" → `COMPLIANCE_DISCLOSURE`). One type clearly ahead of the others decides, with confidence 0.90.
   - Otherwise the classifier `event-type-lr-v1` decides: TF-IDF and multinomial logistic regression, trained by `eval/runner/train_event_type.py` on the seeded synthetic corpus and stored as a JSON artifact (vocabulary, weights) with a manifest (SHA-256, corpus version, parameters). The trainer chooses the 2,000 most frequent terms itself, ties by term, so the artifact is the same on every processor (measured identical on macOS arm64 and Linux x86-64); its check compares the vocabulary exactly and the numbers within 0.001. Inference is a few lines of arithmetic over that JSON: no pickle is loaded and scikit-learn is not in the image. Its probability is the confidence; below 0.50 the guess is `OTHER`.
5. **Red flags.** Each `clauses-v1` phrase found as whole words, case-insensitively, is reported with the character offsets of the sentence that contains it (`startOffset`, `endOffset` into `text.txt`). One entry per clause and sentence.
6. **Confidence (FR-DOC-04).** `0.4 × entities + 0.4 × eventType + 0.2 × parseQuality`, where
   - `entities` = how well the document could be tied to an entity the tenant tracks: the best Registry match among its organisations and tickers (exact ticker or alias 1.0, normalized name 0.9, fuzzy match its similarity), 0 when none is known.
     Product decision: best match, not the share of mentions resolved — because the analyst's question is "is this about someone we track, and what happened?" (value hierarchy 3), and a filing about a tracked company that also names five unknown ones is not a worse extraction; alternative "share resolved" rejected because it sends exactly those filings to review. A clear event type about nobody the tenant tracks scores 0.56 and is reviewed by a person.
   - `eventType` = the confidence of the rule or classifier (0 for `OTHER` by default),
   - `parseQuality` = from 11b.
7. **Validation.** The result is built as `ExtractionResultV1` (Pydantic, `extra="forbid"`, bounded lists and string lengths). If validation fails, the file is recorded as `REVIEW_REQUIRED` with confidence 0, the text-only summary and `validationFailed: true` in `extraction.json`; the error is logged by field path, never by value.
8. **Recording.** `extraction.json` is the validated result. `recordExtractionResult` gets `status` (`COMPLETED` at 0.70 or more), the confidence and the summary: `eventTypeGuess`, `mentionedEntities` (names, at most 100), `redFlags`, `textExcerpt` (at most 2,000 characters). Files emits the event (FR-DOC-06); this service publishes nothing.
   Product decision: people's names stay in the artifact and are left out of `mentionedEntities` — because the summary travels in an event and a person's name adds nothing to tying a filing to registry entities (value hierarchy 2); alternative "all entities" rejected as needless spread of personal data.

Alternate and forbidden paths:
- **Registry unavailable:** transient; the queue retries (a result without validation of tickers would be a different result, which breaks NFR-02).
- **Tenant unknown to the Registry (4xx):** permanent failure of the message, not of the file.
- **Empty text** (unparseable document): no extraction is attempted; the 11b review result stands.
- **Determinism (NFR-02):** spaCy, the model wheel, the rule and classifier versions are pinned; the result depends on the text, those versions and the Registry's answers. Extractor version `extract-1.2.0`.
- **Never logged:** entity names, tickers, excerpts. Logs carry counts, the event type and the confidence.

## 3. Data & migrations
None.

## 4. Contracts
- No change: `recordExtractionResult.summary` and `RedFlag` already have these fields; `registry.resolveEntities` exists and is in this service's `act[]` (§5.7). `ExtractionResultV1` is the schema of this service's own artifact (`extraction.json`), which no other runtime reads, so it is a Pydantic model in the service (`domain/extraction_result.py`); it moves to `packages/contracts` when a second runtime reads the artifact.
- `PROJECT.md` §10.4: no new variable (`REGISTRY_URL` is already read).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `domain/entities.py` (labels, agency list, de-duplication, ticker candidates), `domain/event_type.py` (rules, classifier arithmetic), `domain/clauses.py` (`clauses-v1`, sentence offsets), `domain/result.py` (confidence terms, `ExtractionResultV1` assembly) |
| Service / use case | `service/process_file.py` (calls `extract` after parsing), `service/extract.py` (ports: NER, registry) |
| Models | `models/` (`event-type-lr-v1.json`, `manifest.json`, loader with hash check), `nlp/spacy_ner.py` (model loaded once at start) |
| Client | `storage/registry_client.py` (`resolveEntities` with the SERVICE token) |
| Training (not in the image) | `eval/runner/train_event_type.py`, `eval/golden/extraction/` (seeded synthetic corpus and labels) |
| Image | `deploy/docker/python-service.Dockerfile`: the virtual environment is copied in size-balanced layers so each stays under 95 MB |

## 6. Security & observability
- The classifier artifact is JSON checked against the manifest hash at start; a mismatch fails readiness.
- The spaCy model wheel is pinned by URL and hash in `uv.lock`.
- Metrics: entity count, resolved share, event type by source (`rules|classifier`), red-flag count, extraction duration.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `test_fr_doc_03_agencies_are_labelled_and_mentions_deduplicated` | labels, order, limits |
| Unit | `test_fr_doc_03_only_registry_validated_candidates_are_tickers` | ticker rule |
| Unit | `test_fr_doc_03_rules_decide_before_the_classifier` / `..._the_classifier_decides_when_no_rule_does` | event type |
| Unit | `test_fr_doc_03_red_flags_carry_sentence_offsets` | every `clauses-v1` phrase, offsets into the text |
| Unit | `test_fr_doc_04_confidence_terms` / `..._routes_at_0_70` | the formula and the threshold |
| Unit | `test_fr_doc_04_a_result_that_fails_validation_goes_to_review` | never silent |
| Unit | `test_fr_doc_06_the_summary_carries_an_excerpt_never_the_text` | limits |
| Golden | `test_fr_doc_03_golden_extraction_precision` | entity precision ≥ 0.85 and event-type accuracy on the committed golden extraction set, with the real spaCy model |
| Unit | `test_fr_doc_03_the_classifier_artifact_matches_its_manifest` | integrity |
| E2E / runtime | `FR-DOC-03 / FR-DOC-04 a filing that names an entity the tenant tracks is extracted and completes` | compose and dev: a tenant entity with a ticker, an upload naming it → `PROCESSED`, `resultStatus: COMPLETED`, confidence 0.96, event type `ACQUISITION_ANNOUNCED`, and no review case. The PDF, scanned PDF and HTML journey now also asserts each event type (0.56, review). Not asserted end to end: the archived `doc.extraction.completed` (Files' own suites cover the emission) |

## 8. Acceptance (runtime evidence required)
- [x] Unit and golden suites green with the FR ids visible (figures in the status line; synthetic data, so they show the pipeline works as built, not accuracy on real filings).
- [x] Image: every compressed layer under 95 MB with spaCy and the model included (local build: 70.0 MB the largest; packages are split over four layers by `deploy/docker/split-site-packages.py`). The pipeline's check on the pushed image is the authoritative one.
- [x] Dev (pipeline 180): the journey above (confidence 0.96, `COMPLETED`, no review case); a file with low confidence still opens its review case (11c1). On dev the service held 180 Mi with the models loaded.
