"""Intel read actions (FR-INTEL-04, FR-INTEL-05; spec FR-INTEL-04-05-read-apis): ``getIntelSummary``, ``getDrift``,
``getDisagreement``, ``getLatency``, ``getPrecision``. The caller's tenant (or a PLATFORM_ADMIN's named tenant) is
resolved by the adapter with ``tenant_access``; every read runs in that tenant under RLS."""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any, Protocol

from aegis_intel.domain.intel_read import (
    DEFAULT_DAYS,
    DIMENSIONS,
    PRECISION_DAYS,
    decode_cursor,
    encode_cursor,
    precision,
    window,
)
from aegis_platform.errors import ErrorDetail, ValidationFailedError


class IntelReader(Protocol):
    async def summary(self, tenant: uuid.UUID, start: datetime, end: datetime) -> tuple[Any, ...]: ...

    async def drift(
        self, tenant: uuid.UUID, start: datetime, end: datetime, after: tuple[datetime, uuid.UUID] | None, limit: int
    ) -> list[dict[str, Any]]: ...

    async def sources(
        self, tenant: uuid.UUID, start: date, end: date, after: tuple[date, str] | None, limit: int
    ) -> list[dict[str, Any]]: ...

    async def precision(self, tenant: uuid.UUID, start: datetime, end: datetime) -> list[tuple[str, str, int, int]]: ...


@dataclass(frozen=True, slots=True)
class ReadQuery:
    tenant: uuid.UUID
    start: datetime | None
    end: datetime | None
    limit: int
    cursor: str | None


@dataclass(frozen=True, slots=True)
class Page:
    items: list[dict[str, Any]]
    next_cursor: str | None


def _iso(t: datetime) -> str:
    return t.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _bad_cursor() -> ValidationFailedError:
    return ValidationFailedError(
        "VALIDATION_ERROR", "request failed validation", (ErrorDetail("cursor", "unknown cursor"),)
    )


class IntelQueryService:
    def __init__(self, reader: IntelReader, clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> None:
        self._reader = reader
        self._clock = clock

    async def summary(self, q: ReadQuery) -> dict[str, Any]:
        w = window(q.start, q.end, DEFAULT_DAYS["summary"], self._clock())
        events, high, critical, txns, mean, cases = await self._reader.summary(q.tenant, w.start, w.end)
        return {
            "from": _iso(w.start),
            "to": _iso(w.end),
            "eventCount": events,
            "highPlusCount": high,
            "criticalCount": critical,
            "txnCount": txns,
            "meanRiskScore": mean,
            "caseCount": cases,
        }

    async def drift(self, q: ReadQuery) -> Page:
        w = window(q.start, q.end, DEFAULT_DAYS["drift"], self._clock())
        key = decode_cursor(q.cursor, 2)
        try:
            after = None if key is None else (datetime.fromisoformat(key[0]), uuid.UUID(key[1]))
        except ValueError:
            raise _bad_cursor() from None
        rows = await self._reader.drift(q.tenant, w.start, w.end, after, q.limit + 1)
        page = rows[: q.limit]
        items = [
            {
                "id": str(r["id"]),
                "tenantId": None if r["tenant_id"] is None else str(r["tenant_id"]),
                "metric": r["metric"],
                "scope": r["scope"],
                "windowStart": _iso(r["window_start"]),
                "windowEnd": _iso(r["window_end"]),
                "value": r["value"],
                "threshold": r["threshold"],
                "severity": r["severity"],
                "createdAt": _iso(r["created_at"]),
            }
            for r in page
        ]
        last = page[-1] if len(rows) > q.limit else None
        return Page(items, None if last is None else encode_cursor([last["window_end"].isoformat(), str(last["id"])]))

    async def _sources(self, q: ReadQuery) -> tuple[list[dict[str, Any]], str | None]:
        w = window(q.start, q.end, DEFAULT_DAYS["sources"], self._clock())
        key = decode_cursor(q.cursor, 2)
        try:
            after = None if key is None else (date.fromisoformat(key[0]), key[1])
        except ValueError:
            raise _bad_cursor() from None
        rows = await self._reader.sources(q.tenant, w.start.date(), (w.end - timedelta(microseconds=1)).date(), after,
                                          q.limit + 1)  # fmt: skip
        page = rows[: q.limit]
        last = page[-1] if len(rows) > q.limit else None
        return page, None if last is None else encode_cursor([last["day"].isoformat(), last["source"]])

    async def disagreement(self, q: ReadQuery) -> Page:
        rows, cursor = await self._sources(q)
        items = [
            {
                "source": r["source"],
                "day": r["day"].isoformat(),
                "eventCount": r["event_count"],
                "disagreementCount": r["disagreement_count"],
                "disagreementRate": r["disagreement_rate"],
                "overrideCount": r["override_count"],
            }
            for r in rows
        ]
        return Page(items, cursor)

    async def latency(self, q: ReadQuery) -> Page:
        rows, cursor = await self._sources(q)
        items = [
            {
                "source": r["source"],
                "day": r["day"].isoformat(),
                "p50LatencyMs": r["p50_latency_ms"],
                "p95LatencyMs": r["p95_latency_ms"],
            }
            for r in rows
        ]
        return Page(items, cursor)

    async def precision(self, q: ReadQuery) -> list[dict[str, Any]]:
        """Rolling 30 days to now (FR-INTEL-04: the window is fixed; from/to are not used)."""
        now = self._clock()
        rows = await self._reader.precision(q.tenant, now - timedelta(days=PRECISION_DAYS), now)
        order = {d: i for i, d in enumerate(DIMENSIONS)}
        return [
            {
                "dimension": d,
                "key": k,
                "truePositives": tp,
                "falsePositives": fp,
                "precision": precision(tp, fp),
                "windowDays": PRECISION_DAYS,
            }
            for d, k, tp, fp in sorted(rows, key=lambda r: (order[r[0]], r[1]))
        ]
