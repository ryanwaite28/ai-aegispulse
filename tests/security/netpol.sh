#!/usr/bin/env bash
# PROJECT.md §3 (NFR-07 evidence) / §14: NetworkPolicy + cross-environment isolation test.
#   tests/security/netpol.sh dev|prod      (KUBECONFIG must already point at that environment's namespace-scoped deployer)
# A short-lived probe Job in the environment's namespace attempts TCP connections that the policies must refuse:
#   - every AegisPulse Service of its own namespace (data stores, runtimes, console): the targets' ingress rules admit
#     only named workloads, never an unknown pod;
#   - the other environment's Services (dev ↔ prod share nothing above the platform layer, ADR-0014);
#   - the public internet (default-deny egress).
# So that a refusal proves the TARGET's ingress rule (not just the probe's own default-deny egress), the probe gets an
# in-cluster-only egress allowance (aegispulse-netpol-probe-egress). Its pods carry no app.kubernetes.io/part-of label,
# so no "any AegisPulse pod" rule matches them either. Positive control: kube-dns TCP 53 must connect, or the run is
# inconclusive (exit 1), never a pass. Other-environment targets that do not resolve are reported "not deployed" and
# are not counted as isolation evidence.
# Exit: 0 all forbidden connections refused · 1 a forbidden connection succeeded or the run is inconclusive · 2 usage.
set -euo pipefail
env="${1:-}"
case "$env" in
  dev) ns=aegispulse-dev; other=aegispulse ;;
  prod) ns=aegispulse; other=aegispulse-dev ;;
  *) echo "usage: $0 dev|prod" >&2; exit 2 ;;
esac
k() { kubectl -n "$ns" "$@"; }
job=aegispulse-netpol-probe
timeout_s="${NETPOL_PROBE_TIMEOUT_MS:-4000}"
# k3s (kube-router) attaches a new pod's firewall chain asynchronously, so a pod's first seconds can precede its
# policies (pipeline 155: a probe on a 99%-busy node reached the internet at start). The gate is the pass taken after
# this delay; anything reachable only in the first pass is reported as a start-up window, not hidden.
settle_ms="${NETPOL_SETTLE_MS:-30000}"

# The probe runs node from the gateway image this environment already runs (pinned digest, already pulled).
image="$(k get deployment aegispulse-gateway -o jsonpath='{.spec.template.spec.containers[0].image}')"
[[ "$image" == *@sha256:* ]] || { echo "netpol: gateway image is not pinned by digest ($image)" >&2; exit 1; }

# Targets: <id> <host> <port> <expect>; expect = refused | connect (positive control) | info (not ours to enforce)
svc_targets() { # every Service in a namespace, every port
  kubectl -n "$1" get svc -o jsonpath='{range .items[*]}{.metadata.name}{" "}{range .spec.ports[*]}{.port}{" "}{end}{"\n"}{end}' 2>/dev/null |
    while read -r name ports; do
      for p in $ports; do printf '%s/%s %s.%s.svc.cluster.local %s %s\n' "$1" "$name" "$name" "$1" "$p" "$2"; done
    done
}
targets="$( {
  echo "control/kube-dns kube-dns.kube-system.svc.cluster.local 53 connect"
  svc_targets "$ns" refused
  # the other environment: listed from the cluster when this deployer may read it, else a fixed set of known Services
  if ! svc_targets "$other" refused | grep .; then
    for s in postgres:5432 mongo:27017 redis:6379 objectstore:8333 gateway:8080 registry:8084 cases:8085; do
      printf '%s/aegispulse-%s aegispulse-%s.%s.svc.cluster.local %s refused\n' "$other" "${s%%:*}" "${s%%:*}" "$other" "${s##*:}"
    done
  fi
  echo "internet/1.1.1.1 1.1.1.1 443 refused"
  echo "platform/rabbitmq rabbitmq.rabbitmq.svc.cluster.local 5672 info"
} )"
[[ "$(grep -c "\.$ns\.svc\." <<<"$targets" || true)" -gt 0 ]] || { echo "netpol: no Services found in $ns" >&2; exit 1; }

# shellcheck disable=SC2016 # JavaScript template literals, not shell expansions
probe_js='
const net = require("node:net"), dns = require("node:dns").promises;
const ms = Number(process.env.PROBE_TIMEOUT_MS);
const one = async (line) => {
  const [id, host, port] = line.split(" ");
  try { await dns.lookup(host); } catch { return `PROBE ${id} nxdomain`; }
  const res = await new Promise((r) => {
    const s = net.connect({ host, port: Number(port) });
    const done = (v) => { s.destroy(); r(v); };
    s.setTimeout(ms, () => done("timeout"));
    s.once("connect", () => done("connected"));
    s.once("error", (e) => done(e.code || "error"));
  });
  return `PROBE ${id}:${port} ${res}`;
};
const all = () => Promise.all(process.env.TARGETS.trim().split("\n").map(one));
// Two passes: at pod start (EARLY lines, informational) and after the settle delay (PROBE lines, the gate).
(async () => {
  console.log((await all()).map((l) => l.replace(/^PROBE/, "EARLY")).join("\n"));
  await new Promise((r) => setTimeout(r, Number(process.env.PROBE_SETTLE_MS)));
  console.log((await all()).join("\n"));
})();
'
targets_json="$(python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <<<"$targets")"
probe_json="$(python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <<<"$probe_js")"

