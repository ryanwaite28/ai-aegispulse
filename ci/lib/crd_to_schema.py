"""Converts a CustomResourceDefinition to a strict kubeconform JSON schema (Phase 9b).

Every object that declares `properties` gets `additionalProperties: false` (unless the CRD says otherwise), so a typo'd
field fails `kubeconform -strict` the way built-in kinds do. Usage:
  helm template x secrets-operator-<version>.tgz --show-only templates/infisicalsecret-crd.yaml \
    | python ci/lib/crd_to_schema.py > ci/schemas/infisicalsecret_v1alpha1.json
"""

import json
import sys
from typing import Any


def strict(node: Any) -> Any:
    if isinstance(node, dict):
        out = {k: strict(v) for k, v in node.items()}
        if "properties" in out and "additionalProperties" not in out:
            out["additionalProperties"] = False
        return out
    if isinstance(node, list):
        return [strict(v) for v in node]
    return node


def main() -> int:
    import yaml

    crd = next(d for d in yaml.safe_load_all(sys.stdin) if d and d.get("kind") == "CustomResourceDefinition")
    version = next(v for v in crd["spec"]["versions"] if v.get("storage"))
    schema = strict(version["schema"]["openAPIV3Schema"])
    # apiVersion/kind/metadata are validated by kubeconform's envelope rules; keep metadata open like built-in schemas
    schema["properties"]["metadata"] = {"type": "object"}
    json.dump(schema, sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
