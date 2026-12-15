"""FR-DOC-03 / FR-DOC-04: clauses, entities, tickers, event type, the classifier artifact, the extraction use case, the
spaCy adapter, and the golden extraction set."""

import hashlib
import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import httpx
import pytest

from aegis_extract import models
from aegis_extract.domain import clauses, entities, event_type, result
from aegis_extract.domain.entities import Mention, Resolution
from aegis_extract.domain.event_type import EventType, LinearModel, Source
from aegis_extract.domain.extraction_result import EntityV1, ExtractionResultV1
from aegis_extract.domain.parsing import ParsedDocument, Parser
from aegis_extract.nlp.spacy_ner import SpacyNer, pieces
from aegis_extract.service.cpu import ProcessCpu
from aegis_extract.service.extract import ExtractionService
from aegis_extract.storage.registry_client import RegistryClient
from aegis_platform.errors import TransientError
from aegis_platform.service_client import InternalServiceClient

REPO = Path(__file__).resolve().parents[4]
GOLDEN = REPO / "eval" / "golden" / "extraction" / "v1" / "documents.jsonl"
TENANT = "11111111-1111-4111-8111-111111111111"
ENTITY = "66666666-6666-4666-8666-666666666666"


# --- clauses ---------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("clause", clauses.CLAUSES)
def test_fr_doc_03_every_clause_of_the_lexicon_is_found(clause: str) -> None:
    text = f"The first sentence is clean. The company reported a {clause.upper()} last year. The third is clean."
    flags = clauses.find_red_flags(text)
    assert [f.clause for f in flags] == [clause]
    assert text[flags[0].start_offset : flags[0].end_offset] == f"The company reported a {clause.upper()} last year."


def test_fr_doc_03_red_flags_carry_sentence_offsets() -> None:
    text = (
        "Aegis Holdings Inc. disclosed a material weakness in its controls. The U.S. regulator opened an "
        "investigation; no default occurred.\n\nThe firm received a cease-and-desist order. It defaulted on nothing."
    )
    flags = clauses.find_red_flags(text)
    assert [(f.clause, text[f.start_offset : f.end_offset][:22]) for f in flags] == [
        ("material weakness", "Aegis Holdings Inc. di"),  # "Inc." and "U.S." do not end a sentence
        ("default", "The U.S. regulator ope"),
        ("investigation", "The U.S. regulator ope"),
        ("cease and desist", "The firm received a ce"),  # hyphenated form; "defaulted" is another word
    ]
    assert flags[0].to_json() == {"clause": "material weakness", "startOffset": 0, "endOffset": 66}
    assert clauses.find_red_flags("") == []
    assert len(clauses.find_red_flags("A default occurred. " * 300)) == clauses.MAX_RED_FLAGS


# --- entities and tickers --------------------------------------------------------------------------------------------
def test_fr_doc_03_agencies_are_labelled_and_mentions_deduplicated() -> None:
    assert entities.label_for("the Securities and  Exchange Commission", "ORG") == "AGENCY"
    assert entities.label_for("Acme Corp", "ORG") == "ORG"
    assert entities.label_for("Maria Lopez", "PERSON") == "PERSON"
    assert entities.label_for("4 December 2026", "DATE") is None
    assert entities.label_for("General Counsel", "ORG") is None  # a job title, not an organisation
    found = [
        Mention("Acme  Corp.", "ORG", 40, 50),
        Mention("Acme Corp", "ORG", 5, 14),
        Mention("the Acme Corp", "ORG", 80, 93),
        Mention("London", "GPE", 20, 26),
        Mention("x" * 201, "ORG", 100, 301),  # too long to be a name
        Mention(" ", "ORG", 400, 401),
    ]
    kept, cut = entities.distinct_mentions(found)
    assert (kept, cut) == ([Mention("Acme Corp", "ORG", 5, 14), Mention("London", "GPE", 20, 26)], False)
    many = [Mention(f"Company {i}", "ORG", i, i + 1) for i in range(205)]
    kept, cut = entities.distinct_mentions(many)
    assert (len(kept), cut) == (200, True)


