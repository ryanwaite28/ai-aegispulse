"""§6.5 / NFR-10 / FR-TEN-07: outbound internal-action calls — headers, classification, retries, SERVICE tokens."""

import json

import httpx
import pytest

from aegis_platform.errors import PermanentError, TransientError
from aegis_platform.logging import log_context
from aegis_platform.service_client import DependencyStatusError, InternalServiceClient, registry_service_tokens


async def no_sleep(_: float) -> None:
    return None


def client(handler: httpx.MockTransport, *, token: str | None = "tok") -> InternalServiceClient:  # noqa: S107
    async def source() -> str:
        assert token is not None
        return token

    return InternalServiceClient(
        "files", "http://files:8082/", timeout_s=1, token=source if token else None, transport=handler, sleep=no_sleep
    )


async def test_invoke_posts_the_action_with_token_and_correlation_and_returns_data() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": {"ok": True}, "meta": {}})

    with log_context(correlationId="corr-1"):
        data = await client(httpx.MockTransport(handler)).invoke("markProcessing", {"fileId": "f1"})
    assert data == {"ok": True}
    request = seen[0]
    assert (request.method, str(request.url)) == ("POST", "http://files:8082/internal/v1/markProcessing")
    assert request.headers["authorization"] == "Bearer tok"
    assert request.headers["x-correlation-id"] == "corr-1"
    assert json.loads(request.content) == {"fileId": "f1"}


@pytest.mark.parametrize("status", [500, 502, 503, 408, 429])
async def test_server_errors_and_throttling_are_transient(status: int) -> None:
    transport = httpx.MockTransport(lambda _: httpx.Response(status, json={"error": {"code": "X"}}))
    subject = client(transport)
    with pytest.raises(TransientError) as raised:
        await subject.invoke("markProcessing", {})
    assert raised.value.code == "DEPENDENCY_UNAVAILABLE"


async def test_timeouts_and_connection_errors_are_transient() -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    def refused(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    for handler in (timeout, refused):
        subject = client(httpx.MockTransport(handler))
        with pytest.raises(TransientError):
            await subject.invoke("markProcessing", {})


async def test_other_4xx_are_permanent_and_carry_the_dependency_code_not_the_body() -> None:
    body = {"error": {"code": "FILE_STATE_CONFLICT", "message": "secret-looking detail"}}
    transport = httpx.MockTransport(lambda _: httpx.Response(409, json=body))
    subject = client(transport)
    with pytest.raises(DependencyStatusError) as raised:
        await subject.invoke("markProcessing", {})
    error = raised.value
    assert isinstance(error, PermanentError)
    assert (error.code, error.status, str(error)) == ("FILE_STATE_CONFLICT", 409, "files.markProcessing answered 409")


async def test_a_4xx_without_an_error_envelope_still_classifies() -> None:
    transport = httpx.MockTransport(lambda _: httpx.Response(404, text="not json"))
    subject = client(transport)
    with pytest.raises(DependencyStatusError) as raised:
        await subject.invoke("getFile", {})
    assert raised.value.code == "DEPENDENCY_REJECTED"


async def test_a_success_without_a_data_member_is_not_trusted() -> None:
    for response in (httpx.Response(200, text="<html>"), httpx.Response(200, json={"meta": {}})):
        transport = httpx.MockTransport(lambda _, response=response: response)
        subject = client(transport)
        with pytest.raises(TransientError):
            await subject.invoke("getFile", {})


async def test_only_idempotent_calls_are_retried_and_at_most_twice() -> None:
    calls: list[int] = []

    def handler(_: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(503) if len(calls) < 3 else httpx.Response(200, json={"data": 7})

    assert await client(httpx.MockTransport(handler)).invoke("getFile", {}, idempotent=True) == 7
    assert len(calls) == 3
    calls.clear()
    subject = client(httpx.MockTransport(handler))
    with pytest.raises(TransientError):
        await subject.invoke("recordExtractionResult", {})
    assert len(calls) == 1  # a command is never repeated by the client


async def test_redirects_are_not_followed() -> None:
    transport = httpx.MockTransport(lambda _: httpx.Response(302, headers={"location": "http://elsewhere/"}))
    subject = client(transport)
    with pytest.raises(TransientError):  # a 3xx has no data member; the token is never sent on
        await subject.invoke("getFile", {})


async def test_fr_ten_07_service_tokens_come_from_the_registry_with_the_internal_audience() -> None:
    seen: list[dict[str, object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            {"path": request.url.path, "auth": request.headers.get("authorization"), **json.loads(request.content)}
        )
        return httpx.Response(200, json={"data": {"accessToken": "svc-token", "expiresIn": 900}, "meta": {}})

    tokens = registry_service_tokens(
        "http://registry:8084", "svc-doc-extraction", "s" * 32, transport=httpx.MockTransport(handler)
    )
    assert await tokens.token() == "svc-token"
    assert await tokens.token() == "svc-token"  # cached
    assert seen == [
        {
            "path": "/internal/v1/issueClientCredentialsToken",
            "auth": None,
            "clientId": "svc-doc-extraction",
            "clientSecret": "s" * 32,
            "audience": "aegispulse-internal",
        }
    ]
    await tokens.close()


async def test_a_malformed_token_answer_is_transient() -> None:
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"data": {"accessToken": "", "expiresIn": 0}}))
    tokens = registry_service_tokens("http://registry:8084", "svc-doc-extraction", "s" * 32, transport=transport)
    with pytest.raises(TransientError):
        await tokens.token()
