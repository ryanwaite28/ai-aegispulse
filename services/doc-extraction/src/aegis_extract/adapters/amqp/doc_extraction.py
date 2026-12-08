"""Consumer adapter for ``doc.extraction.q`` (FR-DOC-01): validate the ``doc.file.ready`` payload, call ONE service
action, map its outcome. No business logic here."""

from pydantic import ValidationError

from aegis_contracts.envelope.canonical_envelope_v1_schema import CanonicalEnvelope
from aegis_contracts.events.doc_file_ready_v1_schema import DocFileReadyPayloadV1
from aegis_extract.service.process_file import FileJob, ProcessFileService, ProcessOutcome
from aegis_platform.amqp import DeliveryContext, EnvelopeHandler, Outcome
from aegis_platform.errors import PoisonMessageError
from aegis_platform.telemetry import meter

EVENT_TYPE = "doc.file.ready"


def doc_extraction_handler(service: ProcessFileService) -> EnvelopeHandler:
    processed = meter().create_counter(
        "aegispulse_extraction_files_total", description="Files handled by doc-extraction, by outcome"
    )

    async def handle(envelope: CanonicalEnvelope, _context: DeliveryContext) -> Outcome:
        if envelope.eventType != EVENT_TYPE:
            raise PoisonMessageError("UNEXPECTED_EVENT_TYPE", f"doc.extraction.q does not handle {envelope.eventType}")
        if envelope.tenantId is None:
            raise PoisonMessageError("MISSING_TENANT", "doc.file.ready carries no tenant")
        try:
            body = DocFileReadyPayloadV1.model_validate(envelope.payload)
        except ValidationError as e:
            raise PoisonMessageError(
                "INVALID_PAYLOAD", f"doc.file.ready payload invalid ({e.error_count()} problem(s))"
            ) from e
        outcome = await service.process_file(
            FileJob(
                tenant_id=envelope.tenantId.root,
                file_id=body.fileId.root,
                sha256=body.sha256.root,
                content_type=body.contentType.value,
                purpose=body.purpose.value,
            )
        )
        processed.add(1, {"outcome": outcome.value})
        return Outcome.DUPLICATE if outcome is ProcessOutcome.DUPLICATE else Outcome.PROCESSED

    return handle
