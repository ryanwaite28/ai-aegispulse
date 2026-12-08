"""Seeded synthetic event texts for the sensitivity scanner (FR-EVAL-01, FR-CLS-04).

Every text is a title and a short body assembled from sentence templates, with invented companies, agencies and
people, and comes with its labels: sensitivity, severity and categories. The labels follow from the kind of signal the
text was built around (a profile), the way an analyst would label it. The same generator with different seeds gives
the training corpus of ``sensitivity-clf-v1`` and the golden set; half of the golden texts use only phrasings the
training corpus never sees.

The text is synthetic and template-based. Scores on it show that the classifier works as built; they do not predict
accuracy on real market or regulatory text.

    uv run python -m eval.runner.synth_events            # rewrites eval/golden/scanner/v1/events.jsonl
"""

import json
import random
from dataclasses import dataclass
from pathlib import Path

from eval.runner.synth_filings import AGENCIES, COMPANIES, MONTHS, PEOPLE, PLACES

GENERATOR_VERSION = "synth-events-v1"
GOLDEN_SEED = 20261209
GOLDEN_PER_PROFILE = 25
#: The longest fragment, in words (``training_extras``).
FRAGMENT_WORDS = 8
GOLDEN_PATH = Path(__file__).resolve().parents[1] / "golden" / "scanner" / "v1" / "events.jsonl"


@dataclass(frozen=True, slots=True)
class Profile:
    """One kind of signal: its labels, the sentences that carry it, and sentences only the golden set uses."""

    sensitivity: str
    severity: str
    categories: tuple[str, ...]
    shared: tuple[str, ...]
    holdout: tuple[str, ...]


