"""Read windows, cursors and precision for the intel read APIs (FR-INTEL-04, FR-INTEL-05). Pure."""

import base64
import binascii
import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from aegis_platform.errors import ErrorDetail, ValidationFailedError

READ_ROLES = ("ANALYST", "TENANT_ADMIN", "PLATFORM_ADMIN")  # gateway.public.yaml x-aegis-roles of /v1/intel/*
DEFAULT_DAYS = {"summary": 7, "drift": 30, "sources": 30}
MAX_WINDOW = timedelta(days=366)
PRECISION_DAYS = 30
DIMENSIONS = ("modelVersion", "ruleVersion", "policyVersion", "caseType")


@dataclass(frozen=True, slots=True)
class Window:
    start: datetime
    end: datetime


def window(start: datetime | None, end: datetime | None, default_days: int, now: datetime) -> Window:
    """``to`` defaults to now, ``from`` to ``default_days`` before ``to``; at most a year, ``from`` before ``to``."""
    to = (end or now).astimezone(UTC)
    frm = (start or to - timedelta(days=default_days)).astimezone(UTC)
    if frm >= to:
        raise ValidationFailedError(
            "VALIDATION_ERROR", "request failed validation", (ErrorDetail("from", "must be before to"),)
        )
    if to - frm > MAX_WINDOW:
        raise ValidationFailedError(
            "VALIDATION_ERROR", "request failed validation", (ErrorDetail("from", "window at most 366 days"),)
        )
    return Window(frm, to)


def encode_cursor(key: list[Any]) -> str:
    raw = json.dumps(key, separators=(",", ":"), default=str).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str | None, size: int) -> list[str] | None:
    """The sort key of the last row of the previous page (strings), or None for the first page."""
    if cursor is None:
        return None
    try:
        key = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        key = None
    if not isinstance(key, list) or len(key) != size or not all(isinstance(k, str) for k in key):
        raise ValidationFailedError(
            "VALIDATION_ERROR", "request failed validation", (ErrorDetail("cursor", "unknown cursor"),)
        )
    return key


def precision(tp: int, fp: int) -> float | None:
    """TP / (TP + FP); None when no case of the key was dispositioned TRUE_ or FALSE_POSITIVE."""
    return None if tp + fp == 0 else round(tp / (tp + fp), 4)
