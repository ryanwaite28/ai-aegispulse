"""Golden-dataset evaluation (FR-EVAL-02) and its gate (FR-EVAL-03).

Runs the shipped extraction, scanner and scoring code over the golden set and writes
``eval/reports/{timestamp}.json``. Each component's metrics are checked against the absolute bars and
``eval/baseline.json`` (``eval/runner/gate.py``); the exit code is 1 when any component fails.

- EXTRACTION: the 120 text documents, and the 20 ad-hoc filings read through doc-extraction's PDF, HTML and CSV
  parsers first. Entity precision and recall (organisations, people, places, by normalized name), event-type accuracy,
  schema compliance (the share of results that build and validate as ``ExtractionResultV1``), latency. The Registry
  is not consulted: entity matching is not what is measured here.
- SCANNER: the 350 events. Sensitivity macro-F1 and severity accuracy of the scanner as shipped (classifier and
  lexicon), and the publisher-vs-algorithm comparison: the accuracy of the publisher's stated severity, of the
  algorithm's, and of the final severity under elevate-only (the higher of the two, §1.4.3), their agreement and how
  often the algorithm raised the publisher's level.
- SCORING: the 600 transactions. AUC of the heuristic (the shipped ``RISK_MODEL``) and of the heuristic combined with
  the anomaly model, the share of anomalous rows reaching the case threshold (70) and of ordinary rows wrongly
  reaching it.
- WEBHOOK_ADVERSARIAL and IDEMPOTENCY: read from a vitest JSON report of the system tests (``--suite-report``), the
  tests named ``FR-EVAL-04 adversarial`` and ``FR-EVAL-04 idempotency``. They run against a stack, so they are only
  in a report made where one runs.

The figures come from synthetic, template-built data: they show that the code works as built, not how it does on real
text or transactions.

    uv run python -m eval.runner.evaluate [--components EXTRACTION,SCANNER,SCORING] [--suite-report FILE]
        [--git-sha SHA] [--out DIR] [--baseline FILE] [--write-baseline] [--degrade COMPONENT]
        [--post-url GATEWAY --token-file FILE]

With ``--post-url`` the report is also posted to data-intel ``recordEvalRun`` through the gateway
(``eval/runner/post.py``; a PLATFORM_ADMIN token from ``--token-file``).
"""

import argparse
import asyncio
import dataclasses
import json
import os
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from eval.runner import build_labels, gate, metrics, post

EVAL = Path(__file__).resolve().parents[1]
BASELINE = EVAL / "baseline.json"
REPORTS = EVAL / "reports"
MODEL_COMPONENTS = ("EXTRACTION", "SCANNER", "SCORING")
SUITE_COMPONENTS = {"WEBHOOK_ADVERSARIAL": "FR-EVAL-04 adversarial", "IDEMPOTENCY": "FR-EVAL-04 idempotency"}
CASE_THRESHOLD = 70
NO_SHA = "0000000"


@dataclass(frozen=True, slots=True)
class ComponentResult:
    component: str
    component_version: str
    metrics: dict[str, float]
    failures: list[str] = field(default_factory=list)

    @property
    def passed(self) -> bool:
        return not self.failures

    def to_json(self) -> dict[str, Any]:
        return {
            "component": self.component,
            "componentVersion": self.component_version,
            "metrics": self.metrics,
            "passed": self.passed,
            "failures": self.failures,
        }


def _items(set_name: str) -> list[dict[str, Any]]:
    return [i for i in build_labels.labels() if i["set"] == set_name]


def _timed[A, T](work: Callable[[A], T], argument: A, spent: list[float]) -> T:
    """``work(argument)``, adding the milliseconds it took to ``spent``."""
    start = time.perf_counter()
    value = work(argument)
    spent.append((time.perf_counter() - start) * 1000)
    return value


# ── EXTRACTION ───────────────────────────────────────────────────────────────────────────────────────────────────────

GROUPS = {"ORG": "organisation", "AGENCY": "organisation", "PERSON": "person", "GPE": "place"}
FIELDS = (("organisation", "organisations"), ("person", "people"), ("place", "places"))


class _NoRegistry:
    """The Registry port answering nothing: entity resolution is not part of what the golden set measures."""

    async def resolve(self, tenant_id: str, mentions: Sequence[str], tickers: Sequence[str]) -> list[Any]:
        return []


