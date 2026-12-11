# Spec — FR-COR-01 / FR-COR-02 / FR-COR-03 — Cross-domain correlation

| | |
|---|---|
| Phase | 14 — Cross-Domain Correlation & Notifications (`PROJECT.md` §11); slices 14b (FR-COR-01), 14c (FR-COR-02/03) |
| Owner runtime(s) | `services/orchestrator` (sagas); `services/events` (entity ids at archive, ADR-0028); `services/cases` (`attachEvidence`, `reevaluateOpenCases`) |
| Status | **14b** UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-11): saga unit tests, the archive's resolution against MongoDB and RabbitMQ; compose journey in §8. **14c** RUNTIME-VERIFIED on the compose stack (2026-12-11): saga unit tests, the cases action in `CasesIT`, the E2E journey (§8) |
| Related ADRs | ADR-0028 (events resolves mentioned entities at archive) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-COR-01**: `CaseCorrelationSaga` on `correlation.requested` (case escalated ≥ HIGH): calls `searchEventsForEntities(entityIds, ['external.*','doc.extraction.completed'], since = now − 30 d)`, filters `final_severity ≥ MEDIUM`, and calls `attachEvidence` with up to 20 most recent items.
> - **FR-COR-02**: `ClassifiedSignalSaga` on `classification.finalized` for `external.*` and `doc.extraction.completed` with `final_severity ≥ HIGH`: resolves `mentionedEntities` (FR-ENT-03), checks watchlists (FR-ENT-05), then (a) calls `reevaluateOpenCases(entityIds, triggerEventId)` for open/escalated/cleared cases on those entities, and (b) on a watchlist hit with no open case for that entity, opens a `DOCUMENT_RISK` case (`open_idempotency_key = doc-risk:{eventId}:{entityId}`).
> - **FR-COR-03**: Correlation fan-out is bounded: ≤ 50 entities per event, ≤ 100 cases re-evaluated per trigger (excess logged and counted in `aegispulse_correlation_truncated_total`).

## 2. Behavior
### 2.1 Entity ids on archived events (ADR-0028)
- PROJECT.md defined `events_archive.mentionedEntityIds` and searches on it, but no writer; the archive stored an empty list. The gap blocked FR-COR-01.
- The archive consumer now resolves the payload's `mentionedEntities` (trimmed, without repeats, at most 50, at most 500 characters each) and `tickers` (upper case, `^[A-Z.]{1,10}$`) through `registry.resolveEntities`, after Stage 1 redaction, and stores the matched ids.
- Best effort: if the registry cannot answer, the event is archived with an empty list, a warning is logged and `aegispulse_entity_resolution_failed_total` counts it. An event without mentions makes no call.
- §5.7.4 lets `events` call `registry.resolveEntities`; the contract's allowed callers and the registry's account seed say the same.

### 2.2 CaseCorrelationSaga (slice 14b)
- **Trigger:** `correlation.requested` (cases emits it when a case is escalated to HIGH or CRITICAL, with its primary entity ids and a 30-day lookback) on `orchestrator.correlation-request.q`.
- **Tenant:** a tenant that is not `ACTIVE` gets no correlation (logged).
- **Search:** `events.searchEventsForEntities` with the case's entities (at most 50; the excess is logged and counted in `aegispulse_correlation_truncated_total{saga="case-correlation"}`), types `external.*` and `doc.extraction.completed`, since now minus the lookback (at most 30 days, at least 1), at most 100 events.
- **Select:** `final_severity` MEDIUM or above, newest first (ties by id, so the same events give the same selection), at most 20.
- **Attach:** `cases.attachEvidence` with one `EVENT` item per event (`evidenceRef` the event id, its severity, and a summary of type, time and source; no payload). The action is idempotent by case, type and reference, so a redelivery attaches nothing new.
- **Failures:** a dependency down or slow → retry tiers, then the DLQ; a dependency refusing → DLQ; a message that is not a valid request → poison.

