"""Phase 9b: every Secret a dev/prod workload reads is synced by an InfisicalSecret in the same render (ADR-0012).

Exceptions: the store init-script Secrets, which the operator applies with the cluster-admin bootstrap (MB-07). Also
fails on an InfisicalSecret whose envSlug is not the render's environment, and on one that syncs a Secret nothing uses.
Reports how many InfisicalSecrets still carry the PENDING-MB-08 identity placeholder. Usage: RENDER ENV
"""

import sys
from pathlib import Path
from typing import Any

import yaml

BOOTSTRAP = {"aegispulse-postgres-initdb", "aegispulse-mongo-initdb"}


def pod_spec(doc: dict[str, Any]) -> dict[str, Any]:
    spec = doc.get("spec") or {}
    tpl = spec.get("template") or (spec.get("jobTemplate") or {}).get("spec", {}).get("template") or {}
    pod: dict[str, Any] = tpl.get("spec") or {}
    return pod


def main(render: str, env: str) -> int:
    docs = [d for d in yaml.safe_load_all(Path(render).read_text()) if d]
    synced: set[str] = set()
    bad: list[str] = []
    pending = 0
    for d in docs:
        if d["kind"] != "InfisicalSecret":
            continue
        auth = d["spec"]["authentication"]["kubernetesAuth"]
        if auth["secretsScope"]["envSlug"] != env:
            bad.append(f"{d['metadata']['name']}: envSlug {auth['secretsScope']['envSlug']} in the {env} render")
        pending += auth["identityId"] == "PENDING-MB-08"
        synced |= {r["secretName"] for r in d["spec"]["managedKubeSecretReferences"]}
    used: set[str] = set()
    for d in docs:
        pod = pod_spec(d)
        for c in pod.get("containers", []) + pod.get("initContainers", []):
            for e in c.get("env") or []:
                ref = (e.get("valueFrom") or {}).get("secretKeyRef")
                if ref:
                    used.add(ref["name"])
            used |= {s["secretRef"]["name"] for s in c.get("envFrom") or [] if s.get("secretRef")}
        used |= {v["secret"]["secretName"] for v in pod.get("volumes", []) if v.get("secret")}
    bad += [f"Secret {n} is used but no InfisicalSecret syncs it" for n in sorted(used - synced - BOOTSTRAP)]
    bad += [f"InfisicalSecret syncs {n}, which nothing uses" for n in sorted(synced - used)]
    for b in bad:
        print("FAIL", b)
    print(f"[{env}] {len(synced)} synced Secrets; operator identity pending (MB-08) on {pending} InfisicalSecrets")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
