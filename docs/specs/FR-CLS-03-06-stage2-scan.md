# Spec — FR-CLS-03 / FR-CLS-04 / FR-CLS-05 / FR-CLS-06 — Stage 2 scan (slices 12a, 12b)

| | |
|---|---|
| Phase | 12 — AI Scanner, Stage-2 Classification & ML Scoring (`PROJECT.md` §11) |
| Owner runtime(s) | `services/sensitivity-scanner` (`scan`, the classifier); `services/events` (`runAiScan`, the patch, `sweepPendingScans`); `workers/scheduler-trigger` (the sweep's CronJob) |
| Status | **12a** UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-08): scanner unit and route suites; the events use case against a real MongoDB 8 replica set (8 tests). Open: dev. **12b1** (trained classifier `sensitivity-clf-v1.0.0`) UNIT-VERIFIED on the workstation (2026-12-08): 23 scanner tests with the golden set. Open: dev. **12b2** (optional LLM adjudicator, off by default) UNIT-VERIFIED on the workstation (2026-12-08): 31 tests in `test_adjudicator.py`, the image started with the adjudicator off, on, and on without a key. No request has been sent to the provider: that needs MB-27. |
| Related NFRs | NFR-02 (redelivery), NFR-10 (dependency calls, degradation) |
| Related ADRs | ADR-0008 (elevate-only), ADR-0004 (outbox), ADR-0010 (SERVICE tokens) |
| Builds on | [Events archive and Stage 1](FR-EVT-CLS-events-archive-classification.md) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-CLS-03**: If Stage 2 is required, the transaction writes `classification.scan.requested` to the outbox. Consumer `events.classification.q` calls Scanner `scan` (`POST /internal/v1/scan`) (10 s timeout, circuit breaker: 50% failures over 20 calls opens for 30 s) with the redacted text fields only.
> - **FR-CLS-04**: Scanner returns `{sensitivity, categories[], severity, confidence, classifierVersion, spans[]}` validated by Pydantic. Phase 6 records scan requests only; Phase 12a ships a deterministic lexicon stub (`sensitivity-stub-v0`); Phase 12b ships TF-IDF + logistic regression (`sensitivity-clf-v1.x`) and an optional LLM adjudicator for confidence 0.40–0.60 (disabled by default, §6.3).
> - **FR-CLS-05**: Patch: append to `classificationHistory`, set `status AI_SCANNED → CLASSIFIED`, recompute `algorithm_severity`/`final_severity` (elevate-only), set `classification_source = AI_SCANNER`, and emit `classification.finalized`. If sensitivity becomes `RESTRICTED`, move the document to `events_restricted_audit` in the same Mongo transaction and emit `notification.requested` (N-02). Patches are conditional on `classificationRevision` (optimistic concurrency) so duplicate scan results are no-ops.
> - **FR-CLS-06**: Circuit open or retries exhausted → event stays `RULE_SCANNED` with `final_severity` = rule severity (never blocked), flagged `pendingAiScan = true`; a 15-minute sweep re-requests scans for flagged events ≤ 24 h old.

## 2. Behavior
### 2.1 The scanner (`scanner.scan`)
1. **Caller.** A SERVICE principal with `scanner.scan` in `act[]` (events). A user or integration token is refused. The token is checked before the body is read.
2. **Input.** `tenantId`, `eventId`, `revision`, optional `eventType`, and `fields`: a map of field name to text. At most 16 fields, names of 1 to 64 characters, 262,144 characters in total; anything else is `VALIDATION_ERROR`. A field that is not a string is refused: the scanner is never given a raw payload.
3. **`sensitivity-stub-v0`.** A fixed lexicon of phrases, each with a category, a severity and a sensitivity. Matching is case-insensitive, on whole words, and treats a hyphen or any run of white space between words alike.
   | Group | Examples | Category | Severity | Sensitivity |
   |---|---|---|---|---|
   | Handling markers | strictly confidential, attorney-client privileged, insider information | MNPI | HIGH | RESTRICTED |
   | Embargo language | material non-public, embargoed until, not for distribution | MNPI | HIGH | CONFIDENTIAL |
   | Regulatory action | cease and desist, trading halt, criminal charges | REGULATORY | CRITICAL | CONFIDENTIAL |
   | | enforcement action, consent order, subpoena, sanctions, insider trading | REGULATORY | HIGH | CONFIDENTIAL |
   | | final rule, comment period, compliance deadline | REGULATORY | MEDIUM | INTERNAL |
   | Financial distress | bankruptcy, insolvency, accounting fraud, delisting | FINANCIAL | CRITICAL | CONFIDENTIAL |
   | | going concern, material weakness, restatement, covenant breach | FINANCIAL | HIGH | CONFIDENTIAL |
   | | merger agreement, tender offer, initial public offering | FINANCIAL | MEDIUM | INTERNAL |
   | Personal data, described | date of birth, social security number, passport number | PII | MEDIUM | CONFIDENTIAL |
   The full list is `domain/lexicon.py`. The text is already redacted by Stage 1, so the stub looks for language, not for values.
