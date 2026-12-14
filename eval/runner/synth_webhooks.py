"""Adversarial and malformed webhook deliveries of the golden set (FR-EVAL-01: at least 30; FR-EVAL-04).

Each case describes one delivery declaratively: which source it targets, how its signature, timestamp and delivery id
are formed, which body it carries, and the answer the receiver must give. ``tests/security/webhooks-golden.spec.ts``
sends every case to a fresh source through the gateway. The expected answers follow the receiver's order of checks
(ingest-webhook.usecase.ts): size → source → tenant → header shape → signature → skew → replay → JSON → schema, so
an unsigned or wrongly signed delivery is refused with 401 whatever else is wrong with it, and a payload is judged
only after its signature verified.

Fields (all strings unless noted):
- ``source``: ``known`` (the run's source) or ``unknown`` (a key no source has).
- ``signature``: ``valid``, ``wrong-secret``, ``truncated``, ``missing``, ``empty``, ``zeros``, ``uppercase``,
  ``no-scheme``, ``v0-scheme``, ``sha1-length``, ``trailing-garbage``, ``six-signatures`` (the valid one among six),
  ``five-wrong``, ``other-body``, ``other-delivery``, ``other-timestamp``.
- ``timestamp``: an offset in seconds from now (int), or ``missing``, ``empty``, ``non-numeric``, ``negative``,
  ``milliseconds``, ``fraction``.
- ``deliveryId``: ``fresh``, ``missing``, ``empty``, ``too-long`` (129 characters), ``space``, ``non-ascii``,
  ``replay`` (sent twice: the first must be accepted, the second answers ``expect``).
- ``body``: ``valid``, ``tampered`` (a byte appended after signing), ``oversize`` (1 MiB + 1), ``raw`` (the bytes of
  ``raw``), ``patch`` (the valid payload with ``patch`` applied; a null value removes the field).
- ``expect``: ``status`` (int) and ``code`` (null: the status alone is checked, as an ingress may answer 413 itself).

    uv run python -m eval.runner.synth_webhooks           # rewrite the golden file
    uv run python -m eval.runner.synth_webhooks --check   # exit 1 when the committed file differs
"""

import json
import sys
from pathlib import Path
from typing import Any

GENERATOR_VERSION = "synth-webhooks-v1"
GOLDEN = Path(__file__).resolve().parents[1] / "golden" / "webhooks" / "adversarial" / "v1" / "cases.jsonl"

SIG = {"status": 401, "code": "WEBHOOK_SIGNATURE_INVALID"}
SKEW = {"status": 401, "code": "WEBHOOK_TIMESTAMP_SKEW"}
SCHEMA = {"status": 422, "code": "VALIDATION_ERROR"}

