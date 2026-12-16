# Spec — FR-SSE-01 / FR-SSE-02 — Real-time status streaming

| | |
|---|---|
| Phase | 17 — Gateway Completion & SSE (`PROJECT.md` §11); slice 17a (with ADR-0018 re-review L-3) |
| Owner runtime(s) | `gateway/nest-http` (transport only: `src/stream/`), TS kit `packages/ts-platform/amqp` |
| Status | INTEGRATION-VERIFIED locally (2026-12-14): unit (projections, filter, limit, heartbeat, idle, slow client, shutdown, route auth and frames), integration (feed client and L-3 grants on RabbitMQ 4), compose E2E (two tenants, 429). **DEV-VERIFIED** 2026-12-16, pipeline 223 (959971b): stream E2E 2/2 in `verify:dev:smoke` through Cloudflare; live Ingress `aegispulse-api-stream` has buffering off and 3600 s timeouts. Prod: MB-29 prod steps open |
| Related NFRs | NFR-07 (observability), NFR-11 (graceful shutdown), NFR-06 (least privilege) |
| Related ADRs | ADR-0013 (NestJS on Fastify), ADR-0018 (broker-authenticated producers; L-3 read scope) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-SSE-01**: `GET /v1/stream` (authenticated, `text/event-stream`) streams tenant-scoped projections of `case.*`, `file.status.changed`, `classification.finalized`, `doc.extraction.*`, `risk.evaluation.recorded`. The gateway binds an exclusive auto-delete queue per pod and filters by `tenantId` and role (restricted events never streamed). Projections contain ids, type, status, severity, and timestamps only — no payload bodies.
> - **FR-SSE-02**: Heartbeat comment every 15 s; `id:` is the eventId; `Last-Event-ID` is accepted but gap-filling is best-effort (clients re-fetch via REST on reconnect). Max 5 concurrent streams per user (`429 STREAM_LIMIT`), idle timeout 1 h.

§11 Phase 17: `gateway/nest-http/src/stream/` (`@Sse` controller returning an RxJS `Observable`): per-pod exclusive queue, tenant/role filter, projection mappers (no payloads), heartbeats, limits, idle timeout, graceful drain on shutdown; ingress annotations verified for SSE through Cloudflare (buffering off); tests: two tenants streaming concurrently see only their events; 6th stream → 429. §5.7.3 / ADR-0018 re-review L-3: gateway SSE topic read limits.

## 2. Behavior
### 2.1 The per-pod feed
- At startup the gateway connects to RabbitMQ as `svc_gateway` (`AMQP_URL`) with a client of its own for the feed, and declares the one dynamic queue of the topology, `gateway.sse.{podId}`: classic, exclusive, auto-delete, `x-max-length 1000`, `x-overflow drop-head`, bound exactly as `dynamicQueues[0].bindings` (`case.#` and `risk.evaluation.recorded` on `aegispulse.domain`; `file.status.changed`, `classification.finalized` and `doc.extraction.#` on `aegispulse.enrichment`). Exchanges are never declared (they belong to the topology Job). The queue and bindings are re-declared on every reconnect (an exclusive queue dies with its connection).
- **podId (Clarification):** the pod's hostname (`os.hostname()`, the pod name in Kubernetes, the container id in compose), lowercased, characters outside `[a-z0-9-]` replaced by `-`. No new env var.
- One consumer reads the queue with auto-ack semantics in effect (each message is acked on receipt, before fan-out): the feed is best-effort by design (drop-head, FR-SSE-02 "best-effort"), so a message is never redelivered or dead-lettered. Messages are parsed and validated as canonical envelopes (§6.4); an invalid one is dropped, counted and logged (`sse.dropped`, reason `invalid_envelope`), never fatal.
- The producer check of the kit (ADR-0018: the broker-stamped `user_id` must be allowed to produce the event type) applies as for every consumer; a refused message is dropped (`reason producer_not_allowed`).
- The feed is one hot RxJS `Subject` of projections per pod; each stream subscribes with its own filter.

