"""The ad-hoc filings of the golden set as files (FR-EVAL-01: ad-hoc filings as PDF, HTML and CSV).

The 20 ``COMPLIANCE_DISCLOSURE`` documents of ``eval/golden/extraction/v1`` are rendered in turn as a PDF with a text
layer, an HTML page and a CSV of numbered sentences, so the evaluation reads them through doc-extraction's parsers
before extracting. Their expected labels are the source document's. Deterministic: the same documents give the same
bytes on every machine (no timestamps, no random ids).

    uv run python -m eval.runner.render_filings           # rewrite eval/golden/filings/v1
    uv run python -m eval.runner.render_filings --check   # exit 1 when the committed files differ
"""

import csv
import html
import io
import json
import sys
import textwrap
from dataclasses import dataclass
from pathlib import Path

GOLDEN = Path(__file__).resolve().parents[1] / "golden"
SOURCE = GOLDEN / "extraction" / "v1" / "documents.jsonl"
FILINGS = GOLDEN / "filings" / "v1"
AD_HOC = "COMPLIANCE_DISCLOSURE"
FORMATS = ("pdf", "html", "csv")
CONTENT_TYPES = {"pdf": "application/pdf", "html": "text/html", "csv": "text/csv"}
LINE_CHARS = 90
LEADING = 14


@dataclass(frozen=True, slots=True)
class Filing:
    id: str
    source_id: str
    format: str
    data: bytes

    @property
    def name(self) -> str:
        return f"{self.id}.{self.format}"


def _pdf_string(line: str) -> bytes:
    escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    return escaped.encode("latin-1", errors="replace")


def pdf(title: str, text: str) -> bytes:
    """A one-page PDF 1.4 with a Helvetica text layer: the title, then the text wrapped at 90 characters."""
    lines = [title, "", *textwrap.wrap(text, LINE_CHARS)]
    stream = b"BT /F1 10 Tf %d TL 56 750 Td\n" % LEADING
    stream += b"".join(b"(" + _pdf_string(line) + b") Tj T*\n" for line in lines) + b"ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >>"
        b" /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


def _sentences(text: str) -> list[str]:
    return [s.strip() + "." for s in text.split(". ") if s.strip()]


def page(title: str, text: str) -> bytes:
    """An HTML page with navigation and a script around the filing, which the parser must drop."""
    paragraphs = "".join(f"<p>{html.escape(s)}</p>" for s in _sentences(text.rstrip(".")))
    return (
        "<!doctype html><html><head><title>Filing</title><style>p{margin:0}</style></head><body>"
        '<nav><a href="/">Home</a></nav><script>var tracking = 1;</script>'
        f"<main><h1>{html.escape(title)}</h1>{paragraphs}</main></body></html>\n"
    ).encode()


def table(title: str, text: str) -> bytes:
    """A CSV of the filing: a header row, the title, then one numbered sentence per row."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(["section", "text"])
    writer.writerow(["title", title])
    for number, sentence in enumerate(_sentences(text.rstrip(".")), start=1):
        writer.writerow([str(number), sentence])
    return out.getvalue().encode()


def filings(source: Path = SOURCE) -> list[Filing]:
    documents = [json.loads(line) for line in source.read_text().splitlines()]
    ad_hoc = [d for d in documents if d["eventType"] == AD_HOC]
    rendered: list[Filing] = []
    for index, document in enumerate(ad_hoc):
        kind = FORMATS[index % len(FORMATS)]
        filing_id = document["id"].replace("golden-", "filing-")
        title = f"Ad-hoc disclosure {index + 1:02d}"
        render = {"pdf": pdf, "html": page, "csv": table}[kind]
        rendered.append(Filing(filing_id, document["id"], kind, render(title, document["text"])))
    return rendered


def main(argv: list[str]) -> int:
    check = argv[1:] == ["--check"]
    expected = {f.name: f.data for f in filings()}
    if check:
        committed = {p.name: p.read_bytes() for p in FILINGS.glob("*") if p.is_file()}
        if committed != expected:
            print("render_filings: eval/golden/filings/v1 differs from its generator; run without --check")
            return 1
        print(f"render_filings: {len(expected)} filings match")
        return 0
    FILINGS.mkdir(parents=True, exist_ok=True)
    for stale in FILINGS.glob("*"):
        if stale.name not in expected:
            stale.unlink()
    for name, data in expected.items():
        (FILINGS / name).write_bytes(data)
    print(f"render_filings: wrote {len(expected)} filings to {FILINGS}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
