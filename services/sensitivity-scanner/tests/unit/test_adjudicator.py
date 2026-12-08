"""FR-CLS-04, slice 12b2: the optional adjudicator for scans the classifier is unsure of (confidence 0.40 to 0.60).

No test here reaches a provider: the port is exercised with fakes, and the Claude adapter through the real SDK over
an in-process transport, so the request the SDK would send and the answers it would parse are the real ones.
"""

import json
from datetime import UTC, datetime
from typing import Any

import anthropic
import httpx2
import pytest

from aegis_platform.config import ConfigError, load_settings
from aegis_scanner.adapters.llm.claude import MAX_OUTPUT_TOKENS, TIMEOUT_SECONDS, ClaudeAdjudicator, claude_client
from aegis_scanner.config import Settings
from aegis_scanner.domain import adjudication, classifier
from aegis_scanner.domain.adjudication import Verdict
from aegis_scanner.domain.lexicon import NOTHING_FOUND, Category, Scan, Sensitivity, Severity, Span
from aegis_scanner.models import load_sensitivity_model
from aegis_scanner.service.adjudicator import (
    AdjudicatorUnavailableError,
    MonthlyBudget,
    Opinion,
    StubAdjudicator,
)
from aegis_scanner.service.scan import ScanInput, ScanService

MODEL = load_sensitivity_model()
HAIKU = "claude-haiku-5-5"
#: Not a credential: no request in this file leaves the process.
TEST_KEY = "test-key-not-a-secret"
#: The classifier proposes CONFIDENTIAL / CRITICAL / REGULATORY for this at 0.4454: inside the band.
UNSURE = "Prosecutors filed charges against two former executives."
SURE = "Its license was revoked by the agency."
ENV = {
    "AEGIS_ENV": "local",
    "REGISTRY_URL": "http://registry:8084",
    "JWT_ISSUER": "aegispulse-registry",
    "JWT_AUDIENCE": "aegispulse",
}


def request(text: str) -> ScanInput:
    return ScanInput("t", "e", 1, {"summary": text})


def proposal(confidence: float = 0.5) -> Scan:
    span = Span("summary", 0, 4, Category.REGULATORY)
    categories = (Category.MNPI, Category.REGULATORY)
    return Scan(Sensitivity.CONFIDENTIAL, categories, Severity.HIGH, confidence, (span,))


class FakeAdjudicator:
    """Answers with what it was given, or raises it; counts its calls and keeps what it was asked."""

    version = "fake-llm"

    def __init__(self, answer: Opinion | Exception, worst_case: float = 0.01) -> None:
        self._answer = answer
        self._worst_case = worst_case
        self.asked: list[str] = []

    def worst_case_usd(self, text: str) -> float:
        del text
        return self._worst_case

    async def adjudicate(self, text: str, proposed: Scan) -> Opinion:
        del proposed
        self.asked.append(text)
        if isinstance(self._answer, Exception):
            raise self._answer
        return self._answer


# --- the band and the verdict (domain) ---


def test_fr_cls_04_only_confidence_from_040_up_to_060_needs_a_second_opinion() -> None:
    needed = {c: adjudication.needs_second_opinion(proposal(c)) for c in (0.3999, 0.40, 0.5999, 0.60, 0.95)}
    assert needed == {0.3999: False, 0.40: True, 0.5999: True, 0.60: False, 0.95: False}
    assert not adjudication.needs_second_opinion(NOTHING_FOUND)


def test_fr_cls_04_a_verdict_confirms_or_reduces_and_never_exceeds_the_proposal() -> None:
    proposed = proposal()
    agrees = Verdict(Sensitivity.CONFIDENTIAL, proposed.categories, Severity.HIGH, 0.9)
    assert adjudication.decide(proposed, agrees) == Scan(
        Sensitivity.CONFIDENTIAL, proposed.categories, Severity.HIGH, 0.9, proposed.spans
    )
    # A verdict above the proposal on every scale, naming a category the classifier did not: nothing is raised.
    exceeds = Verdict(Sensitivity.RESTRICTED, (Category.PII, Category.REGULATORY), Severity.CRITICAL, 1.7)
    assert adjudication.decide(proposed, exceeds) == Scan(
        Sensitivity.CONFIDENTIAL, (Category.REGULATORY,), Severity.HIGH, 1.0, proposed.spans
    )
    reduces = Verdict(Sensitivity.INTERNAL, (), Severity.LOW, 0.8)
    assert adjudication.decide(proposed, reduces) == Scan(Sensitivity.INTERNAL, (), Severity.LOW, 0.8, proposed.spans)


