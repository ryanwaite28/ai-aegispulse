"""FR-TEN-07: SERVICE token caching and background renewal."""

import asyncio
import inspect
import time

import pytest

from aegis_platform.auth import AccessToken, ServiceTokenProvider


class Registry:
    def __init__(self, expires_in: int = 900) -> None:
        self.calls = 0
        self.down = False
        self.expires_in = expires_in

    async def issue(self) -> AccessToken:
        self.calls += 1
        if self.down:
            raise TimeoutError("registry timed out")
        return AccessToken(f"t{self.calls}", self.expires_in)


async def settle() -> None:
    for _ in range(3):
        await asyncio.sleep(0)


async def test_fr_ten_07_token_is_cached_shared_and_renewed_in_the_background() -> None:
    registry, now = Registry(), [0.0]
    provider = ServiceTokenProvider(registry.issue, clock=lambda: now[0])
    assert list(await asyncio.gather(provider.token(), provider.token())) == ["t1", "t1"]
    now[0] = 719
    assert await provider.token() == "t1"
    assert registry.calls == 1
    now[0] = 721
    assert await provider.token() == "t1"
    await settle()
    assert await provider.token() == "t2"
    assert registry.calls == 2


async def test_fr_ten_07_failed_renewal_keeps_serving_the_valid_token_then_backs_off() -> None:
    registry, now = Registry(), [0.0]
    provider = ServiceTokenProvider(registry.issue, clock=lambda: now[0])
    assert await provider.token() == "t1"
    registry.down = True
    now[0] = 730
    assert await provider.token() == "t1"
    await settle()
    assert registry.calls == 2
    now[0] = 740
    assert await provider.token() == "t1"
    await settle()
    assert registry.calls == 2
    now[0] = 746
    assert await provider.token() == "t1"
    await settle()
    assert registry.calls == 3
    now[0] = 895
    with pytest.raises(TimeoutError):
        await provider.token()
    registry.down = False
    assert await provider.token() == "t5"


async def test_fr_ten_07_renewal_window_is_at_most_half_the_lifetime() -> None:
    registry, now = Registry(expires_in=60), [0.0]
    provider = ServiceTokenProvider(registry.issue, clock=lambda: now[0])
    await provider.token()
    now[0] = 29
    await provider.token()
    await settle()
    assert registry.calls == 1


def test_fr_ten_07_expiry_follows_the_wall_clock_not_the_paused_monotonic_one() -> None:
    # A token expires at a wall-clock time. time.monotonic() stands still while the host is suspended, so a token that
    # expired during the sleep would still be sent afterwards, and every call would be answered 401.
    assert inspect.signature(ServiceTokenProvider).parameters["clock"].default is time.time
