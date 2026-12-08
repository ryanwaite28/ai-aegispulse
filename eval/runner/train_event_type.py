"""Trains the event-type classifier of doc-extraction (FR-DOC-03, ``event-type-lr-v1``).

TF-IDF over unigrams and bigrams and multinomial logistic regression, on the seeded synthetic corpus. The model is
written as JSON (vocabulary, idf, coefficients, intercepts): the service computes with it directly and loads no pickle.
A manifest records the artifact's SHA-256, the corpus and the parameters.

    uv run python -m eval.runner.train_event_type          # rewrites the artifact and its manifest
    uv run python -m eval.runner.train_event_type --check  # fails when the committed artifact is not reproduced
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

import sklearn
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression

from eval.runner.synth_filings import GENERATOR_VERSION, corpus

MODEL_VERSION = "event-type-lr-v1"
TRAIN_SEED = 11
TRAIN_PER_CLASS = 120
MAX_FEATURES = 2000
DECIMALS = 6
CLASSES = ["REGULATION_PUBLISHED", "IPO_FILED", "ACQUISITION_ANNOUNCED", "COMPLIANCE_DISCLOSURE", "OTHER"]
MODELS = Path(__file__).resolve().parents[2] / "services" / "doc-extraction" / "src" / "aegis_extract" / "models"
ARTIFACT = MODELS / f"{MODEL_VERSION}.json"
MANIFEST = MODELS / "manifest.json"


def train() -> tuple[str, dict[str, object]]:
    documents = corpus(TRAIN_SEED, dict.fromkeys(CLASSES, TRAIN_PER_CLASS), holdout=False, prefix="train")
    vectorizer = TfidfVectorizer(lowercase=True, ngram_range=(1, 2), max_features=MAX_FEATURES)
    x = vectorizer.fit_transform([d.text for d in documents])
    classifier = LogisticRegression(C=10.0, max_iter=2000, random_state=0)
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


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="compare with the committed artifact instead of writing")
    args = parser.parse_args(argv)
    artifact, manifest = train()
    rendered = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    if args.check:
        same = ARTIFACT.read_text() == artifact and MANIFEST.read_text() == rendered
        print("event-type model: reproduced" if same else "event-type model: the committed artifact differs")
        return 0 if same else 1
    ARTIFACT.write_text(artifact)
    MANIFEST.write_text(rendered)
    print(f"{ARTIFACT.name}: {len(artifact)} bytes, sha256 {manifest['sha256']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
