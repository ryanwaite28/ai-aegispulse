# Spec — FR-NOTIF-01 / FR-NOTIF-02 — Notification dispatch

| | |
|---|---|
| Phase | 14 — Cross-Domain Correlation & Notifications (`PROJECT.md` §11); slice 14a |
| Owner runtime(s) | `services/orchestrator` (consumer of `orchestrator.notify.q`) |
| Status | INTEGRATION-VERIFIED on the workstation (2026-12-08): 31 unit tests, 3 integration tests against a real ntfy 2.38.1 container; on the compose stack the queue is consumed with the push service not configured. No push has been sent to the dev or prod ntfy topics |
| Related NFRs | NFR-04 (layering), NFR-12 (no PII in logs or messages) |
| Related ADRs | ADR-0018 (broker least privilege) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-NOTIF-01**: Services emit `notification.requested` with `templateId`, `severity`, and template variables; the orchestrator's `NotificationDispatch` renders and POSTs to ntfy with priority mapping (`CRITICAL→5`, `HIGH→4`, else `3`), deduplicated by `notificationKey` within 10 min (idempotency via ntfy message id = UUIDv5 of key). Bodies never include PII, payload text, or secrets — ids, severities, and console links only.
> - **FR-NOTIF-02**: Templates: N-01 … N-07 (texts in `PROJECT.md` §2).

## 2. Behavior
- **Consume:** `orchestrator.notify.q` receives `notification.requested` from the domain, enrichment and intelligence exchanges. One message, one dispatch.
- **Validate:** template id, severity, key (1 to 256 characters) and, for the template, each of its variables as a string or finite number. Anything else is a poison message (dead-lettered, the reason names the field and never a value).
- **Render:** the template's text with its variables. A value is made one printable line and cut to 200 characters; a value that looks like a placeholder is not expanded; `{consoleUrl}` comes from `PUBLIC_CONSOLE_URL` and a `consoleUrl` in the request is ignored, so a link in a push always leads to this environment's console.
- **Entity name (N-01, 2026-12-21, owner decision):** cases sends the first primary entity as `entityId`. After the dedup check, the dispatcher asks `registry.getEntityNames` (SERVICE-only, `svc-orchestrator` only, scoped to the event's tenant) for its display name and puts it in `{entityName}`.
  - The registry returns `displayName: null` for `PERSON` and `COUNTERPARTY` entities, so their names never reach a push (FR-NOTIF-01).
  - Product decision: only `ORGANIZATION`, `TICKER` and `AGENCY` names are pushed — because data protection (value hierarchy level 2) outranks the analyst's decision loop (level 3): a counterparty can be an individual, and a push leaves the authorization boundary. The analyst still gets the case number and a console link, where the name is behind login. Alternative rejected: showing counterparty names, which would put a possible private individual's name on the ntfy server and on lock screens. Recorded in PROJECT.md FR-NOTIF-01.
  - No name, an unknown entity, or a failed lookup (logged as `notification.lookup_failed` with the error class only) → the request's legacy `entityName`, else the id. The push is never held back for a name.
  - Before this, cases put the entity's UUID into `entityName`, against the contract. Found by the owner on the dev ntfy console.
- **Priority:** `CRITICAL` 5, `HIGH` 4, otherwise 3. Tags: the template id and the severity.
- **Deduplicate:** a key pushed in the last 10 minutes is not pushed again. The window is kept in memory (the orchestrator has no datastore, §4.4): it is per replica and empty after a restart. For those two cases the message id (UUIDv5 of the key) is sent as ntfy's `sequence_id`, which makes a repeat replace the earlier message on a subscriber's device. Measured on ntfy 2.38.1: the server stores both messages under the same sequence id, so the "one push" guarantee is the in-memory window, with one replica (the dev and prod sizing).
- **A failed push is not remembered:** the broker retries it (1 s, 5 s, 30 s, then the DLQ).
- **Failures:** no answer, timeout (5 s), 408, 429 or 5xx → transient; 4xx (the token, the topic's access, the request) → permanent. Neither carries the server's address or text.
- **No push service configured:** without `NTFY_URL`, or with the §10.4 placeholder host under `.invalid`, requests are validated, counted as `disabled` and acknowledged. Local and CI run this way; dev and prod get their server, topic and token at the dev stage.

## 3. Data & migrations
None. No datastore.

## 4. Contracts
- Consumes `notification.requested` (`packages/contracts/events/notification.requested.v1.schema.json`, unchanged). The topology already binds the queue and grants the orchestrator its consumption.
- Outbound: ntfy JSON publish (`POST {NTFY_URL}/` with `topic`, `title`, `message`, `priority`, `tags`, `sequence_id`; `Authorization: Bearer` when a token is set).

## 5. Layer placement
| Piece | File |
|---|---|
| Templates | `services/orchestrator/src/templates/index.ts` |
| Domain (pure) | `src/domain/notification.ts` (validation, rendering, priority, message id) |
| Service | `src/service/notification-dispatch.ts` (`NotificationDispatch`, the `PushPort`) |
| Outbound adapter | `src/clients/ntfy.client.ts` |
| Consumer adapter | `src/adapters/amqp/notify.consumer.ts` |
| Config | `NTFY_URL`, `NTFY_TOPIC`, `NTFY_TOKEN`, `PUBLIC_CONSOLE_URL` (orchestrator; the last one is required and is set in compose and in every overlay) |

## 6. Security & observability
- A template may use only the variables the contract requires for it. A lint test fails when a template names a variable that is not in the contract, leaves one unused, or uses a name that suggests personal data, free text or a secret.
- The token is never logged. A log line carries the template id, the severity, the message id and the outcome, never a variable.
- Counter `aegispulse_notifications_total{template,outcome}` (`pushed`, `duplicate`, `disabled`); log line `notification.dispatch`.
- Egress from the orchestrator to the ntfy server (§5.7.5) is not in the manifests yet: it comes with the server's address at the dev stage.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-NOTIF-02 …`, `FR-NOTIF-01 …` in `templates.test.ts` (6) | the seven rendered texts and titles (snapshots); the template lint against the contract; priority and tags; the UUIDv5 id; hostile values; invalid requests |
| Unit | `FR-NOTIF-01 …` in `notification-dispatch.test.ts` (17) | push with priority and id; the 10-minute window; a failed push is retried, not swallowed; no service configured; poison messages; no values in logs; the client's request, each status class, timeout and refused connection |
| Unit | `config.test.ts` (3) | the push settings are optional and checked; the console link is required |
| Integration (ntfy 2.38.1 container) | `tests/integration/ntfy.integration.test.ts` (3) | the message a subscriber reads; duplicates within 10 minutes are one push, another key and the same key after the window push again; a server that is gone is transient |

## 8. Acceptance (runtime evidence required)
- [x] Unit and integration suites green with the FR ids visible (workstation).
- [ ] Dev: a real push on the dev topic for each template that has a producer (needs the ntfy server, topic and token: MB-28), and the orchestrator's egress to it. The exit item "ntfy push screenshots" is the owner's to take.

## 9. Open
- Producers exist for N-02 (events) and N-05 (ingestion). N-01 and N-06 (cases), N-03 (files), N-04 (alerting) and N-07 (data-intel) are requested by their owners in their own slices; the dispatcher renders all seven.
