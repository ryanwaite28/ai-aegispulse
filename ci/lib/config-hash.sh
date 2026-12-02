#!/usr/bin/env bash
# Sourced by ci/deploy.sh and ci/rollback.sh. stamp_config_hash <overlay dir> <render file>: the runtime ConfigMap
# aegispulse-env-config has a fixed name (no hash suffix) and pods only read env at start, so a config change (e.g. the
# OTLP endpoint) would otherwise never reach running pods. This adds the ConfigMap's content hash to every Deployment's
# pod template (aegispulse.io/env-config-hash) and re-renders: a config change rolls the Deployments, nothing else does.
# StatefulSets and Jobs are left alone (stores take no runtime config; Jobs are re-created each deploy anyway).
stamp_config_hash() {
  local overlay="$1" render="$2" hash
  hash="$(python3 -c '
import re, sys, hashlib
for doc in open(sys.argv[1]).read().split("\n---\n"):
    if re.search(r"^kind: ConfigMap$", doc, re.M) and re.search(r"^  name: aegispulse-env-config$", doc, re.M):
        print(hashlib.sha256(doc.encode()).hexdigest()[:16]); break' "$render")"
  [[ -n "$hash" ]] || { echo "config-hash: aegispulse-env-config not found in the render" >&2; return 1; }
  cat > "$overlay/env-config-hash.patch.yaml" <<YAML
apiVersion: apps/v1
kind: Deployment
metadata:
  name: any
spec:
  template:
    metadata:
      annotations:
        aegispulse.io/env-config-hash: "$hash"
YAML
  (cd "$overlay" && kustomize edit add patch --path env-config-hash.patch.yaml --kind Deployment)
  kustomize build "$overlay" > "$render"
  echo "config-hash: aegispulse-env-config $hash stamped on Deployments"
}