def test_fr_doc_03_ticker_candidates_follow_the_pattern() -> None:
    text = "Shares of AEGS and $BRK.B rose; AEGS again. eBay, ABCDEF, A1 and x.AB are not symbols. USD is one."
    found = entities.ticker_candidates(text)
    assert [m.text for m in found] == ["AEGS", "BRK.B", "USD"]
    assert all(text[m.start : m.end] == m.text and m.label == "TICKER" for m in found)
    assert (
        len(entities.ticker_candidates(" ".join(f"A{chr(65 + i % 26)}{chr(65 + i // 26)}" for i in range(400)))) == 200
    )


def test_fr_doc_04_match_quality_orders_the_registry_match_types() -> None:
    def quality(match_type: str | None, similarity: float | None = None, entity: str | None = ENTITY) -> float:
        return entities.match_quality(Resolution("x", entity, match_type, similarity))

    assert (quality("TICKER_EXACT"), quality("ALIAS_EXACT"), quality("NAME_NORMALIZED")) == (1.0, 1.0, 0.9)
    assert (quality("TRIGRAM", 0.87), quality("TRIGRAM"), quality("TRIGRAM", 1.7)) == (0.87, 0.0, 1.0)
    assert (quality(None), quality("ALIAS_EXACT", entity=None)) == (0.0, 0.0)


# --- event type ------------------------------------------------------------------------------------------------------
def tiny_model() -> LinearModel:
    """Two features: "buy" speaks for an acquisition, "picnic" for OTHER; nothing speaks for an IPO."""
    return LinearModel(
        version="event-type-lr-test",
        classes=(EventType.ACQUISITION_ANNOUNCED, EventType.OTHER, EventType.IPO_FILED),
        vocabulary={"buy": 0, "picnic": 1},
        idf=(1.0, 1.0),
        coefficients=((4.0, -4.0), (-4.0, 4.0), (0.0, 0.0)),
        intercepts=(0.0, 0.0, 0.0),
    )


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("This final rule has an effective date of 1 March 2027.", EventType.REGULATION_PUBLISHED),
        ("Filed a registration statement on Form S-1 for its initial public offering.", EventType.IPO_FILED),
        ("Entered into a definitive agreement to acquire the target.", EventType.ACQUISITION_ANNOUNCED),
        ("Management identified a material weakness.", EventType.COMPLIANCE_DISCLOSURE),
    ],
)
def test_fr_doc_03_rules_decide_before_the_classifier(text: str, expected: EventType) -> None:
    guess = event_type.guess(text + " We will buy more.", tiny_model())
    assert (guess.event_type, guess.confidence, guess.source) == (expected, 0.90, Source.RULES)


def test_fr_doc_03_rules_do_not_decide_without_a_clear_lead() -> None:
    assert event_type.by_rules("The prospectus is available.") is None  # one point is not enough
    tied = "This final rule was published. The parties signed a definitive agreement."
    assert event_type.by_rules(tied) is None  # two types with two points each
    assert event_type.rule_scores("final rule, final rule, final rule")[EventType.REGULATION_PUBLISHED] == 2.0


def test_fr_doc_03_the_classifier_decides_when_no_rule_does() -> None:
    model = tiny_model()
    bought = event_type.guess("Acme will buy Borealis.", model)
    assert (bought.event_type, bought.source) == (EventType.ACQUISITION_ANNOUNCED, Source.CLASSIFIER)
    assert 0.95 < bought.confidence <= 1.0
    probabilities = event_type.probabilities("Acme will buy Borealis.", model)
    assert abs(sum(probabilities.values()) - 1.0) < 1e-9
    # OTHER, an even split and unknown words (a third each: under 0.50) all end as OTHER with no confidence.
    for text in ("The staff picnic is on Friday.", "buy picnic", "nothing the model knows"):
        guess = event_type.guess(text, model)
        assert (guess.event_type, guess.confidence, guess.source) == (EventType.OTHER, 0.0, Source.CLASSIFIER)
    assert event_type.guess("   ", model).source is Source.NONE
    assert event_type.guess("Acme will buy Borealis.", None).source is Source.NONE


