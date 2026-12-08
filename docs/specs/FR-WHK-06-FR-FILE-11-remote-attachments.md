# Spec — FR-FILE-11 / FR-WHK-06 — Remote files with the SSRF guard (slice 11e)

| | |
|---|---|
| Phase | 11 — Document ETL & Extraction (`PROJECT.md` §11) |
| Owner runtime(s) | `services/files` (`registerRemoteFile`, the guard); `services/ingestion` (attachment handling, slice 11e2) |
| Status | **11e1 (FR-FILE-11)** UNIT- and INTEGRATION-VERIFIED on the workstation (2026-12-08): 16 unit tests of the rules and the fetcher (the SSRF suite among them) and 4 integration tests of `registerRemoteFile` against real PostgreSQL and the object store. **11e2 (FR-WHK-06)** NOT STARTED: it waits for an owner decision (§9) |
| Related NFRs | NFR-01 (no ingress request waits on a fetch), NFR-02 (idempotency), NFR-10 (retry and DLQ) |
| Related ADRs | ADR-0009 (pointers on the broker), ADR-0010 (SERVICE tokens) |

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

## 3. Data & migrations
None. `files.files.source_type` and `source_url` exist since V3.

## 4. Contracts
None for 11e1: `RegisterRemoteFileInput`, the route and its error codes are already in `files.internal.yaml`.

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/files/src/domain/remote-fetch.ts` (URL rules, address ranges, redirect rule, stored source) |
| Service | `services/files/src/service/file-remote.service.ts` |
| Adapter (outbound) | `services/files/src/storage/remote-fetcher.ts` (resolution, pinned connection, re-check, spool), `storage/upload-infra.ts` (`S3RemoteObjectStore`) |
| Adapter (HTTP) | `services/files/src/adapters/http/uploads.routes.ts` (`/internal/v1/registerRemoteFile`) |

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
| E2E / runtime | with 11e2: a webhook with an attachment on an allowlisted host → a file `PROCESSED`; one on another host → `attachment_rejected` | dev needs a reachable public fixture host: see §9 |

## 8. Acceptance (runtime evidence required)
- [x] 11e1 unit and integration suites green with the FR id visible (workstation).
- [ ] 11e2 and the dev journey.

## 9. Open: how Ingestion starts the fetch (FR-WHK-06, slice 11e2)
`PROJECT.md` says Ingestion requests `registerRemoteFile`, and NFR-01 says no webhook request waits (p95 ≤ 150 ms): a fetch of up to 30 s per attachment cannot run inside the delivery. No queue, event or job is defined that would run it afterwards, and `svc_ingestion` owns no queue prefix. Any asynchronous path is a new queue, which needs an ADR, an amendment and the owner's choice:

| Option | What it adds | Owner step |
|---|---|---|
| **A (recommended): Ingestion consumes its own events.** A queue `ingestion.attachments.q` bound to ingress → `external.#`; Ingestion reads the delivery's attachments from its stored raw body, calls `registerRemoteFile` per allowlisted attachment, and writes `attachment_notes` | one queue with retry tiers and a DLQ; a consumer in Ingestion (as Cases consumes its own timer messages) | MB-09 grants re-run on dev (and prod at release): `svc_ingestion` gets its queue prefix |
| B: the orchestrator triggers it. A queue `orchestrator.attachments.q`; a saga calls a new action `ingestion.processDeliveryAttachments` | one queue, one new ServiceAction, a network-policy rule orchestrator → ingestion, an `act[]` entry | none (the orchestrator's prefix already has its grants) |
| C: inside the webhook request | nothing | none; breaks NFR-01 and makes the sender wait for third-party hosts. Rejected |

In both A and B the rejection of non-allowlisted hosts and the notes are Ingestion's, and a failed fetch is retried by the queue and ends in the DLQ, never in a lost attachment (value hierarchy 1 and 4).
