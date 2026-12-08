"""Trains the event-type classifier of doc-extraction (FR-DOC-03, ``event-type-lr-v1``).

TF-IDF over unigrams and bigrams and multinomial logistic regression, on the seeded synthetic corpus. The model is
written as JSON (vocabulary, idf, coefficients, intercepts): the service computes with it directly and loads no pickle.
A manifest records the artifact's SHA-256, the corpus and the parameters.

    uv run python -m eval.runner.train_event_type          # rewrites the artifact and its manifest
    uv run python -m eval.runner.train_event_type --check  # fails when the committed artifact is not reproduced

Reproduction is exact for the vocabulary and within ``TOLERANCE`` for the numbers: the optimizer's last digits depend
on the processor and the linear-algebra library, so a workstation and the CI runner do not agree bit for bit.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import sklearn
from sklearn.feature_extraction.text import CountVectorizer, TfidfVectorizer
from sklearn.linear_model import LogisticRegression

from eval.runner.synth_filings import GENERATOR_VERSION, corpus

MODEL_VERSION = "event-type-lr-v1"
TRAIN_SEED = 11
TRAIN_PER_CLASS = 120
MAX_FEATURES = 2000
DECIMALS = 6
TOLERANCE = 1e-3  # largest difference between two trainings of the same corpus that still counts as the same model
CLASSES = ["REGULATION_PUBLISHED", "IPO_FILED", "ACQUISITION_ANNOUNCED", "COMPLIANCE_DISCLOSURE", "OTHER"]
MODELS = Path(__file__).resolve().parents[2] / "services" / "doc-extraction" / "src" / "aegis_extract" / "models"
ARTIFACT = MODELS / f"{MODEL_VERSION}.json"
MANIFEST = MODELS / "manifest.json"


def train() -> tuple[str, dict[str, object]]:
    documents = corpus(TRAIN_SEED, dict.fromkeys(CLASSES, TRAIN_PER_CLASS), holdout=False, prefix="train")
    texts = [d.text for d in documents]
    vectorizer = TfidfVectorizer(lowercase=True, ngram_range=(1, 2), vocabulary=_vocabulary(texts))
    x = vectorizer.fit_transform(texts)
    # Solved to a tight tolerance: the problem is strictly convex, so every platform lands on the same optimum.
    classifier = LogisticRegression(C=10.0, max_iter=20000, tol=1e-10, random_state=0)
    classifier.fit(x, [d.event_type for d in documents])
    order = [list(classifier.classes_).index(c) for c in CLASSES]
    model = {
        "version": MODEL_VERSION,
        "classes": CLASSES,
        "vocabulary": {term: int(index) for term, index in sorted(vectorizer.vocabulary_.items())},
        "idf": [round(float(v), DECIMALS) for v in vectorizer.idf_],
        "coefficients": [[round(float(v), DECIMALS) for v in classifier.coef_[i]] for i in order],
        "intercepts": [round(float(classifier.intercept_[i]), DECIMALS) for i in order],
    }
    artifact = json.dumps(model, sort_keys=True, separators=(",", ":")) + "\n"
    manifest = {
        "artifact": ARTIFACT.name,
        "sha256": hashlib.sha256(artifact.encode()).hexdigest(),
        "version": MODEL_VERSION,
        "corpus": {"generator": GENERATOR_VERSION, "seed": TRAIN_SEED, "documentsPerClass": TRAIN_PER_CLASS},
        "parameters": {
            "features": "tfidf unigrams+bigrams, lowercase, l2",
            "maxFeatures": MAX_FEATURES,
            "classifier": "multinomial logistic regression, C=10",
            "scikitLearn": sklearn.__version__,
        },
        "trainingAccuracy": round(float(classifier.score(x, [d.event_type for d in documents])), 4),
    }
    return artifact, manifest


def _vocabulary(texts: list[str]) -> list[str]:
    """The ``MAX_FEATURES`` most frequent terms, ties broken by the term itself. scikit-learn's own ``max_features``
    breaks ties by an unstable sort, which picks different terms on different processors."""
    counter = CountVectorizer(lowercase=True, ngram_range=(1, 2))
    totals = counter.fit_transform(texts).sum(axis=0).tolist()[0]
    ranked = sorted(counter.vocabulary_, key=lambda term: (-totals[counter.vocabulary_[term]], term))
    return sorted(ranked[:MAX_FEATURES])


def _numbers(model: dict[str, object]) -> list[float]:
    coefficients: list[list[float]] = model["coefficients"]  # type: ignore[assignment]
    idf: list[float] = model["idf"]  # type: ignore[assignment]
    intercepts: list[float] = model["intercepts"]  # type: ignore[assignment]
    return [*idf, *intercepts, *(v for row in coefficients for v in row)]


def same_model(committed: str, trained: str) -> bool:
    """Whether two artifacts are the same model: equal structure and vocabulary, numbers within ``TOLERANCE``."""
    a, b = json.loads(committed), json.loads(trained)
    if any(a[key] != b[key] for key in ("version", "classes", "vocabulary")):
        return False
    left, right = _numbers(a), _numbers(b)
    return len(left) == len(right) and all(abs(x - y) <= TOLERANCE for x, y in zip(left, right, strict=True))


def same_manifest(committed: dict[str, object], trained: dict[str, object]) -> bool:
    """Equal apart from the artifact's hash, which follows the last digits of the numbers."""
    return {k: v for k, v in committed.items() if k != "sha256"} == {k: v for k, v in trained.items() if k != "sha256"}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="compare with the committed artifact instead of writing")
    args = parser.parse_args(argv)
    artifact, manifest = train()
    rendered = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    if args.check:
        same = same_model(ARTIFACT.read_text(), artifact) and same_manifest(json.loads(MANIFEST.read_text()), manifest)
        print("event-type model: reproduced" if same else "event-type model: the committed artifact differs")
        return 0 if same else 1
    ARTIFACT.write_text(artifact)
    MANIFEST.write_text(rendered)
    print(f"{ARTIFACT.name}: {len(artifact)} bytes, sha256 {manifest['sha256']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
