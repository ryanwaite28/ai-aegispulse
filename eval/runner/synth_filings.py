"""Seeded synthetic filings for the extraction slice (FR-EVAL-01, FR-DOC-03).

Every document is assembled from sentence templates with invented companies, people and places, and comes with its
labels: the event type and the entities it names. The same generator with different seeds gives the training corpus of
the event-type classifier and the golden set; the golden set also uses phrasings the training corpus never sees.

The text is synthetic and template-based. Scores on it show that the pipeline works as built; they do not predict
accuracy on real filings.

    uv run python -m eval.runner.synth_filings            # rewrites eval/golden/extraction/v1/documents.jsonl
"""

import json
import random
from dataclasses import dataclass, field
from pathlib import Path

GENERATOR_VERSION = "synth-filings-v1"
GOLDEN_SEED = 20261208
GOLDEN_PATH = Path(__file__).resolve().parents[1] / "golden" / "extraction" / "v1" / "documents.jsonl"
# FR-EVAL-01 minimums for the text classes, plus documents that are none of them.
GOLDEN_COUNTS = {
    "REGULATION_PUBLISHED": 40,
    "IPO_FILED": 20,
    "ACQUISITION_ANNOUNCED": 20,
    "COMPLIANCE_DISCLOSURE": 20,
    "OTHER": 20,
}

COMPANIES = [
    "Aegis Holdings Inc.", "Borealis Analytics Ltd.", "Cobalt River Bank", "Dunmore Capital Partners",
    "Eastgate Logistics Corp.", "Fennel Biosciences Inc.", "Granite Peak Energy Corp.", "Halcyon Payments Ltd.",
    "Ironwood Semiconductor Corp.", "Juniper Lane Insurance Group", "Kestrel Aerospace Inc.", "Lumen Harbor Bank",
    "Meridian Freight Systems Inc.", "Northwind Software Corp.", "Orchard Street Capital",
    "Pinnacle Ridge Mining Corp.",
    "Quartz Valley Foods Inc.", "Redwater Pharmaceuticals Inc.", "Silverline Telecom Group", "Tidewater Shipping Ltd.",
]  # fmt: skip
AGENCIES = [
    "Securities and Exchange Commission", "Financial Conduct Authority", "Commodity Futures Trading Commission",
    "European Securities and Markets Authority", "Financial Industry Regulatory Authority", "Department of Justice",
    "Office of Foreign Assets Control", "Federal Reserve Board",
]  # fmt: skip
PEOPLE = [
    "Maria Lopez", "David Chen", "Sarah Whitfield", "James Okafor", "Elena Petrova", "Michael Brennan",
    "Priya Raman", "Thomas Keller", "Laura Jensen", "Robert Hayes",
]  # fmt: skip
PLACES = ["London", "New York", "Singapore", "Frankfurt", "Toronto", "Dublin", "Chicago", "Zurich", "Paris", "Tokyo"]
ROLES = ["Chief Executive Officer", "Chief Financial Officer", "General Counsel", "Chair of the Board"]
MONTHS = ["January", "March", "April", "June", "September", "October", "November"]


@dataclass
class Document:
    id: str
    event_type: str
    text: str
    organisations: list[str] = field(default_factory=list)
    people: list[str] = field(default_factory=list)
    places: list[str] = field(default_factory=list)

    def to_json(self) -> dict[str, object]:
        return {
            "id": self.id,
            "eventType": self.event_type,
            "organisations": self.organisations,
            "people": self.people,
            "places": self.places,
            "text": self.text,
        }


