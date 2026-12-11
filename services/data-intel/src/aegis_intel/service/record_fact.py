"""``record_fact`` (FR-INTEL-01; spec FR-INTEL-01-facts): one domain event → one fact row in the event's tenant,
idempotent by its eventId. Event types bound to the fact queue that record nothing are acknowledged and counted."""

import uuid
from enum import StrEnum
from typing import Protocol

from pydantic import ValidationError

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.domain.facts import Fact, OverrideFact, UnknownFactError, fact_of
from aegis_platform.errors import PoisonMessageError, TransientError


class FactStore(Protocol):
    async def insert(self, tenant: uuid.UUID, fact: Fact) -> bool: ...

    async def insert_override(self, tenant: uuid.UUID, o: OverrideFact) -> bool | None: ...


class FactOutcome(StrEnum):
    RECORDED = "recorded"
    DUPLICATE = "duplicate"
    IGNORED = "ignored"


class RecordFactService:
    def __init__(self, store: FactStore) -> None:
        self._store = store

    async def record(self, envelope: CanonicalEnvelope) -> tuple[FactOutcome, str]:
        try:
            fact = fact_of(envelope)
        except UnknownFactError:
            return FactOutcome.IGNORED, envelope.eventType
        except ValidationError as e:
            raise PoisonMessageError(
                "INVALID_PAYLOAD", f"{envelope.eventType} payload invalid ({e.error_count()} problem(s))"
            ) from e
        if isinstance(fact, Fact):
            recorded = await self._store.insert(fact.row["tenant_id"], fact)
            return (FactOutcome.RECORDED if recorded else FactOutcome.DUPLICATE), fact.table
        recorded_override = await self._store.insert_override(fact.tenant_id, fact)
        if recorded_override is None:
            # The override overtook its classification: retry until the finalized fact is there.
            raise TransientError("SUBJECT_NOT_RECORDED", "the overridden event has no classification fact yet")
        return (FactOutcome.RECORDED if recorded_override else FactOutcome.DUPLICATE), "fact_classifications"