# (attack, overrides of the default delivery, expected answer). The default is a correctly signed, fresh, valid
# delivery to the run's source: every case changes one thing (or, for the ordering cases, two).
_CASES: tuple[tuple[str, dict[str, Any], dict[str, Any]], ...] = (
    ("unknown source key", {"source": "unknown"}, {"status": 404, "code": "WEBHOOK_SOURCE_NOT_FOUND"}),
    ("signed with a wrong secret", {"signature": "wrong-secret"}, SIG),
    ("signature truncated by two hex digits", {"signature": "truncated"}, SIG),
    ("signature header missing", {"signature": "missing"}, SIG),
    ("signature header empty", {"signature": "empty"}, SIG),
    ("all-zero signature", {"signature": "zeros"}, SIG),
    ("signature hex in upper case", {"signature": "uppercase"}, SIG),
    ("signature without the v1= scheme", {"signature": "no-scheme"}, SIG),
    ("signature with an unknown v0= scheme", {"signature": "v0-scheme"}, SIG),
    ("SHA-1 length signature", {"signature": "sha1-length"}, SIG),
    ("signature with trailing characters", {"signature": "trailing-garbage"}, SIG),
    ("six signatures, one of them valid", {"signature": "six-signatures"}, SIG),
    ("five wrong signatures", {"signature": "five-wrong"}, SIG),
    ("signature over another body", {"signature": "other-body"}, SIG),
    ("signature over another delivery id", {"signature": "other-delivery"}, SIG),
    ("signature over another timestamp", {"signature": "other-timestamp"}, SIG),
    ("body changed after signing", {"body": "tampered"}, SIG),
    ("timestamp header missing", {"timestamp": "missing"}, SIG),
    ("timestamp header empty", {"timestamp": "empty"}, SIG),
    ("non-numeric timestamp", {"timestamp": "non-numeric"}, SIG),
    ("negative timestamp", {"timestamp": "negative"}, SIG),
    ("timestamp in milliseconds", {"timestamp": "milliseconds"}, SIG),
    ("fractional timestamp", {"timestamp": "fraction"}, SIG),
    ("delivery id header missing", {"deliveryId": "missing"}, SIG),
    ("delivery id empty", {"deliveryId": "empty"}, SIG),
    ("delivery id of 129 characters", {"deliveryId": "too-long"}, SIG),
    ("delivery id with a space", {"deliveryId": "space"}, SIG),
    ("delivery id with a non-ASCII character", {"deliveryId": "non-ascii"}, SIG),
    ("timestamp 301 s in the past", {"timestamp": -301}, SKEW),
    ("timestamp 301 s in the future", {"timestamp": 301}, SKEW),
    ("timestamp a day old", {"timestamp": -86_400}, SKEW),
    ("stale timestamp and a wrong secret: the signature is judged first",
     {"timestamp": -3600, "signature": "wrong-secret"}, SIG),
    ("replayed delivery id", {"deliveryId": "replay"}, {"status": 409, "code": "WEBHOOK_REPLAY_DETECTED"}),
    ("body over 1 MiB", {"body": "oversize"}, {"status": 413, "code": None}),
    ("malformed JSON", {"body": "raw", "raw": "{not json"}, SCHEMA),
    ("truncated JSON", {"body": "raw", "raw": '{"externalId": "x", "category": "MARKET_'}, SCHEMA),
    ("empty body", {"body": "raw", "raw": ""}, SCHEMA),
    ("JSON array instead of an object", {"body": "raw", "raw": "[]"}, SCHEMA),
    ("JSON null", {"body": "raw", "raw": "null"}, SCHEMA),
    ("JSON string", {"body": "raw", "raw": '"MARKET_ALERT"'}, SCHEMA),
    ("payload without externalId", {"body": "patch", "patch": {"externalId": None}}, SCHEMA),
    ("payload with an unknown category", {"body": "patch", "patch": {"category": "NOT_A_CATEGORY"}}, SCHEMA),
    ("payload with a date that is not ISO 8601", {"body": "patch", "patch": {"publishedAt": "yesterday"}}, SCHEMA),
    ("payload with a 501-character title", {"body": "patch", "patch": {"title": "x" * 501}}, SCHEMA),
    ("payload with an unknown severity", {"body": "patch", "patch": {"severity": "APOCALYPTIC"}}, SCHEMA),
    ("payload with 51 mentioned entities",
     {"body": "patch", "patch": {"mentionedEntities": [f"E{i}" for i in range(51)]}}, SCHEMA),
    ("malformed JSON with a wrong signature: never 422 before the signature",
     {"body": "raw", "raw": "{not json", "signature": "zeros"}, SIG),
)  # fmt: skip

DEFAULT: dict[str, Any] = {
    "source": "known",
    "signature": "valid",
    "timestamp": 0,
    "deliveryId": "fresh",
    "body": "valid",
}


def cases() -> list[dict[str, Any]]:
    out = []
    for number, (attack, overrides, expect) in enumerate(_CASES, start=1):
        out.append({"id": f"adv-{number:03d}", "attack": attack, **DEFAULT, **overrides, "expect": expect})
    return out


def render(items: list[dict[str, Any]]) -> str:
    return "".join(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n" for item in items)


def main(argv: list[str]) -> int:
    expected = render(cases())
    if argv[1:] == ["--check"]:
        if not GOLDEN.is_file() or GOLDEN.read_text() != expected:
            print("synth_webhooks: the golden cases differ from the generator; run without --check")
            return 1
        print(f"synth_webhooks: {len(cases())} cases match")
        return 0
    GOLDEN.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN.write_text(expected)
    print(f"synth_webhooks: wrote {len(cases())} cases to {GOLDEN}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
