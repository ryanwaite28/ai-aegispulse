#!/usr/bin/env bash
# Phase 9 manifest gate (spec docs/specs/phase-09a-k8s-manifests.md; PROJECT.md §5, NFR-03/05/06/15):
#   1. kustomize build every overlay and bootstrap render → kubeconform -strict (InfisicalSecret: ci/schemas, from the operator CRD)
#   2. cross-environment isolation: no prod host/namespace/vhost/bucket in dev renders and the reverse; no ':latest'
#   3. trivy config (HIGH, CRITICAL) on the overlay renders
#   4. ci/check-resource-budget.sh (NFR-03 per node tier) + ci/lib/quota_check.py (worst case within the bootstrap quota)
#   5. secret keys referenced by each runtime ⊆ its Infisical catalog folder (deploy/infisical/secrets-catalog.yaml)
#   6. data-store init copies under deploy/k8s/base/*/files equal their deploy/compose/init originals (one source of truth)
#   7. ci/lint-libredb.sh: LibreDB Studio seed entries (ADR-0021)
# Tools (docs/steering/tech.md): kustomize, kubeconform, trivy, uv. Exit non-zero on the first failing check group.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
renders=(overlays/dev overlays/prod overlays/k3d-local bootstrap/dev bootstrap/prod)

echo "== 1. build + kubeconform"
for r in "${renders[@]}"; do
  f="$out/$(echo "$r" | tr / -).yaml"
  kustomize build "$root/deploy/k8s/$r" > "$f"
  kubeconform -strict -summary -schema-location default \
    -schema-location "$root/ci/schemas/{{ .ResourceKind }}_{{ .ResourceAPIVersion }}.json" "$f"
done

echo "== 2. cross-environment isolation"
fail=0
check_absent() { # file, pattern, message
  if grep -nE "$2" "$1" >/dev/null; then echo "FAIL $(basename "$1"): $3"; grep -nE "$2" "$1" | sed -n 1,3p; fail=1; fi
}
for f in "$out"/overlays-dev.yaml "$out"/bootstrap-dev.yaml; do
  check_absent "$f" 'aegispulse(-api|-objects)?\.rmwhs\.com' "prod hostname in a dev render (registry.rmwhs.com is shared)"
  check_absent "$f" 'namespace: aegispulse$' "prod namespace in a dev render"
  check_absent "$f" 'aegispulse-prod' "prod vhost/bucket in a dev render"
done
for f in "$out"/overlays-prod.yaml "$out"/bootstrap-prod.yaml; do
  check_absent "$f" 'aegispulse(-api|-objects)?\.rmwhs-dev\.space' "dev hostname in a prod render"
  check_absent "$f" 'aegispulse-dev' "dev namespace/vhost/bucket in a prod render"
done
for f in "$out"/overlays-prod.yaml "$out"/bootstrap-prod.yaml; do # Phase 18 chaos is dev-only (ADR-0014); the scanner
  # also refuses the flag when AEGIS_ENV=prod
  check_absent "$f" 'CHAOS_' "a chaos flag in a prod render"
done
for f in "$out"/overlays-dev.yaml "$out"/overlays-prod.yaml; do # k3d-only stand-ins never reach dev/prod
  check_absent "$f" '^  namespace: rabbitmq$' "k3d-platform object (namespace rabbitmq) in a dev/prod render"
done
if grep -rn "k3d-platform" "$root/deploy/k8s/overlays/dev" "$root/deploy/k8s/overlays/prod" "$root/deploy/k8s/base" >/dev/null; then
  echo "FAIL deploy/k8s/k3d-platform is referenced outside the k3d tooling"; fail=1