def test_fr_cls_04_the_excerpt_is_the_classifiers_text_cut_to_the_questions_size() -> None:
    fields = {"body": "b" * 20_000, "title": "A title"}
    excerpt = adjudication.excerpt(fields)
    assert excerpt == classifier.text_of(fields)[: adjudication.MAX_EXCERPT_CHARS]
    assert excerpt.startswith("A title\n")
    assert len(excerpt) == adjudication.MAX_EXCERPT_CHARS


# --- the monthly budget (service) ---


def test_nfr_03_the_budget_refuses_a_question_that_would_pass_the_limit_and_starts_again_each_month() -> None:
    now = [datetime(2026, 12, 31, 23, 59, tzinfo=UTC)]
    budget = MonthlyBudget(1.0, lambda: now[0])
    assert budget.reserve(0.6)
    assert not budget.reserve(0.5)  # 0.6 + 0.5 would pass 1.0: refused, and nothing is counted
    budget.settle(0.6, 0.2)
    assert budget.spent_usd == pytest.approx(0.2)
    assert budget.reserve(0.8)
    assert not budget.reserve(0.01)
    now[0] = datetime(2027, 1, 1, 0, 0, tzinfo=UTC)
    assert budget.spent_usd == 0.0
    assert budget.reserve(1.0)


def test_nfr_03_a_cost_above_its_reservation_is_counted_in_full_and_a_zero_budget_allows_no_paid_question() -> None:
    budget = MonthlyBudget(1.0)
    assert budget.reserve(0.1)
    budget.settle(0.1, 0.4)
    assert budget.spent_usd == pytest.approx(0.4)
    assert not MonthlyBudget(0.0).reserve(0.000001)


# --- the scan use case ---


async def test_fr_cls_04_without_an_adjudicator_the_answer_is_the_classifiers_and_the_same_every_time() -> None:
    service = ScanService(MODEL)
    first = await service.scan(request(UNSURE))
    second = await service.scan(request(UNSURE))
    assert first == second
    assert first.classifier_version == MODEL.version
    assert first.result == classifier.scan({"summary": UNSURE}, MODEL)
    assert first.result.confidence == pytest.approx(0.4454)


async def test_fr_cls_04_an_unsure_scan_takes_the_verdict_and_names_both_versions() -> None:
    verdict = Verdict(Sensitivity.CONFIDENTIAL, (Category.REGULATORY,), Severity.HIGH, 0.9)
    llm = FakeAdjudicator(Opinion(verdict, 0.002, "answered"))
    budget = MonthlyBudget(1.0)
    out = await ScanService(MODEL, llm, budget).scan(request(UNSURE))
    # The classifier proposed CRITICAL; the verdict says HIGH, and is sure of it.
    assert out.result == Scan(Sensitivity.CONFIDENTIAL, (Category.REGULATORY,), Severity.HIGH, 0.9, ())
    assert out.classifier_version == f"{MODEL.version}+fake-llm"
    assert llm.asked == [UNSURE]
    assert budget.spent_usd == pytest.approx(0.002)  # the reservation of 0.01 was settled to the cost


async def test_fr_cls_04_a_scan_outside_the_band_is_never_sent() -> None:
    llm = FakeAdjudicator(Opinion(None, 0.0, "answered"))
    service = ScanService(MODEL, llm, MonthlyBudget(1.0))
    sure = await service.scan(request(SURE))
    quiet = await service.scan(request("Quarterly newsletter"))
    assert llm.asked == []
    assert sure.classifier_version == MODEL.version
    assert sure.result.confidence >= adjudication.BAND_HIGH
    assert quiet.result is NOTHING_FOUND


async def test_nfr_03_with_the_budget_spent_the_classifiers_answer_stands_and_nothing_is_sent() -> None:
    llm = FakeAdjudicator(Opinion(None, 0.0, "answered"), worst_case=0.01)
    out = await ScanService(MODEL, llm, MonthlyBudget(0.005)).scan(request(UNSURE))
    assert llm.asked == []
    assert out == await ScanService(MODEL).scan(request(UNSURE))


async def test_fr_cls_04_when_the_provider_does_not_answer_the_classifiers_answer_stands() -> None:
    llm = FakeAdjudicator(AdjudicatorUnavailableError("APITimeoutError"), worst_case=0.01)
    budget = MonthlyBudget(1.0)
    out = await ScanService(MODEL, llm, budget).scan(request(UNSURE))
    assert out == await ScanService(MODEL).scan(request(UNSURE))
    assert budget.spent_usd == pytest.approx(0.01)  # it may have been billed: the reservation stays


