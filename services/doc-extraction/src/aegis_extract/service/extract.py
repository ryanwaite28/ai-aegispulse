"""FR-DOC-03: what is extracted from a document's text: entities, validated tickers, event type and red flags.

The NER model and the Registry are ports. Everything else is the domain's rules. The result depends only on the text,
the pinned model and rule versions and the Registry's answers, so a redelivery extracts the same.
"""

from collections.abc import Sequence
from typing import Protocol

from aegis_extract.domain import clauses, entities, event_type
from aegis_extract.domain.clauses import RedFlag
from aegis_extract.domain.entities import Mention, Resolution
from aegis_extract.domain.event_type import EventGuess, LinearModel
from aegis_extract.domain.result import Extracted, ResolvedMention, entities_confidence
from aegis_extract.service.cpu import CpuPort, ThreadCpu
from aegis_platform.telemetry import timed_inference


class NerPort(Protocol):
    async def mentions(self, text: str) -> list[Mention]:
        """Entity spans with the model's own labels (``ORG``, ``PERSON``, ``GPE`` and others)."""
        ...


class RegistryPort(Protocol):
    async def resolve(self, tenant_id: str, mentions: Sequence[str], tickers: Sequence[str]) -> list[Resolution]: ...


class ExtractionService:
    def __init__(
        self, ner: NerPort, registry: RegistryPort, model: LinearModel | None, cpu: CpuPort | None = None
    ) -> None:
        self._cpu: CpuPort = cpu if cpu is not None else ThreadCpu()
        self._ner = ner
        self._registry = registry
        self._model = model

    @property
    def classifier_version(self) -> str | None:
        return None if self._model is None else self._model.version

    async def extract(self, tenant_id: str, text: str) -> Extracted:
        if not text.strip():
            return Extracted.nothing(self.classifier_version)
        analysed = text[: entities.MAX_ANALYSED_CHARS]
        labelled = [
            Mention(m.text, label, m.start, m.end)
            for m in await self._ner.mentions(analysed)
            if (label := entities.label_for(m.text, m.label)) is not None
        ]
        kept, cut = entities.distinct_mentions(labelled)
        candidates = entities.ticker_candidates(analysed)
        organisations = [m for m in kept if m.label == entities.ORG]
        answers = await self._resolve(tenant_id, organisations, candidates)
        tickers = [
            ResolvedMention(c, answers[c.text])
            for c in candidates
            if c.text in answers and answers[c.text].match_type == "TICKER_EXACT"
        ]
        named = [ResolvedMention(m, answers.get(m.text) if m.label == entities.ORG else None) for m in kept]
        found = sorted([*named, *tickers], key=lambda r: (r.mention.start, r.mention.end))
        # The rule scans read the whole text (up to 8 MiB: seconds of CPU) in the CPU worker, so /livez answers while
        # they run (dev, pipeline 212: a blocked loop failed the liveness probe and the pod was killed).
        with timed_inference(self.classifier_version or "rules-only"):
            event, red_flags = await self._cpu.run(scan, text, self._model)
        return Extracted(
            mentions=tuple(found),
            truncated=cut or len(text) > len(analysed) or len(candidates) == entities.MAX_TICKER_CANDIDATES,
            event=event,
            classifier_version=self.classifier_version,
            red_flags=red_flags,
            entities_confidence=entities_confidence(tuple(found)),
        )

    async def _resolve(
        self, tenant_id: str, organisations: Sequence[Mention], candidates: Sequence[Mention]
    ) -> dict[str, Resolution]:
        if not organisations and not candidates:
            return {}
        answers = await self._registry.resolve(tenant_id, [m.text for m in organisations], [c.text for c in candidates])
        resolved: dict[str, Resolution] = {}
        for answer in answers:
            # A name can be answered twice (as a mention and as a ticker): the better match is kept.
            known = resolved.get(answer.mention)
            if known is None or entities.match_quality(answer) > entities.match_quality(known):
                resolved[answer.mention] = answer
        return resolved


def scan(text: str, model: LinearModel | None) -> tuple[EventGuess, tuple[RedFlag, ...]]:
    """The event-type guess and the red flags over the whole text (module level: it runs in the CPU worker)."""
    return event_type.guess(text, model), tuple(clauses.find_red_flags(text))
