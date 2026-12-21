"""Transactional outbox (§6.6, ADR-0004) on psycopg 3.

``enqueue`` joins the caller's transaction; the relay claims due rows with FOR UPDATE SKIP LOCKED, publishes with
confirms, and marks SENT or backs off (2^n s, cap 5 min, FAILED after 20 attempts).

NFR-07: ``enqueue`` stores the W3C trace context of the enqueuing transaction (``trace_context``); the relay publishes
each row inside a PRODUCER span with that parent, so consumers continue the request's trace.
"""

import asyncio
import contextlib
import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from opentelemetry.metrics import Observation
from opentelemetry.trace import SpanKind
from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_platform.db import qualified, transaction
from aegis_platform.envelope import encode_envelope, event_id, uuid_str
from aegis_platform.errors import describe_error
from aegis_platform.logging import get_logger
from aegis_platform.telemetry import extract_trace_context, inject_trace_headers, meter, tracer

MAX_ATTEMPTS = 20
MAX_BACKOFF_S = 300
log = get_logger(__name__)


@dataclass(frozen=True, slots=True)
class OutboxMessage:
    exchange: str
    routing_key: str
    envelope: CanonicalEnvelope

    def __post_init__(self) -> None:
        if self.routing_key != self.envelope.eventType:
            raise ValueError("routing key must equal eventType")


@dataclass(frozen=True, slots=True)
class OutboxRow:
    id: uuid.UUID
    event_id: uuid.UUID
    message: OutboxMessage
    attempts: int
    trace_context: dict[str, str] | None = None


def capture_trace_context() -> dict[str, str] | None:
    """The current trace context as stored headers, or None when there is none to continue."""
    headers: dict[str, str] = {}
    inject_trace_headers(headers)
    return headers if "traceparent" in headers else None


def backoff_seconds(attempts: int) -> int:
    return MAX_BACKOFF_S if attempts >= 9 else min(1 << attempts, MAX_BACKOFF_S)


Publisher = Callable[[OutboxMessage], Awaitable[None]]


class OutboxRepository:
    def __init__(self, schema: str) -> None:
        self._table = qualified(schema, "outbox_events")

    async def enqueue(self, conn: AsyncConnection, message: OutboxMessage) -> bool:
        e = message.envelope
        cur = await conn.execute(
            sql.SQL(
                "INSERT INTO {} (tenant_id, event_id, exchange, routing_key, envelope, trace_context) "
                "VALUES (%s, %s, %s, %s, %s::jsonb, %s::jsonb) ON CONFLICT (event_id) DO NOTHING"
            ).format(self._table),
            (
                uuid_str(e.tenantId),
                event_id(e),
                message.exchange,
                message.routing_key,
                encode_envelope(e).decode(),
                _json_or_none(capture_trace_context()),
            ),
        )
        return cur.rowcount == 1

    async def claim_batch(self, conn: AsyncConnection, limit: int = 100) -> list[OutboxRow]:
        cur = await conn.execute(
            sql.SQL(
                "SELECT id, event_id, exchange, routing_key, envelope::text, attempts, trace_context::text FROM {} "
                "WHERE status = 'PENDING' AND available_at <= now() "
                "ORDER BY available_at LIMIT %s FOR UPDATE SKIP LOCKED"
            ).format(self._table),
            (limit,),
        )
        rows = await cur.fetchall()
        return [
            OutboxRow(
                r[0],
                r[1],
                OutboxMessage(r[2], r[3], CanonicalEnvelope.model_validate(json.loads(r[4]))),
                r[5],
                _trace_context(r[6]),
            )
            for r in rows
        ]

    async def mark_sent(self, conn: AsyncConnection, ids: list[uuid.UUID]) -> None:
        if ids:
            await conn.execute(
                sql.SQL("UPDATE {} SET status = 'SENT', sent_at = now(), last_error = NULL WHERE id = ANY(%s)").format(
                    self._table
                ),
                (ids,),
            )

    async def mark_failed(self, conn: AsyncConnection, row: OutboxRow, error: str) -> str:
        attempts = row.attempts + 1
        status = "FAILED" if attempts >= MAX_ATTEMPTS else "PENDING"
        await conn.execute(
            sql.SQL(
                "UPDATE {} SET attempts = %s, status = %s, last_error = %s, "
                "available_at = now() + make_interval(secs => %s) WHERE id = %s"
            ).format(self._table),
            (attempts, status, error[:1000], backoff_seconds(attempts), row.id),
        )
        return status

    async def purge_sent(self, conn: AsyncConnection, days: int = 7) -> int:
        cur = await conn.execute(
            sql.SQL("DELETE FROM {} WHERE status = 'SENT' AND sent_at < now() - make_interval(days => %s)").format(
                self._table
            ),
            (days,),
        )
        return cur.rowcount

    async def lag_seconds(self, conn: AsyncConnection) -> float:
        cur = await conn.execute(
            sql.SQL(
                "SELECT EXTRACT(EPOCH FROM (now() - min(created_at)))::float8 FROM {} WHERE status = 'PENDING'"
            ).format(self._table)
        )
        row = await cur.fetchone()
        return max(0.0, row[0]) if row is not None and row[0] is not None else 0.0


