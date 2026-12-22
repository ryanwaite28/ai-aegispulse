# Spec — NFR-02 / NFR-10 / FR-DEMO-02 — Chaos scenarios

| | |
|---|---|
| Phase | 18 — Observability, Synthetic Monitoring & Chaos (`PROJECT.md` §11, workstream Chaos & resilience) |
| Owner runtime(s) | none (system tests); every runtime on the event path is under test |
| Status | all scenarios of the §11 item pass on local compose (slices 18c, 18d); no dev run yet; see §8 |
| Related NFRs | NFR-02 (idempotency), NFR-10 (resilience) |
| Related ADRs | ADR-0004 (outbox), ADR-0014 (prod is never chaos-tested) |

## 1. Requirement (verbatim from PROJECT.md §11 Phase 18)
> - [ ] `scripts/demo/chaos/`: duplicate webhook flood (1,000 identical deliveries), consumer pod restarts mid-batch, scanner latency injection (toxiproxy in compose; scanner `CHAOS_LATENCY_MS` flag in dev; chaos never runs in prod), Mongo restart, orphan upload flood
> - [ ] `tests/chaos/` assertions: zero lost events (archive count = accepted count), zero duplicate transitions/audit entries, DLQ only for injected poison

## 2. Behavior
`make chaos SCENARIO=<name>` runs `tests/chaos/<name>.chaos.test.ts` through `scripts/demo/chaos/run.sh`. Without a name it lists the scenarios. A target that is not loopback is refused, because faults are injected with `docker compose`. The scenarios are not part of `make test-e2e` or CI.

| Scenario | Fault | Expected |
|---|---|---|
| `webhook-flood` | 1,000 byte-identical deliveries, 50 at a time | one 202, 999 × 409 `WEBHOOK_REPLAY_DETECTED`, one archived event |
| `webhook-flood` | 1,000 re-sends of one `externalId` under fresh delivery ids | one 202 `duplicate:false`, 999 × 202 `duplicate:true`, one archived event |
| `consumer-restart` | 300 webhooks at 20/s; events, orchestrator, sensitivity-scanner and data-intel restart after a quarter, ingestion after half | every accepted delivery archived once |
| `mongo-restart` | 200 webhooks at 20/s; MongoDB stopped for 15 s after a third | every accepted delivery archived once |
| `scanner-latency` | 60 webhooks while toxiproxy delays every scanner answer by 12 s (the call budget is 10 s) | all archived as `RULE_SCANNED` with the rule severity; the circuit opens and defers the rest; after the fault, the pending-scan sweep classifies each event once; no dead letter |
| `orphan-uploads` | 120 uploads started by one tenant and never completed, every second one with an object stored | 429 `UPLOAD_RATE_LIMITED` above 60 a minute, the other tenant not throttled; the sweep expires the old ones and removes their objects, young ones stay |
| `poison` | 3 messages that are not envelopes published to the ingress exchange between 100 webhooks | only the poison is dead-lettered (`ENVELOPE_INVALID`, no retries); every webhook archived once |
| `case-restart` | 25 accounts send 8 transactions each, every one twice; orchestrator and risk-scoring restart, then cases | one evaluation per transaction, one case per transaction scoring 70 or more, no repeated transition or audit entry, the audit chain verifies, no dead letter |

- **Publisher behavior:** a delivery that gets no 202 is sent again under the same delivery id. A 409 `WEBHOOK_REPLAY_DETECTED` on such a retry means an earlier attempt was stored, and counts as accepted.
- **Assertions after every webhook scenario:** the archived `externalId`s are exactly the accepted ones, each once; every event reached `CLASSIFIED`; no status appears twice in an event's history; no event has a dead letter.
- **Scanner fault:** `deploy/compose/chaos.yml` puts toxiproxy between events and the scanner for the length of the scenario; the runner removes it and restores events on exit. The dev counterpart is the scanner setting `CHAOS_LATENCY_MS` (2026-12-21): 0–30000 ms, default 0 (off). Every authorized scan answer waits that long first, and refusals are not delayed. The scanner refuses to start with a non-zero value when `AEGIS_ENV=prod`, and `ci/lint-k8s.sh` fails if a prod render sets any `CHAOS_` variable. No overlay sets it: a dev run sets it on the scanner Deployment for the length of the scenario and removes it afterwards, with the owner's go-ahead each time.
- **Orphan age:** an upload is an orphan after 1 h, so the scenario moves `created_at` back two hours in the local database.

