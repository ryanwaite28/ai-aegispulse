# Spec — FR-INTEL-01 — Fact ingestion

| | |
|---|---|
| Phase | 16 — Data Intelligence & Evaluation (`PROJECT.md` §11); slice 16a |
| Owner runtime(s) | `services/data-intel` (consumer of `intel.facts.q`); `services/events` (producer of `classification.finalized`) |
| Status | RUNTIME-VERIFIED on the compose stack (2026-12-11): 26 unit tests, 5 integration tests against PostgreSQL 18 with the real migrations as `svc_analytics`; on compose the queued backlog landed (216 risk, 1,197 classification, 41 extraction, 205 case, 287 file-status facts) and fresh events journeys recorded classification facts with both latencies and the subject source. The dead-letter queue depth was not read (rabbitmqctl timed out under host load) |
| Related | §7.5 fact tables, §6.3 `intel.facts.q`, FR-INTEL-02..05 (readers of these facts), NFR-02 (idempotency), NFR-06 (RLS) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-INTEL-01**: Fact ingestion consumer (`intel.facts.q`) records `risk.evaluation.recorded`, `classification.finalized`, `classification.overridden`, `doc.extraction.*`, `file.status.changed`, `case.*` into fact tables, idempotent by `eventId`, including ingestion latency (`ingestedAt − occurredAt`, `archivedAt − ingestedAt`).

Checklist: migrations for the facts; consumer `intel.facts.q` → `record_fact` (dispatch by eventType), idempotent by eventId; tests for each fact type mapping and redelivery dedup.

## 2. Behavior
- **One event, one row**, keyed by the event's `eventId` (`ON CONFLICT (event_id) DO NOTHING`), written in the event's tenant inside `tenant_transaction` (RLS `tenant_isolation`, FORCE). A redelivery or replay of the same event records nothing new and is acknowledged as a duplicate. Concurrent redeliveries store one row.
- **Mapping** (`aegis_intel/domain/facts.py`, pure):

| Event | Table | Notes |
|---|---|---|
| `risk.evaluation.recorded` | `fact_risk_scores` | score, band, model version. `latency_ms` is empty: the payload does not carry the transaction's `occurredAt`, and the envelope's times are both the recording time (open item, §6) |
| `classification.finalized` | `fact_classifications` | lineage (`publisher_stated` → `algorithm` → `final`), classification source, rule and classifier versions, confidence, the classified event's source, `ingest_latency_ms` = subject `ingestedAt − occurredAt`, `archive_latency_ms` = subject `archivedAt − ingestedAt` |
| `classification.overridden` | `fact_classifications` | a copy of the subject's latest non-overridden fact with the analyst's final severity, `classification_source = ANALYST`, `overridden = true` |
| `doc.extraction.completed` / `.review_required` | `fact_extractions` | status `COMPLETED` / `REVIEW_REQUIRED`, confidence, entity and red-flag counts |
| `file.status.changed` | `fact_file_status` | from → to |
| `case.opened`, `.transitioned`, `.escalated`, `.resolved`, `.evidence.attached`, `.disposition.recorded` | `fact_case_events` | case type, status, severity, disposition, model/rule/policy versions, entity ids (dispositions feed FR-INTEL-04 precision) |

- **Override before its classification:** an override whose subject has no classification fact yet raises a transient error; the message is retried until the finalized fact exists (both are published by events, so the gap is short).
- **Ignored:** `ops.dead_letter.recorded` is bound to the queue for later use and records no fact; it is acknowledged and counted (`outcome=ignored`).
- **Invalid payload:** a payload that does not match its contract is a poison message (dead-lettered, never retried).
- **Metric:** `aegispulse_intel_facts_total{table, outcome}`.

## 3. Data & migrations
`services/data-intel/db/migrations/V4__facts.sql`: the five §7.5 tables as specified, RLS enabled and forced with `tenant_isolation` on each, and one extra index `ix_fc_subject (tenant_id, subject_event_id, occurred_at DESC)` for the override lookup. §11 named "V2–V4" for facts, rollups, drift and eval runs; V2 and V3 were already used (RLS bypass, definer-function revoke), so facts are V4 and the others follow from V5 (§11 amended). Readiness requires analytics ≥ V4.

## 4. Contracts
`classification.finalized` v1 gains optional fields (additive, `additionalProperties` already true): `subjectOccurredAt`, `subjectIngestedAt`, `subjectArchivedAt`, `subjectSource`, `algorithm_confidence`, `rule_version`, `classifier_version`. The finalized envelope carries a fixed producer classification and `source: service:events`, so the classified event's own values must travel in the payload. Older events without them still record a fact (`source` falls back to the envelope source, `rule_version` to `unknown`, latencies empty).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/data-intel/src/aegis_intel/domain/facts.py` |
| Store (driver adapter, owns the tenant transaction) | `src/aegis_intel/db/facts.py` (`PostgresFactStore`, implements the service's `FactStore` port) |
| Service | `src/aegis_intel/service/record_fact.py` (`RecordFactService.record`) |
| Consumer adapter | `src/aegis_intel/adapters/amqp/facts.py` |
| Wiring | `src/aegis_intel/main.py` |
| Producer change | `services/events/src/service/events.ts` (`classificationFinalized`) |

## 6. Open items
- Risk scoring latency (`fact_risk_scores.latency_ms`, "recorded − txn occurred"): needs the transaction's `occurredAt` in `risk.evaluation.recorded`. Not needed by any Phase 16 rollup; left empty rather than recorded as a misleading zero.
- `fact_extractions.processing_ms`: the extraction events carry no processing time; empty.

## 7. Defects found during the slice
- Compose: `case.escalated` carries `policyVersion` as a contract wrapper type, which psycopg cannot store; the events were retried, not lost. Every mapped value is now unwrapped, guarded by a unit test over every event type.

## 8. Test plan
- Unit (`services/data-intel/tests/unit/test_facts.py`): each event type's row; lineage, versions and latencies; older payloads; overrides; dead letters; invalid payloads.
- Integration (`tests/integration/test_facts_integration.py`, real PostgreSQL, migrate image, `svc_analytics`): every type lands once per tenant and redelivery records nothing; six concurrent redeliveries store one row; override before and after its classification; ignored and invalid events; RLS hides other tenants' facts and refuses a row for another tenant.
