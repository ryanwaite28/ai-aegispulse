# Phase 9a3: every runtime on the k3d parity cluster, slice evidence

| | |
|---|---|
| Commit SHA | the commit adding this file (parent `6f6467d`) |
| Date (UTC) | 2026-11-30 19:35 |
| Environment(s) | local: k3d 5.9.0 (k3s v1.35.5), cluster `aegispulse-local`, recreated from clean state for this run |
| Verified by | agent (Claude), for owner review |
| Resulting status | Slice evidence only. Phase 9 stays IN PROGRESS; the homelab apply waits on MB-06 (re-run), MB-07…MB-11, MB-15, MB-16 |

`make k3d-up` brings the complete `k3d-local` overlay up on a throwaway cluster:
- the whole base with the shared `components/dev-sizing`;
- every runtime, ClamAV, the CronJobs and the edge objects;
- the data stores and all pre-rollout Jobs.

It uses the ADR-0015 node layout (worker server, tainted storage agent) and Pod Security `restricted`. A k3d-only RabbitMQ (`deploy/k8s/k3d-platform`) stands in for the shared platform broker and is configured by the same `init.sh` and generated grant tables as compose (ADR-0018). The Secrets are built in memory from the local `.env` by `scripts/dev/k3d_secrets.py render`: exactly the keys the manifests reference, with composed URLs rewritten to in-cluster hosts.

## Pre-rollout Jobs (order §5.3: topology → migrations → Deployments)
```text
rabbitmq init: done (0 topic permissions applied)        # users + vhost grants before the topology exists
job aegispulse-mongo-rs-init: mongo-rs-init: rs0 ready (attempt 1)
job aegispulse-topology: topology-assert: asserted 6 exchanges, 58 queues, 71 bindings
rabbitmq init: done (22 topic permissions applied)       # REQUIRE_TOPIC_PERMISSIONS=1 after the topology
job aegispulse-migrate-postgres: aegis-migrate: done
job aegispulse-migrate-mongo: (3 migrations up)
job aegispulse-buckets: buckets: done
job aegispulse-registry-bootstrap: (first PLATFORM_ADMIN created; FR-TEN-09)
```

## Runtimes (all `/readyz` via their readiness probes)
```text
NAME                        READY   WANT
aegispulse-cases            1       1
aegispulse-clamav           1       1
aegispulse-console          1       1
aegispulse-data-intel       1       1
aegispulse-doc-extraction   1       1
aegispulse-events           1       1
aegispulse-files            1       1
aegispulse-gateway          1       1
aegispulse-ingestion        1       1
aegispulse-orchestrator     1       1
aegispulse-registry         1       1
aegispulse-risk-scoring     1       1
aegispulse-scanner          1       1
```

Placement: every runtime is on `k3d-aegispulse-local-server-0` (the worker), and postgres, mongo, redis and objectstore are on `k3d-aegispulse-local-agent-0` (storage, tainted).

Node usage at rest (`kubectl top nodes`): server 462m / 3530Mi, agent 126m / 586Mi.

## Smoke (`make k3d-smoke`, port-forward; k3d has no `nginx-external` controller)
```text
smoke: gateway /readyz → 200
smoke: gateway JWKS → 200
smoke: console / → 200
```

## CronJobs end to end
Each CronJob gets a SERVICE token from registry, crosses the NetworkPolicies and calls one internal action (manual runs with `kubectl create job --from=cronjob/…`):
```text
file-sweep: ok    files.sweepOrphans          {"processedCount":0,…}
secret-expiry: ok ingestion.expirePreviousSecrets {"processedCount":0,…}
audit-verify: ok  cases.verifyAuditChain      {"processedCount":1,"valid":true}
enrichment-timeouts: scheduled run succeeded
```
Two scheduled `file-sweep` runs (19:15 and 19:30) failed with `DEPENDENCY_UNAVAILABLE`. They ran while files was not Ready (ClamAV was crash-looping, defect 2 below). The manual run after the fix succeeded. A non-zero exit failing the Job is the designed behaviour (spec: CronJob alerting).