def test_fr_doc_03_an_inconsistent_classifier_artifact_is_refused() -> None:
    good: dict[str, Any] = {
        "version": "v",
        "classes": (EventType.OTHER, EventType.IPO_FILED),
        "vocabulary": {"a": 0},
        "idf": (1.0,),
        "coefficients": ((1.0,), (2.0,)),
        "intercepts": (0.0, 0.0),
    }
    LinearModel(**good)
    wrong: list[dict[str, Any]] = [
        good | {"classes": (EventType.OTHER,)},
        good | {"coefficients": ((1.0,),)},
        good | {"intercepts": (0.0,)},
        good | {"coefficients": ((1.0, 2.0), (2.0, 3.0))},
        good | {"vocabulary": {"a": 5}},
    ]
    for bad in wrong:
        with pytest.raises(ValueError, match="inconsistent classifier artifact"):
            LinearModel(**bad)


def test_fr_doc_03_the_classifier_artifact_matches_its_manifest(monkeypatch: pytest.MonkeyPatch) -> None:
    model = models.load_event_type_model()
    assert model.version == "event-type-lr-v1"
    assert set(model.classes) == set(EventType)
    real = models._read

    def tampered(name: str) -> bytes:
        return real(name) + b" " if name.endswith("lr-v1.json") else real(name)

    monkeypatch.setattr(models, "_read", tampered)
    with pytest.raises(models.ModelIntegrityError, match="does not match its manifest"):
        models.load_event_type_model()

    def renamed(name: str) -> bytes:
        if name != models.MANIFEST:
            return b'{"version":"other"}\n'
        manifest = json.loads(real(name))
        return json.dumps(manifest | {"sha256": hashlib.sha256(b'{"version":"other"}\n').hexdigest()}).encode()

    monkeypatch.setattr(models, "_read", renamed)
    with pytest.raises(models.ModelIntegrityError, match="different versions"):
        models.load_event_type_model()

    def hollow(name: str) -> bytes:
        body = b'{"version":"event-type-lr-v1"}\n'
        if name != models.MANIFEST:
            return body
        return json.dumps(json.loads(real(name)) | {"sha256": hashlib.sha256(body).hexdigest()}).encode()

    monkeypatch.setattr(models, "_read", hollow)
    with pytest.raises(models.ModelIntegrityError, match="not a usable artifact"):
        models.load_event_type_model()


def test_fr_doc_03_the_committed_classifier_is_reproduced_by_training() -> None:
    from eval.runner import train_event_type

    # Same vocabulary, numbers within the trainer's tolerance: the optimizer's last digits differ between processors,
    # so the committed bytes are pinned by the manifest hash (above) and the model by this comparison.
    artifact, manifest = train_event_type.train()
    assert train_event_type.same_model(train_event_type.ARTIFACT.read_text(), artifact)
    assert train_event_type.same_manifest(json.loads(train_event_type.MANIFEST.read_text()), manifest)
    drifted = json.loads(artifact)
    drifted["intercepts"][0] += 10 * train_event_type.TOLERANCE
    assert not train_event_type.same_model(artifact, json.dumps(drifted))
    renamed = json.loads(artifact)
    renamed["vocabulary"]["zzz unseen"] = renamed["vocabulary"].pop(next(iter(renamed["vocabulary"])))
    assert not train_event_type.same_model(artifact, json.dumps(renamed))


# --- the extraction use case -----------------------------------------------------------------------------------------
class Ner:
    def __init__(self, found: list[Mention]) -> None:
        self.found, self.texts = found, []  # type: ignore[var-annotated]

    async def mentions(self, text: str) -> list[Mention]:
        self.texts.append(text)
        return self.found


class Registry:
    def __init__(self, known: dict[str, tuple[str, float | None]]) -> None:
        self.known = known
        self.calls: list[tuple[str, list[str], list[str]]] = []

    async def resolve(self, tenant_id: str, mentions: Sequence[str], tickers: Sequence[str]) -> list[Resolution]:
        self.calls.append((tenant_id, list(mentions), list(tickers)))
        out = []
        for name in [*mentions, *tickers]:
            match = self.known.get(name)
            out.append(
                Resolution(name, ENTITY if match else None, match[0] if match else None, match[1] if match else None)
            )
        return out


