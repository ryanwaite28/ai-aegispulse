# ADR-0027 — Ingestion handles webhook attachments from its own queue

- **Status:** Accepted
- **Date:** 2026-12-08
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §4.4.1, §5.5, §5.7.3 (generated grants), §6.2, §10.4, §11 (Phase 11)
- **Related FR/NFR:** FR-WHK-06, FR-FILE-11, NFR-01, NFR-02, NFR-10

## Context
FR-WHK-06 says Ingestion asks Files to register each attachment whose host is on the source's allowlist. Files then fetches it under the SSRF guard, with up to 30 s per file (FR-FILE-11). NFR-01 gives a webhook request a p95 of 150 ms, so the fetch cannot run inside the delivery. `PROJECT.md` defined no queue, event or job that would run it afterwards, and `svc_ingestion` owned no queue prefix: Ingestion only published.

The event a delivery emits (`external.*`) carries a pointer to the stored raw body, not the attachments (ADR-0009: payloads stay small, and an attachment URL can hold a token).

## Decision
We will handle attachments after the delivery, in Ingestion, from a queue Ingestion owns.

- Queue `ingestion.attachments.q` (quorum), bound to `aegispulse.ingress` with `external.#`, prefetch 2, retry tiers 5 s / 30 s / 30 s, DLQ `ingestion.attachments.q.dlq`. Declared in the contract topology like every queue.
- `svc_ingestion` gets the queue prefix `ingestion`: read on its own queues, write to `aegispulse.retry` and `aegispulse.dlx` for its own queue names only (ADR-0018, generated grants).
- A consumer adapter hands the event's `rawStorageKey` to one use case, `ProcessDeliveryAttachments`. The use case finds the accepted delivery by that key, reads the stored body, checks it against the hash on the delivery row, and takes the attachments from it. For each one it either notes `attachment_rejected` (host not on the allowlist, never requested) or calls `files.registerRemoteFile` and notes `registered` with the file id, or `failed` with Files' fixed reason.
- The request to Files carries the idempotency key `attachment:{deliveryUuid}:{index}`, so a redelivered message registers no second file. An attachment that already has a note is not asked for again.
- A Files outage is transient: the notes settled so far are stored and the message goes to the retry tiers, then to the DLQ.
- No new event type and no change to the envelope.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): Ingestion consumes its own `external.*` events | The allowlist decision, the notes and the delivery row have one owner; no new ServiceAction between services; no new trust edge; retry and DLQ come from the kit | Ingestion becomes a consumer (a queue prefix and broker grants: MB-09 is run again per environment); every `external.*` event passes the queue, also those without attachments |
| B: the orchestrator consumes and calls a new `ingestion.processDeliveryAttachments` | No broker grant change | A saga for work that involves one service; a new action, `act[]` entry and network-policy rule; the orchestrator would carry a step it has no decision in |
| C: fetch inside the webhook request | Nothing to add | Breaks NFR-01; the sender waits on third-party hosts; a slow host becomes a way to hold gateway connections |
| D: a dedicated event (`webhook.attachments.requested`) | Only deliveries with attachments are queued | A new event type, schema and catalog entry for what a pointer already expresses; attachment URLs must then either travel on the broker or be re-read anyway |

## Consequences
- Positive: an attachment is never lost between the delivery and the fetch (outbox → queue → retry → DLQ, replayable); the webhook path is unchanged; the SSRF guard stays in Files alone.
- Negative / accepted risks: each `external.*` event costs one read of a delivery row by an indexed key, and for webhook deliveries one read of the stored body (at most 1 MiB). A delivery's attachments appear in `attachment_notes` shortly after the 202, not with it.
- The allowlist applied is the source's list when the attachment is handled, not when the delivery arrived: removing a host takes effect for deliveries still queued.
- Follow-up work: Phase 12 connector events arrive on the same binding and carry no `rawStorageKey`; the consumer acknowledges them without work. 🛑 MB-09 (users and topic pass) must be run again for dev before this is deployed, and for prod at the release.

## Verification
- Integration (`services/ingestion/tests/integration/ingest.integration.test.ts`): a signed delivery with two attachments, through the real broker with the generated grants, the real database and object store: one request to Files, one `attachment_rejected`, a simulated Files outage that returns through the 5 s retry queue, no second request on redelivery, nothing visible to another tenant.
- Unit: the use case, the Files client mapping, the allowlist rule.
- Dev: the smoke journey and `tests/security/ssrf.spec.ts`.