def _read_filing(path: Path, kind: str) -> Any:
    from aegis_extract.domain import text
    from aegis_extract.domain.parsing import ParsedDocument, Parser
    from aegis_extract.parsing.html import html_text
    from aegis_extract.parsing.pdf import parse_pdf

    if kind == "pdf":
        return parse_pdf(path, None)  # a text layer: no OCR needed (and none is installed outside the image)
    if kind == "html":
        return ParsedDocument(Parser.HTML, html_text(path.read_bytes()))
    return ParsedDocument(Parser.TEXT, text.decode(path.read_bytes()))


async def evaluate_extraction(ner: Any, model: Any) -> ComponentResult:
    from aegis_extract.domain import artifacts, entities, result, text
    from aegis_extract.domain.extraction_result import ExtractionResultV1
    from aegis_extract.domain.parsing import ParsedDocument, Parser
    from aegis_extract.service.extract import ExtractionService

    service = ExtractionService(ner, _NoRegistry(), model)
    documents = {
        d["id"]: d for d in (json.loads(x) for x in build_labels.EXTRACTION.read_text().splitlines())
    }  # fmt: skip
    hits = false_positives = misses = right_type = compliant = 0
    spent: list[float] = []
    items = _items("extraction") + _items("filings")
    for item in items:
        start = time.perf_counter()
        if item["set"] == "filings":
            parsed = _read_filing(build_labels.GOLDEN / item["input"], item["format"])
            content_type = item["format"]
        else:
            parsed = ParsedDocument(Parser.TEXT, documents[item["id"]]["text"])
            content_type = "txt"
        body = text.normalize(parsed.text)
        extracted = await service.extract("golden", body)
        spent.append((time.perf_counter() - start) * 1000)
        facts = result.FileFacts("00000000-0000-4000-8000-000000000000", artifacts.EXTRACTOR_VERSION,
                                 content_type, "FILING", len(body), False, 1)  # fmt: skip
        try:
            built = result.build(facts, parsed, body, extracted)
            ExtractionResultV1.model_validate(built.to_json())
            compliant += 1
        except ValueError:  # pydantic.ValidationError is a ValueError
            pass
        got = {
            (GROUPS[m.mention.label], entities.normalize_name(m.mention.text))
            for m in extracted.mentions
            if m.mention.label in GROUPS
        }
        labels = item["labels"]
        expected = {(kind, entities.normalize_name(name)) for kind, key in FIELDS for name in labels[key]}
        hits += len(got & expected)
        false_positives += len(got - expected)
        misses += len(expected - got)
        right_type += extracted.event.event_type.value == labels["eventType"]
    precision, recall = metrics.precision_recall(hits, false_positives, misses)
    figures = {
        "entity_precision": round(precision, 4),
        "entity_recall": round(recall, 4),
        "event_type_accuracy": round(right_type / len(items), 4),
        "schema_compliance": round(compliant / len(items), 4),
        "items": float(len(items)),
        **metrics.latency(spent),
    }
    version = f"{artifacts.EXTRACTOR_VERSION}/{ner.model_version}/{getattr(model, 'version', 'rules-only')}"
    return ComponentResult("EXTRACTION", version, figures)


# ── SCANNER ──────────────────────────────────────────────────────────────────────────────────────────────────────────

ScanFn = Callable[[Mapping[str, str], Any], Any]


def evaluate_scanner(scan: ScanFn, model: Any) -> ComponentResult:
    from aegis_scanner.domain.lexicon import Sensitivity, Severity

    events = {e["id"]: e for e in (json.loads(x) for x in build_labels.SCANNER.read_text().splitlines())}
    items = _items("scanner")
    spent: list[float] = []
    fields = [{"title": events[i["id"]]["title"], "body": events[i["id"]]["body"]} for i in items]
    results = [_timed(lambda f: scan(f, model), f, spent) for f in fields]
    expected_sensitivity = [i["labels"]["sensitivity"] for i in items]
    expected_severity = [i["labels"]["severity"] for i in items]
    publisher = [i["publisherStatedSeverity"] for i in items]
    algorithm = [r.severity.name for r in results]
    final = [max(Severity[p], Severity[a]).name for p, a in zip(publisher, algorithm, strict=True)]
    classes = [s.name for s in Sensitivity]
    got_sensitivity = [r.sensitivity.name for r in results]
    figures = {
        "sensitivity_macro_f1": round(metrics.macro_f1(expected_sensitivity, got_sensitivity, classes), 4),
        "severity_accuracy": round(metrics.accuracy(expected_severity, algorithm), 4),
        "publisher_severity_accuracy": round(metrics.accuracy(expected_severity, publisher), 4),
        "final_severity_accuracy": round(metrics.accuracy(expected_severity, final), 4),
        "publisher_algorithm_agreement": round(metrics.accuracy(publisher, algorithm), 4),
        "algorithm_elevated_share": round(
            sum(Severity[a] > Severity[p] for p, a in zip(publisher, algorithm, strict=True)) / len(items), 4
        ),
        "items": float(len(items)),
        **metrics.latency(spent),
    }  # fmt: skip
    return ComponentResult("SCANNER", str(model.version), figures)


