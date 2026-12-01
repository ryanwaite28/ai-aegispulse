"""Phase 9b: every Secret a dev/prod workload reads is synced by an InfisicalSecret in the same render (ADR-0012).

Exceptions: the store init-script Secrets, which the operator applies with the cluster-admin bootstrap (MB-07). Also
fails on an InfisicalSecret whose envSlug is not the render's environment, on one that syncs a Secret nothing uses, on
one that does not authenticate with Universal Auth through the namespace's own credentials Secret (ADR-0012 addendum),
on any workload that reads that credentials Secret (it is the operator's alone), and on a projectId that is not the
render environment's own Infisical project from the secrets catalog (one project per environment). A PENDING project
id is reported, not failed. Usage: RENDER ENV
"""

import sys
from pathlib import Path
from typing import Any

import yaml

CATALOG = Path(__file__).resolve().parents[2] / "deploy" / "infisical" / "secrets-catalog.yaml"
BOOTSTRAP = {"aegispulse-postgres-initdb", "aegispulse-mongo-initdb"}
CREDENTIALS = "aegispulse-infisical-universal-auth"  # written by scripts/infisical/operator_identities.py (MB-08)


def pod_spec(doc: dict[str, Any]) -> dict[str, Any]:
    spec = doc.get("spec") or {}
    tpl = spec.get("template") or (spec.get("jobTemplate") or {}).get("spec", {}).get("template") or {}
    pod: dict[str, Any] = tpl.get("spec") or {}
    return pod


def main(render: str, env: str) -> int:
    docs = [d for d in yaml.safe_load_all(Path(render).read_text()) if d]
    synced: set[str] = set()
    bad: list[str] = []
    project = str(yaml.safe_load(CATALOG.read_text())["environments"][env]["project"])
    pending_project = 0
    for d in docs:
        if d["kind"] != "InfisicalSecret":
            continue
        name = d["metadata"]["name"]
        methods = d["spec"]["authentication"]
        if set(methods) != {"universalAuth"}:
            bad.append(f"{name}: authentication must be universalAuth only, found {sorted(methods)}")
            continue
        auth = methods["universalAuth"]
        if auth["secretsScope"]["projectId"] != project:
            bad.append(f"{name}: projectId {auth['secretsScope']['projectId']} is not the {env} project {project}")
        pending_project += project.startswith("PENDING")
        if auth["secretsScope"]["envSlug"] != env:
            bad.append(f"{name}: envSlug {auth['secretsScope']['envSlug']} in the {env} render")
        refs = d["spec"]["managedKubeSecretReferences"]
        cred = auth["credentialsRef"]
        if cred["secretName"] != CREDENTIALS or {r["secretNamespace"] for r in refs} != {cred["secretNamespace"]}:
            bad.append(f"{name}: credentials must be {CREDENTIALS} in the namespace it syncs into")
        synced |= {r["secretName"] for r in refs}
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
    for d in docs:  # registry pull Secrets are referenced from ServiceAccounts, not pod specs
        if d["kind"] == "ServiceAccount":
            used |= {s["name"] for s in d.get("imagePullSecrets") or []}
    bad += [f"Secret {n} is used but no InfisicalSecret syncs it" for n in sorted(used - synced - BOOTSTRAP)]
    bad += [f"InfisicalSecret syncs {n}, which nothing uses" for n in sorted(synced - used)]
    if CREDENTIALS in used:
        bad.append(f"a workload reads {CREDENTIALS}; only the Infisical operator may")
    for b in bad:
        print("FAIL", b)
    note = f"; Infisical project still {project} on {pending_project} InfisicalSecrets" if pending_project else ""
    print(f"[{env}] {len(synced)} synced Secrets, all via Universal Auth credentials {CREDENTIALS}{note}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
