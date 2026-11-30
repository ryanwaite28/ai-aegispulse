"""Builds the k3d-local Secrets from the local .env (spec phase-09a, k3d parity).

Values are read through `docker compose config` in memory and written as Secret manifests to stdout, for
`kubectl apply -f -`. Nothing is printed to the terminal, stored, or passed on a command line.

  k3d_secrets.py render FILE   one `aegispulse-{folder}-secrets` per Secret the rendered overlay references, holding
                               exactly the referenced keys (secretKeyRef) or the whole catalog folder (envFrom)
  k3d_secrets.py rabbitmq      Secret `rabbitmq-env` (namespace rabbitmq) for the k3d broker and its init Job

Each value comes from the compose service of the same name (registry also from registry-bootstrap), so
composed connection strings match what compose runs. Compose host names are rewritten to in-cluster names.
Anything else comes from .env. Usage: uv run --no-project --with pyyaml==6.0.4 python scripts/dev/k3d_secrets.py ...
"""

import base64
import hashlib
import hmac
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]
NAMESPACE = "aegispulse-local"
BROKER = "rabbitmq.rabbitmq.svc.cluster.local:5672"
# compose host → k3d in-cluster name, inside composed URLs
HOSTS = {
    "@rabbitmq:5672": f"@{BROKER}",
    "@redis:6379": "@aegispulse-redis:6379",
    "@mongo:27017": "@aegispulse-mongo-0.aegispulse-mongo:27017",
}
# Catalog folder → compose services whose environment holds its keys (default: the folder name itself).
SERVICES = {"registry": ["registry", "registry-bootstrap"]}
# Cluster-only catalog keys that local compose never has (ADR-0021 viewer roles). k3d derives throwaway values from the
# local admin password (stable across `make k3d-up` runs, so they keep matching the role created at first init); they
# exist only inside the k3d Secret.
CLUSTER_ONLY = {"PG_STUDIO_PASSWORD": "POSTGRES_ADMIN_PASSWORD", "MONGO_STUDIO_PASSWORD": "MONGO_ADMIN_PASSWORD"}

Env = dict[str, str]


def compose_services() -> dict[str, Env]:
    out = subprocess.run(
        [
            *("docker", "compose", "--env-file", ".env", "--profile", "tools"),
            *("-f", "deploy/compose/docker-compose.yml", "config", "--format", "json"),
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    services: dict[str, Any] = json.loads(out)["services"]
    return {
        name: {str(k): str(v) for k, v in (svc.get("environment") or {}).items() if v is not None}
        for name, svc in services.items()
    }


def rewrite(value: str) -> str:
    for old, new in HOSTS.items():
        value = value.replace(old, new)
    return value


def dotenv(services: dict[str, Env]) -> Env:
    """Every .env key (postgres loads the whole file via env_file), plus the derived cluster-only keys."""
    env = dict(services["postgres"])
    for key, base in CLUSTER_ONLY.items():
        if key not in env and base in env:
            env[key] = hmac.new(env[base].encode(), f"k3d:{key}".encode(), hashlib.sha256).hexdigest()[:48]
    env["AMQP_URL_TOPOLOGY"] = f"amqp://aegis_topology:{env['RABBITMQ_TOPOLOGY_PASSWORD']}@{BROKER}/aegispulse-local"
    return env


def resolve(folder: str, key: str, services: dict[str, Env], base: Env) -> str | None:
    for name in SERVICES.get(folder, [folder]):
        if key in services.get(name, {}):
            return rewrite(services[name][key])
    return base.get(key)


def referenced(render: str, catalog: dict[str, dict[str, str]]) -> dict[str, set[str]]:
    """Secret folder → keys the rendered overlay reads from it."""
    refs: dict[str, set[str]] = {}
    for doc in yaml.safe_load_all(render):
        if not doc:
            continue
        spec = doc.get("spec") or {}
        tpl = spec.get("template") or (spec.get("jobTemplate") or {}).get("spec", {}).get("template") or {}
        pod = tpl.get("spec") or {}
        for ctr in pod.get("containers", []) + pod.get("initContainers", []):
            for e in ctr.get("env") or []:
                ref = (e.get("valueFrom") or {}).get("secretKeyRef")
                if ref:
                    folder = ref["name"].removeprefix("aegispulse-").removesuffix("-secrets")
                    refs.setdefault(folder, set()).add(ref["key"])
            for src in ctr.get("envFrom") or []:
                name = (src.get("secretRef") or {}).get("name")
                if name:
                    folder = name.removeprefix("aegispulse-").removesuffix("-secrets")
                    refs.setdefault(folder, set()).update(catalog.get(folder, {}))
    return refs


def secret(name: str, namespace: str, data: Env) -> dict[str, Any]:
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "type": "Opaque",
        "metadata": {"name": name, "namespace": namespace, "labels": {"app.kubernetes.io/part-of": "aegispulse"}},
        "data": {k: base64.b64encode(v.encode()).decode() for k, v in sorted(data.items())},
    }


def main(argv: list[str]) -> int:
    services = compose_services()
    base = dotenv(services)
    if argv[:1] == ["rabbitmq"]:
        broker = {k: v for k, v in base.items() if k.startswith("RABBITMQ_")}
        sys.stderr.write(f"k3d_secrets: rabbitmq-env: {len(broker)} keys\n")
        sys.stdout.write(yaml.safe_dump(secret("rabbitmq-env", "rabbitmq", broker)))
        return 0
    if argv[:1] != ["render"] or len(argv) != 2:
        sys.stderr.write("usage: k3d_secrets.py render FILE | rabbitmq\n")
        return 2
    catalog = yaml.safe_load((ROOT / "deploy/infisical/secrets-catalog.yaml").read_text())["folders"]
    docs = []
    for folder, keys in sorted(referenced(Path(argv[1]).read_text(), catalog).items()):
        data: Env = {}
        missing: list[str] = []
        for key in sorted(keys):
            value = resolve(folder, key, services, base)
            if value is None:
                missing.append(key)
            else:
                data[key] = value
        if missing:
            sys.stderr.write(f"k3d_secrets: {folder}: no local value for {', '.join(missing)} (run make env)\n")
            return 1
        docs.append(secret(f"aegispulse-{folder}-secrets", NAMESPACE, data))
        sys.stderr.write(f"k3d_secrets: {folder}: {len(data)} keys\n")
    sys.stdout.write(yaml.safe_dump_all(docs, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