TEXT = "Acme Corp (ACME) agreed to acquire a rival, the SEC said. Maria Lopez spoke in London. USD 5 million."
FOUND = [
    Mention("Acme Corp", "ORG", 0, 9),
    Mention("SEC", "ORG", 48, 51),
    Mention("Maria Lopez", "PERSON", 58, 69),
    Mention("London", "GPE", 79, 85),
    Mention("USD 5 million", "MONEY", 87, 100),
]


async def test_fr_doc_03_only_registry_validated_candidates_are_tickers() -> None:
    registry = Registry(
        {"Acme Corp": ("NAME_NORMALIZED", 1.0), "ACME": ("TICKER_EXACT", None), "USD": ("TRIGRAM", 0.9)}
    )
    extracted = await ExtractionService(Ner(FOUND), registry, tiny_model()).extract(TENANT, TEXT)
    # Organisations and candidates go to the Registry; the agency, the person and the place do not.
    assert registry.calls == [(TENANT, ["Acme Corp"], ["ACME", "SEC", "USD"])]
    assert [(m.mention.text, m.mention.label) for m in extracted.mentions] == [
        ("Acme Corp", "ORG"),
        ("ACME", "TICKER"),  # confirmed as a ticker
        ("SEC", "AGENCY"),  # a candidate too, but the Registry did not confirm it
        ("Maria Lopez", "PERSON"),
        ("London", "GPE"),
    ]  # USD matched a name by similarity, not a ticker: dropped; the MONEY span is not an entity
    by_name = {m.mention.text: m.resolution for m in extracted.mentions}
    assert by_name["Acme Corp"] == Resolution("Acme Corp", ENTITY, "NAME_NORMALIZED", 1.0)
    assert (by_name["SEC"], by_name["Maria Lopez"], by_name["London"]) == (None, None, None)
    assert extracted.entities_confidence == 1.0  # the ticker is an exact match
    assert (extracted.event.event_type, extracted.truncated) == (EventType.ACQUISITION_ANNOUNCED, False)
    assert extracted.classifier_version == "event-type-lr-test"


async def test_fr_doc_04_entities_confidence_is_the_best_match_and_zero_when_nobody_is_known() -> None:
    unknown = await ExtractionService(Ner(FOUND), Registry({}), None).extract(TENANT, TEXT)
    assert (unknown.entities_confidence, unknown.classifier_version) == (0.0, None)
    assert [m.mention.label for m in unknown.mentions] == ["ORG", "AGENCY", "PERSON", "GPE"]
    fuzzy = await ExtractionService(Ner(FOUND), Registry({"Acme Corp": ("TRIGRAM", 0.88)}), None).extract(TENANT, TEXT)
    assert fuzzy.entities_confidence == 0.88


async def test_fr_doc_03_nothing_to_resolve_means_no_registry_call_and_empty_text_no_call_at_all() -> None:
    ner, registry = Ner([Mention("Maria Lopez", "PERSON", 0, 11)]), Registry({})
    service = ExtractionService(ner, registry, None)
    extracted = await service.extract(TENANT, "Maria Lopez spoke.")
    assert (registry.calls, len(extracted.mentions)) == ([], 1)
    nothing = await service.extract(TENANT, "  \n ")
    assert (nothing.mentions, nothing.red_flags, nothing.event.source) == ((), (), Source.NONE)
    assert len(ner.texts) == 1


async def test_fr_doc_03_long_text_is_analysed_up_to_the_limit_and_flagged() -> None:
    text = "Acme Corp filed. " * 20_000  # 340,000 characters
    ner = Ner([Mention("Acme Corp", "ORG", 0, 9)])
    extracted = await ExtractionService(ner, Registry({}), None).extract(TENANT, text)
    assert (len(ner.texts[0]), extracted.truncated) == (entities.MAX_ANALYSED_CHARS, True)