class _Builder:
    def __init__(self, rng: random.Random, holdout: bool) -> None:
        self.rng, self.holdout = rng, holdout
        self.organisations: list[str] = []
        self.people: list[str] = []
        self.places: list[str] = []

    def _pick(self, pool: list[str], into: list[str]) -> str:
        value = self.rng.choice([p for p in pool if p not in into] or pool)
        if value not in into:
            into.append(value)
        return value

    def company(self) -> str:
        return self._pick(COMPANIES, self.organisations)

    def agency(self) -> str:
        return self._pick(AGENCIES, self.organisations)

    def person(self) -> str:
        return self._pick(PEOPLE, self.people)

    def place(self) -> str:
        return self._pick(PLACES, self.places)

    def date(self) -> str:
        return f"{self.rng.randint(1, 28)} {self.rng.choice(MONTHS)} {self.rng.choice([2026, 2027])}"

    def amount(self) -> str:
        return f"USD {self.rng.choice([45, 120, 250, 480, 750, 900])} million"

    def quote(self) -> str:
        return f'"{self.rng.choice(QUOTES)}," said {self.person()}, {self.rng.choice(ROLES)}.'

    def sentences(self, shared: list[str], holdout_only: list[str], count: int) -> list[str]:
        pool = shared + (holdout_only if self.holdout else [])
        return [self.fill(t) for t in self.rng.sample(pool, min(count, len(pool)))]

    def fill(self, template: str) -> str:
        out = template
        for token, make in (
            ("{company}", self.company),
            ("{target}", self.company),
            ("{agency}", self.agency),
            ("{person}", self.person),
            ("{place}", self.place),
            ("{date}", self.date),
            ("{amount}", self.amount),
        ):
            while token in out:
                out = out.replace(token, make(), 1)
        return out


QUOTES = [
    "We are confident in the path ahead",
    "This is an important step for our stakeholders",
    "We will continue to cooperate fully",
    "Our priorities remain unchanged",
]

# Per event type: phrasings the training corpus and the golden set share, and phrasings only the golden set uses.
# The second list says the same things in other words, so it tests whether the classifier learned more than whole
# sentences. Sentences that contain a rule phrase of ``event-rules-v1`` are decided by the rules; the others are not.
TEMPLATES: dict[str, tuple[list[str], list[str]]] = {
    "REGULATION_PUBLISHED": (
        [
            "The {agency} today published a final rule on transaction reporting.",
            "The {agency} adopts amendments to its record-keeping requirements for investment firms.",
            "The effective date of the new requirements is {date}, and the compliance date follows six months later.",
            "The notice of proposed rulemaking was open for comment until {date}.",
            "Firms operating in {place} must update their reporting systems before the compliance date.",
            "The {agency} issued regulatory technical standards on liquidity management.",
            "The proposed rule would require monthly disclosure of short positions.",
            "The amendments revise the Code of Federal Regulations to shorten the settlement cycle.",
            "New obligations for reporting firms take effect on {date}, the {agency} said.",
            "The {agency} set out guidance that trading venues must follow from {date}.",
            "Supervisors in {place} will apply the updated framework to all authorised firms.",
            "Regulated firms must comply with the new reporting requirements by {date}.",
        ],
        [
            "Under requirements set out by the {agency}, authorised firms must report positions from {date}.",
            "The updated framework for trading venues in {place} will take effect on {date}.",
            "The {agency} said its guidance on record-keeping obligations applies to all regulated firms.",
        ],
    ),
    "IPO_FILED": (
        [
            "{company} today filed a registration statement on Form S-1 for its initial public offering.",
            "{company} intends to list its ordinary shares on the exchange in {place}.",
            "The underwriters have an option to purchase additional shares, according to the prospectus.",
            "The proposed offering price range will be set out in a later amendment.",
            "{company} expects to raise approximately {amount} in the initial public offering.",
            "The registration statement has not yet become effective.",
            "{company} plans to go public later this year, people at the company confirmed on {date}.",
            "{company} is preparing a stock market debut in {place} that could raise {amount}.",
            "Shares of {company} are expected to begin trading after the flotation on {date}.",
            "{company} will offer new shares to investors when it lists on the exchange.",
        ],
        [
            "{company} could raise {amount} when its shares begin trading in {place}.",
            "A stock market flotation of {company} is planned for {date}.",
            "{company} confirmed that it plans to go public and offer shares to investors.",
        ],
    ),
    "ACQUISITION_ANNOUNCED": (
        [
            "{company} has entered into a definitive agreement to acquire {target}.",
            "{company} agreed to acquire {target} in an all-cash transaction valued at {amount}.",
            "Shareholders of {target} will receive the merger consideration per share in cash.",
            "The transaction is expected to close after approval by the {agency}.",
            "The boards of both companies approved the agreement and plan of merger on {date}.",
            "{company} launched a tender offer for all outstanding shares of {target}.",
            "{company} will buy {target} for {amount}, the companies said on {date}.",
            "{company} is to combine with {target}, creating a group based in {place}.",
            "The takeover of {target} by {company} was announced in {place} on {date}.",
            "{company} said the purchase of {target} will be paid for in cash and shares.",
        ],
        [
            "{company} said it will buy {target}, a group based in {place}.",
            "The companies announced the takeover on {date}; {company} will pay {amount} for {target}.",
            "{target} is to combine with {company} after the purchase is approved.",
        ],
    ),
    "COMPLIANCE_DISCLOSURE": (
        [
            "{company} disclosed on Form 8-K that management identified a material weakness in internal control.",
            "{company} received a Wells Notice from the staff of the {agency}.",
            "{company} agreed to a consent order with the {agency} and will pay a civil penalty of {amount}.",
            "The {agency} issued a cease-and-desist order against {company}.",
            "{company} announced a restatement of its financial statements for the prior two years.",
            "{company} received a subpoena from the {agency} relating to its sales practices.",
            "The auditors of {company} raised substantial doubt about its ability to continue as a going concern.",
            "{company} was fined {amount} by the {agency} for reporting failures at its {place} branch.",
            "{company} settled charges brought by the {agency} over lapses in its controls.",
            "The {agency} opened an inquiry into trading by {company} on {date}.",
        ],
        [
            "The {agency} fined {company} {amount} over failures in its controls.",
            "{company} said it settled charges with the {agency} relating to reporting lapses.",
            "An inquiry by the {agency} into {company} was opened on {date}.",
        ],
    ),
    "OTHER": (
        [
            "{company} reported quarterly revenue of {amount}, up from the prior year.",
            "{company} appointed {person} as {role} with effect from {date}.",
            "{company} opened a new office in {place}.",
            "{company} declared a quarterly dividend payable on {date}.",
            "{company} will present at an investor conference in {place} on {date}.",
            "{company} launched a new product line for commercial customers.",
            "{company} published its annual sustainability report.",
            "{company} renewed its sponsorship of a community programme in {place}.",
            "Staff of {company} moved to new premises in {place} on {date}.",
        ],
        [
            "{company} said revenue for the quarter was {amount}.",
            "A new office of {company} in {place} opened on {date}.",
        ],
    ),
}