PROFILES: dict[str, Profile] = {
    "ROUTINE": Profile(
        "INTERNAL",
        "LOW",
        (),
        (
            "{company} opened a new office in {place} and plans to hire local staff.",
            "{company} said {person} will speak at an industry conference in {place} next month.",
            "Shares of {company} were little changed in quiet trading on {date}.",
            "{company} renewed its sponsorship of a community programme in {place}.",
            "{company} published its annual sustainability report on {date}.",
            "The board of {company} will hold its regular quarterly meeting in {place}.",
            "{company} appointed {person} to lead its operations in {place}.",
            "{company} introduced a new product line for small business customers.",
            "{company} celebrated its anniversary with an event for employees in {place}.",
            "{company} signed a lease for additional warehouse space near {place}.",
            "{company} updated its training programme for new graduates.",
            "{person} of {company} gave an interview about workplace culture.",
            "{company} extended its opening hours at branches in {place}.",
            "{company} completed a routine upgrade of its payment systems on {date}.",
        ),
        (
            "{company} moved its regional headquarters to a larger building in {place}.",
            "{person} joined {company} as head of customer experience.",
            "{company} launched a redesigned website and mobile app for its clients.",
        ),
    ),
    "REG_NOTICE": Profile(
        "INTERNAL",
        "MEDIUM",
        ("REGULATORY",),
        (
            "The {agency} published a final rule on reporting obligations, effective from {date}.",
            "The {agency} opened a comment period on a proposed rule about client disclosures.",
            "The {agency} issued supervisory guidance for firms and set a compliance deadline of {date}.",
            "{company} submitted its regulatory filing to the {agency} ahead of the compliance deadline.",
            "The {agency} extended the comment period for its proposed rule by thirty days.",
        ),
        (
            "A final rule from the {agency} changes how firms report positions; the compliance deadline is {date}.",
            "Firms have until {date} to respond in the comment period the {agency} opened on its proposed rule.",
            "New supervisory guidance from the {agency} explains what a regulatory filing must contain.",
        ),
    ),
    "REG_ACTION": Profile(
        "CONFIDENTIAL",
        "HIGH",
        ("REGULATORY",),
        (
            "The {agency} announced an enforcement action against {company} over reporting failures.",
            "{company} agreed to a consent order with the {agency} and will pay a civil penalty.",
            "{company} received a subpoena from the {agency} as part of a regulatory investigation.",
            "{company} disclosed that it received a Wells notice from the {agency}.",
            "The {agency} imposed sanctions on {company} after finding evidence of market manipulation.",
            "The {agency} opened a regulatory investigation into suspected insider trading at {company}.",
        ),
        (
            "A consent order between {company} and the {agency} settles allegations of money laundering failures.",
            "A subpoena was served on {company} in an enforcement action brought by the {agency}.",
            "Staff of the {agency} sent {company} a Wells notice and may recommend sanctions.",
        ),
    ),
    "REG_CRITICAL": Profile(
        "CONFIDENTIAL",
        "CRITICAL",
        ("REGULATORY",),
        (
            "The {agency} issued a cease and desist order against {company}, effective immediately.",
            "The {agency} ordered a trading halt in the shares of {company} pending an announcement.",
            "Prosecutors filed criminal charges against {company} and two former executives.",
            "The {agency} said the license of {company} was revoked and ordered an asset freeze.",
            "A trading suspension was imposed on {company} by the {agency} on {date}.",
        ),
        (
            "{company} must stop taking clients after a cease-and-desist order from the {agency}.",
            "Criminal charges were announced against {company}; a court granted an asset freeze.",
            "The {agency} extended the trading halt in {company} and said its license may be revoked.",
        ),
    ),
    "FIN_EVENT": Profile(
        "INTERNAL",
        "MEDIUM",
        ("FINANCIAL",),
        (
            "{company} signed a merger agreement with a rival; the deal is expected to close next year.",
            "{company} launched a tender offer for the outstanding shares of a smaller competitor.",
            "{company} filed for an initial public offering and plans to list in {place}.",
            "{company} raised its earnings guidance for the year after a strong quarter.",
            "{company} announced a share buyback programme on {date}.",
            "{company} completed the acquisition of a software business based in {place}.",
        ),
        (
            "Under the merger agreement, shareholders of {company} receive cash for each share.",
            "The initial public offering of {company} was priced on {date}.",
            "{company} confirmed its earnings guidance and extended its share buyback.",
        ),
    ),
    "FIN_DISTRESS": Profile(
        "CONFIDENTIAL",
        "HIGH",
        ("FINANCIAL",),
        (
            "Auditors of {company} raised substantial doubt about its ability to continue as a going concern.",
            "{company} identified a material weakness in its internal control over financial reporting.",
            "{company} announced a restatement of its results for the last two years.",
            "{company} warned of a covenant breach on its main credit facility.",
            "{company} issued a profit warning and said lenders had declared an event of default.",
            "A rating agency announced a credit downgrade of {company} to below investment grade.",
        ),
        (
            "The restatement at {company} follows a material weakness found by its auditors.",
            "Lenders to {company} waived a covenant breach but a going concern warning remains.",
            "After a profit warning, {company} suffered a credit downgrade on {date}.",
        ),
    ),
    "FIN_CRITICAL": Profile(
        "CONFIDENTIAL",
        "CRITICAL",
        ("FINANCIAL",),
        (
            "{company} filed for bankruptcy protection under Chapter 11 on {date}.",
            "{company} said it faces insolvency and has appointed administrators.",
            "An internal review at {company} uncovered accounting fraud going back several years.",
            "The exchange began delisting proceedings against {company}.",
            "{company} entered bankruptcy after talks with creditors failed.",
        ),
        (
            "Administrators were appointed as the insolvency of {company} was confirmed in {place}.",
            "The delisting of {company} follows the discovery of accounting fraud.",
            "A Chapter 11 petition was lodged by {company}; the bankruptcy court will hear it on {date}.",
        ),
    ),
    "MNPI_EMBARGO": Profile(
        "CONFIDENTIAL",
        "HIGH",
        ("MNPI",),
        (
            "This release from {company} is embargoed until {date} and is not for distribution.",
            "The attached note contains material non-public information about {company}.",
            "Pre-announcement briefing for {company}: results are under embargo until the market opens.",
            "Confidential draft of the {company} results statement, prior to public announcement.",
            "Not for distribution: the {company} trading update is embargoed until {date}.",
        ),
        (
            "Recipients are reminded that this {company} summary is material non-public and under embargo.",
            "A confidential draft circulated prior to public announcement by {company}.",
            "Embargoed until {date}: pre-announcement figures for {company}.",
        ),
    ),
    "MNPI_RESTRICTED": Profile(
        "RESTRICTED",
        "HIGH",
        ("MNPI",),
        (
            "Strictly confidential: board paper of {company} on a possible transaction.",
            "Attorney-client privileged memorandum prepared for the general counsel of {company}.",
            "Restricted distribution: this file contains insider information about {company}.",
            "Strictly confidential and attorney-client privileged advice to {company}.",
            "This document holds insider information and is for restricted distribution within {company}.",
        ),
        (
            "Marked strictly confidential by {person}: deal team notes for {company}.",
            "Insider information on {company}; restricted distribution, named recipients only.",
            "Attorney-client privileged: do not forward outside the legal team of {company}.",
        ),
    ),
    "PII_DESCRIBED": Profile(
        "CONFIDENTIAL",
        "MEDIUM",
        ("PII",),
        (
            "The form collected by {company} lists each client's date of birth and home address.",
            "{company} asked customers to confirm their passport number and date of birth.",
            "The export from {company} includes a social security number for every account holder.",
            "A medical record was attached to the complaint sent to {company}.",
            "The spreadsheet from {company} holds the home address and passport number of applicants.",
        ),
        (
            "Applicants gave {company} a social security number, a home address and a date of birth.",
            "A passport number and a medical record were among the documents {company} received.",
            "The file shared by {person} shows each customer's date of birth and social security number.",
        ),
    ),
}
#: What each profile's sentences are about, as the words an analyst would point at. Training only (``training_extras``).
PHRASES: dict[str, tuple[str, ...]] = {
    "REG_NOTICE": (
        "a final rule",
        "a proposed rule",
        "a comment period",
        "a compliance deadline",
        "a regulatory filing",
        "supervisory guidance",
    ),
    "REG_ACTION": (
        "an enforcement action",
        "a consent order",
        "a civil penalty",
        "a subpoena",
        "a Wells notice",
        "sanctions",
        "a regulatory investigation",
        "market manipulation",
        "insider trading",
        "money laundering",
    ),
    "REG_CRITICAL": (
        "a cease and desist order",
        "a trading halt",
        "a trading suspension",
        "a license revoked",
        "criminal charges",
        "an asset freeze",
    ),
    "FIN_EVENT": (
        "a merger agreement",
        "a tender offer",
        "an initial public offering",
        "earnings guidance",
        "a share buyback",
        "the acquisition of a business",
    ),
    "FIN_DISTRESS": (
        "a going concern warning",
        "a material weakness",
        "a restatement",
        "a covenant breach",
        "an event of default",
        "a profit warning",
        "a credit downgrade",
    ),
    "FIN_CRITICAL": (
        "bankruptcy",
        "a Chapter 11 filing",
        "insolvency",
        "administrators appointed",
        "accounting fraud",
        "delisting",
    ),
    "MNPI_EMBARGO": (
        "material non-public information",
        "an embargoed release",
        "figures under embargo",
        "a pre-announcement briefing",
        "a confidential draft",
        "a note marked not for distribution",
        "a statement prior to public announcement",
    ),
    "MNPI_RESTRICTED": (
        "a strictly confidential paper",
        "an attorney-client privileged memorandum",
        "insider information",
        "a file for restricted distribution",
    ),
    "PII_DESCRIBED": (
        "a date of birth",
        "a home address",
        "a passport number",
        "a social security number",
        "a medical record",
    ),
}
#: Neutral sentences around a phrase.
FRAMES = (
    "{phrase}.",
    "Subject: {phrase}.",
    "{company}: {phrase}.",
    "The note from {person} concerns {phrase}.",
    "{person} asked about {phrase} at {company}.",
    "Sources in {place} mentioned {phrase} on {date}.",
    "{company} and {phrase}: what is known so far.",
    "A report on {date} refers to {phrase} involving {company}.",
)
#: Texts built around two signals: the labels are the stronger of each scale and both categories.
COMBINED: dict[str, tuple[str, str]] = {
    "REG_ACTION+FIN_DISTRESS": ("REG_ACTION", "FIN_DISTRESS"),
    "MNPI_RESTRICTED+FIN_CRITICAL": ("MNPI_RESTRICTED", "FIN_CRITICAL"),
    "MNPI_EMBARGO+FIN_EVENT": ("MNPI_EMBARGO", "FIN_EVENT"),
    "REG_CRITICAL+FIN_DISTRESS": ("REG_CRITICAL", "FIN_DISTRESS"),
}
KINDS: tuple[str, ...] = (*PROFILES, *COMBINED)
SENSITIVITIES = ("INTERNAL", "CONFIDENTIAL", "RESTRICTED")
SEVERITIES = ("LOW", "MEDIUM", "HIGH", "CRITICAL")
CATEGORIES = ("FINANCIAL", "MNPI", "PII", "REGULATORY")