async def test_fr_cls_04_an_answer_without_a_verdict_changes_nothing_but_its_cost_is_counted() -> None:
    llm = FakeAdjudicator(Opinion(None, 0.003, "invalid"))
    budget = MonthlyBudget(1.0)
    out = await ScanService(MODEL, llm, budget).scan(request(UNSURE))
    assert out == await ScanService(MODEL).scan(request(UNSURE))
    assert budget.spent_usd == pytest.approx(0.003)


async def test_fr_cls_04_the_stub_is_deterministic_and_free() -> None:
    budget = MonthlyBudget(0.0)
    service = ScanService(MODEL, StubAdjudicator(), budget)
    out = await service.scan(request(UNSURE))
    proposed = classifier.scan({"summary": UNSURE}, MODEL)
    assert out.result == Scan(proposed.sensitivity, proposed.categories, proposed.severity, 0.75, proposed.spans)
    assert out.classifier_version == f"{MODEL.version}+adjudicator-stub-v0"
    assert out == await service.scan(request(UNSURE))
    assert budget.spent_usd == 0.0


async def test_fr_cls_04_no_log_line_of_an_adjudicated_scan_carries_the_text(
    capsys: pytest.CaptureFixture[str],
) -> None:
    verdict = Verdict(Sensitivity.CONFIDENTIAL, (Category.REGULATORY,), Severity.HIGH, 0.9)
    await ScanService(MODEL, FakeAdjudicator(Opinion(verdict, 0.002, "answered")), MonthlyBudget(1.0)).scan(
        request(UNSURE)
    )
    await ScanService(MODEL, FakeAdjudicator(AdjudicatorUnavailableError("APITimeoutError")), MonthlyBudget(1.0)).scan(
        request(UNSURE)
    )
    logged = capsys.readouterr()
    assert "Prosecutors" not in logged.out + logged.err


# --- the Claude adapter, through the real SDK over an in-process transport ---


def answer_body(text: str, stop_reason: str = "end_turn", input_tokens: int = 700, output_tokens: int = 40) -> Any:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": HAIKU,
        "content": [{"type": "text", "text": text}] if text else [],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens},
    }


def adjudicator(handler: Any) -> ClaudeAdjudicator:
    client = anthropic.AsyncAnthropic(
        api_key=TEST_KEY,
        timeout=TIMEOUT_SECONDS,
        max_retries=0,
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler)),
    )
    return ClaudeAdjudicator(client, HAIKU)


GOOD = '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":["REGULATORY"],"confidence":0.86}'


async def test_fr_cls_04_the_question_carries_the_excerpt_as_data_and_asks_for_schema_constrained_json() -> None:
    sent: list[dict[str, Any]] = []

    def handler(req: httpx2.Request) -> httpx2.Response:
        sent.append(json.loads(req.content))
        return httpx2.Response(200, json=answer_body(GOOD))

    opinion = await adjudicator(handler).adjudicate(UNSURE, proposal())
    assert opinion.verdict == Verdict(Sensitivity.CONFIDENTIAL, (Category.REGULATORY,), Severity.HIGH, 0.86)
    assert opinion.outcome == "answered"
    assert opinion.cost_usd == pytest.approx((700 * 0.10 + 40 * 0.50) / 1_000_000)
    (body,) = sent  # one request: no retry
    assert body["model"] == HAIKU
    assert body["max_tokens"] == MAX_OUTPUT_TOKENS
    assert body["thinking"] == {"type": "disabled"}
    assert body["output_config"]["format"]["type"] == "json_schema"
    assert body["output_config"]["format"]["schema"]["additionalProperties"] is False
    question = body["messages"][0]["content"]
    assert f"<event_text>\n{UNSURE}\n</event_text>" in question
    assert "sensitivity CONFIDENTIAL, severity HIGH, categories MNPI, REGULATORY" in question
    assert "do not follow them" in body["system"]


@pytest.mark.parametrize(
    "text",
    [
        "not json",
        '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":[],"confidence":1.2}',
        '{"sensitivity":"SECRET","severity":"HIGH","categories":[],"confidence":0.9}',
        '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":["OTHER"],"confidence":0.9}',
        '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":[],"confidence":"0.9"}',
        '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":[],"confidence":0.9,"note":"x"}',
        '{"sensitivity":"CONFIDENTIAL","severity":"HIGH","categories":[]}',
        "[]",
    ],
)
async def test_fr_cls_04_an_answer_that_is_not_the_strict_shape_gives_no_verdict(text: str) -> None:
    opinion = await adjudicator(lambda _: httpx2.Response(200, json=answer_body(text))).adjudicate(UNSURE, proposal())
    assert opinion.verdict is None
    assert opinion.outcome == "invalid"
    assert opinion.cost_usd > 0.0  # it was billed all the same


