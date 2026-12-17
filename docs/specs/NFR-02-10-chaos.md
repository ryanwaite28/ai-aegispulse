# Spec — NFR-02 / NFR-10 / FR-DEMO-02 — Chaos scenarios

| | |
|---|---|
| Phase | 18 — Observability, Synthetic Monitoring & Chaos (`PROJECT.md` §11, workstream Chaos & resilience) |
| Owner runtime(s) | none (system tests); every runtime on the event path is under test |
| Status | SOURCE-IMPLEMENTED for three of five scenarios (slice 18c, local compose); see §8 |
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

- **Publisher behavior:** a delivery that gets no 202 is sent again under the same delivery id. A 409 `WEBHOOK_REPLAY_DETECTED` on such a retry means an earlier attempt was stored, and counts as accepted.
- **Assertions after every scenario:** the archived `externalId`s are exactly the accepted ones, each once; every event reached `CLASSIFIED`; no status appears twice in an event's history; no event has a dead letter.
- **Not asserted yet:** duplicate audit entries and case transitions. These webhooks open no case.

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
| `consumer-restart` | 1 | passed; 300 accepted, 5 of them sent again after a refusal while ingestion restarted |
| `mongo-restart` | 8 | 8 passed; 200 accepted each, 0 lost, 0 duplicated, 0 dead-lettered; MongoDB stopped about 15 s |

Before the id fix, `mongo-restart` failed twice with 200 events archived but ids missing. One failure (1 id) is explained: its id contained `71-00981935-2641-4123`, 18 digits that pass Luhn. The other (2 ids) was not captured in enough detail to prove the same cause.

**Open in this workstream:** scanner latency injection, the orphan upload flood, injected poison (DLQ only for poison), audit and case-transition duplicates, and any run on dev (each needs the owner's go-ahead).

## Open questions
- **Card detector and identifiers.** Any publisher that uses UUIDs as `externalId` will occasionally have an event masked and restricted for a card number that is not there. The detector follows §1.4.2 as written. Exempting identifier fields or UUID-shaped tokens would narrow a redaction control, so it is an owner decision.