# --- the result ------------------------------------------------------------------------------------------------------
def test_fr_doc_04_confidence_terms_and_routing_at_0_70() -> None:
    assert result.confidence(1.0, 0.9, 1.0) == 0.96
    assert result.confidence(0.0, 0.9, 1.0) == 0.56  # a clear event type about nobody the tenant knows: review
    assert (result.status_for(0.70), result.status_for(0.6999)) == ("COMPLETED", "REVIEW_REQUIRED")
    with pytest.raises(ValueError, match="between 0 and 1"):
        result.confidence(1.1, 0, 0)


def test_fr_doc_04_the_result_schema_refuses_unknown_and_inconsistent_fields() -> None:
    facts = result.FileFacts(
        "22222222-2222-4222-8222-222222222222", "extract-1.2.0", "text/plain", "FILING", 10, False, 1
    )
    built = result.build(facts, ParsedDocument(Parser.TEXT, "body"), "body", result.Extracted.nothing(None))
    document = built.to_json()
    assert ExtractionResultV1.model_validate(document) == built
    assert (document["status"], document["validationFailed"], document["eventType"]["classifierVersion"]) == (
        "REVIEW_REQUIRED",
        False,
        None,
    )
    wrong: list[dict[str, Any]] = [
        document | {"unexpected": 1},
        document | {"fileId": "not-a-uuid"},
        document | {"textExcerpt": "x" * 2001},
        document | {"confidence": document["confidence"] | {"overall": 1.2}},
    ]
    for bad in wrong:
        with pytest.raises(ValueError, match="validation error"):
            ExtractionResultV1.model_validate(bad)
    half = {"text": "Acme", "label": "ORG", "start": 0, "end": 4, "entityId": ENTITY}
    with pytest.raises(ValueError, match="come together"):
        EntityV1.model_validate(half)


# --- the Registry client ---------------------------------------------------------------------------------------------
async def test_fr_doc_03_the_registry_client_sends_one_request_and_reads_the_matches() -> None:
    seen: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append({"path": request.url.path, "body": json.loads(request.content)})
        matches = [
            {"mention": "Acme Corp", "entityId": ENTITY, "matchType": "ALIAS_EXACT", "similarity": 1},
            {"mention": "USD", "entityId": None, "matchType": None, "similarity": None},
            {"mention": "odd", "entityId": None, "matchType": "TRIGRAM", "similarity": True},
            {"no": "mention"},
        ]
        return httpx.Response(200, json={"data": {"matches": matches}, "meta": {}})

    http = InternalServiceClient(
        "registry", "http://registry:8084", timeout_s=1, transport=httpx.MockTransport(handler)
    )
    got = await RegistryClient(http).resolve(TENANT, ["Acme Corp"], ["USD"])
    assert seen == [
        {
            "path": "/internal/v1/resolveEntities",
            "body": {"tenantId": TENANT, "mentions": ["Acme Corp"], "tickers": ["USD"]},
        }
    ]
    assert got == [
        Resolution("Acme Corp", ENTITY, "ALIAS_EXACT", 1.0),
        Resolution("USD", None, None, None),
        Resolution("odd", None, None, None),  # a match type without an entity is no match
    ]
    empty = InternalServiceClient(
        "registry",
        "http://registry:8084",
        timeout_s=1,
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"data": {}, "meta": {}})),
    )
    client = RegistryClient(empty)
    with pytest.raises(TransientError):
        await client.resolve(TENANT, ["Acme Corp"], [])
    await http.close()
    await empty.close()


# --- spaCy -----------------------------------------------------------------------------------------------------------
def test_fr_doc_03_text_is_cut_into_pieces_at_line_ends_without_losing_a_character() -> None:
    text = ("A paragraph of words that goes on.\n\n" * 50) + ("word " * 300) + "x" * 500
    cut = list(pieces(text, 200))
    assert "".join(piece for _, piece in cut) == text
    assert all(text[offset : offset + len(piece)] == piece and len(piece) <= 200 for offset, piece in cut)
    assert cut[0][1].endswith("\n\n")
    assert list(pieces("")) == []


