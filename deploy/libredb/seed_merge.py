"""Seed-file logic for deploy/libredb/register.sh and ci/lint-libredb.sh (ADR-0021). Python 3 + PyYAML only.

  seed_merge.py lint                       validate deploy/libredb/aegispulse-connections.yaml (exit 1 on a violation)
  seed_merge.py merge ENV... < current     print the shared seed file with the aegispulse-ENV-* entries replaced
  seed_merge.py remove ENV... < current    print the shared seed file without the aegispulse-ENV-* entries
  seed_merge.py creds ENV... < secret.json  print a merge patch for the AEGISPULSE_* keys, taken from this process's
                                           environment (never argv); exit 10 when nothing changes
  seed_merge.py uncreds ENV... < secret.json  print a JSON patch removing those keys (exit 10 when none exist)
  seed_merge.py selftest                   run merge/remove against fixtures/shared-seed.yaml

The shared file belongs to every project on the cluster's LibreDB Studio: other entries are never changed or reordered.
"""

import base64
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

import yaml

HERE = Path(__file__).resolve().parent
PREFIX = "aegispulse-"
ENVS = {"dev": "development", "prod": "production"}
CONNECTION_STRING_TYPES = {
    *("postgres", "mysql", "sqlite", "libsql", "oracle"),
    *("db2", "clickhouse", "mongodb", "couchbase"),
}
WHOLE_REF = re.compile(r"^\$\{AEGISPULSE_(DEV|PROD)_[A-Z0-9_]+\}$")
ID_PATTERN = re.compile(r"^[a-z0-9-]{1,64}$")

Connection = dict[str, Any]


def ours() -> list[Connection]:
    doc = yaml.safe_load((HERE / "aegispulse-connections.yaml").read_text())
    conns: list[Connection] = doc["connections"]
    return conns


def lint(conns: list[Connection]) -> list[str]:
    errors: list[str] = []
    ids = [str(c.get("id", "")) for c in conns]
    if len(ids) != len(set(ids)):
        errors.append("duplicate ids")
    for c in conns:
        cid = str(c.get("id", ""))
        if not cid.startswith(PREFIX) or not ID_PATTERN.match(cid):
            errors.append(f"{cid}: id must match {PREFIX}[a-z0-9-]+ (max 64)")
        if c.get("roles") != ["admin"]:
            errors.append(f"{cid}: roles must be ['admin']")
        if c.get("managed") is not True or c.get("readOnly") is not True:
            errors.append(f"{cid}: managed and readOnly must be true")
        if c.get("mcp") is not False or "agentUser" in c or "agentPassword" in c:
            errors.append(f"{cid}: mcp must be false and no agent credentials (no AI-agent access)")
        env = cid.removeprefix(PREFIX).split("-")[0]
        if ENVS.get(env) != c.get("environment"):
            errors.append(f"{cid}: environment must be {ENVS.get(env)}")
        for field in ("password", "connectionString"):
            if field in c and not WHOLE_REF.match(str(c[field])):
                errors.append(f"{cid}: {field} must be one whole ${{AEGISPULSE_{env.upper()}_*}} reference")
            if field in c and f"AEGISPULSE_{env.upper()}_" not in str(c[field]):
                errors.append(f"{cid}: {field} references another environment's credential")
        if "connectionString" in c and c.get("type") not in CONNECTION_STRING_TYPES:
            errors.append(f"{cid}: type {c.get('type')} refuses connectionString (would fail every project's seeds)")
        if "password" not in c and "connectionString" not in c:
            errors.append(f"{cid}: needs a password or connectionString reference")
    return errors


def validate_shared(doc: dict[str, Any]) -> None:
    if str(doc.get("version")) != "1":
        raise ValueError('seed file version must be "1"')
    conns = doc.get("connections") or []
    if not conns:
        raise ValueError("seed file needs at least one connection")
    ids = [c.get("id") for c in conns]
    if len(ids) != len(set(ids)):
        raise ValueError("seed file has duplicate ids")


def env_of(conn: Connection) -> str:
    return str(conn.get("id", "")).removeprefix(PREFIX).split("-")[0]


def replaced(conn: Connection, envs: list[str]) -> bool:
    """True for entries this run owns: aegispulse-{env}-* of a requested env, and stray aegispulse-* ids of no env."""
    cid = str(conn.get("id", ""))
    return cid.startswith(PREFIX) and (env_of(conn) in envs or env_of(conn) not in ENVS)


def merged(current: str, envs: list[str]) -> str:
    doc: dict[str, Any] = yaml.safe_load(current) or {"version": "1", "connections": []}
    others = [c for c in doc.get("connections") or [] if not replaced(c, envs)]
    mine = [c for c in ours() if env_of(c) in envs]
    doc["version"] = "1"
    doc["connections"] = others + mine
    validate_shared(doc)
    return yaml.safe_dump(doc, sort_keys=False)


def removed(current: str, envs: list[str]) -> str:
    doc: dict[str, Any] = yaml.safe_load(current) or {}
    doc["connections"] = [c for c in doc.get("connections") or [] if not replaced(c, envs)]
    if doc["connections"]:
        validate_shared(doc)
    return yaml.safe_dump(doc, sort_keys=False)


UNCHANGED = 10


def cred_keys(envs: list[str]) -> list[str]:
    return [f"AEGISPULSE_{e.upper()}_{k}" for e in envs for k in ("PG_PASSWORD", "MONGO_URI")]


