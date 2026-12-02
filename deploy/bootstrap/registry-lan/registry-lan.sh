#!/usr/bin/env bash
# MB-20 / ADR-0023: apply, check or undo the LAN registry path in one command (operator-run, cluster-admin kubeconfig).
#
#   KUBECONFIG=~/.kube/config deploy/bootstrap/registry-lan/registry-lan.sh apply [--ssh-user U] node...
#   KUBECONFIG=~/.kube/config deploy/bootstrap/registry-lan/registry-lan.sh check [--ssh-user U] node...
#   KUBECONFIG=~/.kube/config deploy/bootstrap/registry-lan/registry-lan.sh undo  [--ssh-user U] node...
#   e.g. ... apply elitedesk-800 optiplex optiplex-tower
#
# The Cloudflare DNS token (Zone › DNS › Edit on rmwhs.com) is never an operand: arguments show up in `ps` and shell
# history. `apply` prompts for it without echo (or reads CF_DNS_TOKEN from the environment) and only when Secret
# cert-manager/cloudflare-dns-token does not exist yet; it goes to kubectl on stdin and is never printed.
# Every step is idempotent. Nodes are reached over SSH (key login recommended: ssh-copy-id USER@node); node-hosts.sh
# is uploaded to a temp file and run with a TTY so sudo can prompt, so nodes need no checkout.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
usage() { echo "usage: $0 apply|check|undo [--ssh-user USER] node..." >&2; exit 2; }
cmd="${1:-}"; [[ "$cmd" == apply || "$cmd" == check || "$cmd" == undo ]] || usage
shift
ssh_user=""; nodes=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ssh-user) [[ $# -ge 2 ]] || usage; ssh_user="$2"; shift 2 ;;
    -*) usage ;;
    *) nodes+=("$1"); shift ;;
  esac