fi
for f in "$out"/*.yaml; do check_absent "$f" 'image: [^ ]*:latest' "':latest' image"; done
for env in dev prod; do # every namespaced object names its environment's namespace (2026-12-01: the store-init Secrets had
  # none, so `kubectl apply` put them in `default` and the prod apply overwrote dev's)
  [[ $env == dev ]] && ns=aegispulse-dev || ns=aegispulse
  for f in "$out/bootstrap-$env.yaml" "$out/overlays-$env.yaml"; do
    uv run -q --no-project --with pyyaml==6.0.4 python -c '
import sys, yaml
cluster = {"Namespace", "ClusterRole", "ClusterRoleBinding", "CustomResourceDefinition", "PriorityClass",
           "StorageClass", "IngressClass", "PersistentVolume", "ValidatingWebhookConfiguration",
           "MutatingWebhookConfiguration", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"}
bad = [d["kind"] + "/" + d["metadata"]["name"] for d in yaml.safe_load_all(open(sys.argv[1]))
       if d and d["kind"] not in cluster and d["metadata"].get("namespace") != sys.argv[2]]
[print("FAIL", sys.argv[1].rsplit("/", 1)[-1] + ":", b, "is not in namespace", sys.argv[2]) for b in bad]
sys.exit(1 if bad else 0)' "$f" "$ns" || fail=1
  done
done
# the admission policy's environment → project map equals the secrets catalog (bootstrap/cluster, ADR-0012 addendum)
uv run -q --no-project --with pyyaml==6.0.4 python -c '
import re, sys, yaml
cat = {e: v["project"] for e, v in yaml.safe_load(open(sys.argv[1]))["environments"].items()}
vap = next(d for d in yaml.safe_load_all(open(sys.argv[2])) if d["kind"] == "ValidatingAdmissionPolicy")
expr = next(v["expression"] for v in vap["spec"]["variables"] if v["name"] == "projects")
got = dict(re.findall(r"\x27([a-z]+)\x27: \x27([0-9a-f-]+)\x27", expr))
if got != cat:
    print("FAIL bootstrap/cluster admission policy projects", got, "!= secrets catalog", cat); sys.exit(1)' \
  "$root/deploy/infisical/secrets-catalog.yaml" "$root/deploy/k8s/bootstrap/cluster/infisicalsecret-policy.yaml" || fail=1
# ci/images.tsv (what ci/build.sh builds) = the build:images matrix = the app images dev/prod deploy (ADR-0022)
uv run -q --no-project --with pyyaml==6.0.4 python -c '
import re, sys, yaml
tsv = {l.split("\t")[0] for l in open(sys.argv[1]) if l.strip() and not l.startswith("#")}
class L(yaml.SafeLoader): pass
L.add_constructor("!reference", lambda loader, node: loader.construct_sequence(node))  # GitLab tag
ci = yaml.load(open(sys.argv[2]), Loader=L)["build:images"]["parallel"]["matrix"][0]["IMAGE"]
bad = []
for render in sys.argv[3:]:
    used = set(re.findall(r"image: registry\.rmwhs\.com/apps/aegispulse/([a-z-]+)[:@]", open(render).read()))
    if used != tsv: bad.append(f"{render.rsplit(chr(47), 1)[-1]} deploys {sorted(used ^ tsv)} not matching ci/images.tsv")
if set(ci) != tsv or len(ci) != len(tsv): bad.append(f"build:images matrix differs from ci/images.tsv: {sorted(set(ci) ^ tsv)}")
[print("FAIL", b) for b in bad]
sys.exit(1 if bad else 0)' "$root/ci/images.tsv" "$root/.gitlab-ci.yml" "$out/overlays-dev.yaml" "$out/overlays-prod.yaml" || fail=1
for f in "$out"/overlays-*.yaml; do # edge options (components/edge-options): API rate limit set, whole numbers, 0 = off
  uv run -q --no-project --with pyyaml==6.0.4 python -c '
import re, sys, yaml
api = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Ingress" and d["metadata"]["name"] == "aegispulse-api"]
ann = api[0]["metadata"].get("annotations") or {} if api else {}
bad = [k for k in ("limit-rps", "limit-burst-multiplier")
       if not re.fullmatch(r"[0-9]+", str(ann.get("nginx.ingress.kubernetes.io/" + k, "")))]
[print("FAIL", sys.argv[1].rsplit("/", 1)[-1] + ": aegispulse-api", k, "missing or not a whole number (edge-options.yaml)") for k in bad]
sys.exit(1 if bad or not api else 0)' "$f" || fail=1
done
for f in "$out"/bootstrap-*.yaml "$out"/overlays-k3d-local.yaml; do # every Namespace enforces Pod Security restricted
  uv run -q --no-project --with pyyaml==6.0.4 python -c '
import sys, yaml
bad = [d["metadata"]["name"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Namespace"
       and (d["metadata"].get("labels") or {}).get("pod-security.kubernetes.io/enforce") != "restricted"]
[print("FAIL Namespace", n, "lacks pod-security.kubernetes.io/enforce=restricted") for n in bad]
sys.exit(1 if bad else 0)' "$f" || fail=1
done
# cross-namespace ingress allowlist (§5.7.5, ADR-0021): ingress-nginx anywhere it is used; libredb-studio only to
# postgres/mongo and only with the Studio app podSelector
for f in "$out"/overlays-dev.yaml "$out"/overlays-prod.yaml; do
  uv run -q --no-project --with pyyaml==6.0.4 python - "$f" <<'PY2' || fail=1
import sys, yaml
STUDIO_PODS = {"app.kubernetes.io/name": "libredb-studio", "app.kubernetes.io/instance": "libredb"}
bad = []
for d in yaml.safe_load_all(open(sys.argv[1])):
    if not d or d["kind"] != "NetworkPolicy":
        continue
    target = (d["spec"].get("podSelector") or {}).get("matchLabels", {}).get("app.kubernetes.io/name", "")
    for rule in d["spec"].get("ingress") or []:
        for peer in rule.get("from") or []:
            ns = (peer.get("namespaceSelector") or {}).get("matchLabels", {}).get("kubernetes.io/metadata.name")
            if ns is None:
                continue
            if ns == "ingress-nginx":
                continue
            pods = (peer.get("podSelector") or {}).get("matchLabels")
            if ns == "libredb-studio" and target in ("aegispulse-postgres", "aegispulse-mongo") and pods == STUDIO_PODS:
                continue
            bad.append(f"{d['metadata']['name']}: ingress from namespace {ns} (pods {pods}) is not allowlisted")
for b in bad:
    print("FAIL", b)
sys.exit(1 if bad else 0)
PY2
done
[[ $fail -eq 0 ]] || exit 1
echo "ok"

echo "== 3. trivy config"
mkdir -p "$out/trivy" && cp "$out"/overlays-*.yaml "$out/trivy/"
trivy config --quiet --severity HIGH,CRITICAL --exit-code 1 "$out/trivy"
echo "ok"

echo "== 4. resource budget"
"$root/ci/check-resource-budget.sh"
for env in dev prod; do # 4b: worst case (all pods + Jobs + CronJobs + one surge pod) within the namespace quota
  echo "[$env] namespace quota"
  uv run -q --no-project --with pyyaml==6.0.4 python "$root/ci/lib/quota_check.py" \
    "$out/overlays-$env.yaml" "$out/bootstrap-$env.yaml"
done

echo "== 5. secret references ⊆ catalog folders"
uv run -q --no-project --with pyyaml==6.0.4 python - "$root" "$out/overlays-prod.yaml" <<'PY'
import sys
from pathlib import Path
import yaml
root, render = Path(sys.argv[1]), sys.argv[2]
folders = yaml.safe_load((root / "deploy/infisical/secrets-catalog.yaml").read_text())["folders"]
bad = []
for doc in yaml.safe_load_all(open(render)):
    if not doc:
        continue
    spec = doc.get("spec", {})
    pod = (spec.get("template") or spec.get("jobTemplate", {}).get("spec", {}).get("template") or {}).get("spec", {})
    for ctr in pod.get("containers", []) + pod.get("initContainers", []):
        for src in ctr.get("envFrom", []) or []:
            name = (src.get("secretRef") or {}).get("name")
            if name and name.removeprefix("aegispulse-").removesuffix("-secrets") not in folders:
                bad.append(f"{doc['kind']}/{doc['metadata']['name']}: envFrom {name} is not a catalog folder")
        for e in ctr.get("env", []) or []:
            ref = (e.get("valueFrom") or {}).get("secretKeyRef")
            if not ref:
                continue
            folder = ref["name"].removeprefix("aegispulse-").removesuffix("-secrets")
            if ref["key"] not in (folders.get(folder) or {}):
                bad.append(f"{doc['kind']}/{doc['metadata']['name']}: {ref['name']}.{ref['key']} not in catalog folder {folder}")
for b in bad:
    print("FAIL", b)
sys.exit(1 if bad else 0)
PY
# 5b (Phase 9b): every Secret a dev/prod workload reads is synced by an InfisicalSecret in that render, except the
# operator-applied store init scripts (bootstrap/store-init, MB-07)
for env in dev prod; do
  uv run -q --no-project --with pyyaml==6.0.4 python "$root/ci/lib/secret_sync_check.py" "$out/overlays-$env.yaml" "$env"
done
echo "ok"

echo "== 6. k8s init copies = compose originals"
copies=(
  "common/files/render.sh:render.sh"
  "../bootstrap/store-init/files/01-roles-schemas.sh:postgres/01-roles-schemas.sh"
  "../bootstrap/store-init/files/01-users.js:mongo/01-users.js"
  "redis/files/redis.conf.tmpl:redis/redis.conf.tmpl"
  "objectstore/files/s3.json.tmpl:objectstore/s3.json.tmpl"
)
for pair in "${copies[@]}"; do
  k8s="$root/deploy/k8s/base/${pair%%:*}"; compose="$root/deploy/compose/init/${pair#*:}"
  if ! cmp -s "$k8s" "$compose"; then echo "FAIL ${pair%%:*} differs from deploy/compose/init/${pair#*:} (copy it over)"; fail=1; fi
done
[[ $fail -eq 0 ]] || exit 1
echo "ok"

echo "== 7. LibreDB Studio seed entries"
"$root/ci/lint-libredb.sh"
echo "lint-k8s: all checks passed"
