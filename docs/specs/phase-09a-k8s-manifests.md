# Spec — Phase 9a: Kubernetes manifests (Kustomize base + overlays)

| | |
|---|---|
| Phase / slice | 9 / 9a (9a1 runtimes + edge + jobs; 9a2 data stores + tools image + store Jobs, k3d-verified; 9a3 runtimes on k3d + security review) |
| Requirements | PROJECT.md §5.1–§5.7, §5.9, §9.1–§9.3, §9.8; NFR-03, NFR-05, NFR-06, NFR-11, NFR-15; ADR-0006, ADR-0014, ADR-0015, ADR-0018, ADR-0020 |
| Owner runtime(s) | `deploy/k8s/`, `deploy/jobs/` (`aegispulse-tools`), `ci/lint-k8s.sh`, `ci/check-resource-budget.sh`, `scripts/dev/k3d.sh` |
| Status | 9a1 + 9a2 + 9a3 SOURCE-IMPLEMENTED and run on k3d: every runtime Ready, all pre-rollout Jobs, CronJobs end to end, smoke 200 ([9a2](../evidence/phase-09a2.md), [9a3](../evidence/phase-09a3.md)). `make lint-k8s` green. Pending: security + architecture review of 9a/9e; homelab apply after the MB steps |

## Scope
Kubernetes resources for every Phase 0–8 runtime, as Kustomize, validated without a cluster: `kustomize build | kubeconform -strict`, `trivy config`, the resource budget, and the cross-environment check. Nothing is applied to the homelab cluster in 9a. The first apply follows the owner's manual steps MB-07, MB-08, MB-09, MB-10, MB-11, MB-15 and MB-16.

## Layout
```
deploy/k8s/
  bootstrap/            # cluster-admin only (MB-07): Namespace, ResourceQuota, LimitRange, aegispulse-ci-deployer SA+Role+RoleBinding
    base/ · dev/ · prod/
  base/                 # everything the CI deployer may manage (no Namespace/Quota objects: its Role cannot)
    common/             # default-deny NetworkPolicy, allow-dns
    {component}/        # deployment|statefulset, service, serviceaccount, configmap, networkpolicy (+ pvc, pdb)
    cronjobs/ · jobs/ · ingress/
  overlays/dev/ · overlays/prod/ · overlays/k3d-local/
```

## Configuration split
- **`aegispulse-env-config`** (per overlay, `configMapGenerator`): the environment-specific keys. These are `AEGIS_ENV`, `JWT_AUDIENCE` (`aegispulse-dev` / `aegispulse`), `JWT_ISSUER`, `LOG_LEVEL`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAMESPACE`, `S3_ENDPOINT`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_BUCKET_PREFIX` (`aegispulse-dev` / `aegispulse-prod`), `PUBLIC_OBJECTS_URL` (`https://aegispulse-objects.rmwhs-dev.space` / `…rmwhs.com`) and `JWT_SIGNING_KEY_CURRENT_KID`.
- **`aegispulse-{component}-config`** (base): environment-agnostic keys, translated from compose with in-cluster names. Examples: `REGISTRY_URL=http://aegispulse-registry:8084`, `PG_HOST=aegispulse-postgres`, `CLAMAV_HOST=aegispulse-clamav`, the internal service URLs (§10.4), `PG_USER`, `SERVICE_CLIENT_ID`, feature flags.
- **Secrets:** only `secretKeyRef` to `aegispulse-{folder}-secrets`, which the Infisical Operator syncs in 9b. The keys are exactly the compose secret keys of that runtime. They are a subset of the folder in `deploy/infisical/secrets-catalog.yaml`, checked by `ci/lint-k8s.sh`. Cases adds `AUDIT_HMAC_KEYS` / `AUDIT_HMAC_KEY_ID` (catalog `external`, MB-16).
- Platform endpoints (OpenObserve OTLP, RabbitMQ inside `AMQP_URL`) are overlay values and are verified read-only at the first apply (MB-09, MB-10). They are not assumed from documentation.

