"""The ``LlmAdjudicator`` port, its monthly budget and a deterministic stub (FR-CLS-04, slice 12b2; §6.3).

The scan use case knows this port only. The adapter that calls a provider lives in ``adapters/llm``.
"""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from aegis_scanner.domain.adjudication import Verdict
from aegis_scanner.domain.lexicon import Scan


class AdjudicatorUnavailableError(Exception):
    """The provider could not be asked or did not answer in time. Carries a short reason, never text."""


@dataclass(frozen=True, slots=True)
class Opinion:
    #: ``None`` when the model declined, ran out of room, or its answer did not pass validation.
    verdict: Verdict | None
    cost_usd: float
    outcome: str


class LlmAdjudicator(Protocol):
    @property
    def version(self) -> str:
        """What the lineage shows next to the classifier's version."""
        ...

    def worst_case_usd(self, text: str) -> float:
        """An upper bound on what one question about ``text`` can cost."""
        ...

    async def adjudicate(self, text: str, proposed: Scan) -> Opinion:
        """Raises ``AdjudicatorUnavailableError`` when no answer came."""
        ...


def _utc_now() -> datetime:
    return datetime.now(UTC)


class MonthlyBudget:
    """What this process has spent on questions in the current UTC month.

    The count lives in memory (owner decision, 2026-12-08): it starts at zero when the process starts and each
    replica keeps its own. The limit that holds across restarts and replicas is the spend limit set on the
    provider's side for the workspace of the API key.

    A question reserves its worst case before it is sent and is settled to what it cost afterwards, so questions in
    flight cannot overshoot together. A question whose answer never came keeps its reservation: it may have been
    billed.
    """

    def __init__(self, limit_usd: float, now: Callable[[], datetime] = _utc_now) -> None:
        self._limit = limit_usd
        self._now = now
        self._month = (0, 0)
        self._spent = 0.0

    @property
    def spent_usd(self) -> float:
        self._roll()
        return self._spent

    def reserve(self, amount_usd: float) -> bool:
        self._roll()
        if self._spent + amount_usd > self._limit:
            return False
        self._spent += amount_usd
        return True

    def settle(self, reserved_usd: float, actual_usd: float) -> None:
        """A cost above the reservation is counted in full: the count never understates what was spent."""
        self._spent = max(0.0, self._spent - reserved_usd + actual_usd)

    def _roll(self) -> None:
        now = self._now()
        month = (now.year, now.month)
        if month != self._month:
            self._month = month
            self._spent = 0.0


class StubAdjudicator:
    """Deterministic and free: it agrees with every proposal at a fixed confidence. For tests and local runs."""

    version = "adjudicator-stub-v0"

    def __init__(self, confidence: float = 0.75) -> None:
        self._confidence = confidence

    def worst_case_usd(self, text: str) -> float:
        del text
        return 0.0

    async def adjudicate(self, text: str, proposed: Scan) -> Opinion:
        del text
        verdict = Verdict(proposed.sensitivity, proposed.categories, proposed.severity, self._confidence)
        return Opinion(verdict, 0.0, "answered")