def cred_patch(secret_json: str, envs: list[str]) -> str | None:
    """Merge patch (stringData) for the keys whose value differs from the Secret; None when all are current."""
    current = (json.loads(secret_json or "{}").get("data")) or {}
    changed: dict[str, str] = {}
    for key in cred_keys(envs):
        value = os.environ.get(key, "")
        if not value:
            raise ValueError(f"{key} is empty: the environment's store Secret lacks the studio password")
        if base64.b64decode(current.get(key, "")).decode() != value:
            changed[key] = value
    return json.dumps({"stringData": changed}) if changed else None


def cred_removal(secret_json: str, envs: list[str]) -> str | None:
    current = (json.loads(secret_json or "{}").get("data")) or {}
    ops = [{"op": "remove", "path": f"/data/{k}"} for k in cred_keys(envs) if k in current]
    return json.dumps(ops) if ops else None


def by_id(doc: dict[str, Any]) -> dict[str, Connection]:
    return {str(c["id"]): c for c in doc["connections"]}


def cred_selftest() -> bool:
    os.environ.update({"AEGISPULSE_DEV_PG_PASSWORD": "a" * 8, "AEGISPULSE_DEV_MONGO_URI": "mongodb://x"})
    secret = {"data": {"AEGISPULSE_DEV_PG_PASSWORD": base64.b64encode(b"a" * 8).decode(), "OTHER": "eA=="}}
    patch = json.loads(cred_patch(json.dumps(secret), ["dev"]) or "{}")
    full = {"data": {**secret["data"], "AEGISPULSE_DEV_MONGO_URI": base64.b64encode(b"mongodb://x").decode()}}
    removal = json.loads(cred_removal(json.dumps(full), ["dev"]) or "[]")
    return (
        patch == {"stringData": {"AEGISPULSE_DEV_MONGO_URI": "mongodb://x"}}
        and cred_patch(json.dumps(full), ["dev"]) is None
        and {o["path"] for o in removal} == {"/data/AEGISPULSE_DEV_PG_PASSWORD", "/data/AEGISPULSE_DEV_MONGO_URI"}
    )


def selftest() -> int:
    shared = (HERE / "fixtures" / "shared-seed.yaml").read_text()
    once = yaml.safe_load(merged(shared, ["dev", "prod"]))
    twice = yaml.safe_load(merged(yaml.safe_dump(once), ["dev", "prod"]))
    dev_later = yaml.safe_load(merged(yaml.safe_dump(once), ["dev"]))
    dev_first = yaml.safe_load(merged(shared, ["dev"]))
    prod_gone = yaml.safe_load(removed(yaml.safe_dump(once), ["prod"]))
    gone = yaml.safe_load(removed(yaml.safe_dump(once), ["dev", "prod"]))
    other = yaml.safe_load(shared)["connections"]
    checks = {
        "other project's entries kept unchanged": [c for c in once["connections"] if c["id"] == "otherapp-postgres"]
        == [c for c in other if c["id"] == "otherapp-postgres"],
        "stale aegispulse entry replaced": all(c["id"] != "aegispulse-old" for c in once["connections"]),
        "four aegispulse entries": sum(c["id"].startswith(PREFIX) for c in once["connections"]) == 4,
        "idempotent": once == twice,
        "re-registering dev keeps prod": by_id(dev_later) == by_id(once),
        "dev first adds no prod": [c["id"] for c in dev_first["connections"] if c["id"].startswith(PREFIX)]
        == ["aegispulse-dev-postgres", "aegispulse-dev-mongo"],
        "remove prod keeps dev": [c["id"] for c in prod_gone["connections"] if c["id"].startswith(PREFIX)]
        == ["aegispulse-dev-postgres", "aegispulse-dev-mongo"],
        "remove leaves only others": [c["id"] for c in gone["connections"]] == ["otherapp-postgres"],
        "creds: changed keys only, unchanged → none": cred_selftest(),
        "lint passes on the repo file": lint(ours()) == [],
        "lint rejects a literal password": bool(lint([{**ours()[0], "password": "hunter2hunter2"}])),
        "lint rejects a cross-env reference": bool(lint([{**ours()[0], "password": "${AEGISPULSE_PROD_PG_PASSWORD}"}])),
        "lint rejects roles ['*']": bool(lint([{**ours()[0], "roles": ["*"]}])),
        "lint rejects agent access": bool(lint([{**ours()[0], "mcp": True}])),
    }
    for name, ok in checks.items():
        print(f"{'ok  ' if ok else 'FAIL'} - {name}")
    return 0 if all(checks.values()) else 1


def main(argv: list[str]) -> int:
    cmd = argv[0] if argv else ""
    if cmd == "lint":
        errors = lint(ours())
        for e in errors:
            print(f"FAIL {e}")
        return 1 if errors else 0
    if cmd == "merge" and argv[1:] and set(argv[1:]) <= set(ENVS):
        sys.stdout.write(merged(sys.stdin.read(), argv[1:]))
        return 0
    if cmd == "remove" and argv[1:] and set(argv[1:]) <= set(ENVS):
        sys.stdout.write(removed(sys.stdin.read(), argv[1:]))
        return 0
    if cmd in ("creds", "uncreds") and argv[1:] and set(argv[1:]) <= set(ENVS):
        patch = (cred_patch if cmd == "creds" else cred_removal)(sys.stdin.read(), argv[1:])
        if patch is None:
            return UNCHANGED
        sys.stdout.write(patch)
        return 0
    if cmd == "selftest":
        return selftest()
    sys.stderr.write("usage: seed_merge.py lint | merge dev|prod... | remove dev|prod... | selftest\n")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