FILLER = (
    "The company employs staff in {place} and several other cities.",
    "{person} said the team would give an update in due course.",
    "A spokesperson declined to comment further on {date}.",
    "Analysts had expected the announcement for some time.",
    "The statement was published on the corporate website.",
    "Further details will follow in the next quarterly report.",
    "The matter was first reported by a trade publication in {place}.",
    "{person} thanked employees and customers for their patience.",
)
TITLES = (
    "{company}: update of {date}",
    "Note on {company}",
    "{company} statement",
    "Market desk summary, {date}",
    "For the attention of the compliance team: {company}",
)


@dataclass(frozen=True, slots=True)
class Event:
    id: str
    kind: str
    title: str
    body: str
    sensitivity: str
    severity: str
    categories: tuple[str, ...]

    @property
    def text(self) -> str:
        return f"{self.title}\n{self.body}"

    def to_json(self) -> dict[str, object]:
        return {
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "body": self.body,
            "labels": {
                "sensitivity": self.sensitivity,
                "severity": self.severity,
                "categories": list(self.categories),
            },
        }


def _fill(rng: random.Random, template: str, company: str) -> str:
    return template.format(
        company=company,
        agency=rng.choice(AGENCIES),
        person=rng.choice(PEOPLE),
        place=rng.choice(PLACES),
        date=f"{rng.randint(1, 28)} {rng.choice(MONTHS)}",
    )