# ── SCORING ──────────────────────────────────────────────────────────────────────────────────────────────────────────


def evaluate_scoring(score: Callable[[Any], int], combined: Callable[[Any], int], version: str) -> ComponentResult:
    from eval.runner import synth_transactions, train_risk

    rows = {r.id: r for r in synth_transactions.read(build_labels.TRANSACTIONS)}
    items = _items("transactions")
    cases = [train_risk.inputs(rows[i["id"]]) for i in items]
    anomalous = [i["labels"]["label"] == "ANOMALOUS" for i in items]
    spent: list[float] = []
    heuristic = [_timed(score, c, spent) for c in cases]
    both = [combined(c) for c in cases]
    positives, negatives = sum(anomalous), len(anomalous) - sum(anomalous)

    def reached(scores: list[int], wanted: bool) -> int:
        return sum(s >= CASE_THRESHOLD and a == wanted for s, a in zip(scores, anomalous, strict=True))

    figures = {
        "auc_heuristic": round(metrics.auc([float(s) for s in heuristic], anomalous), 4),
        "auc_combined": round(metrics.auc([float(s) for s in both], anomalous), 4),
        "recall_at_70_heuristic": round(reached(heuristic, True) / positives, 4),
        "recall_at_70_combined": round(reached(both, True) / positives, 4),
        "false_open_rate_heuristic": round(reached(heuristic, False) / negatives, 4),
        "false_open_rate_combined": round(reached(both, False) / negatives, 4),
        "items": float(len(items)),
        **metrics.latency(spent),
    }
    return ComponentResult("SCORING", version, figures)


# ── system-test suites ───────────────────────────────────────────────────────────────────────────────────────────────


def suite_results(report: Mapping[str, Any]) -> list[ComponentResult]:
    """WEBHOOK_ADVERSARIAL and IDEMPOTENCY from a vitest JSON report: the share of their tagged tests that passed."""
    tests = [a for f in report.get("testResults", []) for a in f.get("assertionResults", [])]
    out = []
    for component, tag in SUITE_COMPONENTS.items():
        tagged = [t for t in tests if tag in str(t.get("fullName", t.get("title", "")))]
        passed = sum(t.get("status") == "passed" for t in tagged)
        count_name = "cases" if component == "WEBHOOK_ADVERSARIAL" else "checks"
        rate_name = "rejection_rate" if component == "WEBHOOK_ADVERSARIAL" else "pass_rate"
        figures = {rate_name: round(passed / len(tagged), 4) if tagged else 0.0, count_name: float(len(tagged))}
        out.append(ComponentResult(component, "system-tests", figures))
    return out


# ── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────────


def gated(results: list[ComponentResult], baseline: Mapping[str, Mapping[str, float]]) -> list[ComponentResult]:
    return [
        dataclasses.replace(r, failures=gate.check(r.component, r.metrics, baseline.get(r.component))) for r in results
    ]


def degraded_scanner_model(model: Any) -> Any:
    """FR-EVAL-03 self-test: every sensitivity head answers 'no' whatever the text, and the lexicon is off."""
    from aegis_scanner.domain.classifier import Head

    never = {level: Head([0.0] * len(head.coefficients), -10.0) for level, head in model.sensitivity.items()}
    return dataclasses.replace(model, sensitivity=never)


async def run_models(components: Sequence[str], degrade: str | None) -> list[ComponentResult]:
    out: list[ComponentResult] = []
    if "EXTRACTION" in components:
        from aegis_extract import models as extraction_models
        from aegis_extract.nlp.spacy_ner import SpacyNer

        ner: Any = SpacyNer()
        if degrade == "EXTRACTION":
            ner = _SwappedLabels(ner)
        out.append(await evaluate_extraction(ner, extraction_models.load_event_type_model()))
    if "SCANNER" in components:
        from aegis_scanner import models as scanner_models
        from aegis_scanner.domain import classifier

        model = scanner_models.load_sensitivity_model()
        if degrade == "SCANNER":
            out.append(evaluate_scanner(classifier.classify, degraded_scanner_model(model)))
        else:
            out.append(evaluate_scanner(classifier.scan, model))
    if "SCORING" in components:
        from aegis_risk.domain import iforest_v1
        from aegis_risk.domain.heuristic_v1 import MODEL_VERSION, score
        from aegis_risk.models import load_anomaly_model

        anomaly = load_anomaly_model()
        if degrade == "SCORING":
            out.append(evaluate_scoring(lambda _i: 50, lambda _i: 50, f"degraded+{anomaly.version}"))
        else:
            out.append(
                evaluate_scoring(
                    lambda i: score(i).score,
                    lambda i: iforest_v1.combine(score(i), i, anomaly).score,
                    f"{MODEL_VERSION}+{anomaly.version}",
                )
            )
    return out


