"""Consumer adapter for ``intel.facts.q`` (FR-INTEL-01): one service call per event, its outcome counted. No logic."""

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_intel.service.record_fact import FactOutcome, RecordFactService
from aegis_platform.amqp import DeliveryContext, EnvelopeHandler, Outcome
from aegis_platform.telemetry import meter


def facts_handler(service: RecordFactService) -> EnvelopeHandler:
    counter = meter().create_counter("aegispulse_intel_facts_total", description="Facts by table and outcome")

    async def handle(envelope: CanonicalEnvelope, _context: DeliveryContext) -> Outcome:
        outcome, table = await service.record(envelope)
        counter.add(1, {"table": table, "outcome": outcome.value})
        return Outcome.DUPLICATE if outcome is FactOutcome.DUPLICATE else Outcome.PROCESSED

    return handle
