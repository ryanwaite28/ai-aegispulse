# Spec — FR-FILE-11 / FR-WHK-06 — Remote files with the SSRF guard (slice 11e)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/files` (`registerRemoteFile`, the guard); `services/ingestion` (attachment handling, slice 11e2) |
| Status | **11e1 (FR-FILE-11)** UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-08): 16 unit tests of the rules and the fetcher (the SSRF suite among them) and 4 integration tests of `registerRemoteFile` against real PostgreSQL and the object store. **11e2 (FR-WHK-06)** UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-08; owner decision: option A, ADR-0027): the use case, the Files client and the allowlist rule in unit tests, and one integration test through a real broker with the generated grants, PostgreSQL and the object store. Open: dev (MB-09 must be run again first) |
| Related NFRs | NFR-01 (no ingress request waits on a fetch), NFR-02 (idempotency), NFR-10 (retry and DLQ) |
| Related ADRs | ADR-0027 (attachments from Ingestion's own queue), ADR-0009 (pointers on the broker), ADR-0010 (SERVICE tokens), ADR-0018 (broker grants) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-FILE-11**: `registerRemoteFile(tenantId, url, sourceType, allowedHosts)` fetches remote attachments/connector documents with SSRF protection: https only, host allowlist, resolve DNS and reject private/loopback/link-local/metadata ranges (IPv4+IPv6) before connect and re-check on connect, 30 s timeout, 64 MiB cap, no credentials forwarded. Result enters the lifecycle at `UPLOADED`.
> - **FR-WHK-06**: Attachments (Phase 11): for each attachment whose host is in `allowedAttachmentHosts`, Ingestion requests Files `registerRemoteFile` (sourceType `WEBHOOK_ATTACHMENT`); the Files Service fetches with SSRF guards (FR-FILE-11). Non-allowlisted hosts are recorded as `attachment_rejected` on the delivery, never fetched.

## 2. Behavior — 11e1, `files.registerRemoteFile`
1. **Caller.** A SERVICE principal with `files.registerRemoteFile` in `act[]` (Ingestion, §5.7.4). A user or integration token is refused.
2. **The URL, before anything is resolved.** `https` only; port 443 only; no user name or password; at most 2,048 characters; the host is a name and never an address; the host is on `allowedHosts` (exact match, case-insensitive, no wildcard). The URL parser has already turned every numeric spelling of an IPv4 host (decimal `2130706433`, hex, octal, short forms) into dotted form, so one check refuses them all. An address is refused even when the allowlist names it.
3. **The tenant** must be `ACTIVE`.
4. **The fetch (the guard).**
   - The name is resolved once per hop. **Every** answer must be public unicast, or the name is refused: a private answer among public ones is how DNS rebinding starts.
   - Refused ranges: IPv4 `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16` (the metadata address `169.254.169.254` among them), `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`. IPv6: everything outside `2000::/3` (loopback, unspecified, IPv4-mapped, NAT64, unique-local `fc00::/7` with `fd00::/8`, link-local, multicast), and inside it `2001::/23` (Teredo), `2001:db8::/32`, `2002::/16` (6to4), `3fff::/20`.
   - The connection is **pinned** to the checked address: the request dials that address and does not resolve the name again. Once the socket is connected its peer address is checked again, before the request is written.
   - TLS with the host as server name; the certificate is verified by the runtime's defaults and no option of the fetcher can relax that.
   - Request headers are a fixed set (`Host`, `Accept`, `Accept-Encoding: identity`, `User-Agent`). Nothing of the caller is forwarded: no credentials, no cookies; a redirect's `Set-Cookie` is not sent on.
   - Redirects are not followed by the client. A `Location` is a new URL held to every rule above (scheme, port, allowlist, addresses), at most three times.
     Clarification: FR-FILE-11 does not mention redirects; the §11 checklist asks for redirect limits and FR-CON-02 (which reuses this guard) allows three within the allowlist. Three, within the allowlist.
   - One deadline of 30 s for the whole exchange (resolution, connection, redirects, body). At most 64 MiB, checked against the declared length and against the bytes received. An empty body is refused.
   - Only status 200 is a file.
5. **Storing.** The body is spooled to a file under `/tmp` while its SHA-256 is computed, then written to the raw bucket under `raw/{tenantId}/{yyyy}/{mm}/{dd}/{fileId}`. In one tenant transaction: the storage quota (FR-FILE-03), the file row, the transition to `UPLOADED`, `file.uploaded` and `file.status.changed`. From there validation (magic bytes, antivirus) and extraction treat it as any uploaded file.
   - Content type: the caller's hint when given, else the response's media type; it must be on the FR-FILE-01 allowlist. The bytes are checked against it by validation (FR-FILE-05).
   - File name: the caller's hint, else the last path segment, sanitized as for uploads.
   - `source_url` holds scheme, host and path. The query is dropped: it can carry a token.
   - Purpose `OTHER`; `uploaded_by` null; the actor in the status history is `service:{clientId}`.
   - Clarification: no deduplication against existing files (FR-FILE-02 is about `initUpload`).
6. **Idempotency.** With an `Idempotency-Key` the same request registers one file; a repeat answers that file and leaves no second row, object or event. The same key with another request is `IDEMPOTENCY_KEY_REUSED`.
7. **Concurrency.** At most two fetches are in flight in a pod (the spool directory holds 256 Mi); further calls wait.

Errors (§8.4, the codes the contract already lists):
| Case | Code |
|---|---|
| The URL, the host or an address is refused; an empty body | `VALIDATION_ERROR` (`details[0].message` is a fixed reason: `SCHEME_NOT_HTTPS`, `CREDENTIALS_IN_URL`, `PORT_NOT_ALLOWED`, `HOST_IS_AN_ADDRESS`, `HOST_NOT_ALLOWED`, `ADDRESS_NOT_PUBLIC`, `TOO_MANY_REDIRECTS`, `URL_INVALID`, `EMPTY_FILE`) |
| Larger than 64 MiB | `FILE_TOO_LARGE` |
| Content type off the allowlist | `FILE_TYPE_NOT_ALLOWED` |
| Quota | `STORAGE_QUOTA_EXCEEDED` |
| Tenant not active | `TENANT_SUSPENDED` |
| The host does not answer 200, the deadline passes, DNS, TCP or TLS fails | `DEPENDENCY_UNAVAILABLE` (the caller may retry) |

Never in a log, an error or an event: the URL's path or query. Logs carry the host, the size and the content type.

## 2a. Behavior — 11e2, attachments of a webhook delivery (FR-WHK-06, ADR-0027)
1. **When.** After the delivery, never inside it: the webhook answers 202 as before (NFR-01). The delivery's `external.*` event reaches `ingestion.attachments.q` (binding `external.#`, prefetch 2, retry 5 s / 30 s / 30 s, DLQ).
2. **Which delivery.** The event's `rawStorageKey` names the stored body. The accepted delivery with that key is read in the event's tenant (RLS); an event without such a delivery (a connector's, Phase 12) is acknowledged without work.
3. **Which attachments.** They are read from the stored body, after its SHA-256 is checked against the delivery row. They are not on the broker. A body that does not match its hash is never acted on (the message is dead-lettered).
4. **Per attachment**, in order, one note in the delivery's `attachment_notes`:
   | Case | Note |
   |---|---|
   | The host is not on the source's `allowedAttachmentHosts` (exact match), or the URL is not an https URL | `attachment_rejected` with `HOST_NOT_ALLOWED` or `URL_INVALID`. Files is not asked |
   | The declared content type is not one a file may have (FR-FILE-01; parameters ignored) | `failed` with `FILE_TYPE_NOT_ALLOWED`. Files is not asked |
   | Files registered it | `registered` with `fileId` |
   | Files refused it for a reason a retry cannot change | `failed` with the reason: the guard's code (`ADDRESS_NOT_PUBLIC`, `HOST_IS_AN_ADDRESS`, …), or `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED`, `STORAGE_QUOTA_EXCEEDED`, `TENANT_SUSPENDED`, `VALIDATION_ERROR` |
   A note holds the index, the host, the file name and the status. It never holds the URL (its query can carry a token).
5. **Files could not answer** (down, timeout, the remote host did not respond): the notes settled so far are stored, and the message is retried by the queue, then dead-lettered. Nothing is noted for that attachment, so a replay of the dead letter completes it.
6. **Idempotency (NFR-02).** The request to Files carries `Idempotency-Key: attachment:{deliveryUuid}:{index}`. An attachment that already has a note is not requested again.
7. **The allowlist is the source's list when the attachment is handled.** Clarification: removing a host takes effect for deliveries still queued.
   Product decision: a refusal is noted on the delivery, not raised as a notification — because the integration engineer reads the delivery list to see what happened to a delivery (integration ergonomics), and FR-WHK-06 defines no notification; alternative "notify the tenant admin" rejected as new scope.
8. **Not built:** the registered file has purpose `OTHER` and no link back to the event beyond the note. Linking extracted attachments to the triggering event is not specified.

## 3. Data & migrations
None. `files.files.source_type` and `source_url` exist since V3; `ingestion.webhook_deliveries.attachment_notes` since V4 (the lookup uses `ix_deliveries_raw_key`).

## 4. Contracts
None for 11e1: `RegisterRemoteFileInput`, the route and its error codes are already in `files.internal.yaml`.
11e2: topology (`ingestion.attachments.q`, its retry queues and DLQ, `svc_ingestion` queue prefix `ingestion`, regenerated broker grants), AsyncAPI consumer operations, `x-aegis-consumer-actions: processDeliveryAttachments` in `ingestion.internal.yaml`. `PROJECT.md` §4.4.1, §5.5, §6.2, §10.4 (`FILES_URL` for ingestion).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/files/src/domain/remote-fetch.ts` (URL rules, address ranges, redirect rule, stored source) |
| Service | `services/files/src/service/file-remote.service.ts` |
| Adapter (outbound) | `services/files/src/storage/remote-fetcher.ts` (resolution, pinned connection, re-check, spool), `storage/upload-infra.ts` (`S3RemoteObjectStore`) |
| Adapter (HTTP) | `services/files/src/adapters/http/uploads.routes.ts` (`/internal/v1/registerRemoteFile`) |
| Ingestion domain (pure) | `services/ingestion/src/domain/attachments.ts` (allowlist rule, notes, idempotency key, content types) |
| Ingestion use case | `services/ingestion/src/service/orchestrators/process-delivery-attachments.usecase.ts` |
| Ingestion repository | `src/db/webhook-deliveries.repository.ts` (`findForAttachments`, `setAttachmentNotes`) |
| Ingestion adapters | `src/adapters/amqp/attachments.consumer.ts`; `src/storage/attachments-infra.ts` (stored body reader, Files client) |

## 6. Security & observability
- The guard is the control; the network policy (files → internet 443 only, private ranges excluded at the CNI) is the second layer.
- The fetcher's test seams (resolver, address policy, transport, limits) are constructor options. `main.ts` constructs it with none, and a unit test asserts that a fetcher built that way uses TLS and the real policy.
- Log line `file.remote.registered` with tenant, file, source type, host, size.

## 7. Test plan
| Level | Test name (includes FR id) | Proves |
|---|---|---|
| Unit | `FR-FILE-11 only an https URL on port 443 to an allowlisted host name is a target` | schemes, credentials, ports, allowlist, look-alike hosts |
| Unit | `FR-FILE-11 a host given as an address is refused in every spelling, even when it is on the allowlist` | decimal, hex, octal, short, IPv6, mapped |
| Unit | `FR-FILE-11 private, loopback, link-local, metadata and reserved addresses are not public (IPv4 and IPv6)` | every refused range in both families, with their neighbours that are public |
| Unit | `FR-FILE-11 SSRF suite: …refused before any lookup; localhost by its address` | localhost, decimal IP, metadata, other schemes: no lookup, no connection |
| Unit | `FR-FILE-11 a name that resolves to a private, loopback, link-local or metadata address is refused without a connection` | including one private answer among public ones |
| Unit | `FR-FILE-11 the connection is pinned to the checked address, and the peer is checked again on connect (DNS rebinding fixture)` | one resolution per hop; a peer that fails the second check gets no request |
| Unit | `FR-FILE-11 a redirect is followed only to an allowed target…` | redirect to the metadata address, to a private name, to another host, to http, a fourth hop |
| Unit | `FR-FILE-11 the size cap holds…`, `…one deadline covers the whole exchange…` | cap with and without a declared length, deadline, error status, no partial file, no URL in an error |
| Unit | `FR-FILE-11 asks for TLS to port 443…and forwards no credentials or cookies`, `…the production fetcher has no seams set` | the request itself |
| Integration (PostgreSQL, object store) | `FR-FILE-11 a fetched file enters the lifecycle at UPLOADED…`, `…the same Idempotency-Key registers one file…`, `…refusals leave no row and no object…`, `…at most two fetches are in flight…` | the use case, with the real fetcher refusing an allowlisted `localhost` |
| Unit (ingestion) | `FR-WHK-06 an allowlisted attachment is requested from Files; any other host is noted attachment_rejected and never requested`, `…a refusal by Files is noted as failed…`, `…when Files cannot answer, what was settled is kept…`, `…a delivery without attachments…`, `…a stored body that is not what the delivery recorded is never acted on` | the use case |
| Unit (ingestion) | `FR-WHK-06 asks files.registerRemoteFile as WEBHOOK_ATTACHMENT…`, `…a refusal a retry cannot change is an answer with a fixed reason…`, `…reads under raw/webhooks/ only` | the adapters |
| Integration (broker, PostgreSQL, object store) | `FR-WHK-06 attachments are handled from the service's own queue: …` | the queue with the generated grants, the 5 s retry, RLS, no second request |
| Security, deployed stack | `tests/security/ssrf.spec.ts`: `FR-FILE-11 localhost, a decimal IP and the metadata address are never fetched, even when the tenant allowlists them; FR-WHK-06 another host is attachment_rejected` | the whole path, gateway to notes |
| E2E, deployed environment only | `FR-WHK-06 an attachment on an allowlisted public host becomes a file that is validated and processed` | the fixture is the environment's own console page (public, ours); the local stack has no public host and skips it |

## 8. Acceptance (runtime evidence required)
- [x] 11e1 unit and integration suites green with the FR id visible (workstation).
- [x] 11e2 unit and integration suites green with the FR id visible (workstation).
- [ ] Dev: MB-09 run again, then the two journeys of `tests/security/ssrf.spec.ts`.

## 9. Decided (owner, 2026-12-08): option A, ADR-0027. The question as it was put
`PROJECT.md` says Ingestion requests `registerRemoteFile`, and NFR-01 says no webhook request waits (p95 ≤ 150 ms): a fetch of up to 30 s per attachment cannot run inside the delivery. No queue, event or job is defined that would run it afterwards, and `svc_ingestion` owns no queue prefix. Any asynchronous path is a new queue, which needs an ADR, an amendment and the owner's choice:

| Option | What it adds | Owner step |
|---|---|---|
| **A (recommended): Ingestion consumes its own events.** A queue `ingestion.attachments.q` bound to ingress → `external.#`; Ingestion reads the delivery's attachments from its stored raw body, calls `registerRemoteFile` per allowlisted attachment, and writes `attachment_notes` | one queue with retry tiers and a DLQ; a consumer in Ingestion (as Cases consumes its own timer messages) | MB-09 grants re-run on dev (and prod at release): `svc_ingestion` gets its queue prefix |
| B: the orchestrator triggers it. A queue `orchestrator.attachments.q`; a saga calls a new action `ingestion.processDeliveryAttachments` | one queue, one new ServiceAction, a network-policy rule orchestrator → ingestion, an `act[]` entry | none (the orchestrator's prefix already has its grants) |
| C: inside the webhook request | nothing | none; breaks NFR-01 and makes the sender wait for third-party hosts. Rejected |

In both A and B the rejection of non-allowlisted hosts and the notes are Ingestion's, and a failed fetch is retried by the queue and ends in the DLQ, never in a lost attachment (value hierarchy 1 and 4).