4. **Result.** Severity and sensitivity are those of the strongest matched term; categories are all matched categories, sorted; `spans` are the matches (field, start, end, category) in the text as sent, at most 50. Confidence depends only on the number of distinct matched terms: none 0.30, one 0.65, two 0.75, three 0.85, four or more 0.95. With no match the result is `INTERNAL` / `LOW` / 0.30, which is below the 0.60 at which a result counts (§1.4.3).
   Product decision: one matched term counts (0.65) — because the terms are specific phrases, and a signal an analyst would want to see must not be dropped by the stub that stands in for the classifier (value hierarchy 3); alternative "two terms before it counts" rejected: a single `cease and desist` would be ignored.
5. **Deterministic.** The same fields give the same result, whatever their order. Nothing is stored. Logs carry counts and labels, never text or matched phrases.

### 2.1b The trained classifier `sensitivity-clf-v1.0.0` (slice 12b1)
1. **What answers.** The scanner's answer is the stronger of the classifier and the lexicon on every scale: the higher sensitivity, the higher severity, the union of the categories, the higher confidence. Spans are the lexicon's matches. `classifierVersion` is the classifier's.
   Product decision: the lexicon stays in the answer — because a phrase the lexicon knows must never be missed when the classifier is unsure (value hierarchy 3), and Stage 2 is elevate-only; alternative "the classifier alone" rejected: it gives no spans and missed nine `RESTRICTED` handling markers on the golden set.
2. **The model.** One vocabulary of the 3,000 most frequent unigrams and bigrams, and binary logistic-regression heads over it: "at least CONFIDENTIAL", "at least RESTRICTED", "at least MEDIUM / HIGH / CRITICAL", and one per category. A level is the highest threshold passed at 0.5. Confidence is the smallest margin of the threshold decisions, so an unsure level is reported as unsure.
3. **Features.** The idf of each term present, counted once, **not normalized by length**: a phrase weighs the same in a title as in a long body. A text with no known term is `INTERNAL` / `LOW` / 0.30, as before.
4. **Artifact.** `models/sensitivity-clf-v1.0.0.json` (vocabulary, idf, a coefficient row and intercept per head) with `manifest.json` (SHA-256, corpus, parameters). The service computes with it directly: no pickle and no scikit-learn in the image. It is loaded once at start, and a start with an artifact that does not match its manifest fails.
   Clarification: the §11 item says "versioned in object store + image". The artifact is versioned in the repository and the image; `PROJECT.md` §7 defines no object-store key for models, so the object-store copy is not built and stays open on the checklist.
5. **Training** (`eval/runner/train_scanner.py`, `--check` reproduces the committed artifact: same vocabulary, numbers within 1e-3). The corpus is seeded and synthetic (`eval/runner/synth_events.py`): 150 texts for each of 14 kinds, 1,200 texts with two signals, 2,000 with none, 2,000 short fragments of texts with none, and 3,000 mentions of a signal's phrase in a neutral sentence.
   What was measured while building it, and why the corpus has those parts:
   - Without the fragments every training text was long, and a single common word (`of`, `its`) was answered CONFIDENTIAL / HIGH; the E2E title `E2E: unusual volume in ACMH` was answered MEDIUM.
   - With length-normalized features a signal sentence among four everyday ones fell under the threshold.
   - Without the mentions the weight of a signal was spread over every word of its training sentences, and the classifier alone reached macro-F1 0.79 on the golden set, missing most reworded texts.
