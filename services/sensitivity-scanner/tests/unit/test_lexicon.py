"""``sensitivity-stub-v0`` (FR-CLS-04): deterministic, elevated by the strongest term, with spans."""

from aegis_scanner.domain.lexicon import (
    CLASSIFIER_VERSION,
    LEXICON,
    MAX_SPANS,
    NOTHING_FOUND,
    Category,
    Sensitivity,
    Severity,
    confidence,
    scan,
)


def test_fr_cls_04_text_without_a_term_stays_below_the_confidence_that_counts() -> None:
    result = scan({"title": "Quarterly newsletter", "body": "The office is closed on Friday."})
    assert result == NOTHING_FOUND
    assert result.confidence < 0.60  # §1.4.3: a Stage 2 result counts from 0.60
    assert CLASSIFIER_VERSION == "sensitivity-stub-v0"


def test_fr_cls_04_the_strongest_term_sets_severity_and_sensitivity_and_every_category_is_reported() -> None:
    result = scan(
        {
            "title": "Regulator issues Cease and Desist order",
            "body": "The firm disclosed a material weakness. This memo is STRICTLY CONFIDENTIAL.",
        }
    )
    assert result.severity is Severity.CRITICAL
    assert result.sensitivity is Sensitivity.RESTRICTED
    assert result.categories == (Category.FINANCIAL, Category.MNPI, Category.REGULATORY)
    assert result.confidence == 0.85  # three distinct terms


def test_fr_cls_04_spans_point_at_the_matched_text_in_the_field_as_sent() -> None:
    body = "İstanbul desk: the filing is Embargoed  Until Monday; a consent-order followed."
    result = scan({"body": body})
    found = [(s.category, body[s.start : s.end]) for s in result.spans]
    assert found == [(Category.MNPI, "Embargoed  Until"), (Category.REGULATORY, "consent-order")]


def test_fr_cls_04_whole_words_only() -> None:
    assert scan({"body": "The team discussed sanctionsX and unbankruptcy plans."}) == NOTHING_FOUND
    assert scan({"body": "New sanctions were announced."}).severity is Severity.HIGH


def test_fr_cls_04_the_result_does_not_depend_on_field_order_or_on_repetition() -> None:
    a = scan({"title": "Wells notice received", "summary": "going concern doubt", "body": "going concern"})
    b = scan({"body": "going concern", "summary": "going concern doubt", "title": "Wells notice received"})
    assert a == b
    assert a.confidence == confidence(2) == 0.75  # a repeated term is one term
    assert len(a.spans) == 3


def test_fr_cls_04_confidence_and_spans_are_bounded() -> None:
    assert [confidence(n) for n in (0, 1, 2, 3, 4, 5, 50)] == [0.3, 0.65, 0.75, 0.85, 0.95, 0.95, 0.95]
    many = scan({"body": "subpoena " * (MAX_SPANS + 20)})
    assert len(many.spans) == MAX_SPANS


def test_fr_cls_04_the_lexicon_never_produces_a_value_outside_the_scales() -> None:
    assert len({t.phrase for t in LEXICON}) == len(LEXICON)  # no phrase twice
    assert all(t.phrase == t.phrase.lower().strip() for t in LEXICON)
    # A term that marks restricted handling is at least HIGH: sensitivity is never raised by a weak signal.
    assert all(t.severity >= Severity.HIGH for t in LEXICON if t.sensitivity is Sensitivity.RESTRICTED)