def _json_or_none(value: dict[str, str] | None) -> str | None:
    return None if value is None else json.dumps(value)


def _trace_context(raw: str | None) -> dict[str, str] | None:
    if raw is None:
        return None
    loaded = json.loads(raw)
    if not isinstance(loaded, dict):
        return None
    return {str(k): v for k, v in loaded.items() if isinstance(v, str)}


async def publish_in_trace(row: OutboxRow, publish: Publisher) -> None:
    """Publish one row in a PRODUCER span continuing the enqueuing transaction's trace (none stored: a new trace)."""
    parent = None if row.trace_context is None else extract_trace_context(row.trace_context)
    with tracer().start_as_current_span(
        f"{row.message.routing_key} publish",
        context=parent,
        kind=SpanKind.PRODUCER,
        attributes={"messaging.system": "rabbitmq", "messaging.message.id": str(row.event_id)},
    ):
        await publish(row.message)


class OutboxRelay:
    """Polls every ``interval_s``; ``stop()`` finishes the in-flight batch (NFR-11).

    Exposes ``aegispulse_outbox_lag_seconds``.
    """

    def __init__(
        self,
        pool: AsyncConnectionPool[AsyncConnection],
        repository: OutboxRepository,
        publish: Publisher,
        *,
        interval_s: float = 0.25,
        batch_size: int = 100,
    ) -> None:
        self._pool = pool
        self._repo = repository
        self._publish = publish
        self._interval = interval_s
        self._batch = batch_size
        self._lag = 0.0
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()
        self._lock = asyncio.Lock()
        meter().create_observable_gauge(
            "aegispulse_outbox_lag_seconds",
            callbacks=[lambda _: [Observation(self._lag)]],
            unit="s",
            description="Age of the oldest PENDING outbox row",
        )

    @property
    def lag_seconds(self) -> float:
        return self._lag

    async def run_once(self) -> int:
        async with self._lock, transaction(self._pool) as conn:
            rows = await self._repo.claim_batch(conn, self._batch)
            results = await asyncio.gather(*(publish_in_trace(r, self._publish) for r in rows), return_exceptions=True)
            sent: list[uuid.UUID] = []
            for row, result in zip(rows, results, strict=True):
                if not isinstance(result, BaseException):
                    sent.append(row.id)
                    continue
                reason = describe_error(result)
                status = await self._repo.mark_failed(conn, row, reason)
                fields = {"eventId": str(row.event_id), "attempts": row.attempts + 1, "err": reason}
                if status == "FAILED":
                    log.error("outbox row FAILED after max attempts", **fields)
                else:
                    log.warning("outbox publish failed; backing off", **fields)
            await self._repo.mark_sent(conn, sent)
            self._lag = await self._repo.lag_seconds(conn)
            return len(rows)

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            processed = 0
            try:
                processed = await self.run_once()
            except Exception as e:  # noqa: BLE001 — logged; the relay keeps polling
                log.error("outbox relay poll failed", err=describe_error(e))
            if processed < self._batch:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stopping.wait(), self._interval)

    def start(self) -> None:
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._stopping.set()
        if self._task is not None:
            await self._task
