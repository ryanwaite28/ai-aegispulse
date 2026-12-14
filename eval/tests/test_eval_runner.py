"""FR-EVAL-01..04: the golden set, the metrics, the gate, and the self-test with degraded models."""

import json
from pathlib import Path

import pytest

from eval.runner import build_labels, evaluate, gate, metrics, render_filings, synth_webhooks

# ── FR-EVAL-01: the golden set ───────────────────────────────────────────────────────────────────────────────────────


def test_fr_eval_01_the_golden_files_are_their_generators() -> None:
    assert render_filings.main(["render_filings", "--check"]) == 0
    assert synth_webhooks.main(["synth_webhooks", "--check"]) == 0
    assert build_labels.main(["build_labels", "--check"]) == 0


def test_fr_eval_01_every_kind_meets_its_minimum_and_every_item_has_labels() -> None:
    items = build_labels.labels()
    counts = build_labels.counts(items)
    for kind, minimum in build_labels.MINIMUMS.items():
        assert counts[kind] >= minimum, kind
    assert all(item["labels"] for item in items)
    assert len({item["id"] for item in items}) == len(items)
    assert {f["format"] for f in items if f["set"] == "filings"} == {"pdf", "html", "csv"}
    assert all((build_labels.GOLDEN / item["input"]).is_file() for item in items)


def test_fr_eval_01_the_dataset_version_names_its_content() -> None:
    version = build_labels.dataset_version()
    assert version.startswith(build_labels.VERSION_FILE.read_text().strip() + "+")
    assert len(version.split("+")[1]) == 12


def test_fr_eval_04_adversarial_cases_are_well_formed() -> None:
    cases = synth_webhooks.cases()
    assert len(cases) >= 30
    for case in cases:
        assert case["expect"]["status"] >= 400
        assert case["body"] != "raw" or "raw" in case
        assert case["body"] != "patch" or "patch" in case
    # A payload is judged only after its signature: every 422 case is correctly signed.
    assert all(c["signature"] == "valid" for c in cases if c["expect"]["status"] == 422)


# ── metrics ──────────────────────────────────────────────────────────────────────────────────────────────────────────


def test_fr_eval_02_metrics() -> None:
    assert metrics.precision_recall(8, 2, 0) == (0.8, 1.0)
    assert metrics.precision_recall(0, 0, 0) == (0.0, 0.0)
    assert metrics.macro_f1(["A", "B", "B"], ["A", "B", "A"], ["A", "B"]) == pytest.approx((2 / 3 + 2 / 3) / 2)
    assert metrics.accuracy(["A", "B"], ["A", "C"]) == 0.5
    assert metrics.auc([0.9, 0.8, 0.1, 0.8], [True, True, False, False]) == pytest.approx(0.875)
    assert metrics.percentile([5.0, 1.0, 3.0, 2.0], 0.5) == 2.0
    assert metrics.latency([1.0, 2.0, 3.0]) == {"latency_ms_p50": 2.0, "latency_ms_p95": 3.0}


def test_fr_eval_02_metrics_refuse_mismatched_inputs() -> None:
    expected, got = ["A"], ["A", "B"]
    with pytest.raises(ValueError, match="length"):
        metrics.accuracy(expected, got)
    only_positive = [True]
    with pytest.raises(ValueError, match="positive and negative"):
        metrics.auc([1.0], only_positive)


# ── FR-EVAL-03: the gate ─────────────────────────────────────────────────────────────────────────────────────────────


def test_fr_eval_03_absolute_bars() -> None:
    good = {"entity_precision": 0.9, "schema_compliance": 1.0}
    assert gate.check("EXTRACTION", good, None) == []
    low = gate.check("EXTRACTION", {"entity_precision": 0.84, "schema_compliance": 0.99}, None)
    assert len(low) == 2
    assert gate.check("SCANNER", {"sensitivity_macro_f1": 0.79}, None) == ["sensitivity_macro_f1 0.79 is not >= 0.8"]
    assert gate.check("SCANNER", {}, None) == ["sensitivity_macro_f1 None is not >= 0.8"]
    assert gate.check("WEBHOOK_ADVERSARIAL", {"rejection_rate": 1.0, "cases": 29.0}, None) == [
        "cases 29.0 is not >= 30.0"
    ]


