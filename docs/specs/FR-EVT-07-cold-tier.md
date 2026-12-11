# Spec — FR-EVT-07 (part 2) — Cold-tier export

| | |
|---|---|
| Phase | 15 — Replay & Cold Tier (`PROJECT.md` §11); slice 15c |
| Owner runtime(s) | `services/events` (`events.purgeRetention`), `workers/scheduler-trigger` (`events-cold-tier`) |
| Status | RUNTIME-VERIFIED on the compose stack (2026-12-11): 2 unit tests, 3 integration tests against MongoDB 8 and SeaweedFS, polars reading an exported file, the job through the scheduler trigger |
| Related | FR-EVT-03, §7 `aegispulse-{env}-archive`, §5.1 CronJobs |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-EVT-07**: Retention: TTL indexes on `expireAt`; Phase 15 cold-tier export writes Parquet to `archive/{tenantId}/{yyyy}/{mm}/` before expiry and sets status `ARCHIVED`.

Checklist: monthly Parquet export of documents nearing expiry to `archive/` bucket, status `ARCHIVED`; export → Parquet readable by polars with expected row counts.

## 2. Behavior
- **Trigger:** `events.purgeRetention` (PROJECT.md §11 assigns this action to the export), called monthly by scheduler-trigger job `events-cold-tier` (CronJob `aegispulse-cron-cold-tier`, the 1st at 03:41 UTC; §5.1 amended) with its SERVICE token. Any other caller: `FORBIDDEN`.
- **Which events (a decision of this slice):** both tiers, `expireAt` within the next 45 days, not `ARCHIVED` yet. 45 days covers the month until the next run plus two weeks for a run that is late or missed.
- **Files:** one per tenant and month of `occurredAt` (UTC) per batch, at `archive/{tenantId}/{yyyy}/{mm}/events-{part}.parquet` in the archive bucket (§7). `part` is `{run time}-{tier}-{n}`, unique per run, so a later run never overwrites a file. At most 10,000 events per batch and 50 batches per tier per call; the rest goes with the next call.
- **Content:** one row per event: identity, routing, tier, status, the four times (UTC milliseconds), the classification fields, the payload's SHA-256, and the **redacted** payload, redactions, status and classification histories and entity ids as JSON strings. Parquet with zstd compression, written with Apache Arrow and parquet-wasm. Every column has an explicit type: a column of nulls typed by inference is written in a form polars cannot read (measured).
- **Then:** only after the upload succeeded, the events are set `ARCHIVED` (with a status history entry). The TTL index still removes them from MongoDB at expiry; the cold tier keeps them.
- **Failures:** a failed upload marks nothing and counts its events in `failedCount` (the scheduler exits non-zero); the next run exports them. A crash after an upload and before the marking exports those events again, in another file: at least once, never lost.
- **Logs:** `events.cold_tier.exported` (tenant, month, tier, rows, bytes, SHA-256, key), `events.cold_tier.failed`, `events.cold_tier.run`.

## 3. Data & migrations
None. `ARCHIVED` was already a status of the archive schema.

## 4. Contracts
`events.purgeRetention` (unchanged). Object store: the events identity's write grant on `aegispulse-{env}-archive/*` (§5.7.3, unchanged).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/events/src/domain/cold-tier.ts` |
| Repository | `src/db/archive.repository.ts` (`nearingExpiry`, `markArchived`) |
| Service | `src/service/cold-tier.service.ts` |
| Outbound adapter | `src/storage/cold-tier-store.ts` (Parquet and PutObject) |
| Adapter | `src/adapters/http/cold-tier.routes.ts` |
| Scheduler | `workers/scheduler-trigger/src/jobs.ts`, `deploy/k8s/base/cronjobs/resources.yaml` |

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `cold-tier.test.ts` (2) | key and grouping per §7; a file reads back with all rows and 31 columns, typed (no Null columns), payload redacted |
| Integration (MongoDB 8, SeaweedFS) | `cold-tier.integration.test.ts` (3) | 195 events of two tenants, two months and both tiers exported to the expected keys and marked ARCHIVED; events with a year to go untouched; a second run exports nothing; a failed upload marks nothing and the next run exports it; scheduler only |
| Manual (workstation) | polars 1.31.0 reading a 1,234-row exported file | `(1234, 31)`, strings, `Datetime(ms, UTC)`, `Int32`, nulls kept |
| Compose | `make trigger JOB=events-cold-tier` | the route, the SERVICE token and the archive bucket identity; 0 events near expiry locally |

## 8. Acceptance
- [x] Unit, integration, polars and the trigger run (2026-12-11).
- [ ] Dev (after the last phase): a run on dev with events near expiry.