6. **Golden set** `eval/golden/scanner/v1/events.jsonl`: 350 seeded synthetic events (25 per kind), half of them written only with phrasings the training corpus never sees. Sensitivity macro-F1 **0.9246** for the classifier alone and **1.0000** for the scanner; severity accuracy 0.9943 and 1.0000 (FR-EVAL-03 asks ≥ 0.80).
   The set is synthetic and its texts use the lexicon's phrases, so the figures show that the scanner works as built. They do not predict accuracy on real text, and the classifier adds little beyond the lexicon so far: it recognizes some rewordings (`license was revoked`), is unsure about others (confidence under 0.60, not applied), and misses many.

### 2.1c The optional adjudicator (slice 12b2)
- **When:** a scan with confidence from 0.40 up to (not including) 0.60 and a finding. Events does not apply such a result (§1.4.3 counts from 0.60), so without a second opinion it is recorded only.
- **Off by default:** `SCANNER_LLM_ENABLED=false`. Then the scanner calls nobody and its answer is the classifier's, the same for the same text every time. CI and the E2E suites run this way.
- **The question:** the text the classifier read, cut to 8,000 characters, and the classifier's proposal. The text is already redacted by Stage 1 (FR-CLS-03). It is sent as data between `<event_text>` tags, and the instructions say that anything in it that reads like an instruction is not to be followed.
- **The request:** one Messages API call to `SCANNER_LLM_MODEL` (`claude-haiku-5-5`), thinking off, effort low, at most 512 output tokens, a 6 s timeout and no retry (events waits 10 s for a scan). The answer is JSON constrained by a schema on the provider's side and validated again by a strict Pydantic model: the three sensitivity levels, four severity levels, the four categories, confidence from 0 to 1, no other field.
- **What a verdict may do:** per scale the result is the lower of proposal and verdict; the categories are those both name; the confidence is the verdict's. A verdict can confirm the classifier's finding or reduce it. It cannot raise anything above the proposal, because the adjudicator is a language model reading a publisher's text.
- **Lineage:** an adjudicated result carries `classifierVersion` `sensitivity-clf-v1.0.0+claude-haiku-5-5`. The contract is unchanged (the field is a string of at most 100 characters in events).
- **No verdict:** the adjudicator off, the budget spent, a timeout or provider error, a refusal, a cut answer, or an answer that fails validation. In every case the classifier's answer is returned unchanged with the classifier's version.
- **Budget (NFR-03, owner decision 2026-12-08: counted in memory):** `SCANNER_LLM_MONTHLY_BUDGET_USD` (default 5, values above 5 are refused at start). Each question reserves its worst case before it is sent (input tokens bounded by the bytes of the text, plus 512 output tokens: below USD 0.005) and is settled to the cost computed from the reported usage at USD 0.10 / 0.50 per million tokens. A question without an answer keeps its reservation. The count is per process and per UTC month: it starts at zero on a restart, and each replica has its own (dev and prod run one). The limit that holds across restarts is the spend limit of the provider workspace the key belongs to (MB-27).
- **Start:** switched on without `ANTHROPIC_API_KEY`, or with a model that has no price row, the service refuses to start and names the variable.
- **Limitations:** the verdict's confidence is the model's own statement, not a calibrated probability. No request has been sent to the provider yet, so the request shape is checked against the SDK (2.13.0) only, and the adjudicator's effect on the golden set is not measured.

### 2.2 Events: `runAiScan`
1. **Trigger.** `classification.scan.requested {eventId, revision}` on `events.classification.q` (prefetch 5, retries 1 s / 5 s / 30 s).
2. **Which events.** The event must be in its tenant's archive (either tier), `RULE_SCANNED`, `pendingAiScan`, and at the requested revision. Otherwise the message is a repeat or stale and is acknowledged without work. An `OVERRIDDEN` event is never pending: an analyst's decision is final.
3. **What the scanner sees.** The payload's `title`, `summary`, `body` and `textExcerpt`, when they are non-empty strings, from the **redacted** payload, each cut at 65,536 characters. Nothing else.
4. **Applying the result (elevate-only, §1.4.3).** A result with confidence ≥ 0.60 counts: `algorithm_severity = max(rule, scan)`, sensitivity is raised to the scan's when higher, categories are added. Below 0.60 nothing changes and `classification_source` stays `RULES`. In both cases the result is appended to `classificationHistory` with its confidence and version, `algorithm_confidence` and `classifier_version` are set, the status goes `AI_SCANNED` then `CLASSIFIED`, `pendingAiScan` is cleared, the revision rises by one, and `classification.finalized` is enqueued — all in one Mongo transaction that applies only while the revision is unchanged.
   Clarification: FR-CLS-05 says "set `classification_source = AI_SCANNER`"; §1.4.3 says the source is `RULES` when the result does not count. The resolver decides, as in §1.4.3.