### 2.3 ClassifiedSignalSaga and `reevaluateOpenCases` (slice 14c)
- **Trigger:** `classification.finalized` on `orchestrator.correlation.q`. Only `external.*` and `doc.extraction.completed` events at `HIGH` or `CRITICAL` are signals; anything else is acknowledged as ignored. Every revision of an event arrives here; the steps below are idempotent per event, so a later revision changes nothing.
- **Tenant:** not `ACTIVE` → no correlation (logged).
- **Entities:** the finalized payload's `mentionedEntities` (trimmed, without repeats, at most 50; the excess counted in `aegispulse_correlation_truncated_total{saga="classified-signal",what="entities"}`) resolved through `registry.resolveEntities`; unmatched names are dropped. None → done.
- **Watchlists:** `registry.checkWatchlists` with those entity ids.
- **Open cases (cases `reevaluateOpenCases`, new in this slice):** each case that is not `RESOLVED` and names one of the entities (at most 100, most recently changed first) gets the event as `EVENT` evidence with its severity, which the case policy counts; an `ESCALATED` or `CLEARED` case that gains it goes back through `ENRICHING` to a new policy evaluation. Cases still `OPEN`, `ENRICHING` or `POLICY_EVALUATED` get the evidence and are evaluated by their own flow. The evidence row (unique per case, type and reference) makes the action idempotent per trigger event. More than 100 matching cases → `truncated`, logged by cases and counted by the saga (`what="cases"`). The answer also lists which of the entities have a case that is not `RESOLVED`.
- **New cases:** for each watchlisted entity without such a case, `cases.openCase(DOCUMENT_RISK)` with the event's severity, the entity as primary entity and `open_idempotency_key = doc-risk:{eventId}:{entityId}`.
- **Contract changes (contracts first):** `ReevaluateOpenCasesInput` gains the required `triggerFinalSeverity` (`HIGH` or `CRITICAL`), because the policy reads evidence severity; `ReevaluationSummary` gains `entitiesWithOpenCases`, because "no open case for that entity" (FR-COR-02 b) is known only to cases.

## 3. Data & migrations
None. `events_archive.mentionedEntityIds` and its index exist since Phase 6.

## 4. Contracts
- `registry.internal.yaml`: `resolveEntities` allows `events` (ADR-0028).
- `cases.internal.yaml`: `AttachEvidenceInput` gains the required `tenantId` (and `maxItems: 50`). The cases service has required both since Phase 8; the contract had drifted, so a client built from it was refused with `VALIDATION_ERROR`. The E2E journey found it.
- Used as they are: `correlation.requested`, `events.searchEventsForEntities`, `cases.attachEvidence`.
- Config: the orchestrator reads `EVENTS_URL` (§10.4 amended), set in compose and the base manifests.

## 5. Layer placement
| Piece | File |
|---|---|
| Events, mentions (pure) | `services/events/src/domain/mentions.ts` |
| Events, archive step | `src/service/archive.service.ts` (`EntityResolverPort`) |
| Events, outbound adapter | `src/storage/entity-resolver.ts` |
| Orchestrator saga | `services/orchestrator/src/service/orchestrators/case-correlation.saga.ts` |
| Orchestrator clients | `src/clients/saga-clients.ts` (`searchEventsForEntities`, `attachEvidence`) |
| Consumer adapter | `src/adapters/amqp/correlation-request.consumer.ts` |

## 6. Security & observability
- The saga passes ids, types, severities and times only. The archive sends redacted mention names to the registry, never the payload.
- Log lines `correlation.case`, `correlation.case.suppressed`, `correlation.truncated`, `event.entity_resolution_failed`.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit (orchestrator) | `FR-COR-01 …`, `FR-COR-03 …`, `FR-TEN-02 …` in `case-correlation.saga.test.ts` (8) | the search request; MEDIUM and above, newest first, at most 20; redelivery attaches none; nothing found; more than 50 entities counted; lookback bounds; suspended tenant; poison messages; stable ties |
| Unit (events) | `mentions.test.ts` (1) | which names and tickers are resolved |
| Integration (MongoDB, RabbitMQ) | two `ADR-0028 …` tests in `archive.integration.test.ts` | ids stored with the request sent; a failing registry still archives; no mentions, no call |
| Unit (orchestrator, 14c) | `FR-COR-02 …`, `FR-COR-03 …` in `classified-signal.saga.test.ts` (7) | resolution, re-evaluation and DOCUMENT_RISK only where no open case exists; not watchlisted; which events are signals; no entities; both bounds counted; suspended tenant; poison messages |
| Integration (cases, PostgreSQL) | `CasesIT.frCor02ReevaluateOpenCasesAttachesTheTriggerAndReevaluatesOncePerEvent` | evidence with severity, one evaluation, idempotent per trigger, entities with open cases, tenant isolation, SERVICE only, severity bound |
| E2E | `tests/e2e/correlation.e2e.test.ts` | a watchlisted entity, a webhook mentioning it found by `?entity=`, an escalated transaction case on it that gains the event as evidence |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR ids visible (workstation).
- [x] The E2E journey on the compose stack (2026-12-11): passed when run by itself. Its first run found a contract defect (below); the run after the fix passed with the connector journeys, and the role matrix, events and saga files passed in a separate run (373 of 373).
- [x] 14c on the compose stack (2026-12-11): the acquisition journey opened one DOCUMENT_RISK case for the watchlisted entity, with the event as trigger, and a second signal attached to it without a new case; `orchestrator.correlation.q` drained its backlog (about 1,000 messages queued since Phase 12) with one consumer. The new cases test passed alone (a first run could not start its RabbitMQ container at a load of 29 to 38).
- [ ] Dev (after the last phase).
