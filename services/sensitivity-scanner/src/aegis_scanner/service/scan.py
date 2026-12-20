"""``scanner.scan`` (FR-CLS-03, FR-CLS-04): one Stage 2 scan of an event's redacted text fields.

The service stores nothing: the text arrives, the result leaves. It never logs the text or the matched phrases, only
counts and the result's labels. Its only state is the adjudicator's spend count for the month (slice 12b2).

A scan the classifier is unsure of (confidence 0.40 up to 0.60) gets a second opinion when an adjudicator is
configured and the month's budget allows it. Without one, or when it fails, the classifier's answer stands.
"""

from dataclasses import dataclass

from aegis_platform.errors import ErrorDetail, ValidationFailedError
from aegis_platform.logging import get_logger
from aegis_platform.telemetry import timed_inference
from aegis_scanner.domain import adjudication, classifier
from aegis_scanner.domain.classifier import SensitivityModel
from aegis_scanner.domain.lexicon import Scan
from aegis_scanner.service.adjudicator import AdjudicatorUnavailableError, LlmAdjudicator, MonthlyBudget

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
    def __init__(
        self, model: SensitivityModel, adjudicator: LlmAdjudicator | None = None, budget: MonthlyBudget | None = None
    ) -> None:
        self._model = model
        self._adjudicator = adjudicator
        self._budget = budget or MonthlyBudget(0.0)

    async def scan(self, request: ScanInput) -> ScanOutput:
        self._check(request.fields)
        with timed_inference(self._model.version):
            result = classifier.scan(request.fields, self._model)
        version = self._model.version
        adjudication_outcome = "not_needed"
        if adjudication.needs_second_opinion(result):
            result, version, adjudication_outcome = await self._second_opinion(request.fields, result)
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
            classifierVersion=version,
            adjudication=adjudication_outcome,
        )
        return ScanOutput(result, version)

    async def _second_opinion(self, fields: dict[str, str], proposed: Scan) -> tuple[Scan, str, str]:
        """Every path that does not end in a verdict returns the classifier's answer unchanged (FR-CLS-04)."""
        unchanged = (proposed, self._model.version)
        adjudicator = self._adjudicator
        if adjudicator is None:
            return (*unchanged, "disabled")
        text = adjudication.excerpt(fields)
        reserved = adjudicator.worst_case_usd(text)
        if not self._budget.reserve(reserved):
            return (*unchanged, "budget_exhausted")
        try:
            with timed_inference(adjudicator.version):
                opinion = await adjudicator.adjudicate(text, proposed)
        except AdjudicatorUnavailableError as e:
            # The reservation stays: a question that timed out may still have been billed.
            get_logger("scanner").warning("scan.adjudicator_unavailable", reason=str(e))
            return (*unchanged, "unavailable")
        self._budget.settle(reserved, opinion.cost_usd)
        get_logger("scanner").info(
            "scan.adjudicated",
            outcome=opinion.outcome,
            costUsd=round(opinion.cost_usd, 6),
            monthSpentUsd=round(self._budget.spent_usd, 6),
            adjudicator=adjudicator.version,
        )
        if opinion.verdict is None:
            return (*unchanged, opinion.outcome)
        decided = adjudication.decide(proposed, opinion.verdict)
        return decided, f"{self._model.version}+{adjudicator.version}", opinion.outcome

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
