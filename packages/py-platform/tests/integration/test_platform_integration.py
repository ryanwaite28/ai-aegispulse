"""py-platform end to end (Phase 1d), FR-MSG-01, NFR-02/11.

Outbox → confirmed publish, SKIP LOCKED, backoff, dedup, readiness, and the consumer kit (retry through the real 1 s TTL
queue, DLQ, poison, replay headers, graceful drain).
"""

import asyncio
import contextlib
import itertools
import json
import re
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import aio_pika
import aiormq
import pytest
import pytest_asyncio
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.topology import ExchangeName, QueueName
from aegis_platform.amqp import AmqpClient, DeliveryContext, Outcome
from aegis_platform.db import flyway_version_check, postgres_ping_check, transaction
from aegis_platform.envelope import encode_envelope
from aegis_platform.errors import NotFoundError, TransientError
from aegis_platform.idempotency import ProcessedMessagesRepository
from aegis_platform.outbox import OutboxMessage, OutboxRelay, OutboxRepository
from tests.fixtures import envelope
from tests.integration.conftest import Broker

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]
REPO = OutboxRepository("analytics")
QUEUE = QueueName.INTEL_FACTS_Q


@pytest_asyncio.fixture(loop_scope="session")
async def admin(broker: Broker) -> AsyncIterator[aio_pika.abc.AbstractChannel]:
    connection = await aio_pika.connect(broker.admin_url)
    channel = await connection.channel(publisher_confirms=True)
    for q in (
        "intel.facts.q",
        "intel.facts.q.dlq",
        "events.deadletter.q",
        "events.archive.q",
        "intel.facts.q.retry.1s",
        "intel.facts.q.retry.5s",
        "intel.facts.q.retry.30s",
    ):
        await (await channel.get_queue(q)).purge()
    yield channel
    await connection.close()


async def drain(channel: aio_pika.abc.AbstractChannel, queue: str) -> list[aio_pika.abc.AbstractIncomingMessage]:
    q = await channel.get_queue(queue)
    out = []
    while (m := await q.get(no_ack=True, fail=False)) is not None:
        out.append(m)
    return out


async def wait_for_message(
    channel: aio_pika.abc.AbstractChannel, queue: str, timeout: float = 10
) -> aio_pika.abc.AbstractIncomingMessage:
    q = await channel.get_queue(queue)
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        # One basic.get has its own 5 s RPC timeout; a slow answer is not the end of this wait (pipeline 210).
        with contextlib.suppress(TimeoutError):
            m = await q.get(no_ack=True, fail=False)
            if m is not None:
                return m
        await asyncio.sleep(0.05)
    raise AssertionError(f"no message on {queue}")


async def until(predicate: Any, timeout: float = 10) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not met")
        await asyncio.sleep(0.05)


def rollup() -> CanonicalEnvelope:
    return envelope("intel.rollup.completed", tenantId=None)


# ── readiness (NFR-11) ────────────────────────────────────────────────────────────────────────────────


async def test_readiness_checks_against_real_dependencies(
    pool: AsyncConnectionPool[AsyncConnection], broker: Broker
) -> None:
    await postgres_ping_check(pool)()
    # the newest analytics migration on disk (applied by the conftest) passes; one above it does not
    migrations = Path(__file__).resolve().parents[4] / "services/data-intel/db/migrations"
    latest = max(int(m.group(1)) for f in migrations.iterdir() if (m := re.match(r"V(\d+)__", f.name)))
    await flyway_version_check(pool, "analytics", str(latest))()
    with pytest.raises(RuntimeError, match=f"need >= V{latest + 1}"):
        await flyway_version_check(pool, "analytics", str(latest + 1))()
    client = AmqpClient(
        broker.runtime_url, service="data-intel-test", publishes_to=[ExchangeName.AEGISPULSE_INTELLIGENCE]
    )
    with pytest.raises(RuntimeError):
        await client.ready_check()
    await client.connect()
    await client.ready_check()
    await client.close()


async def test_runtime_user_cannot_verify_a_queue_it_may_not_read(broker: Broker) -> None:
    client = AmqpClient(broker.runtime_url, service="data-intel-test", consumes=[QueueName.CASES_AUDIT_INGEST_Q])
    with pytest.raises(aiormq.exceptions.ChannelAccessRefused):
        await client.connect()


# ── outbox (§6.6) ─────────────────────────────────────────────────────────────────────────────────────