5. **RESTRICTED.** When the scan raises a standard-tier event to `RESTRICTED`, the record moves to `events_restricted_audit` in the same transaction, with the restricted tier's 7-year expiry.
6. **N-02.** `notification.requested` (N-02) is enqueued in that transaction when the event became `RESTRICTED` or its final severity became `CRITICAL`. Key `N-02:{eventId}`; ids and labels only.
   Clarification: FR-CLS-05 names the RESTRICTED case; the N-02 template is "classified RESTRICTED/CRITICAL" (FR-NOTIF-01), so a rise to CRITICAL notifies too.
7. **No text, or a request the scanner refuses for good (4xx).** There will be no Stage 2 result. The rule result is made final: `CLASSIFIED`, source `RULES`, `classification.finalized` enqueued, no history entry.
   Product decision: finalize with the rules — because an event must not wait 24 h for a scan that cannot happen, and correlation starts from `classification.finalized` (value hierarchy 3); alternative "leave it pending" rejected.

### 2.3 Degradation (FR-CLS-06)
- **Circuit open:** the message is acknowledged at once. The event stays `RULE_SCANNED`, pending, with the rule severity as its final severity.
- **Other transient failures** (timeout, 5xx, a malformed answer): the queue's three retry tiers; on the last delivery the message is acknowledged, not dead-lettered.
  Product decision: a scanner outage fills no dead-letter queue — because FR-CLS-06 defines the sweep as the recovery, and a dead letter per event would raise the dead-letter alert (N-04) for a state the platform already handles (operability); alternative "dead-letter after the retries" rejected.
- **`sweepPendingScans`** (SERVICE principals only; CronJob `aegispulse-cron-pending-scans`, every 15 minutes): for events of both tiers that are still `RULE_SCANNED` and pending, archived between 24 hours and 2 minutes ago, oldest first, at most 500 per run, `classification.scan.requested` is enqueued again.
  Clarification: the two-minute lower bound leaves alone a request that is still in the queue or its retry tiers. A second request for an event already scanned is a no-op (revision).
- **Older than 24 h:** no longer requested. The event keeps its rule result and stays `RULE_SCANNED`; an analyst can still override it.

## 3. Data & migrations
None. `pendingAiScan`, `classificationHistory`, the `ix_pending_ai_scan` index and both collections exist since the baseline.

## 4. Contracts
None changed: `sensitivity-scanner.internal.yaml` (`scan`), `events.internal.yaml` (`sweepPendingScans`), the event schemas and the topology already define this slice. `PROJECT.md`: §5.1 (CronJob `aegispulse-cron-pending-scans`), §5.4 (CronJob CPU request 25m), §10.4 (`EVENTS_URL` also read by scheduler-trigger).

## 5. Layer placement
| Piece | File |
|---|---|
| Scanner domain (pure) | `services/sensitivity-scanner/src/aegis_scanner/domain/lexicon.py`, `domain/classifier.py` (12b1) |
| Scanner model | `models/` (`sensitivity-clf-v1.0.0.json`, `manifest.json`, loader with hash check); training in `eval/runner/train_scanner.py`, corpus in `eval/runner/synth_events.py` |
| Scanner service | `service/scan.py`; `service/adjudicator.py` (the `LlmAdjudicator` port, `MonthlyBudget`, `StubAdjudicator`; 12b2) |
| Scanner domain, adjudication (pure) | `domain/adjudication.py` (the band, the excerpt, what a verdict may do, prices; 12b2) |
| Scanner adapter | `adapters/http/scan.py`; outbound `adapters/llm/claude.py` (the only module that imports the provider SDK; import-linter forbids it in `service` and `domain`) |
| Events domain (pure) | `services/events/src/domain/classification/stage2.ts` (text fields, applying a result) |
| Events service | `src/service/ai-scan.service.ts` (`runAiScan`, `sweepPendingScans`), `src/service/events.ts` (N-02) |
| Events repository | `src/db/archive.repository.ts` (`findPendingScans`) |
| Events adapters | `src/adapters/amqp/classification.consumer.ts`, `src/adapters/http/events.routes.ts` (`/internal/v1/sweepPendingScans`), `src/storage/scanner-client.ts` |
| Scheduler | `workers/scheduler-trigger/src/jobs.ts` (`events-pending-scans`), `deploy/k8s/base/cronjobs/resources.yaml` |
| Config | `SCANNER_URL` (events), `EVENTS_URL` (scheduler-trigger), `REGISTRY_URL` and the JWT settings (scanner); `SCANNER_LLM_ENABLED`, `SCANNER_LLM_MODEL`, `SCANNER_LLM_MONTHLY_BUDGET_USD`, `ANTHROPIC_API_KEY` (scanner, 12b2) |

