# Spec — NFR-07 — Log redaction check per runtime

| | |
|---|---|
| Phase | 18 — Observability, Synthetic Monitoring & Chaos (`PROJECT.md` §11, workstream Observability) |
| Owner runtime(s) | none (system test); every runtime is under test |
| Status | SOURCE-IMPLEMENTED; green on the compose stack (2026-12-17); dev search open |
| Related NFRs | NFR-07 (structured logs, "never log secrets, raw webhook bodies, file contents, or unmasked PII") |
| Related ADRs | ADR-0014 (no active tooling against prod) |

## 1. Requirement (verbatim from PROJECT.md §11 Phase 18)
> - [ ] Log redaction tests per runtime (seeded PAN/secret never appears in OpenObserve)

PROJECT.md §3 NFR-07: "Never log secrets, raw webhook bodies, file contents, or unmasked PII (log redaction allowlist per runtime)."

## 2. Behavior
`tests/security/log-redaction.spec.ts`, part of `make test-e2e`.

- **Seeded values, new for every run:**
  - a Luhn-valid card number (4111 test prefix);
  - an AWS-style access key (`AKIA` + 16 characters);
  - an email;
  - a password;
  - a bogus bearer token;
  - the run's real credentials: the webhook signing secret, the service-account secret, two user access tokens and the integration token.
- **Flows that carry them:**
  - a signed webhook whose `summary` holds the card number, key and email: gateway → ingestion → events (stage 1 and 2, sensitivity-scanner) → orchestrator, cases, risk-scoring, data-intel;
  - a text file with the same values: files (validation, clamd) → doc-extraction → scanner;
  - a login with the wrong password, and a request with the bogus bearer token: gateway and registry.

  The test waits until the event is `CLASSIFIED` (restricted tier) and the file is `PROCESSED`, then 5 s more for late consumers.
- **Where it searches:**
  - the stdout and stderr of every compose runtime since the test started (`docker logs`). That is what the cluster's collector ships to OpenObserve as logs;
  - every span in the local OpenObserve trace stream for the same window. This needs `OPENOBSERVE_LOCAL_PASSWORD`, which `scripts/dev/test-e2e.sh` reads from `.env`.

  A card number also counts as a hit grouped in fours.
- **Positive controls:**
  - ingestion and events must have logged the flow's correlation id (the gateway logs no requests);
  - OpenObserve must hold a span of the flow.

  A clean result therefore means the values were absent, not that the logs were missed.
- **Failure output:** the runtime (or span service and operation) and the kind of value, never the value itself.
- **Where it runs:** against a loopback `E2E_BASE_URL` only (`E2E_LOG_SOURCE=docker`, the default there). Against dev (smoke) the test is skipped: the smoke job cannot read pod logs.

## 3. Data & migrations
None.

## 4. Contracts
None.

## 5. Layer placement
| Piece | File |
|---|---|
| System test | `tests/security/log-redaction.spec.ts` |
| Runner (OpenObserve password from `.env`) | `scripts/dev/test-e2e.sh` |

## 6. Security & observability
The seeded values are synthetic and live only for the run. The access tokens expire in 15 min, and the tenant is a throwaway E2E tenant.

## 7. Tests
| Test | Proves |
|---|---|
| `NFR-07 a card number, an access key, an email, a password and the run's credentials appear in no runtime's output` | no seeded value in any compose runtime's output or local span |

## 8. Runtime acceptance
- Compose (2026-12-17): `scripts/dev/test-e2e.sh security/log-redaction.spec.ts --reporter=verbose` passed. It searched 19 runtimes' output (4 logged the flow's correlation id) and 158 OpenObserve spans for 10 values, and found 0 hits.
- **Open: dev.** Search the `aegispulse_dev_logs` stream in OpenObserve for a run's values after a dev run. This needs an OpenObserve read credential for the agent, or the owner running the query.

## Open questions
- Should the dev search run in CI? It would need an OpenObserve read credential in the pipeline: an owner decision (Infisical, `docs/runbooks/infisical.md`).