def make_document(rng: random.Random, event_type: str, doc_id: str, *, holdout: bool) -> Document:
    builder = _Builder(rng, holdout)
    shared, holdout_only = TEMPLATES[event_type]
    if holdout and rng.random() < 0.5:
        # Half of the golden documents use only phrasings the training corpus never sees.
        body = builder.sentences(holdout_only, [], rng.randint(2, 3))
    else:
        body = builder.sentences(shared, holdout_only, rng.randint(2, 4))
    body = [s.replace("{role}", rng.choice(ROLES)) for s in body]
    if rng.random() < 0.6:
        body.append(builder.quote())
    if rng.random() < 0.4:
        body.insert(0, f"{builder.place()}, {builder.date()}.")
    return Document(doc_id, event_type, " ".join(body), builder.organisations, builder.people, builder.places)


def corpus(seed: int, counts: dict[str, int], *, holdout: bool, prefix: str) -> list[Document]:
    # A seeded generator of test data, not a security decision.
    rng = random.Random(seed)  # noqa: S311
    documents = [
        make_document(rng, event_type, f"{prefix}-{event_type.lower()}-{i:03d}", holdout=holdout)
        for event_type, count in counts.items()
        for i in range(count)
    ]
    return documents


def golden() -> list[Document]:
    return corpus(GOLDEN_SEED, GOLDEN_COUNTS, holdout=True, prefix="golden")


def main() -> None:
    GOLDEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps(d.to_json(), ensure_ascii=False, sort_keys=True) for d in golden()]
    GOLDEN_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"{GOLDEN_PATH}: {len(lines)} documents ({GENERATOR_VERSION}, seed {GOLDEN_SEED})")


if __name__ == "__main__":
    main()