manifest="$(cat <<EOF
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: aegispulse-netpol-probe-egress
  labels: { app.kubernetes.io/name: aegispulse-netpol-probe, app.kubernetes.io/component: security-probe }
spec:
  podSelector: { matchLabels: { app.kubernetes.io/name: aegispulse-netpol-probe } }
  policyTypes: [Egress]
  egress:
    - to: [{ namespaceSelector: {} }] # in-cluster pods only; the internet stays default-denied
---
apiVersion: batch/v1
kind: Job
metadata:
  name: $job
  labels: { app.kubernetes.io/name: aegispulse-netpol-probe, app.kubernetes.io/component: security-probe }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 420
  ttlSecondsAfterFinished: 3600
  template:
    metadata:
      labels: { app.kubernetes.io/name: aegispulse-netpol-probe, app.kubernetes.io/component: security-probe }
    spec:
      restartPolicy: Never
      serviceAccountName: aegispulse-jobs
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: probe
          image: $image
          imagePullPolicy: IfNotPresent
          command: [node, -e, $probe_json]
          env:
            - { name: TARGETS, value: $targets_json }
            - { name: PROBE_TIMEOUT_MS, value: "$timeout_s" }
            - { name: PROBE_SETTLE_MS, value: "$settle_ms" }
          resources:
            requests: { cpu: 20m, memory: 48Mi }
            limits: { memory: 96Mi }
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: { drop: [ALL] }
EOF
)"

k delete job "$job" --ignore-not-found --wait=true >/dev/null
kubectl -n "$ns" apply -f - <<<"$manifest" >/dev/null
sleep 3 # let the egress allowance reach the node's policy agent before the pod starts connecting
if ! k wait --for=condition=complete "job/$job" --timeout=360s >/dev/null; then
  echo "netpol: probe Job did not complete" >&2
  k logs "job/$job" --tail=40 >&2 || true; exit 1
fi
logs="$(k logs "job/$job" || true)"
results="$(grep '^PROBE ' <<<"$logs" || true)"
early="$(grep '^EARLY ' <<<"$logs" | grep ' connected$' || true)"
# Diagnostics: where the probe ran and where each target's pods run. Enforcement of ingress happens on the target's
# node, so a node whose policy agent is broken shows up as failures clustered on it (pipeline 120: all on optiplex).
probe_node="$(k get pods -l app.kubernetes.io/name=aegispulse-netpol-probe -o jsonpath='{.items[0].spec.nodeName}' 2>/dev/null || true)"
pod_nodes="$(k get pods -o jsonpath='{range .items[*]}{.metadata.labels.app\.kubernetes\.io/name}{" "}{.spec.nodeName}{"\n"}{end}' 2>/dev/null || true)"

python3 - "$targets" "$results" "$env" "$probe_node" "$pod_nodes" "$early" <<'PY'
import sys
targets, results, env, probe_node, pod_nodes, early = sys.argv[1:7]
node_of = dict(line.split(" ", 1) for line in pod_nodes.splitlines() if " " in line)
got = {}
for line in results.splitlines():
    _, key, outcome = line.split(" ", 2)
    got[key] = outcome
bad, refused, absent, info = [], 0, [], []
control_ok = False
for t in targets.strip().splitlines():
    tid, host, port, expect = t.split(" ")
    outcome = got.get(f"{tid}:{port}", got.get(tid, "missing"))
    if outcome == "missing":
        bad.append(f"{tid}:{port} produced no probe result"); continue
    if expect == "connect":
        control_ok = outcome == "connected"
        print(f"control  {tid}:{port} {outcome}")
    elif expect == "info":
        info.append(f"{tid}:{port} {outcome}")
    elif outcome == "nxdomain":
        absent.append(f"{tid}:{port}")
    elif outcome == "connected":
        where = node_of.get(tid.split("/", 1)[-1], "?")
        bad.append(f"{tid}:{port} CONNECTED (must be refused; target on node {where})")
    else:
        refused += 1
for line in info:
    print(f"info     {line} (platform service; access is credential-gated, not network-gated)")
if absent:
    print(f"skip     {len(absent)} target(s) do not resolve (environment not deployed): " + ", ".join(absent[:4]) + (" ..." if len(absent) > 4 else ""))
print(f"probe    ran on node {probe_node or '?'}")
expect = {t.split(" ")[0]: t.split(" ")[3] for t in targets.strip().splitlines()}
window = sorted(
    {l.split(" ")[1] for l in early.splitlines()}
    - {k for k, v in got.items() if v == "connected"}
)
window = [w for w in window if expect.get(w.rsplit(":", 1)[0]) == "refused"]
if window:
    print(f"window   {len(window)} forbidden target(s) were reachable in the pod's first seconds and refused after the settle delay: "
          + ", ".join(window[:5]) + (" ..." if len(window) > 5 else "")
          + " (kube-router applies a new pod's policies asynchronously; residual risk, see evidence)")
if not control_ok:
    print("netpol: INCONCLUSIVE: the positive control (kube-dns TCP 53) did not connect", file=sys.stderr); sys.exit(1)
if bad:
    print("netpol: FAIL", file=sys.stderr)
    for b in bad: print(f"  {b}", file=sys.stderr)
    sys.exit(1)
print(f"netpol [{env}]: PASS: {refused} forbidden connection(s) refused, positive control connected")
PY
