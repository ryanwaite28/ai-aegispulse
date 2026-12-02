# ADR-0023 — Internal registry path: `registry.rmwhs.com` over the LAN for CI and nodes

- **Status:** Accepted
- **Date:** 2026-12-01
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §4.3 (platform services), §5.9 (DNS and edge), §9.2 (build and deploy), §9.3 (cluster bootstrap, MB-20), §11 Phase 10 (slice 10d)
- **Related FR/NFR:** NFR-15 (95 MB layers), ADR-0015 (node roles), ADR-0022 (CI image builds)

## Context
Every image push from CI and every image pull by a k3s node goes out through Cloudflare's edge, across the home uplink, and back through the tunnel, even though the CI pods, the nodes and GitLab sit on the same switch. Measured on 2026-12-01:
- **Uploads:** pipeline 94 got Cloudflare **524** (origin did not answer within 100 s) on every attempt for the three largest images, while three uploads shared the uplink.
- **Pulls:** pipeline 95 took **7 min** to pull the `migrate` image onto a node (about 2 Mbps). That pushed the first deploy's migration Job past its wait.
- **Size cap:** Cloudflare's 100 MB request cap is why NFR-15 limits layers to 95 MB.

A second tunnel (WireGuard or Tailscale) does not help, because connectivity already exists. Three things decide the path:
- **DNS:** the name resolves to Cloudflare.
- **TLS:** ingress-nginx serves plain HTTP behind the tunnel.
- **The name itself is part of every image reference and of the registry token flow.** The same name has to resolve to a LAN address inside the homelab and serve a valid certificate there.

## Decision
`registry.rmwhs.com` resolves to ingress-nginx **inside the cluster and on the nodes**, and ingress-nginx serves a publicly trusted certificate for it. Everything outside keeps using Cloudflare.
1. **Certificate.** cert-manager (already installed) gets a `ClusterIssuer` `letsencrypt-dns` that uses the ACME **DNS-01** challenge through a Cloudflare API token. The token is scoped to Zone › DNS › Edit on `rmwhs.com` only, and lives in a Secret in `cert-manager`. A `Certificate` in namespace `gitlab` produces Secret `registry-rmwhs-com-tls`.
   - DNS-01 needs no inbound access and does not change what Cloudflare serves.
2. **Ingress.** The existing `gitlab-registry-ingress` gets a `tls:` block with that Secret, plus `nginx.ingress.kubernetes.io/ssl-redirect: "false"`. That keeps the tunnel's plain-HTTP requests working, with no redirect loop.
3. **Pods.** A `coredns-custom` ConfigMap with `registry.override` rewrites `registry.rmwhs.com` to `external-nginx-ingress-nginx-controller.ingress-nginx.svc.cluster.local`. CI build and plan pods then reach the registry over the cluster network, with valid TLS.
4. **Nodes.** containerd uses the node's resolver, not CoreDNS. Each node gets one `/etc/hosts` entry, `<ingress-nginx ClusterIP> registry.rmwhs.com`, managed by `deploy/bootstrap/registry-lan/node-hosts.sh`. The ClusterIP is reachable from the host through kube-proxy. The script is idempotent and has a check mode.
5. **Unchanged:**
   - The registry token realm (`gitlab.rmwhs.com/jwt/auth`, small requests) still goes through Cloudflare.
   - External users and laptops off the LAN use Cloudflare.
   - NFR-15's 95 MB layer rule stays, because the external path remains.

All of this is shared platform configuration outside AegisPulse workloads. It is applied by the owner (MB-20) from reviewed manifests in `deploy/bootstrap/registry-lan/`, as with MB-07 and MB-18.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| Split-horizon DNS + DNS-01 certificate on ingress-nginx (chosen) | Same image names everywhere. Valid TLS, so no insecure-registry flags. Uses cert-manager, CoreDNS and ingress-nginx, which already exist. Reverting is just removing the overrides. | One external credential (Cloudflare DNS token). The node `/etc/hosts` entry pins the ingress ClusterIP. |
| WireGuard/Tailscale tunnel to the registry | — | Doesn't change DNS, TLS or the name; no effect. |
| Push and pull to a different internal name or IP | No certificate needed. | Breaks image references, the registry token flow and digest pinning. Needs insecure-registry settings. |
| Plain-HTTP internal registry (`insecure` in kaniko and containerd) | Simple. | Job tokens and image contents travel unencrypted; containerd and kaniko trust settings get weaker. |
| Build and push on the node itself (owner proposal, 2026-12-01) | Works. | No pipeline record, scan or signature. Credentials on a node. Breaks the dev-verified-digests promotion (ADR-0020). |

## Consequences
- **Positive:**
  - Pushes and pulls run at LAN speed.
  - No 524 upload timeouts and no 100 MB cap on internal traffic.
  - First deploys no longer spend minutes per image pull.
  - CI no longer depends on the home uplink.
- **Negative / accepted risks:**
  - **Certificate renewal:** cert-manager renews 30 days before expiry. If renewal fails (for example a revoked DNS token), internal pushes and pulls fail with a TLS error once the certificate expires. External traffic is unaffected. A certificate-expiry alert is a follow-up (Phase 18 monitoring).
  - **ClusterIP pin:** the node hosts entry depends on the ingress-nginx Service's ClusterIP, which changes only if that Service is deleted and recreated. `node-hosts.sh --check` detects drift, and removing the entry falls back to Cloudflare.
  - **Old cert-manager:** v1.13.1 is past upstream support. Upgrading it is the owner's decision. The resources used here are stable `cert-manager.io/v1`.
  - **Image tag:** GitLab runs `gitlab/gitlab-ce:latest`, a moving tag. This is noted for the owner and is outside this ADR.
- **Follow-up (Phase 10, slice 10d):** verify, then record evidence of push and pull timings before and after.

## Verification
- **From a CI pod:** `registry.rmwhs.com` resolves to the ingress-nginx ClusterIP, and the TLS chain validates for that name (`plan:images` prints both).
- **Pushes:** `build:images` pushes finish with no 524, and push time per image is recorded.
- **Node pulls:** a first pull of a changed image on a node takes seconds. Pod events, `Pulling` → `Pulled`, are recorded in the Phase 10 evidence.
- **Fallback:** removing the node hosts entry or the CoreDNS override restores the Cloudflare path without other changes.
