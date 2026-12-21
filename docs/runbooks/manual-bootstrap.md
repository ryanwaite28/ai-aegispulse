# Manual bootstrap register

Some steps cannot (or must not) be automated by the AI agent or CI. They need a human with credentials the repository never holds: cluster-admin, Infisical org admin, Cloudflare, GitLab owner, or physical access to a node. This file is the single list of those steps. PROJECT.md §11 marks them with **🛑 MANUAL (MB-xx)**.

## Stop-and-direct protocol (for AI sessions and humans)
1. Before implementing a checklist item, check whether it, or anything it depends on, references an **MB-xx** step whose status here is not **DONE**.
2. If one is open: **stop**. Do not stub, fake, or work around it, and do not ask for the credential itself. Tell the operator:
   - which MB step is needed and why it blocks this work;
   - the exact commands and UI actions below;
   - what to report back. Report facts such as slugs, names, IDs and "done", **never secret values**.
3. After the operator confirms, run the step's **Verify** commands (read-only), update the status and evidence here, then continue.
4. Never paste a secret into a prompt, a doc, a commit, or a tool argument. Secrets go straight from the operator's terminal into Infisical or the cluster. When a step involves a login, report the result ("done") instead of pasting terminal output. If a secret is pasted by mistake, rotate it (it is in the conversation transcript even when the session log redacts it).