class _SwappedLabels:
    """FR-EVAL-03 self-test: a NER that calls every organisation a person and every person an organisation."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.model_version = f"degraded-{inner.model_version}"

    async def mentions(self, text: str) -> list[Any]:
        swap = {"ORG": "PERSON", "PERSON": "ORG"}
        found = await self._inner.mentions(text)
        return [dataclasses.replace(m, label=swap.get(m.label, m.label)) for m in found]


def report(results: list[ComponentResult], git_sha: str, degrade: str | None, now: datetime) -> dict[str, Any]:
    dataset = build_labels.dataset_version()
    return {
        "generatedAt": now.isoformat().replace("+00:00", "Z"),
        "gitSha": git_sha,
        "datasetVersion": dataset,
        "runKey": f"{git_sha}:{dataset}",
        "degraded": degrade,
        "passed": all(r.passed for r in results),
        "components": [r.to_json() for r in results],
    }


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(prog="eval.runner.evaluate", description=__doc__.splitlines()[0])
    parser.add_argument("--components", default=",".join(MODEL_COMPONENTS))
    parser.add_argument("--suite-report", type=Path, help="vitest JSON report with the FR-EVAL-04 suites")
    parser.add_argument("--git-sha", default=os.environ.get("CI_COMMIT_SHA", NO_SHA))
    parser.add_argument("--out", type=Path, default=REPORTS)
    parser.add_argument("--baseline", type=Path, default=BASELINE)
    parser.add_argument("--write-baseline", action="store_true", help="record this run's metrics as the baseline")
    parser.add_argument("--degrade", choices=MODEL_COMPONENTS, help="self-test: evaluate a deliberately broken model")
    parser.add_argument("--post-url", help="gateway base URL: post the report to recordEvalRun (FR-EVAL-02)")
    parser.add_argument("--token-file", type=Path, help="file holding a PLATFORM_ADMIN access token (with --post-url)")
    args = parser.parse_args(argv[1:])
    components = [c.strip() for c in args.components.split(",") if c.strip()]
    unknown = set(components) - set(MODEL_COMPONENTS)
    if unknown:
        parser.error(f"unknown components: {sorted(unknown)}")
    if args.write_baseline and args.degrade:
        parser.error("a degraded run is never a baseline")
    if (args.post_url is None) != (args.token_file is None):
        parser.error("--post-url and --token-file go together")

    results = asyncio.run(run_models(components, args.degrade))
    if args.suite_report is not None:
        results += suite_results(json.loads(args.suite_report.read_text()))
    baseline: dict[str, dict[str, float]] = json.loads(args.baseline.read_text()) if args.baseline.is_file() else {}
    if args.write_baseline:
        baseline = {
            **baseline,
            **{r.component: {k: v for k, v in r.metrics.items() if gate._gated(k)} for r in results},
        }
        args.baseline.write_text(json.dumps(baseline, indent=2, sort_keys=True) + "\n")
    results = gated(results, baseline)
    now = datetime.now(UTC)
    body = report(results, args.git_sha, args.degrade, now)
    args.out.mkdir(parents=True, exist_ok=True)
    path = args.out / f"{now.strftime('%Y%m%dT%H%M%SZ')}.json"
    path.write_text(json.dumps(body, indent=2, sort_keys=True) + "\n")
    for r in results:
        shown = ", ".join(f"{k} {v}" for k, v in r.metrics.items() if not k.startswith("latency_"))
        print(f"eval [{r.component} {r.component_version}]: {'PASS' if r.passed else 'FAIL'}: {shown}")
        for failure in r.failures:
            print(f"  - {failure}")
    print(f"eval: dataset {body['datasetVersion']}, report {path}, gate {'passed' if body['passed'] else 'FAILED'}")
    if args.post_url is not None:
        try:
            for component, status in post.post_report(body, args.post_url, post.read_token(args.token_file)):
                print(f"eval post [{component}]: {'recorded' if status == 201 else 'already recorded'}")
        except post.PostError as e:
            print(f"eval post: {e}", file=sys.stderr)
            return 1
    return 0 if body["passed"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