done
[[ ${#nodes[@]} -gt 0 ]] || { echo "registry-lan: give at least one node (e.g. elitedesk-800 optiplex optiplex-tower)" >&2; usage; }
[[ -n "${KUBECONFIG:-}" ]] || { echo "registry-lan: set KUBECONFIG explicitly (cluster standard)" >&2; exit 2; }

target() { if [[ -n "$ssh_user" ]]; then echo "$ssh_user@$1"; else echo "$1"; fi; }
node_hosts() { # node mode [ip]: stream node-hosts.sh over ssh (sudo only for apply/remove)
  local n="$1" mode="$2" ip="${3:-}" sudo=""
  [[ "$mode" == check ]] || sudo="sudo"
  [[ -z "$ip" || "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "registry-lan: bad ClusterIP '$ip'" >&2; exit 1; }
  if [[ -z "$sudo" ]]; then # check: no privileges needed, stream the script
    # shellcheck disable=SC2029 # expands locally on purpose: mode is fixed, ip is validated just above
    ssh "$(target "$n")" "bash -s -- $mode $ip" < "$here/node-hosts.sh"
    return
  fi
  # apply/remove need sudo, and sudo needs a terminal to ask for the password: upload the script to a private temp
  # file first, then run it with a TTY (ssh -t). Two SSH logins per node unless key-based login is set up.
  local remote
  remote="$(ssh "$(target "$n")" 'f="$(mktemp)" && cat > "$f" && chmod 700 "$f" && echo "$f"' < "$here/node-hosts.sh")"
  [[ "$remote" =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "registry-lan: upload to $n failed" >&2; exit 1; }
  # shellcheck disable=SC2029 # expands locally on purpose: path from mktemp (validated), mode fixed, ip validated
  ssh -t "$(target "$n")" "sudo bash $remote $mode $ip; rc=\$?; rm -f $remote; exit \$rc"
}
ingress_ip() { kubectl -n ingress-nginx get svc external-nginx-ingress-nginx-controller -o jsonpath='{.spec.clusterIP}'; }
step() { echo; echo "== $*"; }

do_apply() {
  step "1/5 Cloudflare DNS token Secret (cert-manager/cloudflare-dns-token)"
  if kubectl -n cert-manager get secret cloudflare-dns-token >/dev/null 2>&1; then
    echo "exists; kept (to rotate, delete it and re-run apply)"
  else
    token="${CF_DNS_TOKEN:-}"
    if [[ -z "$token" ]]; then read -rsp "Cloudflare API token (input hidden): " token; echo; fi
    [[ -n "$token" ]] || { echo "registry-lan: no token given" >&2; exit 1; }
    printf '%s' "$token" | kubectl -n cert-manager create secret generic cloudflare-dns-token \
      --from-file=api-token=/dev/stdin >/dev/null
    unset token CF_DNS_TOKEN
    echo "created"
  fi

  step "2/5 ClusterIssuer + Certificate (waits up to 10 min for DNS-01)"
  kubectl apply -f "$here/cluster-issuer.yaml" -f "$here/certificate.yaml"
  if ! kubectl -n gitlab wait --for=condition=Ready certificate/registry-rmwhs-com --timeout=10m; then
    kubectl -n gitlab describe certificate registry-rmwhs-com | tail -n 15 >&2
    kubectl get challenges -A 2>/dev/null >&2 || true
    echo "registry-lan: certificate not Ready; nothing past this step was changed" >&2; exit 1
  fi

  step "3/5 TLS on gitlab/gitlab-registry-ingress (HTTP for the tunnel kept: ssl-redirect false)"
  kubectl -n gitlab patch ingress gitlab-registry-ingress --type json --patch-file "$here/registry-ingress-patch.json"

  step "4/5 CoreDNS override for pods"
  kubectl apply -f "$here/coredns-custom.yaml"
  kubectl -n kube-system rollout restart deploy/coredns
  kubectl -n kube-system rollout status deploy/coredns --timeout=180s

  step "5/5 node /etc/hosts"
  local ip
  ip="$(ingress_ip)"; echo "ingress-nginx ClusterIP: $ip"
  for n in "${nodes[@]}"; do echo "-- $n"; node_hosts "$n" apply "$ip"; done
}

do_check() {
  step "check"
  local ip ready expiry tls fail=0
  ip="$(ingress_ip)"
  ready="$(kubectl -n gitlab get certificate registry-rmwhs-com -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
  expiry="$(kubectl -n gitlab get certificate registry-rmwhs-com -o jsonpath='{.status.notAfter}' 2>/dev/null || true)"
  echo "certificate Ready=${ready:-missing} notAfter=${expiry:-n/a}"; [[ "$ready" == True ]] || fail=1
  tls="$(kubectl -n gitlab get ingress gitlab-registry-ingress -o jsonpath='{.spec.tls[0].secretName}' 2>/dev/null || true)"
  echo "ingress tls secret: ${tls:-none}"; [[ "$tls" == registry-rmwhs-com-tls ]] || fail=1
  if kubectl -n kube-system get configmap coredns-custom -o jsonpath='{.data.registry\.override}' 2>/dev/null |
    grep -q 'registry.rmwhs.com'; then echo "coredns override: present"; else echo "coredns override: missing"; fail=1; fi
  for n in "${nodes[@]}"; do echo "-- $n"; node_hosts "$n" check "$ip" || fail=1; done
  echo
  if [[ $fail -eq 0 ]]; then echo "registry-lan: OK (report 'MB-20 done' with this output)"; else echo "registry-lan: NOT OK" >&2; exit 1; fi
}

do_undo() {
  step "undo: node /etc/hosts entries, CoreDNS override (certificate and Ingress TLS stay; harmless with the tunnel)"
  for n in "${nodes[@]}"; do echo "-- $n"; node_hosts "$n" remove; done
  kubectl -n kube-system delete configmap coredns-custom --ignore-not-found
  kubectl -n kube-system rollout restart deploy/coredns
  kubectl -n kube-system rollout status deploy/coredns --timeout=180s
  echo "registry-lan: back on the Cloudflare path"
}

case "$cmd" in
  apply) do_apply; do_check ;;
  check) do_check ;;
  undo) do_undo ;;
esac
