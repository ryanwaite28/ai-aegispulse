"""Builds the k3d-local Secrets `aegispulse-{folder}-secrets` from the local .env (spec phase-09a, k3d parity).

The values are read through `docker compose config` in memory and written as one Secret manifest to stdout, for
`kubectl apply -f -`. Nothing is printed to the terminal, stored, or passed on a command line. Only catalog keys
(deploy/infisical/secrets-catalog.yaml) that exist in .env are included; `reference` keys composed from other folders
are not (9a3 adds the runtimes' composed connection strings).

Usage: uv run --no-project --with pyyaml==6.0.4 python scripts/dev/k3d_secrets.py FOLDER... | kubectl apply -f -
"""

import base64
import hashlib
import hmac
import json
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
NAMESPACE = "aegispulse-local"
# Cluster-only catalog keys that local compose never has (ADR-0021 viewer roles). k3d derives throwaway values from the
# local admin password (stable across `make k3d-up` runs, so they keep matching the role created at first init); they
# exist only inside the k3d Secret.
CLUSTER_ONLY = {"PG_STUDIO_PASSWORD": "POSTGRES_ADMIN_PASSWORD", "MONGO_STUDIO_PASSWORD": "MONGO_ADMIN_PASSWORD"}


def compose_env() -> dict[str, str]:
    """Every .env key, as compose resolves it for a service that loads the whole file (postgres: env_file .env)."""
    out = subprocess.run(
        [
            *("docker", "compose", "--env-file", ".env"),
            *("-f", "deploy/compose/docker-compose.yml", "config", "--format", "json"),
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    env = json.loads(out)["services"]["postgres"]["environment"]
    return {str(k): str(v) for k, v in env.items() if v is not None}


def main(folders: list[str]) -> int:
    catalog = yaml.safe_load((ROOT / "deploy/infisical/secrets-catalog.yaml").read_text())["folders"]
    unknown = [f for f in folders if f not in catalog]
    if not folders or unknown:
        sys.stderr.write(f"k3d_secrets: unknown or missing folder(s): {unknown or 'none given'}\n")
        return 2
    env = compose_env()
    for key, base in CLUSTER_ONLY.items():
        if key not in env and base in env:
            env[key] = hmac.new(env[base].encode(), f"k3d:{key}".encode(), hashlib.sha256).hexdigest()[:48]
    docs = []
    for folder in folders:
        keys = [k for k, gen in catalog[folder].items() if gen != "reference"]
        missing = [k for k in keys if k not in env]
        if missing:
            sys.stderr.write(f"k3d_secrets: {folder}: not in .env: {', '.join(missing)} (run make env)\n")
            return 1
        metadata = {
            "name": f"aegispulse-{folder}-secrets",
            "namespace": NAMESPACE,
            "labels": {"app.kubernetes.io/part-of": "aegispulse"},
        }
        data = {k: base64.b64encode(env[k].encode()).decode() for k in keys}
        docs.append({"apiVersion": "v1", "kind": "Secret", "type": "Opaque", "metadata": metadata, "data": data})
        sys.stderr.write(f"k3d_secrets: {folder}: {len(keys)} keys\n")
    sys.stdout.write(yaml.safe_dump_all(docs, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