def _labels_of(names: tuple[str, ...]) -> tuple[str, str, tuple[str, ...]]:
    parts = [PROFILES[name] for name in names]
    return (
        max((p.sensitivity for p in parts), key=SENSITIVITIES.index),
        max((p.severity for p in parts), key=SEVERITIES.index),
        tuple(sorted({c for p in parts for c in p.categories})),
    )


def _event(rng: random.Random, kind: str, names: tuple[str, ...], event_id: str, *, holdout: bool) -> Event:
    company = rng.choice(COMPANIES)
    # Half of the golden texts use only phrasings the training corpus never sees.
    holdout_only = holdout and rng.random() < 0.5
    sentences: list[str] = []
    for name in names:
        profile = PROFILES[name]
        pool = profile.holdout if holdout_only else (*profile.shared, *(profile.holdout if holdout else ()))
        sentences.extend(rng.sample(pool, k=min(len(pool), rng.randint(1, 2))))
    sentences.extend(rng.sample(FILLER, k=rng.randint(1, 3)))
    rng.shuffle(sentences)
    sensitivity, severity, categories = _labels_of(names)
    return Event(
        id=event_id,
        kind=kind,
        title=_fill(rng, rng.choice(TITLES), company),
        body=" ".join(_fill(rng, s, company) for s in sentences),
        sensitivity=sensitivity,
        severity=severity,
        categories=categories,
    )


