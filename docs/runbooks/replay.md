# Runbook — Event replay (FR-RPL-01..04)

Replay republishes archived events, with their original identity, either to the queues they first reached (`ORIGINAL_ROUTE`) or to one work queue (`QUEUE:{queue}`), for example to backfill a new consumer or to re-run a saga after a fix. Consumers deduplicate on `(consumer, eventId, replayGeneration)` and services keep their own idempotency, so a replay never creates duplicate case transitions or audit entries.

## Before you replay
- Decide the scope with one filter: a `correlationId`; an `eventType` with `from` and `to`; or `from` and `to` (at most 31 days). Run it as a **dry run** first; the answer says how many events match.
- Queue targets are limited to the work queues that have a delay route back into them (not `events.archive.q`, not `events.deadletter.q`). Anything else is `422 REPLAY_TARGET_NOT_ALLOWED`.
- Replayed events carry their **archived** payload, which is the payload after Stage 1 redaction (masked card numbers, removed secrets). A consumer that needs an unredacted value cannot get it from a replay.
- `maxEvents` is at most 10,000 per job; larger backfills are several jobs over consecutive windows.

## Run it
```bash
# dry run (TENANT_ADMIN of the tenant; a PLATFORM_ADMIN adds X-Aegis-Tenant)
curl -X POST "$API/v1/events/replay" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"filter":{"eventType":"external.market.alert","from":"2026-12-01T00:00:00Z","to":"2026-12-08T00:00:00Z"},
       "target":"QUEUE:orchestrator.correlation.q","reason":"Backfill after the saga fix","dryRun":true,"maxEvents":10000}'
# the same without "dryRun" starts a job (202 {jobId}); then follow it
curl "$API/v1/events/replay/$JOB" -H "authorization: Bearer $TOKEN"
```
- Statuses: `PENDING` → `RUNNING` → `COMPLETED` | `CANCELLED` | `FAILED`. `publishedCount` grows in steps of 100 (the checkpoint).
- The runner publishes at most 200 messages per second, in `occurredAt` order, with publisher confirms.

## Stop it
`POST $API/v1/events/replay/$JOB/cancel`. A `PENDING` job ends at once; a `RUNNING` job stops at its next checkpoint (at most 100 more messages).

## If a runner dies
Nothing to do. The job's lease (60 s) lapses and the next runner (any events replica) resumes after the last checkpoint. Up to 100 messages are published again with the same generation; consumers drop them as duplicates.

## Afterwards
- Each replayed archive record has `status = REPLAYED`, `replay.count` raised and `replay.lastJobId` set (`GET /v1/events/{eventId}`).
- `ops.replay.started` and `ops.replay.completed` are in the audit log (`GET /v1/audit`).
- Check the dead-letter registry (`GET /v1/ops/dead-letters`) for copies a consumer refused; there should be none.