### Two measurement traps
- **Ids without digit runs.** rules-v1 masks 13–19 digits that pass Luhn (§1.4.2), and a UUID sometimes holds such a run: 145 in a million bare UUIDs, 399 in a million with a counter in front (measured, 1,000,000 each). The archived `externalId` is then masked and looks lost, and the event moves to the restricted tier. The scenarios use `uniqueId`, which has no digits beyond the counter.
- **Host sleep.** A sleeping Mac pauses the Docker VM. One run showed a 15 s outage as 147 s; the power log has 144 s of sleep in it. The runner holds the Mac awake with `caffeinate`.

## 3. Data & migrations
None.

## 4. Contracts
None.

## 5. Layer placement
| Piece | File |
|---|---|
| Runner | `scripts/demo/chaos/run.sh`, `make chaos` |
| Fault injection, batch driver, assertions | `tests/chaos/support.ts` |
| Scenarios | `tests/chaos/*.chaos.test.ts`, `tests/vitest.chaos.config.ts` |

## 6. Security & observability
Every run builds its own throwaway E2E tenants. The platform admin password goes from `.env` to the test process and is never printed.

## 7. Tests
The scenarios are the tests; their names carry `NFR-02` and `NFR-10`.

## 8. Runtime acceptance
Local compose stack, 2026-12-17, full size, after the id fix:

| Scenario | Runs | Result |
|---|---|---|
| `webhook-flood` | 1 | passed (2 × 1,000 deliveries) |
| `consumer-restart` | 2 | 2 passed; 300 accepted each, 5 of them sent again after a refusal while ingestion restarted |
| `mongo-restart` | 9 | 9 passed; 200 accepted each, 0 lost, 0 duplicated, 0 dead-lettered; MongoDB stopped about 15 s |
| `poison` | 2 | 2 passed; 3 poison messages gave 6 dead letters (archive and attachments queues), nothing else was dead-lettered |
| `orphan-uploads` | 2 | 2 passed; 120 uploads, 210 refusals by the quota, 108 expired, 12 young ones kept, 54 objects no longer readable |
| `scanner-latency` | 2 | 2 passed; 60 events archived within 4.1 s, all scans deferred by the open circuit after about 42 s, healed by one sweep |
| `case-restart` | 3 | 3 passed on the final version; 200 transactions each, 125 cases, no duplicate case, transition or audit entry, no dead letter |

Before the id fix, `mongo-restart` failed twice with 200 events archived but ids missing. One failure (1 id) is explained: its id contained `71-00981935-2641-4123`, 18 digits that pass Luhn. The other (2 ids) was not captured in enough detail to prove the same cause.

**Defect found by `case-restart`, fixed in slice 18d.** The first run dead-lettered 33 valid transactions with `CIRCUIT_OPEN`. `cases` was down for about 5 s, but the breaker stays open for 30 s, so the 5 s retry was refused; the last retry (36 s) met a half-open breaker, which admits one probe and refused the rest, although `cases` had been healthy for 31 s. The TypeScript HTTP client now lets such calls wait for the probe. In the next run 95 messages reached that point and all were scored.

Three later `case-restart` runs failed on mistakes in the scenario: it listed cases as `COMPLIANCE_AUDITOR`, which may not read them, and expected every case to escalate (a score of exactly 70 is `CLEARED`). One `scanner-latency` run was lost to the Mac sleeping during setup.

**Open in this workstream:** a dev runner for the scenarios, and any run on dev (each needs the owner's go-ahead). The scanner flag `CHAOS_LATENCY_MS` exists. Verified on compose 2026-12-21: with 1500 ms, the scanner logs `chaos latency injected` at start, and a demo webhook's scan result reached events 1.9 s after the archive. Unit tests cover the delay (same answer), no delay on a refused request, the bounds, and refusal in prod.

## Decisions
- **Product decision (2026-12-17): the card detector stays as §1.4.2 defines it, with no exemption for identifier fields or UUID-shaped values** — because data protection (value hierarchy level 2) outranks integration ergonomics (level 5), and Stage 1 masking is a control that is never weakened (`cybersecurity` skill). Alternative "skip UUID-shaped tokens or identifier fields" rejected because a publisher, or an attacker, could then carry a real card number past redaction in such a value. Alternative "require card-shaped grouping (`rules-v2`)" rejected because real numbers with unusual separators would no longer be masked. Accepted cost: about 145 in a million events with a UUID `externalId` are archived masked and RESTRICTED. Deduplication is not affected: Ingestion builds its key from the `externalId` before the archive masks it.