async def test_outbox_commits_with_the_transaction_and_relay_publishes_with_confirms(
    pool: AsyncConnectionPool[AsyncConnection], broker: Broker, admin: aio_pika.abc.AbstractChannel
) -> None:
    committed, rolled_back = rollup(), rollup()
    async with transaction(pool) as conn:
        assert await REPO.enqueue(conn, OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", committed))
        assert not await REPO.enqueue(
            conn, OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", committed)
        )

    async def enqueue_then_fail() -> None:
        async with transaction(pool) as conn:
            await REPO.enqueue(conn, OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", rolled_back))
            raise RuntimeError("state change failed")

    with pytest.raises(RuntimeError, match="state change failed"):
        await enqueue_then_fail()

    client = AmqpClient(
        broker.runtime_url, service="data-intel-test", publishes_to=[ExchangeName.AEGISPULSE_INTELLIGENCE]
    )
    await client.connect()
    relay = OutboxRelay(pool, REPO, client.publish_envelope)
    assert await relay.run_once() == 1
    async with transaction(pool) as conn:
        cur = await conn.execute(
            "SELECT status FROM analytics.outbox_events WHERE event_id = %s", (committed.eventId.root,)
        )
        assert (await cur.fetchone()) == ("SENT",)
        cur = await conn.execute(
            "SELECT count(*) FROM analytics.outbox_events WHERE event_id = %s", (rolled_back.eventId.root,)
        )
        assert (await cur.fetchone()) == (0,)
    archived = await wait_for_message(admin, "events.archive.q")
    assert archived.message_id == committed.eventId.root
    assert archived.type == "intel.rollup.completed"
    assert archived.delivery_mode == aio_pika.DeliveryMode.PERSISTENT
    assert archived.headers["x-aegis-schema-version"] == "1.1.0"
    assert "x-aegis-tenant" not in archived.headers  # platform-level event (tenantId null)
    await client.close()


async def test_two_relays_never_publish_a_row_twice(
    pool: AsyncConnectionPool[AsyncConnection], broker: Broker, admin: aio_pika.abc.AbstractChannel
) -> None:
    async with transaction(pool) as conn:
        for _ in range(120):
            await REPO.enqueue(conn, OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", rollup()))
    client = AmqpClient(
        broker.runtime_url, service="data-intel-test", publishes_to=[ExchangeName.AEGISPULSE_INTELLIGENCE]
    )
    await client.connect()
    a = OutboxRelay(pool, REPO, client.publish_envelope, batch_size=40)
    b = OutboxRelay(pool, REPO, client.publish_envelope, batch_size=40)
    total = 0
    while True:
        n = sum(await asyncio.gather(a.run_once(), b.run_once()))
        total += n
        if n == 0:
            break
    assert total == 120
    await asyncio.sleep(0.5)
    ids = [m.message_id for m in await drain(admin, "events.archive.q")]
    assert len(ids) == 120
    assert len(set(ids)) == 120
    await client.close()


async def test_failed_publishes_back_off_and_fail_after_twenty_attempts(
    pool: AsyncConnectionPool[AsyncConnection],
) -> None:
    e = rollup()
    async with transaction(pool) as conn:
        await REPO.enqueue(conn, OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", e))

    async def failing(_: OutboxMessage) -> None:
        raise RuntimeError("broker nacked")

    relay = OutboxRelay(pool, REPO, failing)
    assert await relay.run_once() == 1
    async with transaction(pool) as conn:
        cur = await conn.execute(
            "SELECT attempts, status, last_error, EXTRACT(EPOCH FROM available_at - now())::float8 "
            "FROM analytics.outbox_events WHERE event_id = %s",
            (e.eventId.root,),
        )
        attempts, status, last_error, delay = await cur.fetchone() or (None, None, None, None)
    assert (attempts, status, last_error) == (1, "PENDING", "RuntimeError: broker nacked")
    assert delay is not None
    assert delay > 0.5
    assert await relay.run_once() == 0  # not due yet
    async with transaction(pool) as conn:
        rows = await conn.execute("SELECT id FROM analytics.outbox_events WHERE event_id = %s", (e.eventId.root,))
        (row_id,) = await rows.fetchone() or (None,)
        from aegis_platform.outbox import OutboxRow

        status = await REPO.mark_failed(
            conn,
            OutboxRow(
                row_id,
                uuid.UUID(e.eventId.root),
                OutboxMessage("aegispulse.intelligence", "intel.rollup.completed", e),
                19,
            ),
            "x",
        )
    assert status == "FAILED"
    async with transaction(pool) as conn:
        assert await REPO.purge_sent(conn, 0) >= 121


async def test_processed_messages_dedup_and_replay_generations(pool: AsyncConnectionPool[AsyncConnection]) -> None:
    repo = ProcessedMessagesRepository("analytics")
    event_id = uuid.uuid4()
    async with transaction(pool) as conn:
        assert await repo.mark_processed(conn, QUEUE.value, event_id, 0)
    async with transaction(pool) as conn:
        assert not await repo.mark_processed(conn, QUEUE.value, event_id, 0)
    async with transaction(pool) as conn:
        assert await repo.mark_processed(conn, QUEUE.value, event_id, 1)
    other = uuid.uuid4()

    async def mark_then_fail() -> None:
        async with transaction(pool) as conn:
            await repo.mark_processed(conn, QUEUE.value, other, 0)
            raise RuntimeError("service action failed")

    with pytest.raises(RuntimeError, match="service action failed"):
        await mark_then_fail()
    async with transaction(pool) as conn:
        assert await repo.mark_processed(conn, QUEUE.value, other, 0)  # rolled-back mark is not remembered


# ── consumer kit (FR-MSG-01) ──────────────────────────────────────────────────────────────────────────


class Recorder:
    def __init__(self) -> None:
        self.mode = "ok"
        self.received: list[DeliveryContext] = []
        self.event_ids: list[str] = []
        self.finished: list[str] = []
        self.at: list[float] = []

    def clear(self) -> None:
        self.received.clear()
        self.event_ids.clear()
        self.at.clear()

    def of(self, event_id: str) -> list[tuple[DeliveryContext, float]]:
        """This event's deliveries and their times: a stray message from an earlier test never counts (pipeline 210)."""
        return [(c, t) for c, i, t in zip(self.received, self.event_ids, self.at, strict=True) if i == event_id]

    async def __call__(self, e: CanonicalEnvelope, ctx: DeliveryContext) -> Outcome | None:
        self.received.append(ctx)
        self.event_ids.append(e.eventId.root)
        self.at.append(asyncio.get_running_loop().time())
        if self.mode == "transient_once" and ctx.retry_count == 0:
            raise TransientError("DEPENDENCY_UNAVAILABLE", "scanner down")
        if self.mode == "transient_always":
            raise TransientError("DEPENDENCY_UNAVAILABLE", "still down")
        if self.mode == "permanent_once" and self.event_ids.count(e.eventId.root) == 1:
            raise NotFoundError("NOT_FOUND", "fact source missing")
        if self.mode == "permanent":
            raise NotFoundError("NOT_FOUND", "fact source missing")
        if self.mode == "slow":
            await asyncio.sleep(0.7)
        self.finished.append(e.eventId.root)
        return Outcome.DUPLICATE if self.mode == "duplicate" else None


async def publish(
    admin: aio_pika.abc.AbstractChannel,
    body: bytes,
    headers: dict[str, Any] | None = None,
    user_id: str | None = "svc_events",
) -> None:
    """As the contract's producer of classification.finalized (svc_events) unless told otherwise (ADR-0018)."""
    exchange = await admin.get_exchange("aegispulse.enrichment")
    await exchange.publish(
        aio_pika.Message(
            body,
            headers=headers or {},
            content_type="application/json",
            delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            user_id=user_id,
        ),
        "classification.finalized",
    )


@pytest_asyncio.fixture(loop_scope="session")
async def consumer(broker: Broker, admin: aio_pika.abc.AbstractChannel) -> AsyncIterator[tuple[AmqpClient, Recorder]]:
    recorder = Recorder()
    client = AmqpClient(broker.runtime_url, service="data-intel-test", consumes=[QUEUE])
    await client.connect()
    await client.consume(QUEUE, recorder)
    yield client, recorder
    await client.close()


async def test_consumes_with_context_and_acks(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    _, recorder = consumer
    e = envelope()
    await publish(admin, encode_envelope(e), {"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"})
    await until(lambda: e.eventId.root in recorder.finished)
    assert recorder.received[0] == DeliveryContext(QUEUE, 0, 0, None, False)


async def test_retries_transient_through_the_real_ttl_queue(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    _, recorder = consumer
    recorder.mode = "transient_once"
    e = envelope()
    started = asyncio.get_running_loop().time()
    await publish(admin, encode_envelope(e))
    await until(lambda: e.eventId.root in recorder.finished, timeout=15)
    assert [c.retry_count for c in recorder.received] == [0, 1]
    assert asyncio.get_running_loop().time() - started > 0.9
    assert await drain(admin, "intel.facts.q.dlq") == []


async def test_dead_letters_permanent_poison_and_exhausted(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    _, recorder = consumer
    recorder.mode = "permanent"
    e = envelope()
    await publish(admin, encode_envelope(e))
    dead = await wait_for_message(admin, "intel.facts.q.dlq")
    assert dead.headers["x-aegis-error-code"] == "NOT_FOUND"
    assert dead.headers["x-aegis-original-queue"] == "intel.facts.q"
    assert dead.headers["x-aegis-error-message"] == "NotFoundError[NOT_FOUND]: fact source missing"
    assert re.fullmatch(r"[0-9a-f]{16}", str(dead.headers["x-aegis-error-stack-hash"]))
    assert json.loads(dead.body)["eventId"] == e.eventId.root
    await wait_for_message(admin, "events.deadletter.q")

    recorder.clear()
    await publish(admin, b"{not json")
    assert (await wait_for_message(admin, "intel.facts.q.dlq")).headers["x-aegis-error-code"] == "ENVELOPE_INVALID"
    assert recorder.received == []

    recorder.mode = "transient_always"
    await publish(admin, encode_envelope(envelope()), {"x-retry-count": 3})
    assert (await wait_for_message(admin, "intel.facts.q.dlq")).headers[
        "x-aegis-error-code"
    ] == "DEPENDENCY_UNAVAILABLE"


async def test_walks_the_full_retry_chain_with_increasing_delays_then_dead_letters(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    # FR-MSG-01: 1 s → 5 s → 30 s through the real TTL queues, then the DLQ.
    _, recorder = consumer
    recorder.mode = "transient_always"
    e = envelope()
    await publish(admin, encode_envelope(e))
    dead = await wait_for_message(admin, "intel.facts.q.dlq", timeout=60)
    mine = recorder.of(e.eventId.root)
    assert [c.retry_count for c, _ in mine] == [0, 1, 2, 3]
    at = [t for _, t in mine]
    gaps = [b - a for a, b in itertools.pairwise(at)]
    assert gaps[0] >= 0.9
    assert gaps[1] >= 4.5
    assert gaps[2] >= 29
    assert gaps[0] < gaps[1] < gaps[2]
    assert dead.headers["x-aegis-error-code"] == "DEPENDENCY_UNAVAILABLE"
    assert dead.headers["x-retry-count"] == 3


async def test_requeues_the_original_when_the_dead_letter_republish_fails(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    # FR-MSG-01: the DLX disappears after the consumer started; the DLQ copy is never confirmed, so the original is
    # requeued and redelivered instead of being lost.
    _, recorder = consumer
    recorder.mode = "permanent_once"
    await admin.exchange_delete("aegispulse.dlx")
    try:
        e = envelope()
        await publish(admin, encode_envelope(e))
        await until(lambda: e.eventId.root in recorder.finished, timeout=30)
        assert [c.redelivered for c, _ in recorder.of(e.eventId.root)] == [False, True]
    finally:
        dlx = await admin.declare_exchange("aegispulse.dlx", aio_pika.ExchangeType.TOPIC, durable=True)
        await (await admin.get_queue("intel.facts.q.dlq")).bind(dlx, "intel.facts.q")
        await (await admin.get_queue("events.deadletter.q")).bind(dlx, "#")
    assert await drain(admin, "intel.facts.q.dlq") == []


async def test_passes_replay_headers_and_acks_duplicates(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    _, recorder = consumer
    recorder.mode = "duplicate"
    await publish(admin, encode_envelope(envelope()), {"x-aegis-replay-job": "job-1", "x-aegis-replay-generation": 2})
    await until(lambda: bool(recorder.received))
    assert (recorder.received[0].replay_job, recorder.received[0].replay_generation) == ("job-1", 2)
    await asyncio.sleep(0.3)
    assert (await admin.get_queue("intel.facts.q")).declaration_result.message_count == 0


async def test_close_drains_the_in_flight_handler_and_acks(broker: Broker, admin: aio_pika.abc.AbstractChannel) -> None:
    recorder = Recorder()
    recorder.mode = "slow"
    client = AmqpClient(broker.runtime_url, service="data-intel-test", consumes=[QUEUE])
    await client.connect()
    await client.consume(QUEUE, recorder)
    e = envelope()
    await publish(admin, encode_envelope(e))
    await until(lambda: bool(recorder.received))
    await client.close()
    assert e.eventId.root in recorder.finished
    await asyncio.sleep(1)
    assert await drain(admin, "intel.facts.q") == []


async def test_refuses_a_producer_the_contract_does_not_allow_adr_0018(
    consumer: tuple[AmqpClient, Recorder], admin: aio_pika.abc.AbstractChannel
) -> None:
    _, recorder = consumer
    recorder.mode = "ok"
    before = len(recorder.finished)
    e = envelope()
    # svc_files may not publish classification.*; a forged origin header from a non-carrier is ignored.
    await publish(admin, encode_envelope(e), {"x-aegis-producer": "svc_events"}, user_id="svc_files")
    await publish(admin, encode_envelope(envelope()), user_id=None)  # no broker identity
    dead = [await wait_for_message(admin, "intel.facts.q.dlq"), await wait_for_message(admin, "intel.facts.q.dlq")]
    assert [d.headers["x-aegis-error-code"] for d in dead] == ["PRODUCER_NOT_ALLOWED", "PRODUCER_NOT_ALLOWED"]
    assert sorted(str(d.headers["x-aegis-producer"]) for d in dead) == ["", "svc_files"]
    assert all(d.user_id == "svc_data_intel" for d in dead)  # republished as the consumer
    assert len(recorder.finished) == before