## Defects found and fixed in this slice (all latent in 9a1, found only by running)
1. **`aegispulse-registry-bootstrap` could not start.** The bootstrap command boots the whole registry context, which needs `REDIS_URL` and `AMQP_URL`, as compose's `registry-bootstrap` has them.
   - The Job now references both from `aegispulse-registry-secrets` and sets `OTEL_SDK_DISABLED`.
   - Its NetworkPolicy allowed in-namespace egress only. The broker egress policy (renamed `aegispulse-jobs-broker-egress`) now selects the topology and bootstrap Jobs.
2. **ClamAV crash-looped.** The image's `/init` needs root: it chowns `/var/lib/clamav` and runs `sed -i` on `/etc/clamav/*.conf`.
   - The 9a1 manifest also used uid 100/101, while the image's `clamav` user is 1000.
   - A ConfigMap start script (`base/clamav/files/start.sh`) now writes the configs to `/tmp`, runs the initial freshclam and the freshclam daemon, and starts clamd as uid 1000 on a read-only root FS. It keeps the FR-FILE-05/13 520M stream limits.
   - Prototyped first in Docker with `--user 1000:1000 --read-only --cap-drop ALL`.
3. **The k3d-local overlay lacked Ingress host patches**, so the base placeholders were rejected.
4. **Store volume templates are immutable.** A cluster first created with prod-sized claims cannot be re-applied with dev sizes, so k3d was recreated.
   - This confirms the 9a checklist note "PVC sizes reviewed before the first apply (permanent)" applies to the homelab too.

## Also in this slice
- **`components/dev-sizing`:** the dev overlay's request, PVC and gateway-replica patches moved into a shared Kustomize component used by `overlays/dev` and `overlays/k3d-local`. The dev render is byte-identical before and after (`diff`).
- **Jobs:** `mongo-rs-init` retries inside the container (shown as "attempt N"), and `run_job` reports the log of the pod that succeeded.

## Not covered here (honest gaps)
- **The real ingress path:** `nginx-external`, Cloudflare, rate limits and body-size annotations are checked at the homelab apply (MB-11).
- **OpenObserve:** OTLP export is disabled on k3d (`OTEL_SDK_DISABLED`); telemetry is verified with MB-10.
- **The MVP E2E suite against k3d:** not run, because the suite targets the compose endpoints. The Phase 9 exit runs it against `rmwhs-dev.space`.
- **`scheduler-trigger` reports `version: dev`:** its tools-profile image is built without `GIT_SHA`. Cosmetic; Phase 10 CI builds pass the SHA.

## Review fixes (security-reviewer + architecture-reviewer, 2026-11-30), re-verified on a clean k3d cluster
Verdicts: **security** APPROVE WITH FIXES (3 major, 7 minor). **Architecture** DOES NOT CONFORM until its 1 blocker was fixed (plus 5 majors).

Running the system found the review's most serious issue was larger than reported: the security review read the migration source and believed PUBLIC EXECUTE was revoked. It was not.

