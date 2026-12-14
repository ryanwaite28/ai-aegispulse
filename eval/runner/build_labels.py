"""The golden set's expected labels in one file, and its version (FR-EVAL-01).

``eval/golden/labels.jsonl`` holds one line per item of every set: its id, its set, where its input is, and the labels
the evaluation expects. The runner reads expected values from here only; the set files hold the inputs. It is built
from the set files, so ``--check`` fails when a set changed without the labels being rebuilt.

The scanner items also carry ``publisherStatedSeverity``: what a synthetic publisher stated for the event, an input of
the publisher-vs-algorithm comparison (FR-EVAL-02). The publisher understates about 30 % of events by one level and
overstates about 15 %, from a fixed seed, so elevate-only (§1.4.3) has something to correct.

The dataset version the runner reports is ``{VERSION}+{first 12 hex of the SHA-256 over labels.jsonl and every
input file}``: a change to any golden file changes the version, so a report always names the data it was made on.

    uv run python -m eval.runner.build_labels           # rewrite labels.jsonl
    uv run python -m eval.runner.build_labels --check   # exit 1 when it differs from the sets
"""

import hashlib
import json
import random
import sys
from pathlib import Path
from typing import Any

from eval.runner import render_filings, synth_webhooks

GOLDEN = Path(__file__).resolve().parents[1] / "golden"
LABELS = GOLDEN / "labels.jsonl"
VERSION_FILE = GOLDEN / "VERSION"
EXTRACTION = GOLDEN / "extraction" / "v1" / "documents.jsonl"
SCANNER = GOLDEN / "scanner" / "v1" / "events.jsonl"
TRANSACTIONS = GOLDEN / "transactions" / "v1" / "transactions.jsonl"
PUBLISHER_SEED = 20261122
SEVERITIES = ("INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL")
# §2.19 / FR-EVAL-01 minimum counts per kind of item.
MINIMUMS = {
    "REGULATION_PUBLISHED": 40,
    "IPO_FILED": 20,
    "ACQUISITION_ANNOUNCED": 20,
    "filings": 20,
    "webhooks": 30,
    "transactions": 500,
}


def _jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text().splitlines()]


def _relative(path: Path) -> str:
    return path.relative_to(GOLDEN).as_posix()


def _publisher(rng: random.Random, expected: str) -> str:
    level = SEVERITIES.index(expected)
    draw = rng.random()
    shift = -1 if draw < 0.30 else 1 if draw < 0.45 else 0
    return SEVERITIES[min(max(level + shift, 0), len(SEVERITIES) - 1)]


def labels() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    documents = _jsonl(EXTRACTION)
    by_id = {d["id"]: d for d in documents}
    for d in documents:
        expected = {k: d[k] for k in ("eventType", "organisations", "people", "places")}
        items.append({"id": d["id"], "set": "extraction", "input": _relative(EXTRACTION), "labels": expected})
    for f in render_filings.filings():
        source = by_id[f.source_id]
        expected = {k: source[k] for k in ("eventType", "organisations", "people", "places")}
        path = _relative(render_filings.FILINGS / f.name)
        items.append({"id": f.id, "set": "filings", "input": path, "format": f.format, "labels": expected})
    rng = random.Random(PUBLISHER_SEED)  # noqa: S311
    # (synthetic data from a fixed seed, not security)
    for e in _jsonl(SCANNER):
        item = {"id": e["id"], "set": "scanner", "input": _relative(SCANNER), "labels": e["labels"]}
        items.append({**item, "publisherStatedSeverity": _publisher(rng, e["labels"]["severity"])})
    for t in _jsonl(TRANSACTIONS):
        items.append(
            {"id": t["id"], "set": "transactions", "input": _relative(TRANSACTIONS), "labels": {"label": t["label"]}}
        )
    for c in synth_webhooks.cases():
        path = _relative(synth_webhooks.GOLDEN)
        items.append({"id": c["id"], "set": "webhooks", "input": path, "labels": c["expect"]})
    return items


def render(items: list[dict[str, Any]]) -> str:
    return "".join(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n" for item in items)


def counts(items: list[dict[str, Any]]) -> dict[str, int]:
    """Items per FR-EVAL-01 kind: event types of the extraction set, then whole sets."""
    out: dict[str, int] = {}
    for item in items:
        key = item["labels"]["eventType"] if item["set"] == "extraction" else item["set"]
        out[key] = out.get(key, 0) + 1
    return out


def input_files() -> list[Path]:
    return sorted({GOLDEN / item["input"] for item in labels()})


def dataset_version() -> str:
    digest = hashlib.sha256()
    for path in [LABELS, *input_files()]:
        digest.update(_relative(path).encode() + b"\0" + path.read_bytes())
    return f"{VERSION_FILE.read_text().strip()}+{digest.hexdigest()[:12]}"


def main(argv: list[str]) -> int:
    expected = render(labels())
    if argv[1:] == ["--check"]:
        if not LABELS.is_file() or LABELS.read_text() != expected:
            print("build_labels: labels.jsonl differs from the golden sets; run without --check")
            return 1
        print(f"build_labels: {expected.count(chr(10))} labels match; dataset {dataset_version()}")
        return 0
    LABELS.write_text(expected)
    print(f"build_labels: wrote {expected.count(chr(10))} labels; dataset {dataset_version()}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
