"""Model artifacts of doc-extraction and their manifest (FR-DOC-03).

The event-type classifier is a JSON file written by ``eval/runner/train_event_type.py``. It is loaded once at start and
only when its SHA-256 equals the manifest's: an artifact that was changed without its manifest is refused.
"""

import hashlib
import json
from importlib import resources
from typing import Any

from aegis_extract.domain.event_type import EventType, LinearModel

MANIFEST = "manifest.json"


class ModelIntegrityError(RuntimeError):
    """The artifact does not match its manifest, or is not the shape the service computes with."""


def _read(name: str) -> bytes:
    return resources.files(__package__).joinpath(name).read_bytes()


def load_event_type_model() -> LinearModel:
    manifest: dict[str, Any] = json.loads(_read(MANIFEST))
    raw = _read(str(manifest["artifact"]))
    if hashlib.sha256(raw).hexdigest() != manifest["sha256"]:
        raise ModelIntegrityError("the event-type model does not match its manifest")
    data: dict[str, Any] = json.loads(raw)
    if data.get("version") != manifest["version"]:
        raise ModelIntegrityError("the event-type model and its manifest name different versions")
    try:
        return LinearModel(
            version=str(data["version"]),
            classes=tuple(EventType(c) for c in data["classes"]),
            vocabulary={str(term): int(index) for term, index in data["vocabulary"].items()},
            idf=tuple(float(v) for v in data["idf"]),
            coefficients=tuple(tuple(float(v) for v in row) for row in data["coefficients"]),
            intercepts=tuple(float(v) for v in data["intercepts"]),
        )
    except (KeyError, TypeError, ValueError) as e:
        raise ModelIntegrityError("the event-type model is not a usable artifact") from e
