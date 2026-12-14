"""The evaluation gate (FR-EVAL-03). Pure: a component's metrics against the absolute bars and the committed baseline.

- Absolute bars: entity precision ≥ 0.85 (EXTRACTION), sensitivity macro-F1 ≥ 0.80 (SCANNER), schema compliance
  = 100 % (EXTRACTION); every adversarial delivery refused as documented and at least 30 of them
  (WEBHOOK_ADVERSARIAL); every idempotency check passed (IDEMPOTENCY).
- Regression: no metric of the baseline falls by more than 3 points (0.03 on a 0 to 1 scale). For a metric where lower
  is better (a false-alarm rate) a rise of more than 3 points fails. Latencies and counts are reported, never gated:
  they depend on the machine.
- A metric of the baseline that the run did not produce fails: a gate cannot pass by dropping a number.
"""

from collections.abc import Mapping

REGRESSION_POINTS = 0.03
#: (component, metric) → (comparison, bar).
ABSOLUTE: dict[tuple[str, str], tuple[str, float]] = {
    ("EXTRACTION", "entity_precision"): (">=", 0.85),
    ("EXTRACTION", "schema_compliance"): ("==", 1.0),
    ("SCANNER", "sensitivity_macro_f1"): (">=", 0.80),
    ("WEBHOOK_ADVERSARIAL", "rejection_rate"): ("==", 1.0),
    ("WEBHOOK_ADVERSARIAL", "cases"): (">=", 30.0),
    ("IDEMPOTENCY", "pass_rate"): ("==", 1.0),
    ("IDEMPOTENCY", "checks"): (">=", 1.0),
}
LOWER_IS_BETTER = frozenset({"false_open_rate_combined", "false_open_rate_heuristic"})
NOT_GATED_PREFIXES = ("latency_", "items", "cases", "checks")

Metrics = Mapping[str, float]


def _gated(metric: str) -> bool:
    return not metric.startswith(NOT_GATED_PREFIXES)


def check(component: str, metrics: Metrics, baseline: Metrics | None) -> list[str]:
    """The reasons this component fails the gate; empty when it passes."""
    failures: list[str] = []
    for (name, metric), (op, bar) in ABSOLUTE.items():
        if name != component:
            continue
        value = metrics.get(metric)
        ok = value is not None and (value >= bar if op == ">=" else abs(value - bar) < 1e-9)
        if not ok:
            failures.append(f"{metric} {value} is not {op} {bar}")
    for metric, base in (baseline or {}).items():
        if not _gated(metric):
            continue
        value = metrics.get(metric)
        if value is None:
            failures.append(f"{metric} missing (baseline {base})")
        elif metric in LOWER_IS_BETTER and value > base + REGRESSION_POINTS + 1e-9:
            failures.append(f"{metric} {value} rose more than 3 points above the baseline {base}")
        elif metric not in LOWER_IS_BETTER and value < base - REGRESSION_POINTS - 1e-9:
            failures.append(f"{metric} {value} fell more than 3 points below the baseline {base}")
    return failures
