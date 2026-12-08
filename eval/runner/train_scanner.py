"""Trains the sensitivity classifier of the scanner (FR-CLS-04, ``sensitivity-clf-v1.0.0``).

TF-IDF over unigrams and bigrams, shared by binary logistic-regression heads. Sensitivity and severity are ordered
scales and a text's label is that of its strongest signal, so each scale is a set of threshold heads ("at least
CONFIDENTIAL", "at least HIGH", …); each category has one head. The model is written as JSON (vocabulary, idf, and a
coefficient row and intercept per head): the service computes with it directly and loads no pickle. A manifest records
the artifact's SHA-256, the corpus and the parameters.

    uv run python -m eval.runner.train_scanner          # rewrites the artifact and its manifest
    uv run python -m eval.runner.train_scanner --check  # fails when the committed artifact is not reproduced

Reproduction is exact for the vocabulary and within ``TOLERANCE`` for the numbers: the optimizer's last digits depend
on the processor and the linear-algebra library, so a workstation and the CI runner do not agree bit for bit.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any

import sklearn
from sklearn.feature_extraction.text import CountVectorizer, TfidfVectorizer
from sklearn.linear_model import LogisticRegression

from eval.runner.synth_events import (
    CATEGORIES,
    GENERATOR_VERSION,
    KINDS,
    SENSITIVITIES,
    SEVERITIES,
    corpus,
    training_extras,
)

MODEL_VERSION = "sensitivity-clf-v1.0.0"
TRAIN_SEED = 31
TRAIN_PER_KIND = 150
TRAIN_PAIRS = 1200  # any two signals together
# No signal at all. As many as the single-signal texts: most real text carries no signal, and a classifier trained
# mostly on signals answers CONFIDENTIAL/HIGH for words it has never seen (measured before this was raised).
TRAIN_PLAIN = 2000
# One to eight consecutive words of a text without a signal. Every other training text is a title and several
# sentences; without these a single common word ("of", "its") was answered CONFIDENTIAL/HIGH (measured).
TRAIN_FRAGMENTS = 2000
# A signal's phrase in a neutral sentence. Without these the weight of a signal is spread over every word of the
# sentences it was seen in, and the same phrase in another sentence stays under the threshold (measured).
TRAIN_MENTIONS = 3000
MAX_FEATURES = 3000
DECIMALS = 6
TOLERANCE = 1e-3  # largest difference between two trainings of the same corpus that still counts as the same model
MODELS = Path(__file__).resolve().parents[2] / "services" / "sensitivity-scanner" / "src" / "aegis_scanner" / "models"
ARTIFACT = MODELS / f"{MODEL_VERSION}.json"
MANIFEST = MODELS / "manifest.json"
GROUPS = ("sensitivity", "severity", "categories")


def _fit(x: Any, y: list[str]) -> LogisticRegression:
    # Solved to a tight tolerance: the problem is strictly convex, so every platform lands on the same optimum.
    classifier = LogisticRegression(C=10.0, max_iter=20000, tol=1e-10, random_state=0)
    classifier.fit(x, y)
    return classifier


def _rows(values: Any) -> list[float]:
    return [round(float(v), DECIMALS) for v in values]


def _binary(x: Any, y: list[bool]) -> dict[str, object]:
    classifier = _fit(x, ["yes" if v else "no" for v in y])
    assert list(classifier.classes_) == ["no", "yes"]  # the positive class is the modelled one
    return {"coefficients": _rows(classifier.coef_[0]), "intercept": round(float(classifier.intercept_[0]), DECIMALS)}


def train() -> tuple[str, dict[str, Any]]:
    events = [
        *corpus(TRAIN_SEED, TRAIN_PER_KIND, holdout=False, prefix="train"),
        *training_extras(TRAIN_SEED + 1, TRAIN_PAIRS, TRAIN_PLAIN, TRAIN_FRAGMENTS, TRAIN_MENTIONS),
    ]
    texts = [e.text for e in events]
    # binary: a term counts once per text. The labels follow from a phrase being present, not from how often.
    # norm=None: nor from how long the text around it is. With l2 rows a signal sentence among four everyday ones
    # weighed a fifth of the same sentence alone, and phrasings the corpus had not seen fell under the threshold
    # (measured on the golden set).
    vectorizer = TfidfVectorizer(
        lowercase=True, ngram_range=(1, 2), binary=True, norm=None, vocabulary=_vocabulary(texts)
    )
    x = vectorizer.fit_transform(texts)
    model = {
        "version": MODEL_VERSION,
        "vocabulary": {term: int(index) for term, index in sorted(vectorizer.vocabulary_.items())},
        "idf": _rows(vectorizer.idf_),
        # "At least <level>" for every level above the lowest of each scale.
        "sensitivity": {
            level: _binary(x, [SENSITIVITIES.index(e.sensitivity) >= i for e in events])
            for i, level in enumerate(SENSITIVITIES)
            if i > 0
        },
        "severity": {
            level: _binary(x, [SEVERITIES.index(e.severity) >= i for e in events])
            for i, level in enumerate(SEVERITIES)
            if i > 0
        },
        "categories": {c: _binary(x, [c in e.categories for e in events]) for c in CATEGORIES},
    }
    artifact = json.dumps(model, sort_keys=True, separators=(",", ":")) + "\n"
    manifest: dict[str, Any] = {
        "artifact": ARTIFACT.name,
        "sha256": hashlib.sha256(artifact.encode()).hexdigest(),
        "version": MODEL_VERSION,
        "corpus": {
            "generator": GENERATOR_VERSION,
            "seed": TRAIN_SEED,
            "textsPerKind": TRAIN_PER_KIND,
            "kinds": len(KINDS),
            "pairs": TRAIN_PAIRS,
            "plain": TRAIN_PLAIN,
            "fragments": TRAIN_FRAGMENTS,
            "mentions": TRAIN_MENTIONS,
        },
        "parameters": {
            "features": "idf of the unigrams and bigrams present, lowercase, not normalized",
            "maxFeatures": MAX_FEATURES,
            "heads": "binary logistic regression: thresholds of sensitivity and severity, one per category, C=10",
            "scikitLearn": sklearn.__version__,
        },
    }
    return artifact, manifest


def _vocabulary(texts: list[str]) -> list[str]:
    """The ``MAX_FEATURES`` most frequent terms, ties broken by the term itself. scikit-learn's own ``max_features``
    breaks ties by an unstable sort, which picks different terms on different processors."""
    counter = CountVectorizer(lowercase=True, ngram_range=(1, 2))
    totals = counter.fit_transform(texts).sum(axis=0).tolist()[0]
    ranked = sorted(counter.vocabulary_, key=lambda term: (-totals[counter.vocabulary_[term]], term))
    return sorted(ranked[:MAX_FEATURES])


def _numbers(model: dict[str, Any]) -> list[float]:
    out: list[float] = [*model["idf"]]
    for group in GROUPS:
        for name in sorted(model[group]):
            out.append(model[group][name]["intercept"])
            out.extend(model[group][name]["coefficients"])
    return out


def same_model(committed: str, trained: str) -> bool:
    """Whether two artifacts are the same model: equal structure and vocabulary, numbers within ``TOLERANCE``."""
    a, b = json.loads(committed), json.loads(trained)
    same_shape = (
        a["version"] == b["version"]
        and a["vocabulary"] == b["vocabulary"]
        and all(sorted(a[group]) == sorted(b[group]) for group in GROUPS)
    )
    if not same_shape:
        return False
    left, right = _numbers(a), _numbers(b)
    return len(left) == len(right) and all(abs(x - y) <= TOLERANCE for x, y in zip(left, right, strict=True))


def same_manifest(committed: dict[str, object], trained: dict[str, object]) -> bool:
    """Equal apart from the artifact's hash, which follows the last digits of the numbers."""
    return {k: v for k, v in committed.items() if k != "sha256"} == {k: v for k, v in trained.items() if k != "sha256"}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--check", action="store_true", help="compare with the committed artifact instead of writing")
    args = parser.parse_args(argv)
    artifact, manifest = train()
    rendered = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    if args.check:
        same = same_model(ARTIFACT.read_text(), artifact) and same_manifest(json.loads(MANIFEST.read_text()), manifest)
        print("sensitivity model: reproduced" if same else "sensitivity model: the committed artifact differs")
        return 0 if same else 1
    MODELS.mkdir(parents=True, exist_ok=True)
    ARTIFACT.write_text(artifact)
    MANIFEST.write_text(rendered)
    print(f"{ARTIFACT.name}: {len(artifact)} bytes, sha256 {manifest['sha256']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