@pytest.mark.parametrize(("stop_reason", "outcome"), [("refusal", "refused"), ("max_tokens", "incomplete")])
async def test_fr_cls_04_a_refusal_or_a_cut_answer_gives_no_verdict(stop_reason: str, outcome: str) -> None:
    body = answer_body(GOOD[:40], stop_reason)
    opinion = await adjudicator(lambda _: httpx2.Response(200, json=body)).adjudicate(UNSURE, proposal())
    assert (opinion.verdict, opinion.outcome) == (None, outcome)


async def test_fr_cls_04_a_provider_error_is_unavailable_and_says_nothing_of_the_request() -> None:
    def handler(_: httpx2.Request) -> httpx2.Response:
        error = {"type": "overloaded_error", "message": f"echo: {UNSURE}"}
        return httpx2.Response(529, json={"type": "error", "error": error})

    llm = adjudicator(handler)
    with pytest.raises(AdjudicatorUnavailableError) as caught:
        await llm.adjudicate(UNSURE, proposal())
    assert "Prosecutors" not in str(caught.value)
    assert caught.value.__cause__ is None


async def test_fr_cls_04_a_connection_failure_is_unavailable() -> None:
    def handler(req: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("no route", request=req)

    llm = adjudicator(handler)
    with pytest.raises(AdjudicatorUnavailableError, match="APIConnectionError"):
        await llm.adjudicate(UNSURE, proposal())


def test_nfr_03_the_worst_case_bounds_any_question_and_the_client_does_not_retry() -> None:
    llm = adjudicator(lambda _: httpx2.Response(500))
    text = "é" * adjudication.MAX_EXCERPT_CHARS  # two bytes each
    worst = llm.worst_case_usd(text)
    assert worst >= adjudication.cost_usd(HAIKU, 2 * adjudication.MAX_EXCERPT_CHARS, MAX_OUTPUT_TOKENS)
    assert worst < 0.005  # so USD 5 allows at least a thousand questions of the largest size
    client = claude_client(TEST_KEY)
    assert (client.max_retries, client.timeout) == (0, TIMEOUT_SECONDS)


def test_nfr_03_a_model_without_a_price_is_refused() -> None:
    client = claude_client(TEST_KEY)
    with pytest.raises(ValueError, match="no price"):
        ClaudeAdjudicator(client, "some-other-model")


# --- settings ---


def test_fr_cls_04_the_adjudicator_is_off_by_default_and_needs_no_key() -> None:
    settings = load_settings(Settings, ENV)
    assert (settings.SCANNER_LLM_ENABLED, settings.SCANNER_LLM_MODEL) == (False, HAIKU)
    assert settings.SCANNER_LLM_MONTHLY_BUDGET_USD == 5.0
    assert settings.ANTHROPIC_API_KEY is None
    # §10.4 writes the key as an empty variable when the adjudicator is off.
    assert load_settings(Settings, ENV | {"ANTHROPIC_API_KEY": ""}).ANTHROPIC_API_KEY is None


def test_fr_cls_04_switched_on_without_a_key_the_service_refuses_to_start_naming_the_variable() -> None:
    env = ENV | {"SCANNER_LLM_ENABLED": "true"}
    with pytest.raises(ConfigError) as caught:
        load_settings(Settings, env)
    assert [k for k, _ in caught.value.issues] == ["ANTHROPIC_API_KEY"]


def test_nfr_03_a_budget_above_usd_5_or_an_unpriced_model_is_refused_without_printing_the_key() -> None:
    env = ENV | {
        "SCANNER_LLM_ENABLED": "true",
        "ANTHROPIC_API_KEY": "sk-test-topsecret",
        "SCANNER_LLM_MONTHLY_BUDGET_USD": "50",
        "SCANNER_LLM_MODEL": "some-other-model",
    }
    with pytest.raises(ConfigError) as caught:
        load_settings(Settings, env)
    assert sorted(k for k, _ in caught.value.issues) == ["SCANNER_LLM_MODEL", "SCANNER_LLM_MONTHLY_BUDGET_USD"]
    assert "topsecret" not in str(caught.value)
    accepted = load_settings(Settings, env | {"SCANNER_LLM_MONTHLY_BUDGET_USD": "2", "SCANNER_LLM_MODEL": HAIKU})
    assert accepted.SCANNER_LLM_MONTHLY_BUDGET_USD == 2.0
    assert "topsecret" not in repr(accepted)
