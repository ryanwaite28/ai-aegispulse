# Phase 12 (slices 12a, 12b1) and Phase 11 (slice 11e2) — Interim Evidence on dev

| | |
|---|---|
| Commit SHA | `e883834` (pipeline 185) |
| Date (UTC) | 2026-12-08 20:10 |
| Environment(s) | dev (homelab k3s, namespace `aegispulse-dev`) |
| Pipelines | 183 (test jobs failed on network errors during fetch, cause not established), 184 (SonarQube gate: three new issues), 185 (green: gate, deploy, smoke on its second run, ZAP, netpol, promotion record) |
| Verified by | agent (GitLab API, read-only cluster checks) |
| Resulting status | FR-CLS-03..06 with `sensitivity-clf-v1.0.0` and FR-WHK-06 / FR-FILE-11 are RUNTIME-VERIFIED on dev. Phase 12 stays IN PROGRESS: slices 12b2 and 12c are not deployed, and the phase exit items (eval report, chaos) are open. Phase 11 stays IN PROGRESS until its exit evidence is written |

## FR coverage
| FR | Spec | Dev proof (smoke test name, job 3504) | Status |
|---|---|---|---|
| FR-CLS-03, FR-CLS-05 | [stage 2](../specs/FR-CLS-03-06-stage2-scan.md) | `FR-CLS-03 / FR-CLS-05 the scanner raises a webhook's severity: RULES → AI_SCANNER in the lineage, with both versions` (`rules-v1.0.0`, `sensitivity-clf-v1.0.0`) | dev-verified |
| FR-CLS-03, FR-CLS-04 | same | `a webhook is visible via GET /v1/events?correlationId= with severity lineage, and in its causal chain` (ends `CLASSIFIED`; a scan below 0.60 is recorded and not applied) | dev-verified |
| FR-CLS-06 (sweep) | same | CronJob `aegispulse-cron-pending-scans` (`7-59/15 * * * *`), last successful run 19:52:29Z; `event.ai_scan.sweep` in the events log | the job runs on dev; healing after a scanner outage is integration-verified only |
| FR-WHK-06, FR-FILE-11 | [attachments](../specs/FR-WHK-06-FR-FILE-11-remote-attachments.md) | `FR-FILE-11 localhost, a decimal IP and the metadata address are never fetched, even when the tenant allowlists them; FR-WHK-06 another host is attachment_rejected` and `FR-WHK-06 an attachment on an allowlisted public host becomes a file that is validated and processed` | dev-verified |

## What pipeline 185 proved
```text
pipeline 185: e883834
  sonarqube                    success   307s     (failed in 184)
  test:node / test:python      success
  test:integration:python      success   543s
  test:integration:node        failed    560s     (allowed to fail; see below)
  deploy:dev                   success   737s
  verify:dev:smoke   job 3499  failed    696s     373 of 374
  verify:dev:smoke   job 3504  success   637s     374 of 374 (retry on the same deploy)
  verify:dev:zap               success   873s
  verify:dev:netpol            success   127s
  record:dev:release           success    79s
  drill:dev:rollback           manual, not run
```
Read-only on dev after the run: the scanner logs `scan.completed` with `classifierVersion` `sensitivity-clf-v1.0.0` at build `e883834b`; events logged 131 `event.ai_scan.classified` lines in the 90 minutes around the two smoke runs.

## Defects found
- **SonarQube gate, pipeline 184 (fixed, confirmed by 185):** one `python:S5778` in `test_classifier.py`; two `typescript:S5332` on the code defaults of `SCANNER_URL` and `EVENTS_URL`, which are now required settings. The owner read the issue list from the server.
- **First smoke run, one failure (open):** the first `POST /v1/files/uploads/init` after the deploy answered 503. The ingress log shows the gateway answering after 3.122 s (its timeout toward files is 3 s) and the next init in 0.074 s; files had started 18 minutes earlier and this was its first upload request. ClamAV had not restarted. Which step of the first init is cold is not established (leads: the signing-key fetch for the first user token, the first presign). The retry passed on a warm pod, which says nothing about the cold start.
- **`test:integration:node` (allowed to fail):** container starts timed out with `Insufficient cpu` scheduling events on the worker node, as in pipelines 183 and 184. Where test pods run is an owner decision (ADR-0015, ADR-0025).

## Not verified
- Slices 12b2 (adjudicator) and 12c (anomaly model): not in this deploy; both are off by default.
- The rollback drill of this deploy.
- The object-store copy of the classifier artifact (§7 defines no key for it).
