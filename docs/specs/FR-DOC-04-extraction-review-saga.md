# Spec — FR-DOC-04 (review routing) — ExtractionReviewSaga (slice 11c1)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/orchestrator` (consumer adapter, saga, client) |
| Status | UNIT-VERIFIED (2026-12-08): 12 saga tests. **Dev-verified 2026-12-08 (pipeline 180, `bb73e89`; [evidence](../evidence/phase-11abc.md)).** The journey found its one case, and the saga opened 25 cases in the 45 minutes after the deploy, the waiting messages of slice 11a among them |
| Related NFRs | NFR-02 (idempotency under redelivery and replay), NFR-10 (dependency calls) |
| Related ADRs | ADR-0002 (sagas live in the orchestrator), ADR-0010 (SERVICE tokens) |

Slice 11c is delivered in two parts: **11c1** (this spec) consumes the review requests that slices 11a and 11b already emit, and **11c2** adds the extraction itself (FR-DOC-03, the rest of FR-DOC-04, FR-DOC-06).

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-DOC-04**: […] `< 0.70` or schema violation → `status=REVIEW_REQUIRED` and Cases opens an `EXTRACTION_REVIEW` case via the orchestrator saga.
> - **FR-CASE-01**: Cases open from: […] low-confidence extraction (`EXTRACTION_REVIEW`) […]

§4.4.3: `outbox(doc.extraction.review_required) → orchestrator.review.q → cases.openCase(EXTRACTION_REVIEW)`. §5.5: prefetch 10, retries 1 s / 5 s / 30 s, `.dlq`.

## 2. Behavior
1. The consumer adapter on `orchestrator.review.q` hands the validated envelope to `ExtractionReviewSaga.run`. Nothing else happens in the adapter.
2. The saga reads the tenant's status (registry settings, cached at most 60 s, FR-TEN-08).
3. For an `ACTIVE` tenant it calls `cases.openCase` with `caseType=EXTRACTION_REVIEW`, `triggerEventId` (the event), `triggerFileId` (the file) and `openIdempotencyKey = extraction-review:{fileId}:{extractorVersion}`.

Alternate and forbidden paths:
- **Redelivery and replay (NFR-02):** the key does not contain the event id, so a redelivered message and a replayed event (new event id) reach the same case. A later extractor version of the same file is a new review.
- **Tenant not active (FR-TEN-02):** no case. The message is acknowledged and a warning is logged with the tenant status.
- **Severity:** the case opens `LOW`.
  Product decision: `LOW` — because a review request says the extraction could not be vouched for, which is a data-quality task and not a risk signal, and policy evaluation raises the severity from the evidence (elevate-only); alternative `MEDIUM` rejected because it would rank every unread document above real low-risk cases.
- **Not a review request** (another event type, no tenant, a `fileId` that is not a UUID, a malformed extractor version): poison, dead-lettered without calling a dependency.
- **Dependency failures:** passed on as the kit's classes (transient → retry tiers then DLQ; 4xx → DLQ).
- **Document content:** the payload's excerpt, entities and red flags are not copied into the case request or the logs. The case points at the file.

## 3. Data & migrations
None.

## 4. Contracts
None changed: `doc.extraction.review_required` v1, `cases.openCase` and the topology already exist; the orchestrator's SERVICE token already lists `cases.openCase` (§5.7) and its broker user already reads `orchestrator.review.q`.

## 5. Layer placement
| Piece | File |
|---|---|
| Saga (use case) | `services/orchestrator/src/service/orchestrators/extraction-review.saga.ts` |
| Client | `services/orchestrator/src/clients/saga-clients.ts` (`tenantStatus`, `openCase`) |
| Consumer adapter | `services/orchestrator/src/adapters/amqp/review.consumer.ts` |
| Composition | `services/orchestrator/src/main.ts` |

## 6. Security & observability
- SERVICE token with `cases.openCase` and `registry.getTenantSettings` (already granted).
- Logs: `tenantId`, `eventId`, `fileId`, `extractorVersion`, `caseId`, `caseNumber`. No document content.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-DOC-04 opens one EXTRACTION_REVIEW case that points at the file, idempotent by file and extractor version` | the request sent to cases |
| Unit | `FR-DOC-04 a redelivery and a replayed event (new eventId) ask for the same case key` | idempotency |
| Unit | `FR-DOC-06 nothing from the document reaches the case request or the logs` | no content leaves the event |
| Unit | `FR-TEN-02 a SUSPENDED / DEACTIVATED tenant gets no case: acknowledged with a warning` | suppression |
| Unit | `FR-DOC-04 … is poison: no dependency is called` (6 cases) | malformed requests |
| Unit | `FR-DOC-04 a dependency failure is passed on for the queue's retry tiers` | failure classes |
| E2E / runtime | `FR-DOC-01 / FR-DOC-04 / FR-DOC-05 a text file is extracted: … and one review case` | compose and dev: upload → `PROCESSED` → one `EXTRACTION_REVIEW` case with the file id |

## 8. Acceptance (runtime evidence required)
- [x] Unit suite green with the FR ids visible.
- [ ] Dev: the journey finds exactly one `EXTRACTION_REVIEW` case for the uploaded file; the backlog on `orchestrator.review.q` from slices 11a and 11b drains without a dead letter.