def make_event(rng: random.Random, kind: str, event_id: str, *, holdout: bool) -> Event:
    return _event(rng, kind, COMBINED.get(kind, (kind,)), event_id, holdout=holdout)


def training_extras(seed: int, pairs: int, plain: int, fragments: int, mentions: int) -> list[Event]:
    """Training texts beyond the kinds: any two signals together, texts that carry no signal at all, short fragments
    of such texts, and mentions of a signal's phrase in a neutral sentence.

    Without the first two a classifier learns the four combinations of ``COMBINED`` by heart and has never seen a
    text that is only everyday sentences. Without the fragments it has never seen a short text: every training text
    is a title and several sentences, so the everyday words of a full text are what says "no signal", and a title of
    a few words, or a single common word, is answered as a signal. The mentions are their counterpart. All of them
    use training phrasings only and are never part of the golden set."""
    # A seeded generator of test data, not a security decision.
    rng = random.Random(seed)  # noqa: S311
    signals = [name for name in PROFILES if name != "ROUTINE"]
    out = [
        _event(rng, "PAIR", tuple(rng.sample(signals, k=2)), f"train-pair-{i:04d}", holdout=False) for i in range(pairs)
    ]
    for i in range(plain):
        company = rng.choice(COMPANIES)
        body = " ".join(_fill(rng, s, company) for s in rng.sample(FILLER, k=rng.randint(2, 4)))
        out.append(
            Event(f"train-plain-{i:04d}", "PLAIN", _fill(rng, rng.choice(TITLES), company), body, "INTERNAL", "LOW", ())
        )
    quiet = (*FILLER, *PROFILES["ROUTINE"].shared, *TITLES)
    for i in range(fragments):
        words = _fill(rng, rng.choice(quiet), rng.choice(COMPANIES)).split()
        length = rng.randint(1, min(FRAGMENT_WORDS, len(words)))
        start = rng.randint(0, len(words) - length)
        title = " ".join(words[start : start + length])
        out.append(Event(f"train-fragment-{i:04d}", "FRAGMENT", title, "", "INTERNAL", "LOW", ()))
    # The counterpart of the fragments: a signal's phrase in a sentence that is not one of its profile's, alone or
    # among everyday sentences. A profile's own sentences each appear whole, so from them alone a classifier cannot
    # tell which of a sentence's words are the signal, and it misses the phrase in any other sentence (measured).
    for i in range(mentions):
        name = rng.choice(signals)
        profile = PROFILES[name]
        company = rng.choice(COMPANIES)
        sentences = [rng.choice(FRAMES).replace("{phrase}", rng.choice(PHRASES[name]))]
        sentences.extend(rng.sample(FILLER, k=rng.randint(0, 2)))
        rng.shuffle(sentences)
        body = " ".join(_fill(rng, sentence, company) for sentence in sentences)
        title = _fill(rng, rng.choice(TITLES), company) if rng.random() < 0.5 else ""
        out.append(
            Event(
                f"train-mention-{i:04d}",
                "MENTION",
                title,
                body,
                profile.sensitivity,
                profile.severity,
                profile.categories,
            )
        )
    return out


def corpus(seed: int, per_kind: int, *, holdout: bool, prefix: str) -> list[Event]:
    # A seeded generator of test data, not a security decision.
    rng = random.Random(seed)  # noqa: S311
    return [
        make_event(rng, kind, f"{prefix}-{kind.lower().replace('+', '-and-')}-{i:03d}", holdout=holdout)
        for kind in KINDS
        for i in range(per_kind)
    ]


def golden() -> list[Event]:
    return corpus(GOLDEN_SEED, GOLDEN_PER_PROFILE, holdout=True, prefix="golden")


def main() -> None:
    GOLDEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps(e.to_json(), ensure_ascii=False, sort_keys=True) for e in golden()]
    GOLDEN_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"{GOLDEN_PATH}: {len(lines)} events ({GENERATOR_VERSION}, seed {GOLDEN_SEED})")


if __name__ == "__main__":
    main()
