"""Evaluation runs (FR-EVAL-02, FR-INTEL-05; spec FR-EVAL-01-04 §2.6). Pure: the run-key rule, row → API shape, the
``intel.eval.completed`` event, and the list cursor.

A run is one component's result of one evaluation of one commit against one golden-set version; it is platform-level
(the golden set is synthetic and holds no tenant data). The run key is ``{gitSha}:{datasetVersion}``, so a rerun of the
same commit on the same data records nothing new: the first record wins."""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.envelopes import intel_envelope
from aegis_platform.errors import ErrorDetail, ValidationFailedError

RECORD_ROLES = ("PLATFORM_ADMIN",)  # gateway.public.yaml x-aegis-roles of POST /v1/intel/eval-runs
LIST_ROLES = ("ANALYST", "TENANT_ADMIN", "PLATFORM_ADMIN")  # … of GET /v1/intel/eval-runs


@dataclass(frozen=True, slots=True)
class NewEvalRun:
    run_key: str
    git_sha: str
    dataset_version: str
    component: str
    component_version: str
    metrics: dict[str, Any]
    passed: bool
    report_key: str | None


@dataclass(frozen=True, slots=True)
class RecordedEvalRun:
    run: dict[str, Any]
    created: bool


def check_run_key(run: NewEvalRun) -> None:
    """The run key names the commit and the data it was measured on (spec §2.2); any other key would let two different
    measurements share one idempotency slot."""
    expected = f"{run.git_sha}:{run.dataset_version}"
    if run.run_key != expected:
        detail = ErrorDetail("runKey", "must be {gitSha}:{datasetVersion}")
        raise ValidationFailedError("VALIDATION_ERROR", "request failed validation", (detail,))


def _iso(t: datetime) -> str:
    return t.astimezone(UTC).isoformat().replace("+00:00", "Z")


def to_api(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "runKey": row["run_key"],
        "gitSha": row["git_sha"],
        "datasetVersion": row["dataset_version"],
        "component": row["component"],
        "componentVersion": row["component_version"],
        "metrics": row["metrics"],
        "passed": row["passed"],
        "reportKey": row["report_key"],
        "createdAt": _iso(row["created_at"]),
    }


def completed_event(row: dict[str, Any], version: str) -> CanonicalEnvelope:
    """``intel.eval.completed`` (platform-level, tenantId null). The shared intel body carries the outcome as a value
    (1 passed, 0 failed) against threshold 1, the component version as scope and the dataset version as window; the
    run's identity rides along as extra fields (the schema allows them)."""
    return intel_envelope(
        tenant=None,
        event_type="intel.eval.completed",
        payload={
            "metric": f"eval_{str(row['component']).lower()}",
            "scope": row["component_version"],
            "value": 1 if row["passed"] else 0,
            "threshold": 1,
            "window": row["dataset_version"],
            "evalRunId": str(row["id"]),
            "runKey": row["run_key"],
            "gitSha": row["git_sha"],
            "component": row["component"],
            "passed": row["passed"],
        },
        at=row["created_at"],
        version=version,
        idempotency_key=f"intel.eval.completed:{row['run_key']}:{row['component']}",
    )


def cursor_key(row: dict[str, Any]) -> list[str]:
    return [row["created_at"].isoformat(), str(row["id"])]


def parse_cursor_key(key: list[str]) -> tuple[datetime, uuid.UUID]:
    try:
        return datetime.fromisoformat(key[0]), uuid.UUID(key[1])
    except ValueError:
        raise ValidationFailedError(
            "VALIDATION_ERROR", "request failed validation", (ErrorDetail("cursor", "unknown cursor"),)
        ) from None
