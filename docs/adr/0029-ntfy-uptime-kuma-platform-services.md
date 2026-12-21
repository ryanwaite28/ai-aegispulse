# ADR-0029 — ntfy and Uptime Kuma as cluster platform services

- **Status:** Accepted
- **Date:** 2026-12-20
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §5.1 (platform services), §5.3, §5.7.5 (network policy), §9.7, §11 Phase 18, §12 (Helm table, open decisions), §13 cost table
- **Related FR/NFR:** FR-NOTIF-01/02, FR-MSG-04, NFR-07; Phase 18 synthetic monitoring

## Context
§9.7 sends OpenObserve alerts and Uptime Kuma monitors to ntfy topics `aegispulse-alerts` (prod) and `aegispulse-alerts-dev` (dev), and FR-NOTIF-01 has the orchestrator push to ntfy. Neither service was in the cluster (checked 2026-12-11). Where they run was an open decision for Phase 18 (§12). On 2026-12-11 the owner decided to self-host ntfy in the cluster with access control on, and on 2026-12-20 confirmed the hostnames `ntfy.rmwhs.com` and `uptime.rmwhs.com`.

## Decision
We will run ntfy and Uptime Kuma as **cluster platform services**, like OpenObserve and RabbitMQ: one instance each, shared by dev and prod and separated by topic and token, in their own namespaces `ntfy` and `uptime-kuma`.
- Manifests live in `deploy/k8s/platform/{ntfy,uptime-kuma}/` (Kustomize, images pinned by digest). The operator installs them with `deploy/bootstrap/40-alerting-platform.sh` (MB-33), not the app pipeline, because they are not part of an environment.
- Both keep SQLite on a `local-path` volume, so both are pinned to the storage node (ADR-0015) with `Recreate` rollouts. Pods run non-root with a read-only root filesystem, no capabilities, and the `restricted` Pod Security level on both namespaces.
- **ntfy access control:** `auth-default-access: deny-all`, sign-up off, reservations off, attachments off. MB-28 creates one write-only publisher user and token per environment, limited to that environment's topic, and one owner subscriber login. `upstream-base-url: https://ntfy.sh` is set, because the owner's phone is an iPhone (2026-12-21). For each message, ntfy.sh receives a poll request keyed by the SHA-256 of the topic URL, with no message content. ntfy's egress is DNS plus public 443 for that.
- **Uptime Kuma access control:** its own admin login. The first-run setup is completed through a port-forward before the public route exists.
- **Reachability:**
  - The public hostnames go through the same Cloudflare Tunnel and `nginx-external`. ntfy is public so the phone can subscribe, and Uptime Kuma so its UI can be reached.
  - ntfy admits only the ingress, OpenObserve, Uptime Kuma and the orchestrator pods of `aegispulse-dev` and `aegispulse`, on 8080. Its egress is DNS and public 443, the latter for the iOS upstream only.
  - Uptime Kuma's egress is limited to DNS, ntfy, the two AegisPulse namespaces (internal `/readyz` monitors) and public 443.
  - The orchestrator gains egress to ntfy and calls `http://ntfy.ntfy.svc.cluster.local` inside the cluster.
- Uptime Kuma publishes no official Helm chart, so the §12 line "Uptime Kuma uses its official Helm chart" is replaced by plain manifests.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): one shared platform instance each, in its own namespace | One phone subscription, one monitor UI; follows the OpenObserve/RabbitMQ pattern; tokens and topics keep the environments apart | A platform outage silences both environments' alerts |
| B: one instance per environment inside `aegispulse-dev` / `aegispulse` | Full separation | Two phone subscriptions and two UIs; app namespaces gain public hostnames and stateful pods; Uptime Kuma inside prod would monitor prod from prod |
| C: hosted ntfy.sh / a SaaS monitor | Nothing to run | The owner chose self-hosting (2026-12-11); topic names on a public server; external dependency |

## Consequences
- Positive: alerts and monitors have a home; access is denied by default; nothing in the app overlays changes except one orchestrator egress rule.
- Negative / accepted risks: shared instances are a single point of failure for notifications (Uptime Kuma itself is not monitored from outside; accepted for a homelab). Requests: ntfy 10m/32Mi and Uptime Kuma 50m/128Mi on the storage node, outside the AegisPulse §5.4 budgets.
- Follow-up work (Phase 18):
  - MB-33 install, then MB-28 users, tokens and phone;
  - set `NTFY_URL`/`NTFY_TOPIC` in the overlays and `NTFY_TOKEN` in Infisical;
  - load the alerts (MB-10);
  - add the §9.7 monitors and export them to `deploy/observability/uptime-kuma.json`;
  - allow Uptime Kuma into the gateway for `/readyz`.

## Verification
- **Local (2026-12-20):** both pinned images run as uid 1000 with a read-only root filesystem and all capabilities dropped.
  - ntfy `/v1/health` returns 200, and an anonymous publish is refused with 403.
  - A write-only publisher token publishes to its own topic (200) and is refused on the other environment's topic (403). Anonymous reads are refused (403).
  - Uptime Kuma serves 302 to its setup page.
- **Manifests:** `deploy/bootstrap/40-alerting-platform.sh check`, plus a server-side dry run of every object.
- **Cluster:** after MB-33, both rollouts are ready and ntfy is healthy from inside the pod; after MB-28, a test push reaches the phone. Recorded in the Phase 18 evidence.
