"""NFR-07: aegispulse_consumer_lag_messages{queue} from passive declares, and aegispulse_inference_duration{model}."""

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

import pytest
from opentelemetry.metrics import CallbackOptions

from aegis_contracts.topology import QueueName
from aegis_platform import telemetry
from aegis_platform.amqp import AmqpClient


@dataclass
class Declared:
    message_count: int | None


@dataclass
class FakeQueue:
    name: str
    counts: list[int | Exception]
    calls: int = 0

    async def declare(self) -> Declared:
        answer = self.counts[min(self.calls, len(self.counts) - 1)]
        self.calls += 1
        if isinstance(answer, Exception):
            raise answer
        return Declared(answer)


async def test_nfr_07_backlog_is_observed_per_consumed_queue_and_dropped_when_unreadable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("aegis_platform.amqp.BACKLOG_POLL_S", 0.01)
    client = AmqpClient("amqp://svc_data_intel:x@localhost/v", service="t", consumes=[QueueName.INTEL_FACTS_Q])
    facts = FakeQueue("intel.facts.q", [7, 7, RuntimeError("channel closed")])
    other = FakeQueue("doc.extraction.q", [0])
    client._consumers = [(facts, "a"), (other, "b")]  # type: ignore[list-item]
    poll = asyncio.create_task(client._poll_backlog())
    try:
        async with asyncio.timeout(2):
            while facts.calls < 1 or other.calls < 1:
                await asyncio.sleep(0.005)
        first = {o.attributes["queue"]: o.value for o in client._observe_backlog(CallbackOptions()) if o.attributes}
        assert first == {"intel.facts.q": 7, "doc.extraction.q": 0}
        async with asyncio.timeout(2):
            while facts.calls < 3:
                await asyncio.sleep(0.005)
        await asyncio.sleep(0.02)
        later = {o.attributes["queue"]: o.value for o in client._observe_backlog(CallbackOptions()) if o.attributes}
        assert later == {"doc.extraction.q": 0}  # no stale 7 once the broker cannot be asked
    finally:
        poll.cancel()


@dataclass
class Recorded:
    values: list[tuple[float, Mapping[str, Any]]] = field(default_factory=list)

    def record(self, amount: float, attributes: Mapping[str, Any]) -> None:
        self.values.append((amount, attributes))


def test_nfr_07_inference_duration_is_recorded_on_success_and_on_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    histogram = Recorded()
    monkeypatch.setattr(telemetry, "_inference_duration", lambda: histogram)
    with telemetry.timed_inference("heuristic-v1"):
        pass
    failing = telemetry.timed_inference("iforest-v1")
    with pytest.raises(ValueError, match="bad input"), failing:
        raise ValueError("bad input")
    assert [attrs for _, attrs in histogram.values] == [{"model": "heuristic-v1"}, {"model": "iforest-v1"}]
    assert all(seconds >= 0 for seconds, _ in histogram.values)
