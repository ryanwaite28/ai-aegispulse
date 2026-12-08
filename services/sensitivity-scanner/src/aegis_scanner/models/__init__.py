"""Model artifacts of the scanner and their manifest (FR-CLS-04).

The sensitivity classifier is a JSON file written by ``eval/runner/train_scanner.py``. It is loaded once at start and
only when its SHA-256 equals the manifest's: an artifact that was changed without its manifest is refused.
"""

import hashlib
import json
from importlib import resources
from typing import Any

from aegis_scanner.domain.classifier import Head, SensitivityModel
from aegis_scanner.domain.lexicon import Category, Sensitivity, Severity

MANIFEST = "manifest.json"


class ModelIntegrityError(RuntimeError):
    """The artifact does not match its manifest, or is not the shape the service computes with."""


def _read(name: str) -> bytes:
    return resources.files(__package__).joinpath(name).read_bytes()


def _heads(data: dict[str, Any]) -> dict[str, Head]:
    return {
        str(name): Head(tuple(float(v) for v in head["coefficients"]), float(head["intercept"]))
        for name, head in data.items()
    }


def load_sensitivity_model() -> SensitivityModel:
    manifest: dict[str, Any] = json.loads(_read(MANIFEST))
    raw = _read(str(manifest["artifact"]))
    if hashlib.sha256(raw).hexdigest() != manifest["sha256"]:
        raise ModelIntegrityError("the sensitivity model does not match its manifest")
    data: dict[str, Any] = json.loads(raw)
    if data.get("version") != manifest["version"]:
        raise ModelIntegrityError("the sensitivity model and its manifest name different versions")
    try:
        return SensitivityModel(
            version=str(data["version"]),
            vocabulary={str(term): int(index) for term, index in data["vocabulary"].items()},
            idf=tuple(float(v) for v in data["idf"]),
            sensitivity={Sensitivity[name]: head for name, head in _heads(data["sensitivity"]).items()},
            severity={Severity[name]: head for name, head in _heads(data["severity"]).items()},
            categories={Category(name): head for name, head in _heads(data["categories"]).items()},
        )
    except (KeyError, TypeError, ValueError) as e:
        raise ModelIntegrityError("the sensitivity model is not a usable artifact") from e
