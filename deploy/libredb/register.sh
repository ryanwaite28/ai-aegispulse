#!/usr/bin/env bash
# Registers AegisPulse's Postgres + MongoDB with the cluster's shared LibreDB Studio (ADR-0021, MB-17,
# spec docs/specs/phase-09e-libredb-studio.md, context docs/libredb-studio-context.md).
#
#   KUBECONFIG=~/.kube/config deploy/libredb/register.sh register dev [prod]
#   KUBECONFIG=~/.kube/config deploy/libredb/register.sh remove dev [prod]
#   deploy/libredb/register.sh selftest          (offline: merge logic against a fixture; no cluster)
#
# Operator-run only (never CI, never the agent): it reads each environment's synced store Secrets and writes two shared
# objects in namespace libredb-studio. It touches only aegispulse-* seed entries and AEGISPULSE_* credential keys;
# other projects' entries are kept. Credentials travel by pipe/environment only: never argv, never echoed, never on disk.
# Requires: kubectl, python3 with PyYAML (as the LibreDB context doc assumes).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
studio_ns=libredb-studio
deploy=libredb-libredb-studio
cm=libredb-seed-connections
secret=libredb-seed-credentials
merge() { python3 "$here/seed_merge.py" "$@"; }

usage() { echo "usage: $0 register|remove dev|prod... | selftest" >&2; exit 2; }
cmd="${1:-}"; [[ $# -gt 0 ]] && shift
python3 -c 'import yaml' 2>/dev/null || { echo "register: python3 needs PyYAML" >&2; exit 2; }
case "$cmd" in
  selftest) merge selftest; merge lint && echo "lint: ok"; exit 0 ;;
  register|remove) ;;
  *) usage ;;
