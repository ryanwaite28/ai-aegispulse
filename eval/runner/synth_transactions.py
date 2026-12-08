"""Seeded synthetic transactions for the anomaly model (FR-TXN-04 part 2, FR-EVAL-01).

Each row is a transaction as risk scoring sees it after its features are known: the amount in USD, the tenant's
high-value threshold, the account's count in the last hour, and the three yes/no signals. Ordinary rows follow one
distribution; anomalous rows are five kinds of unusual behaviour. The same seed gives the same rows on every machine
(``random.Random`` only).

Synthetic and built by this file's rules: a model that separates them shows that the model works as built. It says
nothing about real transactions.
"""

import json
import math
import random
from dataclasses import asdict, dataclass
from pathlib import Path

GENERATOR_VERSION = "synth-transactions-v1"
THRESHOLDS = (10_000, 25_000, 50_000, 50_000, 50_000, 100_000, 250_000)
ANOMALY_KINDS = ("large_new_counterparty", "burst", "high_risk_new_counterparty", "watchlist", "structuring")
GOLDEN = Path(__file__).resolve().parents[1] / "golden" / "transactions" / "v1" / "transactions.jsonl"
GOLDEN_SEED = 4203
GOLDEN_NORMAL = 500
GOLDEN_ANOMALOUS = 100


@dataclass(frozen=True, slots=True)
class Row:
    id: str
    amount_usd: float
    high_value_threshold_usd: int
    txn_count_1h: int
    high_risk_country: bool
    watchlist_hit: bool
    new_counterparty: bool
    label: str
    kind: str


def _amount(rng: random.Random, threshold: int, low: float, high: float) -> float:
    """An amount whose ratio to the threshold is log-uniform between ``low`` and ``high``."""
    ratio = math.exp(rng.uniform(math.log(low), math.log(high)))
    return round(threshold * ratio, 2)


def _normal(rng: random.Random, n: int) -> Row:
    threshold = rng.choice(THRESHOLDS)
    # Most payments are a few percent of the threshold; the tail reaches it now and then.
    ratio = min(3.0, math.exp(rng.gauss(math.log(0.03), 1.1)))
    count = 1 + (rng.random() < 0.22) + (rng.random() < 0.05) + (rng.random() < 0.01)
    return Row(
        id=f"n-{n:05d}",
        amount_usd=round(threshold * ratio, 2),
        high_value_threshold_usd=threshold,
        txn_count_1h=count,
        high_risk_country=rng.random() < 0.01,
        watchlist_hit=rng.random() < 0.002,
        new_counterparty=rng.random() < 0.15,
        label="NORMAL",
        kind="normal",
    )


def _anomalous(rng: random.Random, n: int, kind: str) -> Row:
    threshold = rng.choice(THRESHOLDS)
    amount, count, geo, watchlist, new = (
        _amount(rng, threshold, 0.01, 0.3),
        1 + (rng.random() < 0.2),
        False,
        False,
        False,
    )
    if kind == "large_new_counterparty":
        amount, new = _amount(rng, threshold, 1.5, 30.0), True
    elif kind == "burst":
        count, new = rng.randint(7, 20), rng.random() < 0.5
    elif kind == "high_risk_new_counterparty":
        amount, geo, new = _amount(rng, threshold, 0.3, 2.0), True, True
    elif kind == "watchlist":
        amount, watchlist, new = _amount(rng, threshold, 0.2, 3.0), True, rng.random() < 0.6
    elif kind == "structuring":
        amount, count = _amount(rng, threshold, 0.80, 0.99), rng.randint(4, 8)
    else:
        raise ValueError(kind)
    return Row(f"a-{n:05d}", amount, threshold, int(count), geo, watchlist, new, "ANOMALOUS", kind)


def rows(seed: int, normal: int, anomalous: int) -> list[Row]:
    """``normal`` ordinary rows, then ``anomalous`` rows cycling through the kinds; shuffled by the same seed."""
    # Not a security use: reproducible test data.
    rng = random.Random(seed)  # noqa: S311
    out = [_normal(rng, n) for n in range(normal)]
    out += [_anomalous(rng, n, ANOMALY_KINDS[n % len(ANOMALY_KINDS)]) for n in range(anomalous)]
    rng.shuffle(out)
    return out


def golden() -> list[Row]:
    return rows(GOLDEN_SEED, GOLDEN_NORMAL, GOLDEN_ANOMALOUS)


#: The file's keys are camelCase, as in the platform's JSON.
_KEYS = {
    "amount_usd": "amountUsd",
    "high_value_threshold_usd": "highValueThresholdUsd",
    "txn_count_1h": "txnCount1h",
    "high_risk_country": "highRiskCountry",
    "watchlist_hit": "watchlistHit",
    "new_counterparty": "newCounterparty",
}
_FIELDS = {written: field for field, written in _KEYS.items()}


def render(items: list[Row]) -> str:
    lines = ({_KEYS.get(k, k): v for k, v in asdict(r).items()} for r in items)
    return "".join(json.dumps(line, sort_keys=True) + "\n" for line in lines)


def read(path: Path = GOLDEN) -> list[Row]:
    lines = (json.loads(line) for line in path.read_text().splitlines() if line)
    return [Row(**{_FIELDS.get(k, k): v for k, v in line.items()}) for line in lines]


if __name__ == "__main__":
    GOLDEN.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN.write_text(render(golden()))
    print(f"{GOLDEN}: {GOLDEN_NORMAL + GOLDEN_ANOMALOUS} rows")
