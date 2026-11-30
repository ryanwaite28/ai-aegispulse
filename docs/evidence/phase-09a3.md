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
