# Spec — FR-INTEL-02 / FR-INTEL-06 — Daily rollups and Parquet export

| | |
|---|---|
| Phase | 16 — Data Intelligence & Evaluation (`PROJECT.md` §11); slices 16b1 (rollups) and 16b2 (export) |
| Owner runtime(s) | `services/data-intel` (`dataIntel.runRollups`), `workers/scheduler-trigger` (jobs `intel-rollups-today`, `intel-rollups-nightly`); producers `services/cases` (`risk.evaluation.recorded.entityIds`) and `services/events` (`classification.finalized.mentionedEntityIds`) |
| Status | RUNTIME-VERIFIED on the compose stack (2026-12-11): 5 unit tests, 1 integration test with exact seeded values (PostgreSQL, real migrations, `svc_analytics`), scheduler unit tests, CasesIT; on compose `make trigger JOB=intel-rollups-today` processed 19 tenants with 0 failures, wrote entity, source and exposure rows, and published 19 `intel.rollup.completed` events (outbox SENT) |
| Related | FR-INTEL-01 (facts), FR-INTEL-03 (drift reads these rollups), FR-INTEL-05 (read APIs), §7.5, §5.1 |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-INTEL-02**: Rollups: micro-batch every 15 min (today's partitions) and nightly 02:00 UTC (full previous day): `rollup_entity_risk_daily`, `rollup_source_reliability_daily` (delivery count, rejection rate, disagreement rate, mean latency), `rollup_exposure_daily` (by category/sector). Emits `intel.rollup.completed`.

Checklist: `run_rollups(scope)` SQL-first (CTEs) with idempotent upserts; scheduler jobs */15 and 02:00 UTC; tests with deterministic seeded facts → expected rollup values.

## 2. Behavior
- **Trigger:** `dataIntel.runRollups {scope}` from scheduler-trigger with its SERVICE token (allowlist already in the registry seed). `today` = the current UTC day, every 15 minutes (CronJob `aegispulse-cron-rollups-15m`, job `intel-rollups-today`); `yesterday` = the whole previous UTC day at 02:00 UTC (`aegispulse-cron-rollups-nightly`, job `intel-rollups-nightly`). Any other caller: `FORBIDDEN`.
- **Which tenants:** those with risk, classification or case facts in the day, from the definer function `analytics.fact_tenants` (ids only, ADR-0016). Each tenant then runs in its own transaction under RLS. A tenant that fails is logged and counted (`failedCount`, the CronJob exits non-zero); the others continue.
- **One run per tenant and day** (`db/rollups.py`, three SQL statements with CTEs): upsert every key with this run's `computed_at`, then delete the day's keys with an older `computed_at`. The result equals a full rebuild and a rerun changes nothing.
- **Which classification counts (a decision of this slice):** a classified event belongs to the day its first finalized fact occurred, and counts with its latest fact, so an analyst override replaces the automated severity.
- **`rollup_entity_risk_daily`** per registry entity: from risk facts (`entity_ids` = the transaction's watchlist-hit entities, as cases links them to its case): count, mean, max score, HIGH/CRITICAL bands; `case.opened` facts naming the entity; high-severity signals = classified `external.*`/`doc.*` events at HIGH or above that mention the entity (resolved ids, ADR-0028).
- **`rollup_source_reliability_daily`** per classified event source: events, disagreements (publisher-stated present and ≠ algorithm), disagreement rate over events with a publisher-stated severity (0 when none), overrides that day, p50/p95 latency = `archivedAt − occurredAt` of the classified event. FR-INTEL-02's "rejection rate" has no column in §7.5 and no fact that records rejected deliveries, so it is not computed (noted in §11).
- **`rollup_exposure_daily`** per category: events, HIGH or above, CRITICAL.
- **Event:** one `intel.rollup.completed` per tenant and run, in the same transaction through the analytics outbox (§6.6): `metric=rollups`, `scope=tenant`, `value` = rows written, `window` = the day, plus the row count of each rollup. This is the first Python outbox relay (py-platform `OutboxRelay`; shutdown order consumers → outbox → pools).
- **Logs:** `intel.rollup.completed`, `intel.rollup.failed` (tenant, day, counts or error).

## 3. Data & migrations
`V5__rollups.sql`: `fact_classifications` gains `categories TEXT[]` and `entity_ids UUID[]` (expand, defaults `{}`; the override copy carries them); the three §7.5 rollup tables, RLS enabled and forced; `analytics.fact_tenants(from, to)` owned by `analytics_platform`, EXECUTE revoked from PUBLIC *as the owner* (V3's rule) and granted to `svc_analytics`. Readiness requires analytics ≥ V5. §7.5 amended.

## 4. Contracts
- `risk.evaluation.recorded` gains optional `entityIds` (cases: the distinct entity ids of the watchlist hits).
- `classification.finalized` gains optional `mentionedEntityIds` (events: the archive's resolved ids).
- `dataIntel.runRollups` (`RunRollupsInput {scope}` → `JobRunSummary`) unchanged.
- §10.4: `DATA_INTEL_URL` (scheduler-trigger). data-intel now also reads `REGISTRY_URL`, `JWT_ISSUER`, `JWT_AUDIENCE` to verify tokens (already in §10.4 for every verifying runtime).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/data-intel/src/aegis_intel/domain/rollups.py` (windows, UUIDv7, the event) |
| Store | `src/aegis_intel/db/rollups.py` (`PostgresRollupStore`) |
| Service | `src/aegis_intel/service/run_rollups.py` (`RunRollupsService`, `RollupStore` port) |
| HTTP adapter | `src/aegis_intel/adapters/http/rollups.py` |
| Wiring | `src/aegis_intel/main.py` (verifier, route, outbox relay) |
| Scheduler | `workers/scheduler-trigger/src/{jobs,trigger,config}.ts`, `deploy/k8s/base/cronjobs/resources.yaml` |

## Export (FR-INTEL-06)
> - **FR-INTEL-06**: Daily Parquet export of fact tables to `analytics/{table}/dt={date}/` (tenant column retained; bucket policy restricts read to data-intel).

- **Trigger:** `dataIntel.exportParquet {date?}` from scheduler-trigger (job `intel-export-daily`, CronJob `aegispulse-cron-intel-export` at 02:30 UTC, after the nightly rollups). The job sends no date; the service exports the previous UTC day. A date may be given to export (or re-export) a chosen day. Any other caller: `FORBIDDEN`.
- **Files:** one per fact table and day, `analytics/{table}/dt={yyyy-mm-dd}/part-0.parquet` in `aegispulse-{env}-analytics` (§7). Rows of every tenant with facts that day (`fact_tenants`, V6: all five tables), each tenant read under RLS, ordered by `occurred_at, event_id`; the `tenant_id` column is kept. A rerun replaces the file with the same content plus late facts.
- **Format:** pyarrow, zstd, every column typed explicitly (ids and arrays of ids as strings, timestamps in UTC milliseconds); an empty day is still a typed, readable file.
- **Access:** only the data-intel object-store identity has any grant on the analytics bucket (unchanged, §5.7.3).
- **Failures:** a table that fails is logged and counted (`failedCount`, the CronJob exits non-zero); the other tables are still written. `processedCount` = rows exported.
- **Logs:** `intel.export.written` (table, day, rows, bytes, SHA-256, key), `intel.export.failed`.
- **Files:** `domain/export.py` (columns, day, key), `db/export.py` (`PostgresFactReader`), `storage/parquet_export.py` (`S3ParquetSink`), `service/export_parquet.py`, `adapters/http/export.py`; `V6__fact_tenants_all_facts.sql` (the function is replaced as its owner: the migration role holds `analytics_platform` without INHERIT).
- **Tests:** unit (`test_export.py`: default day, keys, typed round trip, an empty file per table, per-table isolation); integration (`test_export_integration.py`: two tenants, an extraction-only tenant found through V6, the next day excluded).
- **Streamed export (Phase 18 slice 18a, Phase 16 security review m-4):** each tenant's rows become one row group; the encoded bytes are uploaded as a multipart upload in 16 MiB parts as they fill (`ParquetParts`, `S3ParquetFile` in `storage/parquet_export.py`). Memory holds one tenant's rows of one table and at most one part. The object appears only when the upload completes; a table that fails aborts its upload, so a rerun's earlier file stays intact. Clarification: no `sha256`/`rows` object metadata any more (not known when a multipart upload starts); the `intel.export.written` log records both. Tests: `test_export.py` (parts concatenate to one file with a row group per tenant, an empty streamed day, publish only on complete, a failed part aborts). Compose (2026-12-17): `make trigger JOB=intel-export-daily` wrote five files, 0 failures; a check inside the data-intel container streamed 144,000 rows in 5 MiB parts to the object store (2 parts) and read back 12 row groups with the logged SHA-256 and size.
- **Verified on the compose stack (2026-12-12):** `make trigger JOB=intel-export-daily` exported 2026-12-11: five files, 569 rows, 0 failures; the classification file read back from the object store with the logged SHA-256, 344 rows from 19 tenants, typed list columns.
- **Image (NFR-15):** pyarrow is 160 MB unpacked, more than one of the four layer directories holds; `deploy/docker/split-site-packages.py` now spreads a package that fits nowhere file by file (tests in `ci/lib/test_split_site_packages.py`). data-intel's largest layer is 61 MB compressed (limit 95 MB).

## 8. Test plan
- Unit (`tests/unit/test_rollups.py`): today/yesterday windows; UUIDv7; the completion envelope validates; one failing tenant does not stop the others.
- Integration (`tests/integration/test_rollups_integration.py`, PostgreSQL with the real migrations as `svc_analytics`): seeded risk, case and classification facts and an override → exact entity, source and exposure values (means, maxima, bands, signals, disagreement rate 0.5, p50/p95 400 ms, categories); another tenant's facts never appear; a rerun gives the same values; one outbox event per run.
- Scheduler (`jobs.test.ts`): both jobs map to `dataIntel.runRollups` with their scope and are on the registry allowlist.
- Cases (`CasesIT`): `risk.evaluation.recorded` names the watchlist-hit entity.