def test_fr_eval_03_regression_of_more_than_three_points_fails() -> None:
    base = {"auc_heuristic": 0.95, "false_open_rate_combined": 0.01, "latency_ms_p95": 1.0, "items": 600.0}
    assert gate.check("SCORING", {"auc_heuristic": 0.92, "false_open_rate_combined": 0.04}, base) == []
    failures = gate.check("SCORING", {"auc_heuristic": 0.9199, "false_open_rate_combined": 0.0401}, base)
    assert [f.split()[0] for f in failures] == ["auc_heuristic", "false_open_rate_combined"]
    # Latencies and counts are reported, never gated; a gated metric the run dropped fails.
    assert gate.check("SCORING", {"false_open_rate_combined": 0.0}, base) == ["auc_heuristic missing (baseline 0.95)"]


def test_fr_eval_03_the_committed_baseline_holds_gated_metrics_only() -> None:
    baseline = json.loads(evaluate.BASELINE.read_text())
    assert set(baseline) == set(evaluate.MODEL_COMPONENTS)
    assert all(gate._gated(metric) for figures in baseline.values() for metric in figures)


# ── FR-EVAL-03: the harness self-test ────────────────────────────────────────────────────────────────────────────────

BASELINE = json.loads(evaluate.BASELINE.read_text())


def test_fr_eval_03_the_shipped_scanner_passes_and_a_degraded_one_fails_the_gate() -> None:
    from aegis_scanner import models
    from aegis_scanner.domain import classifier

    model = models.load_sensitivity_model()
    shipped = evaluate.gated([evaluate.evaluate_scanner(classifier.scan, model)], BASELINE)[0]
    assert shipped.passed, shipped.failures
    broken = evaluate.degraded_scanner_model(model)
    degraded = evaluate.gated([evaluate.evaluate_scanner(classifier.classify, broken)], BASELINE)[0]
    assert not degraded.passed
    assert any(f.startswith("sensitivity_macro_f1") for f in degraded.failures)


async def test_fr_eval_03_the_shipped_models_pass_and_degraded_ones_fail_the_gate() -> None:
    shipped = evaluate.gated(await evaluate.run_models(evaluate.MODEL_COMPONENTS, None), BASELINE)
    assert [(r.component, r.failures) for r in shipped] == [(c, []) for c in evaluate.MODEL_COMPONENTS]
    for component in evaluate.MODEL_COMPONENTS:
        degraded = evaluate.gated(await evaluate.run_models([component], component), BASELINE)[0]
        assert not degraded.passed, component


def test_fr_eval_03_the_cli_exits_1_on_a_degraded_model_and_writes_its_report(tmp_path: Path) -> None:
    argv = [
        "evaluate",
        "--components",
        "SCORING",
        "--degrade",
        "SCORING",
        "--out",
        str(tmp_path),
        "--git-sha",
        "abc1234",
    ]
    assert evaluate.main(argv) == 1
    (written,) = tmp_path.glob("*.json")
    body = json.loads(written.read_text())
    assert (body["passed"], body["degraded"], body["gitSha"]) == (False, "SCORING", "abc1234")
    assert body["runKey"] == f"abc1234:{body['datasetVersion']}"


def test_fr_eval_03_a_degraded_run_is_never_a_baseline(tmp_path: Path) -> None:
    argv = ["evaluate", "--degrade", "SCANNER", "--write-baseline", "--baseline", str(tmp_path / "b.json")]
    with pytest.raises(SystemExit):
        evaluate.main(argv)
    assert not (tmp_path / "b.json").exists()


# ── FR-EVAL-04: suite results ────────────────────────────────────────────────────────────────────────────────────────


def test_fr_eval_04_suite_components_come_from_tagged_tests() -> None:
    report = {
        "testResults": [
            {
                "assertionResults": [
                    *({"fullName": f"x FR-EVAL-04 adversarial adv-{i:03d}", "status": "passed"} for i in range(30)),
                    {"fullName": "x FR-EVAL-04 adversarial adv-031", "status": "failed"},
                    {"fullName": "x FR-EVAL-04 idempotency one archive record", "status": "passed"},
                    {"fullName": "unrelated", "status": "failed"},
                ]
            }
        ]
    }
    adversarial, idempotency = evaluate.gated(evaluate.suite_results(report), {})
    assert adversarial.metrics == {"rejection_rate": round(30 / 31, 4), "cases": 31.0}
    assert adversarial.failures == [f"rejection_rate {round(30 / 31, 4)} is not == 1.0"]
    assert (idempotency.metrics, idempotency.passed) == ({"pass_rate": 1.0, "checks": 1.0}, True)
    nothing_ran = evaluate.gated(evaluate.suite_results({}), {})
    assert not any(r.passed for r in nothing_ran)
