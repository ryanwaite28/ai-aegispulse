"""``sensitivity-clf-v1`` (FR-CLS-04, FR-EVAL-03): the artifact and its manifest, the arithmetic against scikit-learn,
the combination with the lexicon, and the golden set."""

import json
from pathlib import Path

import numpy as np
import pytest
from sklearn.feature_extraction.text import TfidfVectorizer

from aegis_scanner import models
from aegis_scanner.domain import classifier, lexicon
from aegis_scanner.domain.classifier import Head, SensitivityModel
from aegis_scanner.domain.lexicon import NOTHING_FOUND, Category, Sensitivity, Severity

REPO = Path(__file__).resolve().parents[4]
GOLDEN = REPO / "eval" / "golden" / "scanner" / "v1" / "events.jsonl"
MODEL = models.load_sensitivity_model()
SENSITIVITIES = ("INTERNAL", "CONFIDENTIAL", "RESTRICTED")


def macro_f1(expected: list[str], got: list[str], classes: tuple[str, ...]) -> float:
    scores = []
    for c in classes:
        tp = sum(e == c and g == c for e, g in zip(expected, got, strict=True))
        fp = sum(e != c and g == c for e, g in zip(expected, got, strict=True))
        fn = sum(e == c and g != c for e, g in zip(expected, got, strict=True))
        scores.append(2 * tp / (2 * tp + fp + fn) if tp else 0.0)
    return sum(scores) / len(scores)


def test_fr_cls_04_the_model_loads_only_when_it_matches_its_manifest(monkeypatch: pytest.MonkeyPatch) -> None:
    assert MODEL.version == "sensitivity-clf-v1.0.0"
    assert set(MODEL.sensitivity) == {Sensitivity.CONFIDENTIAL, Sensitivity.RESTRICTED}
    assert set(MODEL.severity) == {Severity.MEDIUM, Severity.HIGH, Severity.CRITICAL}
    assert set(MODEL.categories) == set(Category)

    original = models._read

    def tampered(name: str) -> bytes:
        raw = original(name)
        return raw if name == models.MANIFEST else raw.replace(b'"idf":[', b'"idf":[9.0,', 1)

    monkeypatch.setattr(models, "_read", tampered)
    with pytest.raises(models.ModelIntegrityError, match="does not match its manifest"):
        models.load_sensitivity_model()


def test_fr_cls_04_an_inconsistent_artifact_is_refused() -> None:
    head = Head((0.0,), 0.0)
    sensitivity = dict.fromkeys(MODEL.sensitivity, head)
    severity = dict.fromkeys(MODEL.severity, head)
    categories = dict.fromkeys(MODEL.categories, head)
    # A scale without one of its thresholds, and no category head.
    with pytest.raises(ValueError, match="inconsistent"):
        SensitivityModel("v", {"a": 0}, (1.0,), {Sensitivity.CONFIDENTIAL: head}, severity, {})
    # A vocabulary index outside the idf.
    with pytest.raises(ValueError, match="inconsistent"):
        SensitivityModel("v", {"a": 3}, (1.0,), sensitivity, severity, categories)
    assert SensitivityModel("v", {"a": 0}, (1.0,), sensitivity, severity, categories).version == "v"


def test_fr_cls_04_the_features_are_scikit_learns() -> None:
    text = "The regulator issued a Cease and Desist order.\nA cease and desist order was issued on 3 March."
    ordered = sorted(MODEL.vocabulary, key=MODEL.vocabulary.__getitem__)
    reference = TfidfVectorizer(lowercase=True, ngram_range=(1, 2), binary=True, norm=None, vocabulary=ordered)
    reference.fit([" ".join(ordered)])  # one text that holds every term, so the transform below is defined
    reference.idf_ = np.array(MODEL.idf)
    row = reference.transform([text])
    expected = {int(i): float(v) for i, v in zip(row.indices, row.data, strict=True)}
    got = classifier.features(text, MODEL)
    assert got.keys() == expected.keys()
    assert len(got) > 5
    assert all(abs(got[i] - expected[i]) < 1e-9 for i in got)


def test_fr_cls_04_text_without_a_signal_is_nothing_found_and_does_not_count() -> None:
    quiet = [
        {},
        {"title": "zzqx vvkp"},
        {"title": "E2E: unusual volume in ACMH"},
        {"title": "Quarterly newsletter", "body": "The office is closed on Friday and the canteen menu has changed."},
        {"body": "The company employs staff in several cities and will give an update in due course."},
        # Short texts and single common words: an earlier training answered these MEDIUM to HIGH.
        *({"title": word} for word in ("in", "of", "and", "to", "its", "on", "the")),
        {"title": "company statement"},
        {"title": "update of 3 March"},
        # Texts unlike the corpus, and the ones the E2E journeys send that must stay with the rule result.
        {"title": "Demo: unusual trading volume in ACMH"},
        {"title": "E2E: unusual volume in ACMH", "summary": "Client paid with card ************1111 yesterday"},
        {"title": "Meeting notes", "body": "We discussed the roadmap for next year, hiring plans and the budget."},
        {"body": "Please find attached the invoice for last month. Payment is due within thirty days of receipt."},
    ]
    for fields in quiet:
        assert classifier.scan(fields, MODEL) is NOTHING_FOUND, fields
    assert NOTHING_FOUND.confidence < 0.60


