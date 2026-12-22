# Architecture Decision Records

| ADR | Title | Status |
|---|---|---|
| [0001](0001-polyglot-service-boundaries.md) | Polyglot service boundaries | Accepted |
| [0002](0002-gateway-service-separation.md) | Single gateway and no datastore access outside owning services | Accepted |
| [0003](0003-rabbitmq-topology-retry-dlq.md) | RabbitMQ topology, retry tiers, and dead-letter registry | Accepted |
| [0004](0004-transactional-outbox.md) | Transactional outbox | Accepted |
| [0005](0005-flyway-schema-per-service.md) | Flyway SQL migrations, schema-per-service | Accepted |
| [0006](0006-kustomize-homelab-k3s.md) | Homelab k3s with Kustomize; AWS as reference | Accepted |
| [0007](0007-supply-chain-gitlab.md) | Supply chain and DevSecOps gates | Accepted |
| [0008](0008-severity-lineage-elevate-only.md) | Severity lineage, elevate-only | Accepted |
| [0009](0009-files-outside-broker.md) | Files out of the broker | Accepted |
| [0010](0010-identity-jwt-zero-trust.md) | Registry JWTs verified everywhere | Accepted |
| [0011](0011-object-store-selection.md) | S3-compatible object store selection (SeaweedFS) | Accepted |
| [0012](0012-secrets-infisical.md) | Infisical runtime secrets | Accepted |
| [0013](0013-gateway-nestjs-fastify.md) | Gateway framework: NestJS on the Fastify adapter | Accepted |
| [0014](0014-dev-prod-environments.md) | Dev and prod environments on one cluster, separated by domain | Accepted |
| [0015](0015-node-roles-storage-on-optiplex-tower.md) | Node roles: data stores on `optiplex-tower`, app compute on `optiplex` | Accepted |
| [0016](0016-enforced-rls-bypass-definer-functions.md) | Enforced RLS bypass: cross-tenant work only through SECURITY DEFINER functions | Accepted |
| [0017](0017-service-account-secret-reconciliation.md) | Registry reconciles SERVICE account secret verifiers at startup | Accepted |
| [0018](0018-broker-authenticated-producers.md) | Broker-authenticated producers: least-privilege publish grants and a consumer-side producer check | Accepted |
| [0019](0019-keyed-audit-hash-chain.md) | Keyed audit hash chain (HMAC-SHA256, key outside the database) | Accepted |
| [0020](0020-repository-and-branch-strategy.md) | Repository and branch strategy: `feature/project` → dev, fast-forward `main` → prod | Accepted |
| [0021](0021-libredb-studio-data-store-viewer.md) | LibreDB Studio as the read-only data-store viewer for dev and prod | Accepted |
| [0022](0022-ci-image-builds-kaniko.md) | CI image builds with kaniko from the maintained fork (buildah tried, rejected: AppArmor denies mounts) | Accepted |
| [0023](0023-internal-registry-path.md) | Internal registry path: `registry.rmwhs.com` over the LAN (split-horizon DNS + DNS-01 certificate) | Accepted |
| [0024](0024-ci-quality-reporting-shared-services.md) | CI quality reporting to the shared homelab SonarQube, DefectDojo and Allure (GitLab variables; in-cluster endpoints; reporting is not a gate) | Accepted |
| [0025](0025-ci-integration-tests-kubedock.md) | Integration suites in CI through kubedock (Testcontainers without a Docker daemon; dedicated namespace and ServiceAccount) | Accepted |
| [0026](0026-signed-promotion-record.md) | Signed promotion record: prod deploys only the digest set dev verified for the commit (cosign-signed, stored per commit; pipeline-rule guardrail) | Accepted |
| [0027](0027-ingestion-consumes-its-own-events-for-attachments.md) | Ingestion handles webhook attachments from its own queue `ingestion.attachments.q` (after the delivery, never inside the webhook request) | Accepted |
| [0028](0028-events-resolves-mentioned-entities-at-archive.md) | The events archive resolves mentioned entities when it stores an event | Accepted |
| [0029](0029-ntfy-uptime-kuma-platform-services.md) | ntfy and Uptime Kuma as cluster platform services (shared, own namespaces, storage node, access control on) | Accepted |
| [0030](0030-object-lifecycle-seaweedfs-worker-sidecars.md) | Object-store lifecycle enforced by SeaweedFS's own lifecycle worker (admin + `s3_lifecycle` worker sidecars in the object-store pod, loopback only) | Accepted |

New ADRs: copy `0000-template.md`, take the next number, and amend `PROJECT.md` in the same MR (`/new-adr`).
