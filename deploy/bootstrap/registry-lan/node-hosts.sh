#!/usr/bin/env bash
# ADR-0023 / MB-20: point this node's containerd at the LAN registry path. Adds (or updates) exactly one /etc/hosts line
#   <ingress-nginx ClusterIP> registry.rmwhs.com   # aegispulse-registry-lan
# The ClusterIP is reachable from the host through kube-proxy. Run on each k3s node with sudo; idempotent.
#   sudo deploy/bootstrap/registry-lan/node-hosts.sh apply <clusterIP>
#   deploy/bootstrap/registry-lan/node-hosts.sh check <clusterIP>     (exit 1 on drift or a failing TLS check)
#   sudo deploy/bootstrap/registry-lan/node-hosts.sh remove           (back to the Cloudflare path)
set -euo pipefail
mode="${1:-}"; ip="${2:-}"; name=registry.rmwhs.com; tag="# aegispulse-registry-lan"; hosts="${HOSTS_FILE:-/etc/hosts}"
re="[[:space:]]registry\\.rmwhs\\.com[[:space:]]+${tag}\$" # only the line this script owns
current="$(grep -E "$re" "$hosts" | awk '{print $1}' || true)"
case "$mode" in
  apply)
    [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 apply <clusterIP>" >&2; exit 2; }
    tmp="$(mktemp)"; grep -v -E "$re" "$hosts" > "$tmp" || true
    printf '%s %s %s\n' "$ip" "$name" "$tag" >> "$tmp"
    cat "$tmp" > "$hosts"; rm -f "$tmp"
    echo "node-hosts: $name -> $ip (was: ${current:-none})" ;;
  remove)
    tmp="$(mktemp)"; grep -v -E "$re" "$hosts" > "$tmp" || true
    cat "$tmp" > "$hosts"; rm -f "$tmp"
    echo "node-hosts: entry removed (was: ${current:-none}); $name resolves publicly again" ;;
  check)
    [[ -n "$ip" ]] || { echo "usage: $0 check <clusterIP>" >&2; exit 2; }
    [[ "$current" == "$ip" ]] || { echo "node-hosts: DRIFT: entry is '${current:-none}', expected $ip" >&2; exit 1; }
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$name/v2/")" || code=000
    [[ "$code" == 401 ]] || { echo "node-hosts: https://$name/v2/ returned $code over the LAN (expect 401 = registry, valid TLS)" >&2; exit 1; }
    echo "node-hosts: ok ($name -> $ip, TLS valid, registry answers)" ;;
  *) echo "usage: $0 apply <clusterIP> | check <clusterIP> | remove" >&2; exit 2 ;;
esac