### 2.2 A stream (`GET /v1/stream`)
1. The JWT guard authenticates (route roles `VIEWER`, `ANALYST`, `TENANT_ADMIN`, `PLATFORM_ADMIN`; `INTEGRATION` and others → 403).
2. Tenant: the caller's own tenant. `PLATFORM_ADMIN` must name one with `X-Aegis-Tenant` (UUID; not the platform tenant), as every tenant-scoped route (§6.2 rule, the kit's `tenantAccess`); a non-admin sending it → 403. Validation → 422 for a malformed header.
3. Limit: at most 5 open streams per user (`sub`) **per gateway pod**; the 6th → 429 `STREAM_LIMIT` (§8.4) before any frame is written. **Clarification:** the gateway holds no datastore (§12 rule 1, CLAUDE.md), so the count is per pod; with N gateway replicas a user could hold up to 5 × N. Dev and prod run one gateway replica today (§5.4).
4. Response: `200`, `content-type: text/event-stream`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no`, `connection: keep-alive`. Frames:
   - `id: <eventId>` / `event: <eventType>` / `data: <JSON projection>` per event;
   - `: heartbeat` comment every 15 s;
   - a first frame `: connected` with `retry: 3000` immediately, so proxies flush the headers and browsers reconnect after 3 s.
   - **Clarification (ids):** Nest numbers every frame that is not comment-only. The connected and shutdown frames therefore carry an explicit `id`: the client's `Last-Event-ID` (or the last eventId sent; empty when there is none), so only event frames ever set what the browser resends.
5. Filter per event: `tenantId` equals the stream's tenant (a null-tenant envelope is never streamed); RESTRICTED never streamed: the envelope's `classification.sensitivity` is `RESTRICTED`, or (for `classification.finalized`) the payload's `sensitivity` is `RESTRICTED`. All four roles see the same non-RESTRICTED projections (§1.4.6: VIEWER reads cases, non-RESTRICTED events, files metadata).
6. `Last-Event-ID`: accepted (≤ 128 printable ASCII; otherwise ignored), echoed as above, not replayed; the stream simply continues live (gap-filling is the client's REST re-fetch).
7. End: idle timeout 1 h, counted from the last event frame sent (heartbeats do not count) → the stream completes; client disconnect → unsubscribe and release the slot immediately; gateway shutdown (NFR-11) → every open stream gets a final `event: shutdown` frame (`data: {"retry":true}`) and completes, then HTTP closes, then the feed client closes.
8. Back-pressure (**Clarification**, replaces "100 pending projections": Nest's SSE writer does not expose a queue per stream): while more than 1 MiB written to the client's socket is still unsent, that stream's event frames are dropped (`aegispulse_sse_dropped_total{reason="slow_client"}`). One slow client never stalls the feed or other streams.

### 2.3 Projections (no payload bodies)
Common: `{ eventId, eventType, occurredAt, correlationId }` plus, per type:

| Event | Fields |
|---|---|
| `case.*` (opened, transitioned, escalated, resolved, disposition.recorded, evidence.attached) | `caseId`, `caseNumber`, `type`, `status` (= `to` when present), `from?`, `severity`, `version?` |
| `file.status.changed` | `fileId`, `status` (= `to`), `from` |
| `classification.finalized` | `subjectEventId` (payload `eventId`), `subjectEventType`, `severity` (= `final_severity`), `sensitivity`, `revision` |
| `doc.extraction.completed` / `.review_required` | `fileId`, `status` (`COMPLETED` / `REVIEW_REQUIRED`), `extractorVersion?` |
| `risk.evaluation.recorded` | `evaluationId`, `transactionId?`, `band` (the severity-like field), `caseId?` |

Never: scores, factors, entity names or ids lists, excerpts, red flags, categories, titles, rationales. An event type outside the table is dropped (`reason unknown_type`).

### 2.4 Forbidden and failure paths
| Case | Answer |
|---|---|
| No / invalid token | 401 (guard) |
| `INTEGRATION` or unknown role | 403 |
| Non-admin with `X-Aegis-Tenant` | 403 |
| PLATFORM_ADMIN without a tenant / platform tenant | 403 / 404 |
| Malformed `X-Aegis-Tenant` | 422 |
| 6th stream of a user on the pod | 429 `STREAM_LIMIT` |
| Feed not ready (broker down) | 503 `DEPENDENCY_UNAVAILABLE` for new streams; open streams stay open (heartbeats continue) and resume when the client reconnects the feed; `/readyz` of the gateway reports `rabbitmq` failing |

## 3. Data & migrations
None (no table). Broker: the dynamic queue `gateway.sse.{podId}` (already in `packages/contracts/topology`), declared by the gateway under the existing vhost grant `svc_gateway` configure/write/read `^(gateway\.sse\..*)$` (+ read on `aegispulse.domain`, `aegispulse.enrichment`).

**ADR-0018 L-3 (topic read limits):** RabbitMQ checks topic permissions' *read* pattern against the binding key when a queue is bound to a topic exchange. The generator (`packages/contracts/scripts/generate.ts`) emits, for every principal with dynamic queues, topic permissions whose read pattern is exactly its binding keys per exchange and whose write pattern is `^$`:
- `svc_gateway aegispulse.domain ^$ ^(case\.#|risk\.evaluation\.recorded)$`
- `svc_gateway aegispulse.enrichment ^$ ^(classification\.finalized|doc\.extraction\.#|file\.status\.changed)$`

So the gateway's credentials cannot bind its queue to anything else (e.g. `#`, `ops.*`, `txn.submitted`).

## 4. Contracts
- Route: `GET /v1/stream` (§8.3, `gateway.public.yaml` `getStream`, already present); errors `STREAM_LIMIT`, `UNAUTHORIZED`, `FORBIDDEN`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`, `RATE_LIMITED`; add `VALIDATION_ERROR` (malformed `X-Aegis-Tenant`). No ServiceAction.
- Events consumed (schemas in `packages/contracts/events/`): `case.{opened,transitioned,escalated,resolved,disposition.recorded,evidence.attached}.v1`, `file.status.changed.v1`, `classification.finalized.v1`, `doc.extraction.{completed,review_required}.v1`, `risk.evaluation.recorded.v1`.
- Config: `AMQP_URL` is also read by the gateway (§10.4 note); secrets catalog `gateway.AMQP_URL` reference (`amqp://svc_gateway<sfx>:${rabbitmq.RABBITMQ_PASSWORD_GATEWAY}@<broker>/<vhost>`); compose sets it for the gateway.

## 5. Layer placement
| Piece | File |
|---|---|
| Projection mapper + filter (pure) | `gateway/nest-http/src/stream/projection.ts` |
| Per-pod feed (kit client + consumer → hub) | `gateway/nest-http/src/stream/feed.ts` (no business rules) |
| Per-user limiter, stream assembly (heartbeat, idle, back-pressure, shutdown) | `gateway/nest-http/src/stream/streams.ts` (`StreamHub`) |
| `@Sse` controller | `gateway/nest-http/src/stream/stream.controller.ts` (+ `stream.module.ts`) |
| Kit: dynamic-queue client | `packages/ts-platform/src/amqp/feed.ts`: `dynamicQueue`, `queueId`, `createFeedClient` (declare-mode client for one dynamic queue from the topology, never exchanges), `consumeFeed` (ack on receipt, envelope + ADR-0018 producer check) |
| Topic read limits | `packages/contracts/scripts/generate.ts` → `generated/broker/topic-permissions.txt` |
| Manifests | `deploy/k8s/base/gateway/resources.yaml` (egress to RabbitMQ 5672, `AMQP_URL` from the Secret), `deploy/k8s/base/ingress/` (SSE path annotations), `deploy/compose/docker-compose.yml` |

The projection is a transport mapping of a public wire format (like `common/mappers`), not a domain rule; the RESTRICTED filter applies the §1.4 classification already stamped by the producers, it decides nothing.

## 6. Security & observability
- Authz as §2.2; tenant from the token (or the PLATFORM_ADMIN header), never from the message; null-tenant and RESTRICTED never streamed; projections exclude bodies (§2.3).
- Broker least privilege: L-3 above; the feed client never declares exchanges.
- Logs: `sse.opened` / `sse.closed` (userId, tenantId, actingAs when PLATFORM_ADMIN, reason `client|idle|shutdown`, durationMs, frames), `sse.limit` (userId), `sse.dropped` (reason, eventType; counted, not logged per message beyond debug). No payload content.
- Metrics: `aegispulse_sse_streams` (up-down counter), `aegispulse_sse_frames_total{event_type}`, `aegispulse_sse_dropped_total{reason}` (`unknown_type`, `slow_client`), and the kit's `aegispulse_feed_dropped_total{reason}` (`invalid_envelope`, `producer_not_allowed`).
- Spans: none per frame (a span per stream open would never end within budget); the feed consumer continues the message's trace context only for drop logs.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-SSE-01 projections carry ids, status, severity and timestamps only` | one per event type; no body fields |
| Unit | `FR-SSE-01 RESTRICTED and other tenants' events are never streamed` | envelope and payload sensitivity, tenant, null tenant |
| Unit | `FR-SSE-02 the sixth stream of a user is refused and a closed one frees its slot` | limiter |
| Unit | `FR-SSE-02 heartbeats every 15 s, idle completion after 1 h without events` | fake timers |
| Unit | `FR-SSE-02 a slow client misses frames while its unsent output is over the bound` | back-pressure |
| Unit (gateway route) | `FR-SSE-01 GET /v1/stream authorization: roles, tenant header, 422` | guard + tenant rule |
| Unit (kit) | `L-3 topic permissions limit the gateway's bindings to its contract keys` | generator output |
| Integration (Testcontainers RabbitMQ, kit) | `FR-SSE-01 the feed client declares its exclusive queue and receives bound events after a reconnect` | declare-mode client |
| Integration (RabbitMQ with generated grants) | `L-3 svc_gateway cannot bind its queue to an unlisted key` | broker refuses `#` |
| E2E (compose) | `FR-SSE-01 two tenants streaming concurrently see only their own events` | real stream from a transaction/case flow |
| E2E (compose) | `FR-SSE-02 the sixth concurrent stream answers 429 STREAM_LIMIT` | limit through HTTP |

## 8. Acceptance (runtime evidence required)
- [ ] Compose: `curl -N -H "authorization: Bearer …" http://127.0.0.1:18090/v1/stream` shows `: connected`, heartbeats, and projections from a submitted transaction; the E2E file green.
- [ ] RabbitMQ management: one `gateway.sse.<pod>` queue, exclusive, auto-delete, with the five bindings; gone after the gateway stops.
- [ ] Dev (dev stage): the same through `aegispulse-api.rmwhs-dev.space` (Cloudflare Tunnel, ingress `proxy-buffering: off`, `proxy-read-timeout: 3600`), frames arriving without buffering; SSE demo recording (Phase 17 exit evidence).

## Verification (2026-12-14, local)
- Unit: `gateway/nest-http/src/stream/streams.test.ts` (8), `src/modules/stream.test.ts` (5, a listening gateway), `packages/contracts/tests/topology.test.ts` (L-3 lines).
- Integration: `packages/ts-platform/tests/integration/feed.integration.test.ts` (queue exclusive + auto-delete, allowed event delivered, other producer and malformed dropped, re-declared after `close_all_user_connections`, gone after close); `packages/contracts/tests/topology.integration.test.ts` L-3 (svc_gateway with the generated grants binds `case.#`, is refused `#` with ACCESS_REFUSED). A first version of that test connected as `guest` and passed the `#` bind; connecting explicitly as `svc_gateway` showed the broker does enforce topic read on `queue.bind`.
- Compose: `tests/e2e/stream.e2e.test.ts` 2/2; `rabbitmqctl list_queues` shows `gateway.sse.<container id>` exclusive, auto-delete, `x-max-length 1000`, drop-head, with the five contract bindings.

## Open questions
None blocking. Recorded as clarifications above: per-pod stream limit; podId from the hostname; acks on receipt (best-effort feed). Dev/prod need `gateway/AMQP_URL` written by the seeder (`seed.py --env E --references`): a 🛑 MANUAL step before 17a deploys to dev (runbook entry with this slice).