| Finding | Fix | Runtime proof |
|---|---|---|
| A-blocker: dev quota smaller than dev limits | Quotas raised: dev 2 CPU / 6Gi / 20Gi, prod limits 24Gi. New `ci/lib/quota_check.py` compares the worst case (all pods + Jobs + CronJobs + one surge pod) with each quota | dev 1760m/5504Mi/19392Mi, prod 3070m/7904Mi/19776Mi, all within quota |
| **Pre-existing (ADR-0016): all 19 cross-tenant definer functions were PUBLIC-executable**, including `registry.add_service_account_secret` | Migrations ingestion V7, files V6, registry V9, cases V12, analytics V3 revoke *as the owner* | Before: `public-acl` 19/19 on k3d. After: 0/19, and 0 executable by `studio_reader` / `backup_reader`. Migration suite 26/26 with two new assertions. All 6 CronJobs still succeed |
| S-M3 / A-4: `studio_reader` read secret material | No `pg_read_all_data`; a new `afterMigrate__studio_reader_grants.sql` callback per schema grants column-level SELECT without hash/ciphertext/key/nonce columns; `lock_timeout` and `idle_in_transaction_session_timeout` defaults; `mcp: false` (lint); prod registration requires Cloudflare Access (`LIBREDB_PROD_ACCESS_GATED`) | Users visible across tenants with email; `password_hash`, `token_sha256`, `secret_hash`, `ciphertext` all `permission denied`; definer function and audit_log delete refused |
| S-M2 / A-5: any pod in `libredb-studio` could reach the stores | Allow narrowed to the Studio pods (`name=libredb-studio`, `instance=libredb`); lint allowlist of cross-namespace ingress; `register.sh` checks the live labels | Studio-labelled pod: postgres/mongo OPEN, redis BLOCKED. Another pod in `libredb-studio`: all BLOCKED |
| S-M1: no Pod Security on the dev/prod namespaces | `enforce/audit/warn: restricted` on both bootstrap Namespaces; lint requires it on every rendered Namespace | k3d namespace runs every workload under `restricted` |
| (found while fixing M1) the CI deployer cannot create Secrets, but the init scripts were Secrets in base | Moved to operator-applied `deploy/k8s/bootstrap/store-init` (MB-07) with fixed names; still byte-identical to compose (check 6) | Clean k3d run with store-init applied first: stores initialise |
| A-2, A-3: undeclared env vars / deploy sub-trees | §10.4 cluster-bootstrap block; §6.1 tree; `docs/steering/structure.md`; lint: `k3d-platform` never in dev/prod | lint-k8s green |
| A-6: Job names `-{sha}` in the spec vs fixed in manifests | Names fixed; rollouts delete-previous → apply → wait (spec, §9.3 step 5, Phase 10 checklist) | `make k3d-up` uses exactly that |
| A-8: Job egress to any AegisPulse pod | Restricted to the four stores on their ports | All Jobs complete on clean k3d |
| S-m2: Mongo admin password on argv | rs-init reads it from the environment inside `mongosh --nodb` | `rs0 ready (attempt 1)` |

The other minors are tracked as PROJECT.md Phase 9 "Review follow-ups" (9b/9c/Phase 10): egress precision, objects host WAF, the real-IP check, Infisical identity scoping, mirrored third-party images by digest, keyfile in memory, and npm in the final stage. The deployer keeps `persistentvolumeclaims` because the ClamAV signature PVC is standalone.

**Not run:** a k3d test that the migration-role defaults stop a Studio session from stalling Flyway (the defaults are set; the grants remain the enforcement).

### Suites for the review-fix commit
- `make lint` 0, `make typecheck` 0, `make test-unit` 0, `make lint-k8s` (checks 1–7 + quota) green.
- Integration (Testcontainers) per package:
  - contracts 5/5; `tests` 32/32 (Postgres migration suite 26/26, with the two new definer-function assertions);
  - ts-platform 28/28; events 32/32; files 21/21; ingestion 16/16;
  - Java `integrationTest` BUILD SUCCESSFUL; Python integration passed.
- **Two regressions from 9a2, found by these suites (CI runs no integration suites) and fixed:**
  1. `packages/ts-platform/tests/integration/env.ts` filled every `s3.json.tmpl` placeholder with random hex, so the new `__S3_BUCKET_PREFIX__` scoped every object-store identity to non-existent buckets. It now pins `aegispulse-local`.
  2. The py-platform readiness test hard-coded analytics "V2 current / V3 missing". It now derives the newest migration from disk.
- **Environment noise, recorded honestly:**
  - Docker Desktop was strained after the long k3d session: two containers were stuck in `Created`, and RabbitMQ containers missed their 30 s startup log wait. ts-platform and events each failed one full run this way and passed on the rerun (28/28, 32/32).
  - One ad-hoc run used Node 22 instead of the pinned 24 (undici `invalid content-length header`); files passed 21/21 on Node 24.

### Pipeline #61 (`5c1a3a6`) failed `check:guardrails`, then fixed
`ci/check-migrations.sh` treats each schema's existing `afterMigrate.sql` as immutable. The first version of the Studio grants appended to those five files. I had not run the guardrail locally before pushing.
- **Fix:** the five files are byte-identical to `main` again, and the grants live in a new named Flyway callback per schema, `afterMigrate__studio_reader_grants.sql`.
- **Proof that Flyway runs the named callback:** the Postgres migration suite now creates `studio_reader` (via `PG_STUDIO_PASSWORD`) and asserts:
  - it can select `registry.users(id, email)` and `cases.audit_log`;
  - `password_hash`, `secret_hash` and `ciphertext` are denied;
  - the definer function and `delete` are denied.

  Result: 27/27.
