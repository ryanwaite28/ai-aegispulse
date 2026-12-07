#!/usr/bin/env bash
# ADR-0025: a registry pull Secret that lives only as long as one integration-test job. It is built from the job's own
# registry login (the job token, which GitLab revokes when the job ends) with the pod's ServiceAccount, in the one
# namespace that ServiceAccount may write to. No standing credential is stored in the cluster.
#   ci/lib/k8s-pull-secret.sh create|delete <namespace> <name>
# create needs CI_REGISTRY, CI_REGISTRY_USER, CI_REGISTRY_PASSWORD. Nothing secret is printed.
set -euo pipefail
action="${1:-}"; ns="${2:-}"; name="${3:-}"
[[ ( "$action" == create || "$action" == delete ) && "$ns" =~ ^[a-z0-9-]+$ && "$name" =~ ^[a-z0-9-]+$ ]] \
  || { echo "usage: $0 create|delete <namespace> <name>" >&2; exit 2; }
sa=/var/run/secrets/kubernetes.io/serviceaccount
[[ -s "$sa/token" ]] || { echo "pull-secret: no ServiceAccount token in this pod" >&2; exit 1; }
api="https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT_HTTPS:-443}/api/v1/namespaces/$ns/secrets"
call() { # call <method> <url> [body-file] -> prints the HTTP status
  local args=(-sS -o /dev/null -w '%{http_code}' --cacert "$sa/ca.crt" -H "Authorization: Bearer $(cat "$sa/token")" -X "$1")
  [[ -n "${3:-}" ]] && args+=(-H 'Content-Type: application/json' --data-binary "@$3")
  curl "${args[@]}" "$2"
}
if [[ "$action" == delete ]]; then
  code="$(call DELETE "$api/$name")"
  [[ "$code" == 200 || "$code" == 404 ]] || { echo "pull-secret: delete answered $code" >&2; exit 1; }
  echo "pull-secret: $ns/$name removed"
  exit 0
fi
: "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}"
b64() { base64 | tr -d '\n'; }
body="$(mktemp)"; trap 'rm -f "$body"' EXIT; chmod 600 "$body"
auth="$(printf '%s:%s' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD" | b64)"
config="$(printf '{"auths":{"%s":{"auth":"%s"}}}' "$CI_REGISTRY" "$auth" | b64)"
printf '{"apiVersion":"v1","kind":"Secret","type":"kubernetes.io/dockerconfigjson","metadata":{"name":"%s","labels":{"aegispulse.io/ci-job":"%s"}},"data":{".dockerconfigjson":"%s"}}' \
  "$name" "${CI_JOB_ID:-local}" "$config" > "$body"
code="$(call POST "$api" "$body")"
[[ "$code" == 201 ]] || { echo "pull-secret: create answered $code" >&2; exit 1; }
echo "pull-secret: $ns/$name created for this job"