## Status
| ID | Step | Blocks | Owner | Status |
|---|---|---|---|---|
| MB-01 | Storage-node data SSD + node roles (ADR-0015) | Phase 9 data stores | cluster admin (node sudo) | **DONE** 2026-11-22 ([evidence](../evidence/platform-node-roles.md)) |
| MB-02 | Local OTLP header in `.env` | local traces (Phase 1 exit) | operator | **DONE** 2026-11-23 ([phase-01e](../evidence/phase-01e.md)) |
| MB-03 | Infisical CLI on the workstation + `svc_admin` login | MB-06 seeding, rotation | operator | **DONE** 2026-11-23 (CLI 0.45.14) |
| MB-04 | Confirm Infisical environment slugs; scope `svc_admin` | MB-06, all InfisicalSecret CRs | Infisical org admin | **DONE** 2026-11-23 (slugs `dev`/`prod`; `svc_admin` stays org admin — accepted homelab risk, see infisical.md) |
| MB-05 | Install the Infisical Kubernetes Operator | Phase 9 secret sync | cluster admin | **DONE** 2026-11-23 (chart `secrets-operator` 0.11.18, namespace `infisical-operator`; 8 CRDs, controller Available) |
| MB-06 | Seed Infisical folders + generated secrets (agent prepares, operator runs) | Phase 9 deploys | operator (with agent) | **DONE** 2026-11-23: dev and prod each `0 present, generated 60, deferred 43` (43 = 39 reference keys for Phase 9 + 4 external keys for their owners: OTLP token, Anthropic key, ntfy token, previous JWT key); optional check: a re-run dry run reports `would generate 0` |
| MB-07 | Create AegisPulse namespaces, quotas, default-deny, CI deployer SAs (§9.3 1–2) | MB-08, Phase 9 | cluster admin | **DONE** 2026-12-01: verified read-only in `aegispulse-dev` and `aegispulse`: namespaces (PSA `restricted`), quotas, LimitRanges, CI deployer RBAC, `aegispulse-{postgres,mongo}-initdb` (after the namespace fix; strays removed from `default`). Obsolete Kubernetes Auth SA/bindings deleted |
| MB-06b | Re-run the seeder per env: new generated keys (studio passwords) + `--references --broker-host …`; confirm a reference resolves in the UI (spec phase-09b) | MB-08, first store apply | operator | **DONE** 2026-11-30 (dev, prod; owner-reported) |
| MB-04b | Create Infisical project **AegisPulse Dev** (only environment `dev`), report its id; re-seed dev there and re-enter the dev owner values; afterwards delete the Development environment of project AegisPulse (ADR-0012 addendum 2026-12-01, `infisical.md`) | MB-08 dev | Infisical admin | **DONE** 2026-12-01: project AegisPulse Dev (`cd65a162-22ba-45c8-85d0-1443f87769e7`), re-seeded (63 generated, 49 references, references resolve), owner values re-entered, old Development environment of AegisPulse deleted (owner-reported) |
| MB-08 | Operator machine identities `aegispulse-operator-dev` / `-prod` (Viewer of their own environment's project only, Universal Auth; client secret written into `aegispulse-infisical-universal-auth` in the namespace; ADR-0012 addendum 2026-12-01) | Phase 9 secret sync | Infisical admin + cluster admin | **PARTIAL** 2026-12-01: both identities created with Universal Auth (`scripts/infisical/operator_identities.py`); **DONE** 2026-12-01: prod Viewer of AegisPulse, dev Viewer of AegisPulse Dev (its membership in AegisPulse removed); `aegispulse-infisical-universal-auth` present in both namespaces with keys `clientId`/`clientSecret` (verified by key names only). Sync verified at first deploy |
| MB-09 | RabbitMQ vhosts `aegispulse-dev`/`-prod`, per-service users, `aegis_topology` (§9.3 5) | Phase 9 | RabbitMQ admin | **DONE (dev)** 2026-12-01: users pass, plus the topic pass after the first topology Job (22 topic permissions; verified with `rabbitmqctl list_topic_permissions` and 6 exchanges). Prod topic pass at the first prod deploy. **Run again for dev 2026-12-08 (ADR-0027, `svc_ingestion` reads its own queues):** both passes done and verified read-only (vhost permissions equal the generated table; 24 topic permissions, the two new ones for `aegispulse.retry` and `aegispulse.dlx`). Prod: both passes at the release |
| MB-10 | OpenObserve org/streams + ingestion token into Infisical (§9.3 7) | Phase 9 observability | OpenObserve admin | **PARTIAL** 2026-11-30: org + ingestion token done (owner-reported); alerts load with `scripts/observability/load_alerts.py` once ntfy exists (Phase 18) and the metrics have data |
| MB-11 | Cloudflare tunnel hostnames + WAF on both zones (§9.3 6) | Phase 9/10 ingress | Cloudflare admin | **DONE** 2026-12-01 (no change needed): the six hostnames already reach ingress-nginx through the existing tunnel (each returns the nginx 404, verified from outside). Custom WAF rules not configured: free tier with the managed WAF, owner decision recorded in PROJECT.md §5.9; `scripts/cloudflare/edge.py` stays available |
| MB-12 | GitLab: protections, `dev`/`prod` environments, CI variables, schedules (§9.3 8) | Phase 10 pipeline | GitLab owner | **DONE** 2026-12-01, verified read-only. Protection: `feature/project` (Maintainers push, no force push), `main` (push No one, no force push), `v*` tags; ff-merge, and pipelines must succeed. Environments `dev`/`prod`. Variables: `AEGIS_DEPLOY_SA_TOKEN_DEV` (scope `dev`) and `_PROD` (scope `prod`), both protected and masked. GitLab CE has no protected environments: prod relies on the manual job, the protected branch and the scoped variable |
| MB-13 | cosign key pair in Infisical AegisPulse Dev `/ci`: `COSIGN_PRIVATE_KEY`, `COSIGN_PASSWORD`, `COSIGN_PUBLIC_KEY` (CI reads them, allowlisted); Infisical identity variables Protected in GitLab (§9.3 9, owner decision 2026-12-06) | Phase 10 sign/deploy | owner | **DONE** 2026-12-06 (owner-reported: all three in Infisical `/ci`; Infisical identity variables Protected in GitLab); first `sign:images` + verified deploy pending |
| MB-14 | k3s: upgrade the server to the agents' minor; add Tailscale IP to `tls-san` (K3S_CONTEXT §8) | cluster hygiene | cluster admin | **DONE** 2026-11-30 (`tls-san` includes the Tailscale IP; `kubectl get nodes` works without `--tls-server-name`; all nodes v1.36.3) |
| MB-15 | First `PLATFORM_ADMIN` in dev/prod (FR-TEN-09): set `PLATFORM_ADMIN_BOOTSTRAP_EMAIL` in Infisical `/registry`, re-run `seed.py` (adds the password), run the bootstrap Job at first deploy, then log in and change the password | Phase 9/10 first deploy | operator | **PARTIAL** 2026-11-30: bootstrap email set, seeder re-run (owner-reported); bootstrap Job + first login at first deploy |
| MB-16 | Infisical `/cases`: `AUDIT_HMAC_KEYS` (`dev-1:`/`prod-1:` + 32 random bytes, base64) and `AUDIT_HMAC_KEY_ID` per environment (ADR-0019). Generated once, **never regenerated or deleted**: entries signed with a key need it to verify | Phase 9 first deploy of cases | Infisical admin | **DONE** 2026-11-30 (dev, prod; owner-reported; never regenerate) |
| MB-17 | LibreDB Studio: enable seed connections once (shared release, owner confirms), then run `deploy/libredb/register.sh register dev` / `prod` after each environment's first apply (ADR-0021) | Phase 9 first apply (per env) | cluster operator | OPEN (Phase 9) |
| MB-18 | Build runner on `optiplex-tower` (ADR-0015 addendum): PriorityClass `ci-build-low`, a project runner tagged `aegis-build`, Helm release `gitlab-runner-build` | Phase 10 image builds at usable speed | cluster admin + GitLab owner | **DONE** 2026-12-01: PriorityClass `ci-build-low` (-100, Never); release `gitlab-runner-build` (chart 0.91.2) with the reviewed config. After a token exposure the owner registered a replacement: instance runner **#3** `aegis-build (optiplex-tower)` is online (tags `aegis-build`, untagged off) and runs the builds on `optiplex-tower`. The old runner **#2** is paused and should be deleted |
| MB-19 | Registry pull credentials: a GitLab deploy token (`read_registry`) per environment, entered in Infisical folder `/image-pull` (`IMAGE_PULL_USERNAME`, `IMAGE_PULL_TOKEN`) | every pod pulling `registry.rmwhs.com` images (first deploy) | GitLab owner + Infisical admin | **DONE (dev)** 2026-12-01: deploy token (rotated after an exposure) in `/image-pull`; `aegispulse-image-pull` synced as `kubernetes.io/dockerconfigjson` and used for pulls in pipeline 95. Prod at the first prod deploy |
| MB-20 | LAN registry path (ADR-0023): Cloudflare DNS token Secret, ClusterIssuer + Certificate, registry Ingress TLS patch, CoreDNS override, node `/etc/hosts` on every node | Phase 10 slice 10d (fast, reliable pushes and pulls) | cluster admin + Cloudflare owner | **DONE** 2026-12-01/02: Let's Encrypt cert (valid to 2027-03-01), Ingress TLS, CoreDNS override, and hosts lines on all 3 nodes. CI reports the LAN path; first pulls 20–58 s, previously 7 min or failing ([evidence](../evidence/phase-10abd.md)) |
| MB-21 | Dev smoke credentials: GitLab variables `E2E_PA_EMAIL` and `E2E_PA_PASSWORD` (the dev platform admin, after the MB-15 password change), scoped to environment `dev`, protected, password masked | `verify:dev:smoke` (Phase 10) | GitLab owner | **OWNER-REPORTED** 2026-12-06 (the new password after the MB-15 change); confirmed when `verify:dev:smoke` stops exiting 2 |
| MB-22 | CI reporting credentials (ADR-0024 + addendum): CI reads them from Infisical with the owner-provided machine identity. Remaining: give the identity read access to AegisPulse Dev, and move `SONARQUBE_TOKEN`/`DEFECTDOJO_API_KEY` out of the workload-synced `/sensitivity-scanner` into `/ci` (recommended; CI reads both folders) | `report:defectdojo`, `report:allure`, `sonarqube` (Phase 10) | Infisical admin | **DONE** 2026-12-06 (owner-reported): keys moved to `/ci`; CI confirms it reads from `/ci` the next time it fetches them from Infisical rather than a GitLab variable |
| MB-23 | GitLab ingress request-body limit: annotate `gitlab-public-ingress` (namespace `gitlab`) with `nginx.ingress.kubernetes.io/proxy-body-size: 100m`, in the GitLab manifest source so it persists | CI artifacts over 1 MB (scan reports, SBOMs) | cluster admin | **DONE** 2026-12-06: annotation `proxy-body-size: 100m` verified read-only on `gitlab-public-ingress`; `scan:images` re-run in pipeline 120. Keep it in the GitLab deploy source so a re-apply does not drop it |
| MB-24 | NetworkPolicy enforcement on node `optiplex`: `verify:dev:netpol` (pipeline 120) showed ingress policies are not enforced for pods on `optiplex` (every runtime there accepted an unknown pod; the data stores on `optiplex-tower` refused it). Check and restore the k3s network-policy controller on that node | NFR-07 isolation of the dev (and later prod) runtimes; `verify:dev:netpol` | cluster admin (node sudo) | **DONE** 2026-12-06 (owner: `systemctl restart k3s-agent` on optiplex, `KUBE-POD-FW` 0 → 749, nf_tables on both nodes). Confirmed by `verify:dev:netpol`: PASS with 18 forbidden connections refused in pipelines 154–164 while all dev runtimes ran on `optiplex` (the failing case of pipeline 120), and in 165–167 after they moved to `optiplex-tower` (probe on `optiplex`, so enforcement across nodes). Not covered by a test: a probe on the same node as the runtimes since the move, and the policies of namespace `aegispulse-ci-it` |
| MB-25 | CI integration namespace (ADR-0025): apply `deploy/bootstrap/ci-integration/resources.yaml` and upgrade the `gitlab-runner-build` release with `service_account_overwrite_allowed` | Phase 10 slice 10h (`test:integration:*` jobs, integration coverage in SonarQube) | cluster admin | **DONE** 2026-12-07: applied by the owner; verified read-only (the ServiceAccount can create pods, exec, services and secrets in `aegispulse-ci-it`; cannot list secrets there, create pods or read secrets in `gitlab-runner`, read anything in `aegispulse-dev`, create pods in `aegispulse`, or list nodes); runner release revision 2 carries `service_account_overwrite_allowed` and stayed `privileged = false`; pipeline 167 continued across the runner restart |
| MB-26 | Job cache for the `aegis-build` runner (ADR-0015 addendum 2026-12-07): apply `deploy/bootstrap/gitlab-runner-build/cache.yaml` (a 40 Gi local-path PVC and a weekly prune CronJob in `gitlab-runner`), then upgrade the `gitlab-runner-build` release (`cache_dir` and the PVC mount) | Phase 10: pipeline duration, the Trivy scan reuse of slice 10e | cluster admin | **DONE** 2026-12-08: applied by the owner (PVC, prune CronJob, runner revisions 3 and 4 with `helper_memory_limit = "2Gi"`); verified in pipeline 172 (`Successfully extracted cache`, 15 scans green, scan results reused) |
| MB-27 | Anthropic API key for the optional adjudicator: a workspace with a monthly spend limit, its key in Infisical AegisPulse Dev as `ANTHROPIC_API_KEY` | Phase 12 slice 12b2, dev opt-in only (nothing else waits for it) | Anthropic Console owner, Infisical admin | **OPEN** (optional) |
| MB-28 | ntfy for notifications (self-hosted, owner decision 2026-12-11): users, a publisher token per environment in Infisical as `NTFY_TOKEN`, the phone subscribed | Phase 14 slice 14a; possible only after MB-33 installs ntfy in the cluster | ntfy admin (owner), Infisical admin | **PARTIAL** 2026-12-21: dev done (owner). Verified read-only: users `ryanwaite28` (admin) and `aegispulse-dev` (write-only on `aegispulse-alerts-dev`), anonymous no access, `NTFY_TOKEN` synced into `aegispulse-orchestrator-secrets`; phone is an iPhone (upstream set, ADR-0029). Open: prod (at promotion) |
| MB-29 | Gateway broker access for SSE (Phase 17 slice 17a, FR-SSE-01): write `/gateway/AMQP_URL` with the seeder's `--references` run, and re-run MB-09 `topic` for the new `svc_gateway` read limits (ADR-0018 L-3) | the 17a dev deploy: without `AMQP_URL` the gateway does not start | Infisical admin, RabbitMQ admin (owner) | **DONE for dev** 2026-12-14: step 1 by the owner (seeder `--references`); verified read-only: `AMQP_URL` is a key of `aegispulse-gateway-secrets`. Step 2 applied by the agent with the owner's go-ahead, admin login from Infisical `/rabbitmq/RABBITMQ_ADMIN_*`: "26 topic permissions applied"; `rabbitmqctl list_topic_permissions -p aegispulse-dev` shows the two `svc_gateway-dev` lines of the generated table. Prod: both steps open |
| MB-30 | CI capacity on `optiplex-tower` (ADR-0015 addendum 2026-12-15): upgrade `gitlab-runner-build` to `concurrent: 5`, and lower the CPU requests of midpoint, DefectDojo uwsgi, Dependency-Track API and Nextcloud | moving the unit-test jobs to the `aegis-build` runner (pipelines 213–215 failed on the saturated worker) | cluster admin (Helm) | **PARTIAL** 2026-12-15, verified read-only. Done: runner `concurrent = 5`; Dependency-Track API 100m; Nextcloud 25m (owner's value). Not in effect: midpoint revision 12 **failed**, because the upgrade also set limits 1 CPU / 1 Gi, below its 2560 Mi memory request, so revision 11 (500m) still runs. DefectDojo moved to chart 1.9.77 (app 3.6.100) with uwsgi still at 200m. Tower requests are 3760m at rest, enough to proceed; the unit-test jobs are tagged. Pipeline 217: unit-test jobs on the tower, 132–269 s (were 1076–2847 s); a fifth CI pod waits up to about 3 min for CPU until midpoint and DefectDojo are lowered |
| MB-31 | Build runner helper CPU request 50m (ADR-0015 addendum 2026-12-15, verification) | each `aegis-build` job pod reserved 1000m, not 500m: the helper's request defaulted to its 500m limit; pipeline 221 had two scan pods unschedulable for 10 minutes | cluster admin (Helm) | **DONE** 2026-12-15 (owner; Helm revision 6). Verified read-only: the runner's config map has `helper_cpu_request = "50m"`, and the new runner pod rolled out. The first job pod afterwards had `build req=500m`, `helper req=50m`; pipeline 222 was green on the first try with no `FailedScheduling` |
| MB-32 | Pod metrics in the AegisPulse OpenObserve org: kubelet pod/container stats and kube-state-metrics restart/termination series for namespaces `aegispulse-dev` and `aegispulse`, shipped to org `aegispulse` (today they reach only the `default` org, or nowhere) | §9.7 alert `aegispulse-pod-restarts` and the Platform dashboard's pod panels (Phase 18 slice 18h) | cluster admin, OpenObserve admin | **OPEN** |
| MB-33 | Install ntfy and Uptime Kuma (ADR-0029): run `deploy/bootstrap/40-alerting-platform.sh apply`, complete the Uptime Kuma admin setup through a port-forward, then add the Cloudflare Tunnel hostnames `ntfy.rmwhs.com` and `uptime.rmwhs.com` | Phase 18 synthetic monitoring; before MB-28 and MB-10 alert loading | cluster admin, Cloudflare admin (owner) | **DONE** 2026-12-21: steps 1–2 by the agent (owner go-ahead), steps 3–4 by the owner (the tunnel's wildcard route already covers new subdomains). Verified from outside: `https://ntfy.rmwhs.com/v1/health` healthy, anonymous publish and read 403; `https://uptime.rmwhs.com/` redirects to the dashboard (admin exists) |
| MB-34 | Webhook health probe source (§9.7): tenant `platform-health`, its webhook source `health-probe`, and an Uptime Kuma push monitor; the three values in Infisical `/scheduler-trigger` | Phase 18: CronJob `aegispulse-cron-webhook-probe` sends nothing until they exist | platform admin (console), Uptime Kuma admin, Infisical admin (owner) | **OPEN** (dev now; prod at promotion) |

Infisical steps MB-03 to MB-06 and MB-08 are detailed in [infisical.md](infisical.md).

## MB-07 — Namespaces and CI deployer (Phase 9)
Scripted as idempotent `deploy/bootstrap/*.sh` in Phase 9 (§9.3 1–2). The operator runs them with cluster-admin. The agent never holds cluster-admin.
- **What it applies:** `kustomize build deploy/k8s/bootstrap/{dev,prod}`:
  - the Namespace with Pod Security `restricted`;
  - the ResourceQuota and LimitRange;
  - the CI deployer ServiceAccount, Role and RoleBinding;
  - the store init-script Secrets `aegispulse-{postgres,mongo}-initdb`. CI cannot create Secrets (§5.7.1), and the stores fail fast without them.
- **Report back:** "MB-07 done". The deployer tokens go straight into GitLab variables (MB-12), never through the agent.
- **Verify:** `kubectl get ns aegispulse aegispulse-dev`; `kubectl -n aegispulse-dev get sa aegispulse-ci-deployer`.

## MB-09 — RabbitMQ (Phase 9)
Script: `deploy/bootstrap/30-rabbitmq-grants.sh` (idempotent; tested against the k3d broker). It applies the generated tables `packages/contracts/generated/broker/{vhost,topic}-permissions.txt` (ADR-0018) with cluster naming:
- vhost `aegispulse-dev` / `aegispulse-prod`;
- users `svc_{runtime}` plus `aegis_topology`, **suffixed `-dev` in dev** (one RabbitMQ user cannot have two passwords);
- no tags for anyone, so no `impersonator` and no management login.

Passwords come only from the environment, through `infisical run`, so they are never printed or typed. `P` is the environment's Infisical project: dev `cd65a162-22ba-45c8-85d0-1443f87769e7`, prod `16d178ac-eebb-4295-9243-b52b04ff3286` (one project per environment, ADR-0012 addendum). The script refuses to set an empty password.

For each environment `E` (dev, then prod):
1. **Open the management API:** `kubectl -n rabbitmq port-forward svc/rabbitmq 25673:15672` in a second terminal, and pass `RABBITMQ_API=http://127.0.0.1:25673/api` to the script. Not local port 15672: the compose stack's own RabbitMQ listens there, and the script would then talk to the local broker and fail with 401 (seen 2026-12-14). The admin login is in Infisical `/rabbitmq/RABBITMQ_ADMIN_USERNAME` and `RABBITMQ_ADMIN_PASSWORD` (dev project, since 2026-12-14); the script reads `RABBITMQ_ADMIN_USER`, so map it: `infisical run … --path=/rabbitmq -- bash -c 'RABBITMQ_ADMIN_USER="$RABBITMQ_ADMIN_USERNAME" RABBITMQ_API=http://127.0.0.1:25673/api deploy/bootstrap/30-rabbitmq-grants.sh dev topic'`.
2. **Users and vhost permissions** (before the first deploy):
   `RABBITMQ_ADMIN_USER=<admin user> RABBITMQ_ADMIN_PASSWORD=<admin password, from the rabbitmq admin Secret into the variable> infisical run --projectId P --env=E --path=/rabbitmq -- deploy/bootstrap/30-rabbitmq-grants.sh E users`
3. **Topic permissions** (after the first deploy's topology Job has declared the exchanges):
   the same command with `topic` instead of `users`. It stops with "run the topology Job first" if the exchanges don't exist yet.

- **Report back:** "MB-09 users done for E", then "MB-09 topic done for E".
- **Verify** (agent, read-only): `rabbitmqctl list_permissions -p aegispulse-dev` and `list_topic_permissions` (names and regexes only) equal the generated tables.

## MB-10, MB-11, MB-12, MB-13
Follow PROJECT.md §9.3 steps 6–9. The agent prepares the scripts, manifests and variable lists, and the owner performs the action in the respective UI or CLI. Each step reports back only names and "done".

### MB-10 alerts: `scripts/observability/load_alerts.py`
Loads every alert in `deploy/observability/alerts/*.json` once per environment into the shared org `aegispulse` (API identifier `3Mr4ZiEbyNruC13fsaryZw6QUSm`, which is the script's default `--org`):
- each copy is named `<alert>-<env>`;
- its PromQL is scoped to that environment: service metrics (`aegispulse_*`, `http_*`) by `deployment_environment_name` (from `AEGIS_ENV`), broker metrics by `vhost`, pod metrics (`kube_*`) by `namespace`;
- a log alert (audit chain) is scoped by the records' `env` field, in the logs stream given by `--logs-stream` (default `default`: the services' OTLP logs land there unless the OTLP headers name a stream);
- alerts go to destination `aegispulse-ntfy-<env>`, which posts to that environment's ntfy topic.

The same run upserts the five dashboards of `deploy/observability/dashboards/` (once for the org, by title); their `env`, `vhost` and `namespace` variables select the environment in the UI.

The UI importer cannot read these files: they hold a list of alerts, and OpenObserve imports one alert at a time.

```bash
export O2_USER=<OpenObserve admin of org aegispulse> O2_PASSWORD=...      # your own shell
uv run python -I scripts/observability/load_alerts.py --env dev --ntfy-url https://<public ntfy host> --dry-run
uv run python -I scripts/observability/load_alerts.py --env dev --ntfy-url https://<public ntfy host>
```
- **Prerequisite:** ntfy, installed in Phase 18 if absent. OpenObserve's SSRF guard resolves the destination host, so it must be publicly resolvable.
- **Optional:** set `NTFY_TOKEN` in the same shell to add the `Authorization` header.
- **Exit 3:** an alert whose stream has no data yet (for example, before the first deploy, or `aegispulse-pod-restarts` before MB-32) is skipped. Rerun the script later; it is idempotent.

### MB-11: `scripts/cloudflare/edge.py`
Use a scoped API token with three permissions:
- Account › Cloudflare Tunnel › Edit;
- Zone › DNS › Edit, on `rmwhs.com` and `rmwhs-dev.space`;
- Zone › WAF › Edit, on the same two zones.

The script requires a remotely managed tunnel. A locally managed tunnel is refused with directions.

```bash
export CLOUDFLARE_API_TOKEN=...                                           # your own shell
uv run python -I scripts/cloudflare/edge.py --account-id <id> --tunnel-id <id>            # plan only
uv run python -I scripts/cloudflare/edge.py --account-id <id> --tunnel-id <id> --apply
```
- **Tunnel ingress:** the six hostnames use the same origin as `openobserve.rmwhs.com`; override with `--reference-host`. They are inserted before the catch-all.
- **DNS:** proxied CNAMEs point to the tunnel.
- **WAF (§5.9):** the rules are marked with an `aegispulse:` description.
- **Other settings are left alone:** other hostnames, DNS records and WAF rules are kept. A conflicting record of another type stops the run.

## MB-12 — GitLab protections, environments and the dev deployer token (Phase 10b)
Why: `deploy:dev` (ci/deploy.sh) deploys as the namespace-scoped CI deployer from MB-07. Its token is a **protected** variable, so the branch must be protected too.
1. **Protect branches** (apps/aegispulse → Settings → Repository → Protected branches):
   - `feature/project`: allowed to push = Maintainers, allowed to merge = Maintainers, force push off. Branch deletion is blocked by protection.
   - `main`: allowed to push = **No one**, allowed to merge = Maintainers, force push off.

   Then, under Settings → Merge requests:
   - merge method **Fast-forward merge**;
   - "Pipelines must succeed" on;
   - approvals: 1 (owner).

   Protect tags `v*` (Settings → Repository → Protected tags): create = Maintainers.
2. **Environments** (Operate → Environments): create `dev` and `prod`. Protected environments are a paid feature, and this instance is GitLab CE. Prod is guarded instead by the manual `deploy:prod` job on `main`/tags, the protected branch, and the protected variable scoped to `prod`.
3. **Dev deployer token**, minted from your own shell with cluster-admin. It is a bound token that expires in one year; rotation is in key-rotation.md G.
   ```bash
   kubectl -n aegispulse-dev create token aegispulse-ci-deployer --duration=8760h
   ```
   Paste the output straight into Settings → CI/CD → Variables → **Add variable**:
   - key `AEGIS_DEPLOY_SA_TOKEN_DEV`;
   - **Protected** on, **Masked** on;
   - environment scope `dev`;
   - "Expand variable reference" off.

   Don't paste it anywhere else.
4. **Prod later** (at the prod promotion): the same with `-n aegispulse`, key `AEGIS_DEPLOY_SA_TOKEN_PROD`, scope `prod`. Also the cosign variables (MB-13).
- **Report back:** "MB-12 done (dev)". Never the token.
- **Then:** the next `feature/project` pipeline shows `deploy:dev`, and the agent follows the first deploy read-only. After the topology Job, the owner runs the MB-09 topic pass.

## MB-30 — CI capacity on `optiplex-tower` (ADR-0015 addendum 2026-12-15)
**Why:**
- Pipelines 213–215 failed on CI load, not on code. A unit test ran 65× slower than on the workstation (5,555 ms against 85 ms), `test:node` took 42 minutes, and test containers timed out at start.
- The unit-test jobs still run on the shared runner, which lands them on the saturated worker `optiplex`. The tower is mostly idle (about 0.7 of 8 CPU used), but 4.9 CPU of it are *requested*, and requests are what run out (pipeline 205).
- This step makes room on the tower: a larger build runner, and smaller requests for four apps that use almost nothing. Limits are unchanged, so those apps still burst when busy.

**Steps** (from a machine with `KUBECONFIG=~/.kube/config`; each is one Helm upgrade that keeps every other value):
1. **Build runner, 3 → 5 concurrent jobs.** The values file in the repo is already updated:
   `helm upgrade gitlab-runner-build gitlab/gitlab-runner --version 0.91.2 -n gitlab-runner -f deploy/bootstrap/gitlab-runner-build/values.yaml`
2. **midpoint** (request 500m, measured 5m):
   `helm upgrade midpoint <the chart you installed it from> --version 0.1.0 -n midpoint --reuse-values --set resources.requests.cpu=100m`
3. **DefectDojo uwsgi** (request 200m, measured about 4m):
   `helm upgrade defectdojo <its chart, e.g. defectdojo/defectdojo> --version 1.9.73 -n defectdojo --reuse-values --set django.uwsgi.resources.requests.cpu=50m`
4. **Dependency-Track API server** (request 250m, measured 41m):
   `helm upgrade dependency-track <its chart, e.g. dependency-track/dependency-track> --version 2.10.0 -n dependency-track --reuse-values --set apiServer.web.resources.requests.cpu=100m`
5. **Nextcloud** (request 150m, measured 7m):
   `helm upgrade nextcloud <its chart, e.g. nextcloud/nextcloud> --version 9.4.6 -n nextcloud --reuse-values --set resources.requests.cpu=50m`
   - If these releases are managed from your own values files (GitOps or a platform repo), set the same keys there instead, so a later upgrade does not undo them.
   - The chart versions above are the installed ones (`helm list -A`, 2026-12-15).
6. **Check:**
   - `kubectl describe node optiplex-tower | sed -n '/Allocated resources/,/Events/p'` shows CPU requests about 0.8 CPU lower than before (4.9 CPU at rest with one CI job running).
   - The four pods are Running.

**Report back:** "MB-30 done", and any step you skipped or changed.

**Then (agent):**
- `test:node`, `test:python` and `test:java` get `tags: [aegis-build]`, pushed after this step so jobs never queue behind three slots.
- The agent then records the job pods' node, their durations against pipelines 213–215, `kubectl top node` during the run, and any `FailedScheduling` events in `aegispulse-ci-it`.

**Undo:**
- `helm rollback <release> -n <namespace>` for each release.
- `concurrent: 3` in the values file.
- Remove the three `tags` lines.


## MB-31 — Build runner: an explicit helper CPU request (ADR-0015 addendum 2026-12-15)
**Why:**
- A build-runner job pod has a helper container with a CPU *limit* of 500m but no *request*. Kubernetes then sets the request to the limit.
- Each job pod therefore reserves 1000m (build 500m + helper 500m), not the 500m the ADR budget assumed. Measured on a live pod, pipeline 221: `build req=500m`, `helper req=500m`.
- Five pods at once reserve 5 CPU on top of the tower's 3.3 CPU at rest, which is more than its 8.
- In pipeline 221, `scan:images: [cases]` and `[events]` waited "Insufficient cpu" until the runner's 10-minute `poll_timeout`, then failed as a system failure. The earlier `runner_system_failure` builds (pipelines 219, 220) are likely the same.
- The helper only moves files and archives caches. It keeps its 500m limit, so it still bursts.

**Steps** (from a machine with `KUBECONFIG=~/.kube/config`). The values file in the repo is already updated:
1. `helm upgrade gitlab-runner-build gitlab/gitlab-runner --version 0.91.2 -n gitlab-runner -f deploy/bootstrap/gitlab-runner-build/values.yaml`
2. Optional, the rest of MB-30: midpoint and DefectDojo uwsgi are still at their old requests (500m, 200m). Those notes are in MB-30.

**Report back:** "MB-31 done".

**Then (agent):** the agent checks a job pod's `helper` request (50m) and the next pipeline for `FailedScheduling` on the tower.

**Undo:** remove the `helper_cpu_request` line and run the same Helm upgrade.
## MB-29 — Gateway broker access for SSE (Phase 17 slice 17a)
**Why:**
- The gateway now consumes a per-pod feed for `GET /v1/stream` (FR-SSE-01). It connects as `svc_gateway` (dev: `svc_gateway-dev`) with `AMQP_URL` from the Infisical folder `/gateway`, which the seeder composes from `/rabbitmq/RABBITMQ_PASSWORD_GATEWAY` (a reference: no secret is copied). The gateway refuses to start without it, so the 17a commit is pushed only after this step.
- The broker user already exists (MB-09 users created every principal). The new part is its topic permissions: `svc_gateway` may bind its SSE queue to its contract keys only (ADR-0018 re-review L-3).

**Steps** (dev, then prod; `P` and the broker host as in MB-09 and infisical.md):
1. From the MB-03 shell: `uv run python -I scripts/infisical/seed.py --env dev --references --broker-host rabbitmq.rabbitmq.svc.cluster.local:5672`. It rewrites the reference keys only and prints names, never values.
2. Topic permissions: with the management API port-forwarded as in MB-09 (local port 25673, not 15672), run the MB-09 `topic` command; the admin login comes from Infisical `/rabbitmq` (see MB-09 step 1).
3. Prod the same way with `--env prod` (the seeder asks you to type `prod`), when prod is next deployed.

**Report back:** the seeder's summary line and "MB-29 topic done for dev". Never a value.

**Verify** (agent, read-only): `/gateway/AMQP_URL` exists in AegisPulse Dev (name only); `rabbitmqctl list_topic_permissions -p aegispulse-dev` shows the two `svc_gateway-dev` lines of `packages/contracts/generated/broker/topic-permissions.txt`.

## MB-32 — Pod metrics in the AegisPulse OpenObserve org (Phase 18 slice 18h)
**Why:** the alert `aegispulse-pod-restarts` and the Platform dashboard read pod metrics from org `aegispulse` (identifier `3Mr4ZiEbyNruC13fsaryZw6QUSm`). Found 2026-12-17, read-only: the cluster collector `openobserve-collector/openobserve-collector-agent` (DaemonSet) sends kubelet stats and pod logs to org `default` only, and kube-state-metrics (`kube-system/kube-state-metrics:8080`) is not shipped to OpenObserve. The services' own logs and metrics already reach org `aegispulse` (slices 18f, 18g).

**What is needed in org `aegispulse`**, only for namespaces `aegispulse-dev` and `aegispulse`:
- kubelet stats `k8s_pod_cpu_limit_utilization` and `k8s_pod_memory_limit_utilization`, with `k8s_namespace_name` and `k8s_pod_name`;
- kube-state-metrics `kube_pod_container_status_restarts_total` and `kube_pod_container_status_last_terminated_reason`, with `namespace` and `pod`.

**Suggested way** (your platform, your choice):
1. Kubelet stats: in the agent collector, a second metrics pipeline with the same `kubeletstats` receiver, a filter that keeps only `k8s.namespace.name` matching `^aegispulse(-dev)?$`, and an `otlphttp` exporter to `http://openobserve-openobserve-standalone.openobserve.svc.cluster.local:5080/api/3Mr4ZiEbyNruC13fsaryZw6QUSm/` with an ingestion credential of org `aegispulse`.
2. kube-state-metrics: scrape it **once** (one collector replica, not the DaemonSet, or every node would send the same series), keep the two metric names and the two namespaces, and export to the same org.

**Report back:** "MB-32 done", and the metric names as they appear in org `aegispulse` if they differ from the list above. Never a credential.

**After it:** the operator reruns `load_alerts.py` for each environment; it exits 0 instead of 3 once `kube_pod_container_status_restarts_total` has data.

## MB-28 — ntfy topic and token for notifications (Phase 14; done after Phase 18 installs ntfy)
**Owner decision, 2026-12-11:** ntfy is self-hosted in the cluster (not the public ntfy.sh server). Phase 18 deploys it with access control on (unknown users denied). This step cannot be done before that deployment exists.

**Why:**
- The orchestrator pushes notifications (case escalations, restricted events, quarantined files, paused connectors, dead-letter spikes, a broken audit chain, drift) to ntfy. It needs the server's address, a topic and an access token; the agent never holds the token.
- Until this is done the orchestrator validates notification requests, counts them and sends nothing.

**Steps** (checked 2026-12-21 against the deployed ntfy v2.38.1). Each `ntfy user add` asks for the password twice. Type it there; never on the command line.
1. Create your own admin user, which you'll log in with on the phone: `kubectl -n ntfy exec -it deploy/ntfy -- ntfy user add --role=admin <you>`.
2. Create the dev publisher and limit it to the dev topic:
   - `kubectl -n ntfy exec -it deploy/ntfy -- ntfy user add aegispulse-dev`. Use any long random password; the token replaces it.
   - `kubectl -n ntfy exec deploy/ntfy -- ntfy access aegispulse-dev aegispulse-alerts-dev write-only`.
3. Create its token: `kubectl -n ntfy exec deploy/ntfy -- ntfy token add --label=orchestrator-dev aegispulse-dev`. The token starts with `tk_`; copy it straight into step 4.
4. In Infisical, project AegisPulse Dev, environment Development, folder `/orchestrator`, add `NTFY_TOKEN` with that token.
5. On your phone, install the ntfy app.
   1. Add the server `https://ntfy.rmwhs.com` and log in as your user from step 1.
   2. Subscribe to `aegispulse-alerts-dev`.
   3. Android only: the app's instant delivery works without anything else. On an iPhone, tell the agent: instant delivery there needs `upstream-base-url` (ADR-0029).
6. Prod, when it is promoted: the same with user `aegispulse-prod`, topic `aegispulse-alerts`, the AegisPulse Prod project, environment Production.

**Report back:** "MB-28 done for dev". Never the token.

**After it:** the agent sets `NTFY_URL=http://ntfy.ntfy.svc.cluster.local` and `NTFY_TOPIC` in the overlay and maps `NTFY_TOKEN` from the Infisical-managed Secret. The orchestrator's egress to ntfy already exists (ADR-0029, pipeline 245). The agent then verifies one push to the phone.

## MB-27 — Anthropic API key for the adjudicator (Phase 12 slice 12b2, optional)
**Why:**
- The scanner's adjudicator is off everywhere by default. Dev may switch it on (PROJECT.md NFR-18: opt-in, budget USD 2). It then needs an API key, which the agent never holds.
- The scanner counts its spend in memory, so the count starts again when the pod restarts. The spend limit of the provider workspace is the limit that always holds.

**Steps:**
1. In the Claude Console, create a workspace for AegisPulse dev and set its monthly spend limit to USD 2.
2. Create an API key in that workspace.
3. In Infisical, project AegisPulse Dev, add the secret `ANTHROPIC_API_KEY` with that key in the folder the scanner's secrets are read from.

**Report back:** "MB-27 done", the workspace's name and the spend limit you set. Never the key.

**After it:** the agent adds the dev opt-in in one slice (the flag and `SCANNER_LLM_MONTHLY_BUDGET_USD=2` in the dev overlay, the key from the Infisical-managed Secret, egress to the provider on 443 for the scanner only) and verifies one adjudicated scan on dev.

## MB-26 — Job cache for the `aegis-build` runner (Phase 10, ADR-0015 addendum 2026-12-07)
**Why:**
- Neither runner has a cache backend. Every `cache:` in `.gitlab-ci.yml` is saved inside the job pod and lost with it (pipeline 167: "Cache file does not exist" on every key).
- Effects: the Trivy database is downloaded 15 times per pipeline, unchanged images are rescanned (the reuse of slice 10e keeps its results in a cache), and SonarQube, Gradle and the scanner are fetched again by every job.
- All job pods of this runner run on `optiplex-tower`, so one volume mounted at `/cache` is enough. There is no object store and no credential in this step.

**What it creates:**
- PVC `aegis-build-cache` in `gitlab-runner` (local-path, 40 Gi requested; it binds on the storage node, on the data SSD).
- CronJob `aegis-build-cache-prune` (Sundays 04:17 UTC): deletes cache archives not written for 14 days.
- Two runner settings: `cache_dir = "/cache"` and the PVC mounted at `/cache` in every job pod of this runner.

**Steps** (run them while no pipeline is running: the upgrade restarts the runner's manager pod):
1. Apply the volume and the prune job:
   ```bash
   KUBECONFIG=~/.kube/config kubectl apply -f deploy/bootstrap/gitlab-runner-build/cache.yaml
   ```
2. Upgrade the runner:
   ```bash
   KUBECONFIG=~/.kube/config helm upgrade --install gitlab-runner-build gitlab/gitlab-runner --version 0.91.2 \
     -n gitlab-runner -f deploy/bootstrap/gitlab-runner-build/values.yaml
   ```

**Verify (read-only, the agent runs these after the next pipeline):**
```bash
kubectl get pvc aegis-build-cache -n gitlab-runner          # Bound, and its PV's node is optiplex-tower
kubectl get cronjob aegis-build-cache-prune -n gitlab-runner
```
- In a job log of this runner: "Checking cache for … Successfully extracted cache" on the second pipeline, not "Cache file does not exist".
- `scan:images` of an unchanged image reports a reused result.

**To undo:** remove the two settings from the values file, upgrade the runner, then delete the CronJob and the PVC.

**Report back:** "MB-26 done".

## MB-25 — CI integration namespace and ServiceAccount (Phase 10 slice 10h, ADR-0025)
**Why:**
- The integration suites use Testcontainers. In CI their containers run as pods that kubedock creates from inside the test job, so that job needs permission to create pods somewhere.
- That permission is confined to one empty namespace and one ServiceAccount that only the `aegis-build` runner may hand out. No other CI job gains any Kubernetes permission.

**What it creates:**
- Namespace `aegispulse-ci-it` (Pod Security `baseline`), with a ResourceQuota (40 pods, 4 CPU / 8 GiB requests, 20 GiB memory limits), a LimitRange and three NetworkPolicies: default deny, traffic inside the namespace plus DNS, and ingress from pods in `gitlab-runner`.
- ServiceAccount `aegispulse-ci-it` in `gitlab-runner`, bound to Role `kubedock` in `aegispulse-ci-it` (pods, pods/log, pods/exec, services, configmaps, secrets).
- No standing secret: the job creates a registry pull Secret from its own job token and deletes it when it ends.

**Steps:**
1. Apply the manifests:
   ```bash
   KUBECONFIG=~/.kube/config kubectl apply -f deploy/bootstrap/ci-integration/resources.yaml
   ```
2. Upgrade the build runner so it may assign that ServiceAccount (the values file gained one line, `service_account_overwrite_allowed`):
   ```bash
   KUBECONFIG=~/.kube/config helm upgrade --install gitlab-runner-build gitlab/gitlab-runner --version 0.91.2 \
     -n gitlab-runner -f deploy/bootstrap/gitlab-runner-build/values.yaml
   ```

**Verify (read-only, the agent runs these):**
```bash
kubectl auth can-i create pods -n aegispulse-ci-it --as system:serviceaccount:gitlab-runner:aegispulse-ci-it   # yes
kubectl auth can-i create pods -n gitlab-runner    --as system:serviceaccount:gitlab-runner:aegispulse-ci-it   # no
kubectl auth can-i get secrets -n aegispulse-dev   --as system:serviceaccount:gitlab-runner:aegispulse-ci-it   # no
kubectl get resourcequota,limitrange,networkpolicy -n aegispulse-ci-it
```

**Report back:** "MB-25 done". Nothing else; there is no credential in this step.

## MB-24 — NetworkPolicy enforcement on `optiplex` (Phase 10, NFR-07)
**Evidence:** `verify:dev:netpol` in pipeline 120 ran its probe on `elitedesk-800`.
- **Accepted (must have refused):** all 13 runtime Services on `optiplex` (gateway, console, cases, events, files, ingestion, orchestrator, registry, risk-scoring, scanner, doc-extraction, data-intel, clamav).
- **Refused:** every data store on `optiplex-tower`, and the internet.

Every policy names its allowed sources explicitly; there are no allow-all rules. So the k3s network-policy controller (kube-router) is not enforcing ingress on `optiplex`.

**Checks:** run these on `optiplex`, and for comparison on `optiplex-tower`. They print no secrets; don't paste the whole `config.yaml`, which holds the join token.
```bash
sudo grep -n -E 'disable-network-policy|flannel-backend|disable:' /etc/rancher/k3s/config.yaml /etc/systemd/system/k3s*.service 2>/dev/null
sudo iptables-save | grep -c 'KUBE-NWPLCY'      # compare the count with optiplex-tower
sudo iptables-save | grep -c 'KUBE-POD-FW'
sudo journalctl -u k3s-agent --since '2 days ago' | grep -i -E 'network ?polic|netpol|kube-router' | tail -n 20
```
**Likely fixes:**
- **Disabled controller:** remove `disable-network-policy`, then `sudo systemctl restart k3s-agent`.
- **Rules missing:** restart `k3s-agent` on `optiplex`. That rebuilds the kube-router chains.

Afterwards, re-run the job `verify:dev:netpol`. It now prints each failing target's node.

**Report back:** the two `grep -c` counts for each node, and "MB-24 done" once `verify:dev:netpol` passes.

## MB-23 — GitLab ingress request-body limit (Phase 10)
**Why:**
- **Current limit:** `gitlab-public-ingress` (class `nginx-external`) sets no `proxy-body-size`, so ingress-nginx applies its **1 MB** default to every request to `gitlab.rmwhs.com`.
- **Effect:** runner artifact uploads above 1 MB fail with `413 Payload Too Large`. `scan:images` (Trivy reports plus 15 CycloneDX SBOMs) failed this way in pipelines 112 and 113, so its reports were lost and DefectDojo can't receive them.
- **Value:** Cloudflare caps bodies at 100 MB anyway, so 100m matches the outer limit.

**Steps:**
1. Add the annotation `nginx.ingress.kubernetes.io/proxy-body-size: "100m"` to the Ingress `gitlab-public-ingress` in namespace `gitlab`. Put it in the source you deploy GitLab from (Helm values or manifest), so a re-apply keeps it.
2. To apply it immediately (the source change must follow, or the next re-apply removes it):
   ```bash
   KUBECONFIG=~/.kube/config kubectl -n gitlab annotate ingress gitlab-public-ingress \
     nginx.ingress.kubernetes.io/proxy-body-size=100m --overwrite
   ```

**Report back:** "MB-23 done". The agent verifies the annotation read-only and checks that the next `scan:images` uploads its artifacts.

## MB-22 — CI reporting credentials (Phase 10, ADR-0024 + addendum)
**Status:** CI fetches its credentials from Infisical with the machine identity the owner added as GitLab instance variables (`INFISICAL_UNIVERSAL_AUTH_CLIENT_ID`/`_SECRET`). No separate GitLab copies are needed.

**Remaining:**
1. **Read access:** the identity needs read access to project **AegisPulse Dev** (`cd65a162-…`), environment `dev`. The keys are read from:
   - `/ci` or `/sensitivity-scanner`: `SONARQUBE_TOKEN`, `DEFECTDOJO_API_KEY`;
   - `/testing`: `ALLURE_SECURITY_USER`, `ALLURE_SECURITY_PASS`.
2. **Recommended: move the two keys** (`SONARQUBE_TOKEN`, `DEFECTDOJO_API_KEY`) from `/sensitivity-scanner` to a new folder `/ci`. `/sensitivity-scanner` is synced as a whole into the scanner pod's Secret (`aegispulse-sensitivity-scanner-secrets`), so CI credentials currently sit in an application namespace. CI finds them in either folder and logs a notice while they are still in the old one.
3. **Optional, after the move:** rotate both keys.

**Report back:** "MB-22 done". The agent confirms it from the next `report:*` and `sonarqube` job logs, which name the folder a key came from, never its value.

## MB-13 — cosign signing keys (Phase 10, §9.3 step 9; owner decision 2026-12-06: key in Infisical)
**Why:** CI signs every image, and `ci/deploy.sh` verifies each digest against the public key before applying; dev and prod both refuse unsigned digests. All three values live in Infisical, which handles multi-line values. CI reads them with `ci/lib/infisical_secrets.py` (allowlisted in `ci/secrets.tsv`) straight into cosign's environment (`--key env://COSIGN_PRIVATE_KEY`). They are never written to disk, put in argv, or logged.

**Steps:**
1. **Key pair** (on your Mac):
   ```bash
   brew install cosign
   mkdir -p ~/aegis-cosign && cd ~/aegis-cosign
   cosign generate-key-pair        # asks for a password twice -> cosign.key (encrypted private key), cosign.pub
   ```
2. **Infisical** AegisPulse Dev → environment `dev` → folder `/ci`:
   - `COSIGN_PRIVATE_KEY`: the whole multi-line contents of `cosign.key`;
   - `COSIGN_PASSWORD`: the password.
3. **Public key:** `COSIGN_PUBLIC_KEY` in the same folder (the contents of `cosign.pub`; not secret). Then delete the local private key: `rm -P ~/aegis-cosign/cosign.key && rm -r ~/aegis-cosign`.
4. **GitLab Admin** → Settings → CI/CD → Variables: set **Protected** on `INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` and `INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET`. Only protected refs (`feature/project`, `main`, `v*`) may then fetch the signing key, and every job that uses Infisical already runs on them.
5. **No `COSIGN_*` variables in GitLab:** delete any you created.

**Report back:** "MB-13 done". The agent adds the signing job (`sign:images`) and makes the deploy verify every digest. Never paste the key or the password.

**ZAP (no manual step).** The DAST job builds its own throwaway dev tenant and account each run with the MB-21 platform-admin login, the same way the smoke harness does. It needs no separate scanner credentials. Prod gets only a passive baseline, without credentials.

## MB-21 — Dev smoke credentials (Phase 10)
Why: `verify:dev:smoke` runs the E2E and security suites against the dev gateway after every deploy (`ci/smoke.sh dev`). The harness logs in as the platform admin to build an isolated test world (fresh tenants and users each run).
1. **MB-15 first:** sign in to dev as the bootstrap platform admin (`POST https://aegispulse-api.rmwhs-dev.space/v1/auth/login`, email and initial password from Infisical **AegisPulse Dev → `/registry`**). Change the password (`/v1/auth/password`).
2. **GitLab** apps/aegispulse → Settings → CI/CD → Variables, each with environment scope `dev` and **Protected** on:
   - `E2E_PA_EMAIL`: the platform admin's email;
   - `E2E_PA_PASSWORD`: the **new** password, also **Masked**. If GitLab refuses to mask it because of its characters, pick a password it can mask.
- **Report back:** "MB-21 done". Never the password.
- **Until then:** `verify:dev:smoke` exits 2, which shows as an allowed failure (orange) rather than a pass.

## MB-20 — LAN registry path (Phase 10d, ADR-0023)
Why: pushes and pulls currently cross Cloudflare and the home uplink. That caused 524 upload timeouts (pipeline 94) and a 7-minute pull of one image (pipeline 95). This makes `registry.rmwhs.com` resolve to ingress-nginx inside the homelab, with a valid certificate. Nothing changes for outside traffic.
**One command:** `KUBECONFIG=~/.kube/config deploy/bootstrap/registry-lan/registry-lan.sh apply [--ssh-user USER] elitedesk-800 optiplex optiplex-tower`.
- It prompts for the Cloudflare token without echo, or reads it from `CF_DNS_TOKEN`, and never takes it as an argument.
- It runs steps 1–5 below idempotently, then `check`.
- `check` and `undo` take the same operands. The manual steps follow for reference.
1. **Cloudflare API token:** dash.cloudflare.com → My Profile → API Tokens → Create token → template **Edit zone DNS**, Zone Resources: include **rmwhs.com** only. Put it straight into the cluster from your own shell:
   `kubectl -n cert-manager create secret generic cloudflare-dns-token --from-literal=api-token='<token>'`
2. **Issuer and certificate:**
   `kubectl apply -f deploy/bootstrap/registry-lan/cluster-issuer.yaml -f deploy/bootstrap/registry-lan/certificate.yaml`
   Wait for `kubectl -n gitlab get certificate registry-rmwhs-com` to show **READY True**, usually 1–3 minutes (DNS-01 propagation).
3. **TLS on the registry Ingress**, keeping plain HTTP for the tunnel (no redirect):
   `kubectl -n gitlab patch ingress gitlab-registry-ingress --type json --patch-file deploy/bootstrap/registry-lan/registry-ingress-patch.json`
4. **Pods:** `kubectl apply -f deploy/bootstrap/registry-lan/coredns-custom.yaml`, then `kubectl -n kube-system rollout restart deploy/coredns`.
5. **Nodes:** on **each** of elitedesk-800, optiplex and optiplex-tower, from a checkout of this repo, with the ClusterIP from `kubectl -n ingress-nginx get svc external-nginx-ingress-nginx-controller -o jsonpath='{.spec.clusterIP}'` (`10.43.27.133` on 2026-12-01):
   `sudo deploy/bootstrap/registry-lan/node-hosts.sh apply 10.43.27.133 && deploy/bootstrap/registry-lan/node-hosts.sh check 10.43.27.133`
   The check must print `ok`.
- **Report back:** "MB-20 done" plus the three check lines. Never the token.
- **Then (agent):** the next pipeline's `plan:images` should print `LAN path`. The agent records push and pull timings as 10d evidence.
- **Undo:** `sudo node-hosts.sh remove` on each node; `kubectl -n kube-system delete configmap coredns-custom` and restart CoreDNS. The TLS on the Ingress can stay, because it is harmless with the tunnel.
- **Renewal:** cert-manager renews automatically 30 days before expiry. If the DNS token is revoked, renewal fails, so rotate it in the Secret (key-rotation.md G).

## MB-19 — Registry pull credentials (Phase 10b, first deploy)
Why: the project is `internal`, so `registry.rmwhs.com/apps/aegispulse/*` refuses anonymous pulls. The first `deploy:dev` stopped at the topology Job with `403 Forbidden`. The operator renders a `kubernetes.io/dockerconfigjson` Secret `aegispulse-image-pull` from Infisical folder `/image-pull`, and every AegisPulse ServiceAccount references it (`components/image-pull`).
1. **GitLab:** apps/aegispulse → Settings → Repository → **Deploy tokens** → Add token:
   - name `aegispulse-pull-dev`;
   - expiry one year;
   - scope **`read_registry` only**.

   Copy the username and token; the token is shown once.
2. **Infisical,** project **AegisPulse Dev**, environment Development:
   - create folder `/image-pull`;
   - add `IMAGE_PULL_USERNAME` (the deploy token's username) and `IMAGE_PULL_TOKEN` (the token).

   Type both into the UI only, never into chat.
3. **Prod later:** a separate token `aegispulse-pull-prod` in project **AegisPulse**, environment Production. Separate tokens can be revoked separately.
- **Report back:** "MB-19 done (dev)". The agent then re-runs the deploy and checks that `aegispulse-image-pull` exists (type only, never contents).
- **Rotate:** create a new deploy token and replace both values. The operator resyncs within 60 s. Revoke the old token in GitLab.

## MB-18 — Build runner on `optiplex-tower` (Phase 10, ADR-0015 addendum, ADR-0022)
Why: the shared runner runs all 15 image builds next to lint and test jobs on the busy nodes, which took 22–35 min per image. The tower has 8 vCPU / 31 GiB, mostly idle. Build pods run there at the lowest priority, so the data stores always win.
1. Apply the PriorityClass (cluster-scoped): `kubectl apply -f deploy/bootstrap/gitlab-runner-build/priorityclass.yaml`.
2. In GitLab, project **apps/aegispulse** → Settings → CI/CD → Runners → **New project runner**:
   - tags `aegis-build`;
   - **Run untagged jobs** off;
   - not protected, because MR builds also use it;
   - description `aegis-build (optiplex-tower)`.

   Copy the runner authentication token (`glrt-…`) and put it straight into the cluster, typing it only into your own shell:
   `kubectl -n gitlab-runner create secret generic gitlab-runner-build-token --from-literal=runner-token=<glrt-token> --from-literal=runner-registration-token=""`
3. Install the release with the reviewed values, on the same chart version as the existing runner:
   `helm upgrade --install gitlab-runner-build gitlab/gitlab-runner --version 0.91.2 -n gitlab-runner -f deploy/bootstrap/gitlab-runner-build/values.yaml`
   (If the `gitlab` Helm repo is missing: `helm repo add gitlab https://charts.gitlab.io`.)
4. Check: the runner shows **online** in GitLab, and `kubectl -n gitlab-runner get pods -l release=gitlab-runner-build` shows the runner manager Running.
- **Report back:** "MB-18 done" and the runner's id from the Runners page. Never the token.
- **Then (agent):** `build:images` gets `tags: [aegis-build]`, pushed after the runner is online so jobs never sit pending. The agent then confirms the job pods land on `optiplex-tower` and records the durations.
- **Undo:** `helm uninstall gitlab-runner-build -n gitlab-runner`, delete the runner in GitLab, and remove the `tags` line from `build:images`.

## MB-17 — LibreDB Studio data-store viewer (Phase 9, ADR-0021)
**Prerequisites:**
- The Infisical seeder (MB-06 flow) has generated `PG_STUDIO_PASSWORD` (folder `/postgres`) and `MONGO_STUDIO_PASSWORD` (folder `/mongo`) in **both** environments **before** the first store apply. The store init scripts create `studio_reader` only on an empty volume.
- The environment's stores are running.

**Steps (operator, from a machine with `KUBECONFIG=~/.kube/config`).** Order matters: stage first, then enable. Enabling seeding before the ConfigMap exists, or with an empty connections list, can leave the shared Studio failing.
1. **Stage dev** after the first dev deploy (its stores and synced Secrets must exist): `KUBECONFIG=~/.kube/config deploy/libredb/register.sh register dev`. The script requires `KUBECONFIG` to be set explicitly. Run before the deploy, it stops without changing anything.
   - **Checks first:** the script verifies that the Studio pods carry `app.kubernetes.io/name=libredb-studio` and `app.kubernetes.io/instance=libredb`, which the store NetworkPolicies admit. If they don't, it stops.
   - **If seeding isn't enabled yet:**
     - it creates `libredb-seed-credentials` and `libredb-seed-connections` itself, with the real AegisPulse entries (never an empty list);
     - it prints `STAGED` and the exact values change;
     - it does not restart Studio.
   - **Credentials** are read from the synced Secrets and are never printed.
2. **Enable seeding (one time, shared release, owner decision; only if step 1 printed `STAGED`).**
   - Add the printed `seedConnections` block and the extra `extraEnvFrom` secretRef to the install script's values. Keep the existing `libredb-studio-config` entry.
   - `helm upgrade` through the script.
   - The ConfigMap and Secret already exist, so Studio starts with the AegisPulse connections.
3. **Re-run** `deploy/libredb/register.sh register dev`. It now verifies only, and restarts Studio only if credentials changed.
4. **Prod, only once Cloudflare Access (SSO + MFA) protects `libredb.rmwhs.com`:** `LIBREDB_PROD_ACCESS_GATED=yes deploy/libredb/register.sh register prod`. Without the variable the script refuses (ADR-0021 addendum).
5. **Check the UI.** Sign in to `https://libredb.rmwhs.com`.
   - Group **AegisPulse** shows `AegisPulse dev (Postgres)` / `(MongoDB events)`, and the prod pair once registered.
   - The admin **Seed sources** card reports no undefined variables.

**Undo:** `deploy/libredb/register.sh remove dev prod`, then disable the logins as admin in each environment:
- Postgres: `ALTER ROLE studio_reader NOLOGIN;`
- Mongo: `db.getSiblingDB('admin').revokeRolesFromUser('studio_reader', [{role: 'read', db: 'aegispulse_events'}])`

**Rotate:**
1. Change `PG_STUDIO_PASSWORD` / `MONGO_STUDIO_PASSWORD` in Infisical.
2. As admin, set the same value with `ALTER ROLE studio_reader PASSWORD …` / `db.changeUserPassword('studio_reader', …)`. Run it from a shell that reads the value from the synced Secret, never typed.
3. Re-run `register.sh register <env>`. The store init scripts run only on an empty volume, so they never pick up a rotation.

**Report back:** "MB-17 done for dev|prod" plus any Seed sources message. No credentials, and no screenshots showing data.

**Verify (agent, read-only, once MB-14 restores access):**
- `kubectl -n libredb-studio get configmap libredb-seed-connections -o jsonpath='{.data.seed-connections\.yaml}' | grep -c 'id: aegispulse-'`
- `kubectl -n libredb-studio get secret libredb-seed-credentials -o jsonpath='{.data}' | grep -o 'AEGISPULSE_[A-Z_]*' | sort -u` (key names only)

## MB-33 — Install ntfy and Uptime Kuma (ADR-0029, Phase 18)
**Why:** §9.7 alerts and monitors, and FR-NOTIF-01 pushes, go to ntfy; Uptime Kuma runs the §9.7 monitors. Neither is in the cluster. Both are platform services, shared by dev and prod, installed from `deploy/k8s/platform/`.

**Steps** (workstation, a kubeconfig that may create namespaces):
1. Check: `deploy/bootstrap/40-alerting-platform.sh check` (renders and dry-runs; changes nothing).
2. Install: `deploy/bootstrap/40-alerting-platform.sh apply`. It waits for both rollouts and prints ntfy's health (`{"healthy":true}`).
3. Uptime Kuma admin, **before** step 4. Until an admin exists, whoever opens the page first creates one.
   1. Run `kubectl -n uptime-kuma port-forward svc/uptime-kuma 13001:80`.
   2. Open `http://localhost:13001`, choose SQLite, and create the admin account.
   3. Store the password in your password manager.
4. Cloudflare Tunnel: add the public hostnames `ntfy.rmwhs.com` and `uptime.rmwhs.com`, routed like the existing AegisPulse hostnames to the `nginx-external` ingress controller (HTTP). The Ingress objects already name these hosts. (2026-12-21: the tunnel has a wildcard route, so new subdomains need no change.)
5. Continue with MB-28 (ntfy users, tokens, phone).

**Report back:** "MB-33 done", plus any hostnames that differ from the two above. Never a password or token.

**Verify (agent, read-only):**
- `kubectl -n ntfy get pods -o wide` and `kubectl -n uptime-kuma get pods -o wide`: Running, on `optiplex-tower`.
- `curl -s https://ntfy.rmwhs.com/v1/health` answers `{"healthy":true}`.
- An anonymous publish to `https://ntfy.rmwhs.com/aegispulse-alerts-dev` answers 403.
- `https://uptime.rmwhs.com/` answers with the login page, not the setup page.

## MB-34 — Webhook health probe source (§9.7, Phase 18)
**Why:** every 5 minutes, CronJob `aegispulse-cron-webhook-probe` sends one signed delivery to the environment's public webhook URL. After the first run each probe is a duplicate: answered `202 {duplicate: true}`, it emits nothing. The job pushes its outcome to an Uptime Kuma push monitor, which alerts when a heartbeat is down or late. The probe needs a source to sign for. A source belongs to a tenant, so it gets its own tenant and never touches a customer's data. Until the three values below exist, the job runs, sends nothing and succeeds.

**Steps for dev** (prod at promotion: the same with `rmwhs.com` hosts, Infisical environment Production, monitor name `prod`):
1. Console `https://aegispulse.rmwhs-dev.space` as the platform admin. Create the tenant `platform-health` (name "AegisPulse health probe"), then a `TENANT_ADMIN` user in it for yourself.
2. Sign in to that tenant. Under **Admin → Webhook sources**, create the source with key `health-probe` and display name "AegisPulse webhook health probe". Leave the default trust level and no attachment hosts. The signing secret is shown **once**: copy it straight into step 3.
3. Infisical, project for **Development**, folder `/scheduler-trigger`:
   - `HEALTH_PROBE_URL` = `https://aegispulse-api.rmwhs-dev.space/webhooks/health-probe`
   - `HEALTH_PROBE_SECRET` = the signing secret from step 2
4. Uptime Kuma `https://uptime.rmwhs.com`: **Add New Monitor**, type **Push**, name `AegisPulse dev webhook probe`, heartbeat interval **600** s (the job runs every 300 s, so one missed run is allowed), notification: the ntfy notification for `aegispulse-alerts-dev`. Copy the monitor's **Push URL** into Infisical `/scheduler-trigger` as `HEALTH_PROBE_PUSH_URL`. It carries the monitor's token, so treat it as a secret.
5. After a dev data reset, repeat steps 1–3 (the tenant and source are data).

**Report back:** "MB-34 done for dev", plus the tenant slug or source key if they differ from `platform-health` / `health-probe`. Never the secret or the push URL.

**Verify (agent, read-only):**
- `kubectl -n aegispulse-dev get secret aegispulse-scheduler-trigger-secrets -o jsonpath='{.data}'` lists the three keys (names only, values not printed).
- The next run's pod log (`kubectl -n aegispulse-dev logs job/<latest aegispulse-cron-webhook-probe job>`) says `probe succeeded` with `duplicate: true` (the very first run: `false`) and `push: sent`.
- The owner sees the monitor **Up** in Uptime Kuma.
