# ADR-0018 — Broker-authenticated producers: least-privilege publish grants and a consumer-side producer check

- **Status:** Accepted
- **Date:** 2026-11-26
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §5.7.3, §6.4, §6.5, §8.4, §9.3 step 5 (MB-09)
- **Related FR/NFR:** FR-AUD-01, FR-AUD-02, FR-TXN-03, FR-MSG-01, FR-MSG-03, NFR-02, NFR-06

## Context
The Phase 8 security review (H-1) showed that any runtime's broker credentials could forge audit entries, or open cases, in any tenant:
- The compose broker granted every `svc_*` user write on all six exchanges. §5.7.3 says "owning exchanges" only.
- Even with §5.7.3 applied, `aegispulse.retry` is a **direct** exchange whose routing key is the target queue name, and every service needs retry write. So any service could inject straight into any work queue, `cases.audit-ingest.q` included. RabbitMQ topic permissions, which restrict routing keys per user, apply only to topic exchanges.
- Consumers trusted the envelope's `producer`, `tenantId` and `actorId` fields. Nothing tied an event family (for example `registry.*`) to the service that actually published it.

Audit integrity (§1.4.2, FR-AUD-01) and tenant isolation rank highest in the product's value hierarchy. A single leaked runtime credential must not be able to rewrite another service's history.

## Decision
We will authenticate producers at the broker and verify them at every envelope consumer.

1. **The contract names who may publish what.** `packages/contracts/topology/aegispulse.topology.json` gets a `principals` list: each broker principal (`svc_{runtime}`), its queue-name prefix, and the exchange plus exact routing keys it may publish. A contract check keeps that list equal to AsyncAPI's `x-aegis-producer`. Principals that may carry other services' messages (`replays: true`) are declared there too, and today that is only `svc_events` for dead-letter replay (FR-MSG-03).
2. **The broker enforces the grants.** Each user gets vhost `write` only on the exchanges it publishes to, plus `aegispulse.retry` and `aegispulse.dlx` when it consumes. RabbitMQ **topic permissions** narrow its write routing keys:
   - on event exchanges, the exact keys from the contract;
   - on `aegispulse.retry` and `aegispulse.dlx`, only its own queue names (`^{prefix}\.`), and `.*` on retry for a replaying principal.
3. **`aegispulse.retry` becomes a topic exchange**, so those topic permissions apply. Routing is unchanged: the bindings are exact queue names. The topology applier recreates a contract exchange whose type differs. Deleting an exchange removes only its bindings, the same run recreates them, and queues keep their messages.
4. **Publishers stamp the AMQP `user_id` property** with their connection user. RabbitMQ rejects a `user_id` that does not match the authenticated user, so it is unforgeable without the `impersonator` tag, which no runtime has.
5. **Consumers verify the effective producer** before the handler runs, and, for deliveries straight from an event exchange, that the routing key equals the `eventType` (§6.7). Retry and replay copies arrive through the default exchange. The kits share one rule:
   - If `user_id` is the consumer itself (a retry it republished) or a replaying principal, the effective producer is the `x-aegis-producer` header. The consumer sets that header from the verified producer whenever it republishes to retry or DLQ.
   - Otherwise the effective producer is `user_id`.
   - Principal names are compared by base name (`svc_cases-dev` → `svc_cases`), so service code stays environment-agnostic (MB-09 suffixes dev users).
   - The effective producer must be allowed for the envelope's `eventType` by the contract. Otherwise the message is `POISON` with `x-aegis-error-code PRODUCER_NOT_ALLOWED` and goes to the DLQ.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): broker grants + topic permissions + `user_id` check in the kits | Enforced by the broker, unforgeable; one data-driven rule in three kits; replay and retry keep working | Touches all three kits, the topology and the test harness (tests publish as an impersonating admin) |
| B: broker grants and topic permissions only | Smaller, with no kit changes | A service that owns an exchange can still emit another family's keys wherever grants are coarse; nothing at the consumer notices; replay stays a blind channel |
| C: HMAC-signed envelopes per producer | Independent of the broker | Key distribution and rotation for every runtime; payload canonicalization in three languages; duplicates what the broker already authenticates |

## Consequences
- Positive:
  - A leaked credential reaches only that principal's own families and its own queues.
  - Cross-service forgery of audit entries, cases or archive records is refused and visible in the DLQ (`PRODUCER_NOT_ALLOWED`).
- Negative / accepted risks:
  - Compromise of `svc_events` (the replayer) can still inject into any queue through retry, with any `x-aegis-producer`. It is the single trusted carrier. A broker-level publish skips the service, so no `ops.audit.dead_letter_resolved` is emitted. **Mitigated 2026-11-29 (re-review M-1):** a replayer-carried delivery that names another producer must carry `x-aegis-replay-of: <deadLetterId>`, which the registry stamps from the record it resolves. Cases chains it into the audit entry, so every replayed audit fact traces to its `ops.audit.dead_letter_resolved` record. This adds traceability, not prevention: a stolen `svc_events` credential can still fabricate an id, but the forged entry then names a dead letter that the registry never resolved.
  - A service can forge messages into its own queues through its retry or DLQ path. Its credentials already reach its own store, so this adds nothing.
  - A producer can still choose the `tenantId` of its own legitimate families (ingestion publishes for every tenant). Tenant ownership of the payload stays the producer's responsibility.
  - Messages without `user_id` (in flight across the upgrade), and dead letters recorded before this change, are refused again on replay. Their `x-aegis-producer` is empty or absent, so the replayer itself counts as the producer. This fails closed. Before an upgrade, drain the work queues; anything already in a DLQ is re-published by its producer, never through a bypass.
  - Integration tests publish as an admin with the `impersonator` tag (Testcontainers only). The local compose admin gets the tag so the replay demo can preserve `user_id`. No runtime or cluster user ever has it.
- Follow-up work (with phase):
  - Phase 9 MB-09: apply the same users, vhost permissions and topic permissions on the cluster broker. The runbook names the topic permissions.
  - Phase 14: extend the check to gateway SSE queues if they move to the envelope kit.

## Verification
- A contract test: `principals` equals AsyncAPI `x-aegis-producer`, every key exists, and prefixes match the topology queues.
- Kit integration tests (TS, Java, Python):
  - a message from the right producer is processed;
  - a wrong producer, or a missing `user_id`, is dead-lettered with `PRODUCER_NOT_ALLOWED`;
  - a retry keeps the producer;
  - the broker refuses a forged `user_id`.
- `CasesIT`: a `registry.*` event published as another service is refused and leaves no audit entry.
- Compose: `rabbitmqctl list_topic_permissions` shows the per-user keys, and E2E plus `make demo-mvp` pass on the rebuilt stack.
