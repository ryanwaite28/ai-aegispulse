# Phase 10 (slices 10a, 10b, 10c-images, 10d) — Interim Evidence

| | |
|---|---|
| Commit SHA | `337264d` (pipeline 101, green) |
| Date (UTC) | 2026-12-02 04:15 |
| Environment(s) | dev (homelab k3s, namespace `aegispulse-dev`) |
| Pipelines | 87 (first full build), 92/95/96 (first deploys), 98 (first all-green with deploy), 101 (latest) |
| Verified by | agent (read-only cluster checks, GitLab API) + owner (manual steps) |
| Resulting status | Phase 10 IN PROGRESS. These slices are RUNTIME-VERIFIED on dev; prod promotion, signing, smoke, ZAP and the rollback drill are still open |

This is an interim record for the slices finished so far. The Phase 10 exit evidence (§11) comes when the phase completes.

## 10a — CI image builds (ADR-0022)
- **Builder:** kaniko from the maintained fork `osscontainertools/kaniko`, in the unprivileged runner pod.
  - buildah was tried first. All 15 builds failed in pipeline 81 because AppArmor on Ubuntu 26.04 denies mounts. k3d could not show this.
- **First full push:** pipeline 87 built and pushed all 15 images on the dedicated `optiplex-tower` runner (MB-18, ADR-0015 addendum).
  - Node images took 1.5–3.7 min and Java images about 5 min, against 22–35 min on the shared runner.
  - No data-store restart or eviction occurred on the node during the build window.
- **Defects found and fixed:**
  - the `migrate` image had a 256 MB compressed layer, slimmed to 51 MB;
  - a kaniko snapshot race on JVM perf-data files (`-XX:-UsePerfData` in the build stage);
  - `head` under `pipefail` caused exit 141 (all CI pipes now use `sed -n`);
  - curl did not retry GitHub's code-618 failures (`--retry-all-errors`).

## 10b — `ci/deploy.sh` / `deploy:dev`
**First deploy, step by step:**
| Pipeline | Result | Cause → fix |
|---|---|---|
| 92 | Stopped at topology Job | Registry pulls returned 403 (project `internal`) → `aegispulse-image-pull` InfisicalSecret template plus `components/image-pull` (MB-19). Also `migrate-postgres` started before topology → apply only the ServiceAccount documents |
| 93 | Tool installer exit 141 | SIGPIPE from `head` → `sed -n` |
| 94 | 3 large image pushes got Cloudflare 524 | → content-keyed reuse (10c) and the LAN registry path (10d) |
| 95 | Migration Job "timed out" | The Job succeeded in 12 min (7 min of it an image pull through Cloudflare) against a 10 min wait → waits of 30/15 min, plus pull diagnostics |
| 96 | **First successful dev deploy** (`1c3ea21c`) | `cases` needed the Infisical key `AUDIT_HMAC_KEY_ID` (owner typo fixed) |
| 98 | Green 26/26 with deploy (`877e376b`) | — |
| 100–101 | Deploys `e4ece63f`, `337264d2` | `previous release found (rollback target)` |

**Verified on the cluster, read-only:**
- **Secrets:** 18/18 InfisicalSecrets synced, via Universal Auth with per-environment projects.
- **Admission policy:** `aegispulse-infisicalsecret-scope` was tested live with 6 of 6 dry runs as the CI deployer.
- **Jobs and services:** all §5.3 Jobs complete; all 13 Deployments Ready.
- **Restarts on change:**
  - **Secrets:** the operator's auto-reload restarted the gateway the same second its Secret changed (02:36:47).
  - **Config:** the config hash (`ci/lib/config-hash.sh`) rolled all Deployments when `OTEL_EXPORTER_OTLP_ENDPOINT` changed.
- **Telemetry:** OpenObserve's access log shows OTLP traces (343) and metrics (90) answered **200** on `/api/3Mr4ZiEbyNruC13fsaryZw6QUSm/…`, after 2,700+ requests answered 401 on `/api/aegispulse/…`. Root cause: the org identifier is generated, not the display name.

## 10c (images) — content-keyed reuse
- `plan:images` reported `15 reused, 0 to build` (pipelines 96 and 98): no build and no upload.
- Pipeline 101 reported `8 reused, 7 to build`. Only the images whose inputs changed (the shared TS kit) were rebuilt.

## 10c — path rules (2026-12-02)
- **Full run:** pipeline 105 (`3538d4e`, `.gitlab-ci.yml` changed) ran all 29 jobs green and deployed `3538d4e1`, with a rollback target found.
- **Docs-only fast path:** pipeline 108 (`48386f5`, `docs/` only) ran exactly `gitleaks` and `check:guardrails`, green in **145 s**. The full run (pipeline 105) has 29 jobs and takes about 40 min.
- **Gap found and closed:** cancelling a superseded pipeline would drop verification of its changes once path rules apply. Pipelines are therefore non-interruptible.

## 10d — LAN registry path (ADR-0023, MB-20)
- **Certificate:** Let's Encrypt (DNS-01) for `registry.rmwhs.com`, valid until 2027-03-01, served by ingress-nginx. The certificate, Ingress TLS and CoreDNS override were verified read-only.
- **Hosts lines:** written on all three nodes. `elitedesk-800` and `optiplex` passed `check`; the owner's output for `optiplex-tower` ended at the SSH prompt, but its apply succeeded.
- **CI pods:** `plan:images` prints `registry.rmwhs.com -> 10.43.27.133 (LAN path, ADR-0023)` (pipeline 98).
- **Pulls, before and after:**

  | | Cloudflare path | LAN path |
  |---|---|---|
  | `migrate` | 7 min | — |
  | `events` | repeated `short read` failures over 25 min | **20.5 s** |
  | `cases` (171 MB) | — | **58 s** |

- **Pushes:** no 524 since.

## Defects found and fixed (cluster health check, 2026-12-02)
- **Intermittent CronJob failures.** The cause was registry CPU starvation (100m request on a node at 79% CPU) combined with a 1 s JWKS fetch timeout, which produced `ERR_JWKS_TIMEOUT` / `UNAUTHORIZED` errors and an `audit-verify` timeout.
  - **Fix:** JWKS timeout 5 s and registry dev request 175m (the dev-quota maximum).
  - **Since the deploy:** `enrichment-timeouts`, `file-sweep` and `secret-expiry` all succeed. The daily `retention`, `audit-verify` and `auto-resolve` are still to be observed.

## Open (owner)
- **`trivy-operator`:** OOMKilled 354 times at 256Mi. Recommendations given: 768Mi–1Gi, exclude `gitlab-runner`, a concurrent-scan limit of 2.
- **Shared runner:** consider moving its jobs to the tower runner.
- **Prod:** at prod promotion, prod's OTel header, the MB-09 topic pass, and the MB-19 pull token.
