"""``scanner.scan`` (FR-CLS-03, FR-CLS-04): one Stage 2 scan of an event's redacted text fields.

The service holds no state and stores nothing: the text arrives, the result leaves. It never logs the text or the
matched phrases, only counts and the result's labels.
"""

from dataclasses import dataclass

from aegis_platform.errors import ErrorDetail, ValidationFailedError
from aegis_platform.logging import get_logger
from aegis_scanner.domain import classifier
from aegis_scanner.domain.classifier import SensitivityModel
from aegis_scanner.domain.lexicon import Scan

MAX_FIELDS = 16
MAX_FIELD_NAME = 64
#: The largest text an event carries is a 64 KiB webhook body or an extraction excerpt; this bounds one request.
MAX_TOTAL_CHARS = 262_144


@dataclass(frozen=True, slots=True)
class ScanInput:
    tenant_id: str
    event_id: str
    revision: int
    fields: dict[str, str]


@dataclass(frozen=True, slots=True)
class ScanOutput:
    result: Scan
    classifier_version: str


class ScanService:
    def __init__(self, model: SensitivityModel) -> None:
        self._model = model

    def scan(self, request: ScanInput) -> ScanOutput:
        self._check(request.fields)
        result = classifier.scan(request.fields, self._model)
        get_logger("scanner").info(
            "scan.completed",
            tenantId=request.tenant_id,
            eventId=request.event_id,
            revision=request.revision,
            fields=len(request.fields),
            chars=sum(len(v) for v in request.fields.values()),
            sensitivity=result.sensitivity.name,
            severity=result.severity.name,
            confidence=result.confidence,
            spans=len(result.spans),
            classifierVersion=self._model.version,
        )
        return ScanOutput(result, self._model.version)

    @staticmethod
    def _check(fields: dict[str, str]) -> None:
        problem: str | None = None
        if len(fields) > MAX_FIELDS:
            problem = f"at most {MAX_FIELDS} fields"
        elif any(not name or len(name) > MAX_FIELD_NAME for name in fields):
            problem = f"field names have 1 to {MAX_FIELD_NAME} characters"
        elif sum(len(v) for v in fields.values()) > MAX_TOTAL_CHARS:
            problem = f"at most {MAX_TOTAL_CHARS} characters in total"
        if problem is not None:
            raise ValidationFailedError(
                "VALIDATION_ERROR", "request failed validation", (ErrorDetail("fields", problem),)
            )
