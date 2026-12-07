"""Consumer dedup hook (NFR-02): ``processed_messages(consumer, event_id, replay_generation)`` marked in the same
transaction as the service's state change."""

import uuid

from psycopg import AsyncConnection, sql

from aegis_platform.db import qualified


class ProcessedMessagesRepository:
    def __init__(self, schema: str) -> None:
        self._table = qualified(schema, "processed_messages")

    async def mark_processed(
        self, conn: AsyncConnection, consumer: str, event_id: uuid.UUID, replay_generation: int
    ) -> bool:
        """False when already processed: the caller skips its work and returns DUPLICATE."""
        cur = await conn.execute(
            sql.SQL(
                "INSERT INTO {} (consumer, event_id, replay_generation) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING"
            ).format(self._table),
            (consumer, event_id, replay_generation),
        )
        return cur.rowcount == 1

    async def purge(self, conn: AsyncConnection, days: int = 14) -> int:
        cur = await conn.execute(
            sql.SQL("DELETE FROM {} WHERE processed_at < now() - make_interval(days => %s)").format(self._table),
            (days,),
        )
        return cur.rowcount