@pytest.fixture(scope="module")
def ner() -> SpacyNer:
    return SpacyNer()


async def test_fr_doc_03_spacy_finds_entities_with_offsets_into_the_whole_text(ner: SpacyNer) -> None:
    sentence = (
        "The Securities and Exchange Commission said Aegis Holdings Inc. agreed to acquire Borealis Analytics Ltd. "
        "of London. Maria Lopez will lead the group.\n\n"
    )
    text = sentence * 200  # 30,000 characters: more than one piece
    found = await ner.mentions(text)
    assert all(text[m.start : m.end] == m.text for m in found)
    labelled = {(m.text, m.label) for m in found}
    assert {("Aegis Holdings Inc.", "ORG"), ("London", "GPE"), ("Maria Lopez", "PERSON")} <= labelled
    assert max(m.start for m in found) > 25_000  # entities of the later pieces carry whole-text offsets
    assert ner.model_version.startswith("en_core_web_sm-3.")


async def test_fr_doc_03_golden_extraction_precision(ner: SpacyNer) -> None:
    """Entity precision of at least 0.85 on the golden extraction set (FR-EVAL-03's bar), with the real model.

    The set is synthetic (eval/runner/synth_filings.py): this proves the pipeline as built, not accuracy on real
    filings."""
    documents = [json.loads(line) for line in GOLDEN.read_text().splitlines()]
    assert len(documents) == 120
    model = models.load_event_type_model()
    group = {"ORG": "organisation", "AGENCY": "organisation", "PERSON": "person", "GPE": "place"}
    hit = false_positive = missed = right_type = 0
    for document in documents:
        found = [
            Mention(m.text, label, m.start, m.end)
            for m in await ner.mentions(document["text"])
            if (label := entities.label_for(m.text, m.label)) is not None
        ]
        kept, _ = entities.distinct_mentions(found)
        got = {(group[m.label], entities.normalize_name(m.text)) for m in kept}
        expected = {
            (kind, entities.normalize_name(name))
            for kind, field in (("organisation", "organisations"), ("person", "people"), ("place", "places"))
            for name in document[field]
        }
        hit += len(got & expected)
        false_positive += len(got - expected)
        missed += len(expected - got)
        right_type += event_type.guess(document["text"], model).event_type.value == document["eventType"]
    precision, recall = hit / (hit + false_positive), hit / (hit + missed)
    accuracy = right_type / len(documents)
    print(f"golden extraction: precision {precision:.4f} recall {recall:.4f} event-type accuracy {accuracy:.4f}")
    assert precision >= 0.85
    assert recall >= 0.85
    assert accuracy >= 0.85


async def test_fr_doc_05_the_rule_scans_of_a_large_text_never_block_the_event_loop() -> None:
    # Pipeline 212 (dev): 8 MiB of text scanned on the event loop kept /livez from answering for 30 s, and the kubelet
    # killed the pod mid-extraction. A thread was not enough (pipeline 213, CI: 7.8 s, a regex call holds the GIL); the
    # scans run in the CPU worker process, and the loop keeps turning while they work.
    import asyncio

    words = ["market", "filing", "acquisition", "the", "company", "shall", "report", "revenue", "notice", "regulator"]
    big = " ".join(words[(i * 7) % len(words)] for i in range(1_500_000))[: 8 * 1024 * 1024]
    cpu = ProcessCpu()
    service = ExtractionService(Ner([]), Registry({}), None, cpu)
    loop = asyncio.get_running_loop()
    worst = 0.0
    done = False

    async def heartbeat() -> None:
        nonlocal worst
        while not done:
            before = loop.time()
            await asyncio.sleep(0.01)
            worst = max(worst, loop.time() - before - 0.01)

    beat = asyncio.create_task(heartbeat())
    await asyncio.sleep(0)  # the heartbeat is waiting on the loop before the extraction starts
    try:
        extracted = await service.extract("t1", big)
    finally:
        done = True
        await beat
        await cpu.close()
    assert extracted.event is not None
    assert worst < 1.0, f"the event loop stalled for {worst:.2f} s"