esac
[[ $# -gt 0 ]] || usage
for env in "$@"; do [[ "$env" == dev || "$env" == prod ]] || usage; done
[[ -n "${KUBECONFIG:-}" ]] || { echo "register: set KUBECONFIG explicitly (cluster standard)" >&2; exit 2; }
# Prod precondition (ADR-0021, security review M3): Studio's own login must not be the only gate in front of tenant-wide
# prod data. The operator confirms Cloudflare Access (SSO + MFA) protects libredb.rmwhs.com before registering prod.
if [[ "$cmd" == register && " $* " == *" prod "* && "${LIBREDB_PROD_ACCESS_GATED:-}" != yes ]]; then
  echo "register: prod needs Cloudflare Access (SSO + MFA) on libredb.rmwhs.com first; then re-run with LIBREDB_PROD_ACCESS_GATED=yes (MB-17)" >&2
  exit 3
fi
merge lint >/dev/null || { echo "register: deploy/libredb/aegispulse-connections.yaml fails lint" >&2; merge lint; exit 1; }

# --- Step 0 (context doc): the shared seeding bootstrap is an owner decision on a shared Helm release; never done here.
if ! kubectl -n "$studio_ns" get deploy "$deploy" >/dev/null 2>&1; then
  echo "register: deployment $studio_ns/$deploy not found; is LibreDB Studio installed?" >&2; exit 3
fi
# Order (MB-17): this script may run before the owner enables seeding on the shared release. It then STAGES: it creates
# $secret and $cm itself, with real AegisPulse entries (never an empty connections list, which Studio's schema may
# reject), and stops before restarting Studio, printing the values change to make. The Helm change stays the owner's.
enabled=1
kubectl -n "$studio_ns" get deploy "$deploy" -o yaml | grep -q libredb-seed || enabled=0
if ! kubectl -n "$studio_ns" get secret "$secret" >/dev/null 2>&1; then
  [[ "$cmd" == register ]] || { echo "register: nothing registered yet ($secret absent)"; exit 0; }
  create_secret=1 # created only after every read below succeeded: a failed run changes nothing
fi

# The store NetworkPolicies admit only pods labelled like the Studio Deployment (ADR-0021); a mismatch would silently
# block every connection, so check the live pod template before registering.
labels="$(kubectl -n "$studio_ns" get deploy "$deploy" -o 'jsonpath={.spec.template.metadata.labels}')"
for want in '"app.kubernetes.io/name":"libredb-studio"' '"app.kubernetes.io/instance":"libredb"'; do
  [[ "$labels" == *"$want"* ]] || {
    echo "register: Studio pods lack $want; update STUDIO in the store NetworkPolicies (ADR-0021) first" >&2; exit 3; }
done

ns_of() { [[ "$1" == prod ]] && echo aegispulse || echo aegispulse-dev; }
secret_value() { # namespace secret key → value on stdout (captured by the caller, never printed)
  kubectl -n "$1" get secret "$2" -o "jsonpath={.data.$3}" | base64 -d
}

creds_changed=0
if [[ "$cmd" == register ]]; then
  for env in "$@"; do
    ns="$(ns_of "$env")"; up="$(echo "$env" | tr '[:lower:]' '[:upper:]')"
    for src in aegispulse-postgres-secrets aegispulse-mongo-secrets; do
      kubectl -n "$ns" get secret "$src" >/dev/null 2>&1 || {
        echo "register: $ns/$src does not exist yet; run this after the first $env deploy has synced the store Secrets" >&2
        exit 1; }
    done
    pg="$(secret_value "$ns" aegispulse-postgres-secrets PG_STUDIO_PASSWORD)"
    mg="$(secret_value "$ns" aegispulse-mongo-secrets MONGO_STUDIO_PASSWORD)"
    [[ -n "$pg" && -n "$mg" ]] || { echo "register: $ns lacks PG_STUDIO_PASSWORD/MONGO_STUDIO_PASSWORD (re-run the Infisical seeder, MB-06)" >&2; exit 1; }
    export "AEGISPULSE_${up}_PG_PASSWORD=$pg"
    export "AEGISPULSE_${up}_MONGO_URI=mongodb://studio_reader:${mg}@aegispulse-mongo.${ns}.svc.cluster.local:27017/aegispulse_events?authSource=admin&directConnection=true"
    unset pg mg
  done
  if [[ "${create_secret:-0}" == 1 ]]; then
    kubectl -n "$studio_ns" create secret generic "$secret" >/dev/null
    echo "register: created $studio_ns/$secret (staging)"
  fi
  set +e
  patch="$(kubectl -n "$studio_ns" get secret "$secret" -o json | merge creds "$@")"; rc=$?
  set -e
  if [[ $rc -eq 0 ]]; then
    printf '%s' "$patch" | kubectl -n "$studio_ns" patch secret "$secret" --type merge --patch-file /dev/stdin >/dev/null
    creds_changed=1; echo "register: credentials updated ($*)"
  elif [[ $rc -eq 10 ]]; then echo "register: credentials unchanged ($*)"
  else exit "$rc"; fi
  unset patch
else
  set +e
  patch="$(kubectl -n "$studio_ns" get secret "$secret" -o json | merge uncreds "$@")"; rc=$?
  set -e
  if [[ $rc -eq 0 ]]; then
    printf '%s' "$patch" | kubectl -n "$studio_ns" patch secret "$secret" --type json --patch-file /dev/stdin >/dev/null
    creds_changed=1; echo "register: credentials removed ($*)"
  elif [[ $rc -ne 10 ]]; then exit "$rc"; fi
fi

# --- seed file: read-modify-apply; only aegispulse-{env}-* entries change
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
if kubectl -n "$studio_ns" get configmap "$cm" >/dev/null 2>&1; then
  kubectl -n "$studio_ns" get configmap "$cm" -o 'jsonpath={.data.seed-connections\.yaml}' > "$work/current.yaml"
else
  printf 'version: "1"\nconnections: []\n' > "$work/current.yaml" # merge base only; what is applied has our entries
fi
if [[ "$cmd" == register ]]; then merge merge "$@" < "$work/current.yaml" > "$work/seed.yaml"
else merge remove "$@" < "$work/current.yaml" > "$work/seed.yaml"; fi
python3 -c 'import sys, yaml; yaml.safe_load(open(sys.argv[1]))' "$work/seed.yaml"
kubectl -n "$studio_ns" create configmap "$cm" --from-file=seed-connections.yaml="$work/seed.yaml" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
echo "register: seed entries updated ($cmd: $*); Studio picks them up within ~3 min"

if [[ $enabled -eq 0 ]]; then
  cat <<STAGED
register: STAGED. Studio does not load seed connections yet (one-time, shared release; owner decision).
Add to the libredb-studio values (install script template and live release), then helm upgrade via the script:
  seedConnections: { enabled: true, existingConfigMap: $cm, configMapKey: seed-connections.yaml, cacheTTL: 60000 }
  extraEnvFrom: keep the libredb-studio-config entry and add  - secretRef: { name: $secret, optional: true }
Then re-run: $0 $cmd $*   (a no-op apart from verifying), and check the Studio UI.
STAGED
  exit 0
fi
if [[ $creds_changed -eq 1 ]]; then
  kubectl -n "$studio_ns" rollout restart "deploy/$deploy" >/dev/null
  kubectl -n "$studio_ns" rollout status "deploy/$deploy" --timeout=180s
fi
echo "register: done. Verify in the Studio UI: group AegisPulse, and the admin 'Seed sources' card shows no undefined variables."