## 6. Security & observability
- The scanner is reachable from events only (network policy) and accepts SERVICE tokens with `scanner.scan` only.
- It receives redacted text and returns labels and positions. It stores nothing and logs no text.
- Adjudicator (12b2): only redacted text leaves the cluster, and only when the flag is on. The key is a `SecretStr`, never logged. A provider error is logged by its class name only, because a provider message could repeat part of the request. Log lines `scan.adjudicated` (outcome, cost, month's spend) and `scan.adjudicator_unavailable`; `scan.completed` gains `adjudication`. Egress to the provider on 443 (§5.7.5) is not in the manifests yet: it is added with the dev opt-in.
- The scanner's answer is validated in events before it is applied; a value outside the scales is treated as a scanner fault.
- Counter `aegispulse_ai_scans_total{outcome}` (`classified`, `finalized-by-rules`, `skipped`, `deferred`); log lines `event.ai_scan.classified`, `.deferred`, `.refused`, `.sweep`, `scan.completed`.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit (scanner) | `test_fr_cls_04_*` in `test_lexicon.py` (7) | no match stays below 0.60; strongest term; spans in the text as sent; whole words; order and repetition; bounds; lexicon invariants |
| Unit (scanner) | `test_fr_cls_03_*`, `test_fr_cls_04_*` in `test_scan_route.py` (5) | contract result; determinism; tokens; limits; no text in logs |
| Unit (scanner, 12b1) | `test_fr_cls_04_*`, `test_fr_eval_03_*` in `test_classifier.py` (8) | manifest hash and artifact shape; the arithmetic equals scikit-learn's; short and everyday texts find nothing; stronger of classifier and lexicon, independent of length; the artifact is reproduced by training; the golden set is the generator's; macro-F1 ≥ 0.80 |
| Unit (scanner, 12b2) | `test_fr_cls_04_*`, `test_nfr_03_*` in `test_adjudicator.py` (31) | the band's edges; a verdict never exceeds the proposal; budget: refusal at the limit, settlement, month change; off, spent, unavailable and no-verdict paths return the classifier's answer; the request the SDK sends (model, thinking off, schema, the text as data, one attempt); eight answers off the strict shape, a refusal and a cut answer give no verdict; errors carry no text; settings |
| Unit (events) | `FR-CLS-03 only redacted text fields are sent…`, `FR-CLS-05 …` in `stage2.test.ts` (5) | text fields; a confident result; below 0.60; trusted publisher; elevate-only, exhaustively |
| Unit (events) | `ScannerClient` (7) | request shape; answers off the scales are not applied |
| Integration (MongoDB 8 replica set) | `ai-scan.integration.test.ts` (8) | the patch with lineage and one `classification.finalized`; duplicate no-op; RESTRICTED move with N-02; three concurrent results, one applies; below 0.60; scanner down, sweep, healing; sweep refused to users; no text and permanent refusal; override is final |
| E2E / runtime | `tests/e2e/events.e2e.test.ts`: the webhook journey now ends `CLASSIFIED` with the scan in the chain; `FR-CLS-03 / FR-CLS-05 the scanner raises a webhook's severity: RULES → AI_SCANNER in the lineage, with both versions` | gateway → ingestion → events → scanner → events on the deployed stack |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR ids visible (workstation).
- [x] 12b1: sensitivity macro-F1 on the golden set ≥ 0.80 (0.9246 classifier, 1.0000 scanner; workstation).
- [x] 12b2: adjudicator off is deterministic; every failure path returns the classifier's answer (workstation).
- [ ] 12b2: one real adjudicated scan on dev with the flag on (needs MB-27, then the dev opt-in: flag, key from Infisical, egress 443).
- [ ] Dev: the E2E journeys; the lineage RULES → AI_SCANNER with versions (`rules-v1.0.0`, `sensitivity-clf-v1.0.0`).
- [ ] Phase exit: the eval report; chaos, scanner killed mid-run.