def test_fr_cls_04_the_answer_is_the_stronger_of_classifier_and_lexicon_with_the_lexicons_spans() -> None:
    # A phrase the lexicon knows, in a sentence unlike the training texts: never weaker than the lexicon alone.
    fields = {"summary": "zzqx vvkp cease and desist zzqx"}
    by_lexicon = lexicon.scan(fields)
    result = classifier.scan(fields, MODEL)
    assert result.severity >= by_lexicon.severity == Severity.CRITICAL
    assert result.confidence >= by_lexicon.confidence
    assert result.spans == by_lexicon.spans
    # A rewording no lexicon phrase covers ("license revoked" is one, "license was revoked" is not): the classifier
    # finds it, and the scanner answers with the classifier's confidence.
    beyond = {"body": "Its license was revoked by the agency."}
    assert lexicon.scan(beyond) == NOTHING_FOUND
    assert classifier.classify(beyond, MODEL).severity is Severity.CRITICAL
    assert classifier.scan(beyond, MODEL).confidence >= 0.60
    # A weaker rewording: a level is named, with a confidence below the 0.60 from which events applies a result.
    unsure = classifier.scan({"body": "Prosecutors filed charges against two former executives."}, MODEL)
    assert unsure.severity >= Severity.HIGH
    assert unsure.confidence < 0.60
    # The same phrase weighs the same in a short and in a long text (the features are not normalized by length).
    short = {"body": "Lenders declared an event of default."}
    long = {"body": short["body"] + " The office is closed on Friday and the canteen menu has changed." * 20}
    assert classifier.classify(short, MODEL).severity is classifier.classify(long, MODEL).severity is Severity.HIGH
    # The journey of tests/e2e/events.e2e.test.ts: the scanner raises MEDIUM to CRITICAL.
    journey = {
        "title": "E2E: unusual volume in ACMH",
        "summary": "The regulator issued a cease and desist order against the issuer.",
    }
    raised = classifier.scan(journey, MODEL)
    assert (raised.sensitivity, raised.severity, raised.categories) == (
        Sensitivity.CONFIDENTIAL,
        Severity.CRITICAL,
        (Category.REGULATORY,),
    )
    assert raised.confidence >= 0.60
    # Field order does not change the answer.
    a = classifier.scan({"title": "Wells notice received", "body": "Auditors raised going concern doubt."}, MODEL)
    b = classifier.scan({"body": "Auditors raised going concern doubt.", "title": "Wells notice received"}, MODEL)
    assert a == b


def test_fr_cls_04_the_committed_classifier_is_reproduced_by_training() -> None:
    from eval.runner import train_scanner

    # Same vocabulary, numbers within the trainer's tolerance: the optimizer's last digits differ between processors,
    # so the committed bytes are pinned by the manifest hash (above) and the model by this comparison.
    artifact, manifest = train_scanner.train()
    assert train_scanner.same_model(train_scanner.ARTIFACT.read_text(), artifact)
    assert train_scanner.same_manifest(json.loads(train_scanner.MANIFEST.read_text()), manifest)
    drifted = json.loads(artifact)
    drifted["severity"]["HIGH"]["intercept"] += 10 * train_scanner.TOLERANCE
    assert not train_scanner.same_model(artifact, json.dumps(drifted))


def test_fr_cls_04_the_golden_set_is_the_generators() -> None:
    from eval.runner import synth_events

    committed = GOLDEN.read_text().splitlines()
    generated = [json.dumps(e.to_json(), ensure_ascii=False, sort_keys=True) for e in synth_events.golden()]
    assert committed == generated
    assert len(committed) == 350


def test_fr_eval_03_sensitivity_macro_f1_on_the_golden_set_is_at_least_0_80() -> None:
    """The scanner as shipped, and the classifier alone, on the golden set.

    The set is synthetic (eval/runner/synth_events.py) and half of it uses phrasings the training corpus never saw.
    The lexicon's phrases overlap with those texts, so the shipped figure says the pipeline works as built; neither
    figure predicts accuracy on real text."""
    events = [json.loads(line) for line in GOLDEN.read_text().splitlines()]
    expected = [e["labels"] for e in events]
    figures: dict[str, tuple[float, float]] = {}
    for name, run in (("classifier", classifier.classify), ("scanner", classifier.scan)):
        results = [run({"title": e["title"], "body": e["body"]}, MODEL) for e in events]
        f1 = macro_f1([x["sensitivity"] for x in expected], [r.sensitivity.name for r in results], SENSITIVITIES)
        accuracy = sum(r.severity.name == x["severity"] for r, x in zip(results, expected, strict=True)) / len(events)
        figures[name] = (f1, accuracy)
        print(f"golden scanner [{name}]: sensitivity macro-F1 {f1:.4f}, severity accuracy {accuracy:.4f}")
    assert figures["classifier"][0] >= 0.80
    assert figures["scanner"][0] >= 0.80
    assert figures["scanner"][1] >= 0.80