## Workloads (§5.4)
- One Deployment, Service and ServiceAccount per runtime, with `automountServiceAccountToken: false`.
- Pod `securityContext`: `runAsNonRoot`, `seccompProfile: RuntimeDefault`. Container: `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, drop ALL, with an `emptyDir` at `/tmp`.
- Probes: liveness `/livez` (10 s × 3), readiness `/readyz` (5 s × 2), startup `/livez` (30 × 2 s; JVM 60 × 2 s).
- Requests and limits are the prod values from §5.4 in base. The dev overlay halves requests and keeps limits; `ci/check-resource-budget.sh` enforces NFR-03 per tier.
- Affinity: stateless pods get a preferred (weight 100) `node-role.kubernetes.io/worker=true`. ClamAV gets a required worker affinity (its PVC).
- Gateway: 2 replicas in prod with a PDB (`minAvailable: 1`), and 1 in dev with no PDB.
- Images: base names `aegispulse-{component}`; overlays map them to `registry.rmwhs.com/apps/aegispulse/{component}`. The committed tag is the non-`latest` placeholder `pending-ci`. The Phase 10 pipeline sets `@sha256:` digests (`kustomize edit set image`), and the prod lint refuses anything but digests at deploy time.

## NetworkPolicies (§5.7.5)
- `aegispulse-default-deny` (ingress + egress) and `aegispulse-allow-dns` in every namespace. The overlays are identical and contain no cross-namespace rule between dev and prod.
- **Ingress is the precise side.** Each component's `aegispulse-{component}-ingress` allows only its callers (§5.7.4) on its port. Examples: gateway and console ← `ingress-nginx`; registry ← every AegisPulse pod (JWKS, token issuance); cases ← gateway, orchestrator and scheduler CronJobs; risk-scoring ← orchestrator; clamav ← files; postgres ← ingestion, files, registry, cases, data-intel, migration Jobs and backup; and so on.
- **Egress:**
  - same-namespace AegisPulse pods; the precision comes from the receiving pod's ingress rule;
  - `rabbitmq` namespace :5672 for messaging runtimes;
  - `openobserve` namespace :5080 for all;
  - 0.0.0.0/0 :443 for ingestion and files only (SSRF guard in code);
  - ntfy for the orchestrator.
- The object store's in-cluster port is **8333** (SeaweedFS S3). §5.7.5's "9000" was compose's host mapping, corrected in PROJECT.md.

## Edge (§5.9)
Three Ingresses (`aegispulse-console`, `aegispulse-api`, `aegispulse-objects`) with `ingressClassName: nginx-external` and `ssl-redirect: "false"`.
- **API:** `limit-rps` and burst multiplier from `overlays/<env>/edge-options.yaml` (default 20 and ×3; `"0"` disables the ingress limit), `proxy-body-size 2m`. The SSE paths (Phase 17) get `proxy-buffering off` and `proxy-read-timeout 3600`.
- **Objects:** `proxy-body-size 100m`, `proxy-request-buffering off`.
- **Hosts:** each overlay names only its own environment's hosts.

## CronJobs (implemented jobs only; more land with their phases)
| CronJob | `JOB` | Schedule (UTC) |
|---|---|---|
| `aegispulse-cron-secret-expiry` | `ingestion-secret-expiry` | `7 * * * *` (hourly) |
| `aegispulse-cron-file-sweep` | `files-orphan-sweep` | `*/15 * * * *` |
| `aegispulse-cron-retention` | `files-retention` | `30 3 * * *` (daily) |
| `aegispulse-cron-enrichment-timeouts` | `cases-enrichment-timeouts` | `*/5 * * * *` |
| `aegispulse-cron-auto-resolve` | `cases-auto-resolve` | `15 4 * * *` (daily) |
| `aegispulse-cron-audit-verify` | `cases-audit-verify` | `45 1 * * *` (nightly; Sunday runs are full verifications, ADR-0019) |

Each CronJob runs `scheduler-trigger` with the SERVICE credentials (`aegispulse-scheduler-trigger-secrets`), with `concurrencyPolicy: Forbid`, `startingDeadlineSeconds: 300`, `successfulJobsHistoryLimit: 1` and `failedJobsHistoryLimit: 3`. A non-zero exit (including `failedCount > 0`) fails the Job, so CronJob alerting fires. Backups are 9d.

## Jobs (pre-rollout, §5.3, ordered topology → migrations → Deployments)
Job names are fixed (no `-{sha}` suffix), so their logs are easy to find. A Job's pod template is immutable, so every rollout (`make k3d-up` now, the Phase 10 pipeline later) runs **delete the previous Job (`--ignore-not-found`) → apply → wait for `complete`**. The CI deployer role allows `delete` on Jobs only (§5.7.1). `ttlSecondsAfterFinished: 86400` keeps the last run for a day.
| Job | Image | Notes |
|---|---|---|
| `aegispulse-mongo-rs-init` | `mongo:8.0.38` | Initiates the single-member `rs0` (member `aegispulse-mongo-0.aegispulse-mongo:27017`); a no-op once it exists. `backoffLimit: 6` |
| `aegispulse-migrate-postgres` | `aegispulse-migrate` (Flyway, all five schemas as `mig_*`) | `backoffLimit: 1`, `ttlSecondsAfterFinished: 86400` |
| `aegispulse-migrate-mongo` | `aegispulse-events` | `migrate-mongo up` as `mig_events`. The events image already ships `migrate-mongo` and its migrations, the same way the registry image runs its bootstrap command. `MONGO_MIGRATE_URI` is composed in the pod from `mongo.MONGO_MIG_EVENTS_PASSWORD` (`$(VAR)` expansion), so no new secret key |
| `aegispulse-topology` | `aegispulse-tools` (`topology`) | `topology-assert` as `aegis_topology`, `AMQP_URL` from the catalog reference key `rabbitmq.AMQP_URL_TOPOLOGY` (composed in Infisical, like the runtimes' `AMQP_URL`). Egress only to the `rabbitmq` namespace :5672. Broker grants are applied by MB-09 from the generated tables (ADR-0018), never by a Job |
| `aegispulse-buckets` | `aegispulse-tools` (`buckets`) | `aegispulse-{env}-*`, versioning on raw/backups, as the object-store admin identity. Prefix restricted to `aegispulse-(local|dev|prod)` |
| `aegispulse-registry-bootstrap` | `aegispulse-registry` (`bootstrap-platform-admin`) | first PLATFORM_ADMIN (FR-TEN-09, MB-15) |
| `aegispulse-seed` (dev only) | — | **Moved to 9c**, with `make env-reset ENV=dev`. The seed calls the public API, so it needs the deployed runtimes and the MB-15 platform admin, and its id state needs a durable home in-cluster |

**Design decision: `aegispulse-tools`** (`deploy/jobs`, workspace package `@aegispulse/cluster-jobs`; `deploy/docker/tools.Dockerfile`). One small Node image for the one-shot Jobs that no single runtime owns: topology and buckets. It is built like the Node services (`pnpm deploy --prod`, numeric non-root user, read-only root FS; largest layer 56 MB) and runs TypeScript with `tsx`, so there is no second build of the contracts scripts. A fixed dispatcher (`topology [--check] | buckets`) is the entrypoint, with no shell passthrough. Compose's `objectstore-init` uses the same image and script, which removed the run-time `pip install boto3`. It holds no secrets.

## Data stores (9a2)
- StatefulSets `aegispulse-{postgres,mongo,redis,objectstore}`, one replica each. Each has `nodeSelector: {dedicated: storage}` **and** the `dedicated=storage:NoSchedule` toleration from the first apply. Storage is a `local-path` `volumeClaimTemplate` (prod sizes 20/20/1/60 Gi, dev 5/5/1/15 Gi per §5.4) with `persistentVolumeClaimRetentionPolicy: Retain`.
- Requests and limits come from §5.4 (dev overlay: halved requests, same limits). Storage-tier totals: prod 650m / 1600Mi, dev 275m / 816Mi.
- **Security:** every store runs as the image's own numeric user (postgres 70, mongo 999, redis 999:1000, SeaweedFS 1000), with `runAsNonRoot`, `RuntimeDefault` seccomp, a read-only root FS, ALL capabilities dropped and `automountServiceAccountToken: false`. The k3d namespace enforces Pod Security `restricted`, and the stores pass it.
- **Config rendering:** the same templates compose uses.
  - Postgres and Mongo run their `docker-entrypoint-initdb.d` scripts. These are delivered as **Secrets** (`secretGenerator`), not ConfigMaps. They contain no secret values, only the names of the password variables, but trivy KSV-0109 flags such names in a ConfigMap, and a Secret holds the gate without an exception.
  - Redis and SeaweedFS render `redis.conf` / `s3.json` in a `render-config` init container (`alpine`, compose's `render.sh` unchanged) into a memory-backed `emptyDir`.
  - The bucket names in `s3.json.tmpl` are `__S3_BUCKET_PREFIX__-*`, so identities are scoped to that environment's buckets.
- **Copies:** the k8s copies live under `deploy/k8s/base/{store}/files/` (`common/files/render.sh`), because Kustomize's load restrictor forbids parent paths. `ci/lint-k8s.sh` check 6 fails if a copy differs from its compose original.
- **Mongo:** the keyfile is written `0400` to `/tmp` from the secret, in a subshell so the restrictive umask does not reach `mongod`. A headless Service gives the replica-set member a stable name.
- **Ingress (precise):**
  - postgres ← ingestion, files, registry, cases, data-intel, migrate-postgres, registry-bootstrap;
  - mongo ← events, migrate-mongo, mongo-rs-init (and itself);
  - redis ← ingestion, files, registry, risk-scoring;
  - objectstore ← files, ingestion, doc-extraction, events, data-intel, buckets Job and `ingress-nginx`.
  - Stores have no egress beyond DNS. The backup CronJobs (9d) join the postgres, mongo and objectstore lists.

## k3d parity (`make k3d-up` / `make k3d-down`)
- **Cluster:** `scripts/dev/k3d.sh` creates `aegispulse-local` with one server (labelled worker) and one agent (`dedicated=storage`, tainted), the ADR-0015 layout. It never touches `~/.kube/config`; its kubeconfig is `~/.cache/aegispulse/k3d-kubeconfig`.
- **Images:** `k3d image import` loads the `:local` images.
- **Secrets:** built from `.env` by `scripts/dev/k3d_secrets.py` through `docker compose config` in memory, then piped to `kubectl apply -f -` without being printed.
- **Apply order:** the stores, then the Jobs one by one.
- **Overlay:** `overlays/k3d-local` (namespace `aegispulse-local`, Pod Security `restricted`) is the whole base with `components/dev-sizing`, which `overlays/dev` uses too. It adds local env-config with OTLP disabled, `:local` images and `*.localhost` Ingress hosts.
- **Broker:** k3d gets its own RabbitMQ (`deploy/k8s/k3d-platform`, never applied to dev or prod), configured by compose's `init.sh` from the generated grants: users first, topic permissions after the topology Job.
- **Secrets:** `scripts/dev/k3d_secrets.py render` builds exactly the keys the render references, taking values from the matching compose service and rewriting composed URLs to in-cluster hosts.
- **`make k3d-smoke`** port-forwards the gateway and console (k3d has no `nginx-external` controller).
- **Observed:** on a brand-new pod, k3s's NetworkPolicy controller can refuse connections for a few seconds before its rules are programmed. The Jobs' retries (`backoffLimit`, Flyway `connectRetries`) absorb this.

## Validation (`ci/lint-k8s.sh`)
1. `kustomize build` each overlay and `bootstrap/{dev,prod}` → `kubeconform -strict -summary`. CRDs (`InfisicalSecret`) are checked by the schema catalog or skipped by kind, with the reason stated.
2. Cross-environment check: a dev render contains no `rmwhs.com` host, no namespace `aegispulse`, and no `aegispulse-prod` vhost or bucket; the prod render contains no `rmwhs-dev.space`, no `aegispulse-dev`; no `:latest` anywhere.
3. `trivy config --severity HIGH,CRITICAL --exit-code 1` on the renders.
4. `ci/check-resource-budget.sh` (NFR-03 per tier).
5. Secret keys referenced ⊆ catalog folder keys.
6. k8s init copies equal the compose originals.

## Tests / evidence (9a)
- `ci/lint-k8s.sh` output for dev, prod, bootstrap and k3d-local.
- 9a2: `make k3d-up` (stores + Jobs) with `kubectl get pods -o wide`, the Job logs and a NetworkPolicy negative test: [phase-09a2](../evidence/phase-09a2.md).
- 9a3: every runtime Ready (`/readyz`), CronJobs end to end, `make k3d-smoke`: [phase-09a3](../evidence/phase-09a3.md).
- Cluster evidence (placement on `optiplex-tower`, dev and prod pods) comes with the first real apply after the MB steps.

## Open items (owner, before the first apply)
- MB-07 (namespaces, quotas, deployer SAs via `deploy/k8s/bootstrap`).
- MB-08 (operator identities).
- MB-09 (broker grants from the generated tables).
- MB-10 (OpenObserve org, streams, token).
- MB-11 (Cloudflare hosts).
- MB-15 (first PLATFORM_ADMIN).
- MB-16 (audit HMAC keys).
- `kubectl` access from this workstation currently times out (K3S_CONTEXT §8, MB-14 `tls-san`). Read-only checks wait for it.
