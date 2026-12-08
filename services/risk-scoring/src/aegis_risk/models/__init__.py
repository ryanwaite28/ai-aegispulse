"""Model artifacts of risk scoring and their manifest (FR-TXN-04 part 2).

The anomaly model is a JSON file written by ``eval/runner/train_risk.py``. It is loaded once at start, when
``RISK_MODEL=iforest``, and only when its SHA-256 equals the manifest's: an artifact that was changed without its
manifest is refused.
"""

import hashlib
import json
from importlib import resources
from typing import Any

from aegis_risk.domain.iforest_v1 import FEATURES, AnomalyModel, Tree

MANIFEST = "manifest.json"
_TREE_FIELDS = ("feature", "threshold", "left", "right", "samples")


class ModelIntegrityError(RuntimeError):
    """The artifact does not match its manifest, or is not the shape the service computes with."""


def _read(name: str) -> bytes:
    return resources.files(__package__).joinpath(name).read_bytes()


def _tree(raw: dict[str, Any]) -> Tree:
    return Tree(
        feature=tuple(int(v) for v in raw["feature"]),
        threshold=tuple(float(v) for v in raw["threshold"]),
        left=tuple(int(v) for v in raw["left"]),
        right=tuple(int(v) for v in raw["right"]),
        samples=tuple(int(v) for v in raw["samples"]),
    )


def load_anomaly_model() -> AnomalyModel:
    manifest: dict[str, Any] = json.loads(_read(MANIFEST))
    raw = _read(str(manifest["artifact"]))
    if hashlib.sha256(raw).hexdigest() != manifest["sha256"]:
        raise ModelIntegrityError("the anomaly model does not match its manifest")
    data: dict[str, Any] = json.loads(raw)
    if data.get("version") != manifest["version"]:
        raise ModelIntegrityError("the anomaly model and its manifest name different versions")
    if tuple(data.get("features", ())) != FEATURES:
        raise ModelIntegrityError("the anomaly model was trained on other features than the service computes")
    try:
        return AnomalyModel(
            version=str(data["version"]),
            trees=tuple(_tree(t) for t in data["trees"]),
            sample_size=int(data["sampleSize"]),
            calibration=tuple((float(r), float(s)) for r, s in data["calibration"]),
            baseline=tuple(float(v) for v in data["baseline"]),
        )
    except (KeyError, TypeError, ValueError) as e:
        raise ModelIntegrityError("the anomaly model is not a usable artifact") from e
