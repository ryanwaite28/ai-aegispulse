# Spec — FR-RPL-01 / FR-RPL-02 / FR-RPL-03 / FR-RPL-04 — Event replay

| | |
|---|---|
| Phase | 15 — Replay & Cold Tier (`PROJECT.md` §11); slices 15a (FR-RPL-01/04 job API), 15b (FR-RPL-02/03 runner) |
| Owner runtime(s) | `services/events` (+ gateway `/v1/events/replay*`) |
| Status | **15a** RUNTIME-VERIFIED on the compose stack (2026-12-11): 4 unit tests, 4 integration tests against MongoDB 8, the E2E file and the role matrix (387 of 387). **15b** NOT STARTED |
| Related | §6.5 consumer kit (replay headers, ADR-0018 replayer), §7 `replay_jobs`, `processed_messages` |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-RPL-01**: `POST /v1/events/replay` (`TENANT_ADMIN` for own tenant; `PLATFORM_ADMIN` any): filter by exactly one of `correlationId`, `eventType` + `from`/`to`, or `from`/`to` (window ≤ 31 days); `target` = `ORIGINAL_ROUTE` or `QUEUE:{allowlisted queue}`; `reason` (≥ 10 chars); `dryRun`; `maxEvents` ≤ 10,000. Creates `replay_jobs` (`PENDING`) and returns `202 {jobId, matchedCount (dryRun)}`.
> - **FR-RPL-02**: Replay worker publishes matched events in `occurredAt` order at ≤ 200 msg/s with publisher confirms, preserving `eventId`/`correlationId`, setting headers `x-aegis-replay-job`, `x-aegis-replay-generation` (job sequence), and `causationId` unchanged. Progress (`publishedCount`, `lastEventId`) is checkpointed every 100 messages; a restarted worker resumes from the checkpoint.
> - **FR-RPL-03**: Consumers deduplicate on `(consumer, eventId, replayGeneration)`; domain services still enforce business idempotency, so replays never create duplicate case transitions (verified by FR-CASE-07 tests).
> - **FR-RPL-04**: `GET /v1/events/replay/{jobId}` returns status (`PENDING|RUNNING|COMPLETED|CANCELLED|FAILED`) and progress; `POST .../cancel` stops at the next checkpoint. Replays are audited and archive records get `status = REPLAYED`.

## 2. Behavior
### 2.1 Job API (slice 15a)
- **Who:** `TENANT_ADMIN` for its own tenant; `PLATFORM_ADMIN` naming the tenant with `X-Aegis-Tenant` (the platform's usual rule). Other roles: `FORBIDDEN`. Another tenant's job: `NOT_FOUND`. Every job has a tenant: a platform-wide replay across tenants is not offered (the contract's nullable `tenantId` stays unused).
- **Filter (exactly one mode):** `correlationId` alone; `eventType` with `from` and `to`; or `from` and `to`. `from` before `to`, at most 31 days. Anything else → `422 REPLAY_FILTER_INVALID`. An event type matches exactly.
- **Target:** `ORIGINAL_ROUTE`, or `QUEUE:{queue}` with the queue on the replay allowlist, else `422 REPLAY_TARGET_NOT_ALLOWED`.
  - **The allowlist (a decision of this slice; PROJECT.md says "allowlisted queue" and names no list):** the topology's work queues that a delay route leads back into (the kit's `replayRoute`, the same mechanism the dead-letter replay uses, so the events broker user needs no new grant), apart from `events.archive.q` (a replay to the archive is what `ORIGINAL_ROUTE` does) and `events.deadletter.q`.
- **Reason:** at least 10 characters. **maxEvents:** 1 to 10,000.
- **Count:** the matching archived events of both tiers (standard and restricted) in the tenant, counted up to `maxEvents`.
- **Dry run:** answers `202 {jobId, matchedCount}`, and the job is stored as `COMPLETED` with its count, so it can be read back; no runner picks it up.
- **Job:** stored `PENDING` with `matchedCount`, `publishedCount` 0, `requestedBy` (`user:{id}`), the generation, and timestamps. Answer `202 {jobId}`.
- **Generation (a decision of this slice):** seconds since the Unix epoch when the job was created. It grows with every job and fits `processed_messages.replay_generation` (INT). Two jobs created in the same second share it; the only effect is that one of two identical replays of an event to a consumer in that second is dropped as a duplicate.
- **Cancel:** a `PENDING` job becomes `CANCELLED` at once; a `RUNNING` job gets `cancelRequested`, and the runner stops at its next checkpoint (15b). A job that has ended → `409 CONFLICT`.
- **Logs:** `replay.job.created` (mode, target, count, actor), `replay.job.cancel_requested`. The `ops.replay.started` and `ops.replay.completed` audit events are emitted by the runner (15b).

### 2.2 Runner and idempotent consumption (slice 15b) — not started

## 3. Data & migrations
None: `replay_jobs` and its indexes exist since the Phase 6 baseline. A job document adds `cancelRequested`.

## 4. Contracts
- Internal: `events.createReplayJob`, `getReplayJob`, `cancelReplayJob` (unchanged). Public: `POST /v1/events/replay`, `GET /v1/events/replay/{jobId}`, `POST /v1/events/replay/{jobId}/cancel`.
- Errors: `REPLAY_FILTER_INVALID`, `REPLAY_TARGET_NOT_ALLOWED`, `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/events/src/domain/replay.ts` |
| Repository | `src/db/replay-job.repository.ts`; the count in `src/db/event-query.repository.ts` (`countForReplay`, `replayMatch`) |
| Service | `src/service/replay.service.ts` |
| Adapter | `src/adapters/http/replay.routes.ts` |
| Gateway | `gateway/nest-http/src/modules/events/replay.controller.ts` |

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `replay.test.ts` (4) | the three modes and nine refused filters; targets and the allowlist; generations; which jobs can be cancelled |
| Integration (MongoDB 8) | `replay-jobs.integration.test.ts` (4) | a dry run counts both tiers in the tenant only, capped by `maxEvents`; a real job waits `PENDING`; refused filters and targets record nothing; roles and tenants; cancel of a pending, a running and an ended job |
| E2E | `tests/e2e/replay.e2e.test.ts` (2), role matrix (3 routes × 6 roles) | the journey through the gateway; the 422s; another tenant's admin gets 404 |

## 8. Acceptance
- [x] 15a: unit, integration and E2E on the workstation and the compose stack (2026-12-11).
- [ ] 15b: the runner (5,000 events into a new queue processed once; ORIGINAL_ROUTE without duplicate case transitions; resume after a kill).
- [ ] Dev (after the last phase).
