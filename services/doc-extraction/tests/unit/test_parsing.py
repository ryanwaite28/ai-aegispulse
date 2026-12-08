"""FR-DOC-02: the PDF and HTML parsers, the OCR fallback, the parser child process, and the golden documents."""

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from aegis_extract.domain import text
from aegis_extract.domain.parsing import MAX_OCR_PAGES, ParsedDocument, Parser, Skip, needs_ocr, parser_for, spool_limit
from aegis_extract.parsing import worker
from aegis_extract.parsing.html import html_text
from aegis_extract.parsing.pdf import parse_pdf
from aegis_extract.parsing.runner import SubprocessParser
from aegis_extract.parsing.worker import main as worker_main

GOLDEN = Path(__file__).resolve().parents[1] / "fixtures" / "golden"
PAGE_ONE = [
    "AEGIS HOLDINGS INC. - CURRENT REPORT",
    "On 4 December 2026 the company agreed to acquire Borealis Analytics Ltd.",
    "The acquisition is subject to regu-",
    "latory approval in two jurisdictions.",
]
PAGE_TWO = ["Item 8.01 Other Events", "The board approved a share repurchase programme of up to USD 250 million."]


def build_pdf(pages: list[list[str]], *, encrypted: bool = False) -> bytes:
    """A small, valid PDF with one text line per entry (Helvetica 12 pt). Deterministic: no dates, no ids."""
    objects: list[bytes] = []
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(len(pages)))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode())
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i, lines in enumerate(pages):
        escaped = [line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") for line in lines]
        stream = ("BT /F1 12 Tf 72 720 Td 16 TL " + " ".join(f"({line}) Tj T*" for line in escaped) + " ET").encode()
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> "
            f"/Contents {5 + 2 * i} 0 R >>".encode()
        )
        objects.append(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream))
    trailer = f"/Size {len(objects) + 1} /Root 1 0 R"
    if encrypted:
        # A standard security handler whose owner and user entries match no password: readers must refuse it.
        objects.append(b"<< /Filter /Standard /V 1 /R 2 /O <" + b"11" * 32 + b"> /U <" + b"22" * 32 + b"> /P -44 >>")
        trailer = f"/Size {len(objects) + 1} /Root 1 0 R /Encrypt {len(objects)} 0 R /ID [<{'ab' * 16}> <{'ab' * 16}>]"
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += f"trailer\n<< {trailer} >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


class FakeOcr:
    def __init__(self, reads: str = "Scanned page text recognised by the engine, long enough to count.") -> None:
        self.reads, self.calls = reads, 0

    def read(self, image: Any) -> str:
        self.calls += 1
        assert image.size[0] > 1000  # a rendered page at 200 dpi, not a thumbnail
        return self.reads


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


# --- domain rules ----------------------------------------------------------------------------------------------------
def test_fr_doc_02_dehyphenation_joins_only_broken_words() -> None:
    assert text.normalize("subject to regu-\nlatory approval") == "subject to regulatory approval"
    assert text.normalize("a well-\nKnown issuer") == "a well-\nKnown issuer"  # a capital starts a new word
    assert text.normalize("filed 2026-\n12-04") == "filed 2026-\n12-04"  # not a word
    assert text.normalize("risk -\nreturn") == "risk -\nreturn"  # a dash between words, not inside one
    assert text.normalize("co-\n  operation  ") == "cooperation"  # the line's indentation does not prevent it


def test_fr_doc_02_the_text_limit_never_cuts_inside_a_character() -> None:
    assert text.limit("abc", 10) == ("abc", False)
    assert text.limit("aé" * 4, 4) == ("aé" + "a", True)  # "é" is two bytes; the fourth byte would split one


@pytest.mark.parametrize(
    ("content_type", "parser", "spool"),
    [
        ("text/plain", Parser.TEXT, 0),
        ("text/csv", Parser.TEXT, 0),
        ("application/json", Parser.JSON, 0),
        ("application/pdf", Parser.PDF, 64 * 1024 * 1024),
        ("text/html", Parser.HTML, 8 * 1024 * 1024),
    ],
)
def test_fr_doc_02_every_accepted_content_type_has_a_parser(content_type: str, parser: Parser, spool: int) -> None:
    assert parser_for(content_type) is parser
    assert spool_limit(parser) == spool


def test_fr_doc_02_parse_quality_is_the_share_of_pages_with_text() -> None:
    assert ParsedDocument(Parser.PDF, "some text", pages=4, pages_with_text=3).quality == 0.75
    assert ParsedDocument(Parser.PDF, "", pages=4).quality == 0.0
    assert ParsedDocument(Parser.HTML, "text").quality == 1.0
    assert ParsedDocument.without_text(Parser.PDF, Skip.DOCUMENT_ENCRYPTED).quality == 0.0
    assert needs_ocr("  short  ")
    assert not needs_ocr("x" * 50)


def test_fr_doc_02_a_parser_result_round_trips_and_anything_else_is_rejected() -> None:
    document = ParsedDocument(Parser.PDF, "t", 3, 2, 1, 1)
    assert ParsedDocument.from_json(document.to_json()) == document
    skipped = ParsedDocument.without_text(Parser.HTML, Skip.DOCUMENT_UNREADABLE)
    assert ParsedDocument.from_json(json.loads(json.dumps(skipped.to_json()))) == skipped
    good = document.to_json()
    wrong: list[Any] = [{}, [], good | {"extra": 1}, good | {"pages": -1}, good | {"text": 5}, good | {"pages": True}]
    for bad in wrong:
        with pytest.raises(ValueError, match="unexpected parser result"):
            ParsedDocument.from_json(bad)


# --- PDF -------------------------------------------------------------------------------------------------------------
def test_fr_doc_02_pdf_text_is_read_page_by_page_without_ocr(tmp_path: Path) -> None:
    source = tmp_path / "filing.pdf"
    source.write_bytes(build_pdf([PAGE_ONE, PAGE_TWO]))
    ocr = FakeOcr()
    document = parse_pdf(source, ocr)
    assert (document.pages, document.pages_with_text, document.ocr_pages, ocr.calls) == (2, 2, 0, 0)
    assert document.quality == 1.0
    body = text.normalize(document.text)
    assert "subject to regulatory approval in two jurisdictions." in body  # de-hyphenated across the line end
    assert body.index("Borealis Analytics") < body.index("Item 8.01")  # page order kept


def test_fr_doc_02_a_scanned_pdf_triggers_the_ocr_path(tmp_path: Path) -> None:
    source = tmp_path / "scan.pdf"
    source.write_bytes(build_pdf([PAGE_ONE, ["p. 2"], []]))  # pages two and three yield under 50 characters
    ocr = FakeOcr()
    document = parse_pdf(source, ocr)
    assert ocr.calls == 2
    assert (document.pages, document.pages_with_text, document.ocr_pages, document.ocr_pages_skipped) == (3, 3, 2, 0)
    assert document.text.count("Scanned page text recognised") == 2


def test_fr_doc_02_ocr_stops_at_fifty_pages_and_counts_the_rest(tmp_path: Path) -> None:
    source = tmp_path / "long-scan.pdf"
    source.write_bytes(build_pdf([[] for _ in range(MAX_OCR_PAGES + 3)]))
    ocr = FakeOcr()
    document = parse_pdf(source, ocr)
    assert ocr.calls == MAX_OCR_PAGES == 50
    assert (document.pages, document.ocr_pages, document.ocr_pages_skipped) == (53, 50, 3)
    assert document.quality == round(50 / 53, 4)


def test_fr_doc_02_a_page_ocr_cannot_read_keeps_what_was_extracted(tmp_path: Path) -> None:
    source = tmp_path / "blank.pdf"
    source.write_bytes(build_pdf([["p. 1"], []]))
    document = parse_pdf(source, FakeOcr(reads=""))
    assert (document.text, document.pages_with_text, document.ocr_pages) == ("p. 1", 1, 2)
    without_engine = parse_pdf(source, None)
    assert (without_engine.ocr_pages, without_engine.ocr_pages_skipped) == (0, 2)


@pytest.mark.parametrize(
    ("content", "reason"),
    [
        (build_pdf([PAGE_ONE], encrypted=True), Skip.DOCUMENT_ENCRYPTED),
        (b"%PDF-1.4\nthis is not a document", Skip.DOCUMENT_UNREADABLE),
        (b"", Skip.DOCUMENT_UNREADABLE),
    ],
)
def test_fr_doc_02_an_unparseable_pdf_is_reported_not_raised(tmp_path: Path, content: bytes, reason: Skip) -> None:
    source = tmp_path / "bad.pdf"
    source.write_bytes(content)
    document = parse_pdf(source, FakeOcr())
    assert (document.skipped, document.text, document.quality) == (reason, "", 0.0)


# --- HTML ------------------------------------------------------------------------------------------------------------
def test_fr_doc_02_html_drops_script_and_style() -> None:
    page = (
        b"<!doctype html><html><head><title>Notice</title><style>p{color:red}</style>"
        b"<script>var secret='token'</script></head><body><!-- internal note --><h1>Final <em>Rule</em></h1>"
        b"<p>Reporting is due <b>quarterly</b>.</p><noscript>enable scripts</noscript><template><p>draft</p></template>"
        b"<ul><li>Scope</li><li>Penalties</li></ul><table><tr><td>Fee</td><td>USD 500</td></tr></table>"
        b'<div onclick="steal()">Contact<br>the registrar</div></body></html>'
    )
    body = text.normalize(html_text(page))
    assert body == "Final Rule\nReporting is due quarterly.\nScope\nPenalties\n\nFee USD 500\n\nContact\nthe registrar"
    for unwanted in ("secret", "color", "internal note", "enable scripts", "draft", "steal", "<", "Notice"):
        assert unwanted not in body


def test_fr_doc_02_html_without_a_body_or_with_broken_markup_still_yields_text() -> None:
    assert html_text(b"") == ""
    assert text.normalize(html_text(b"<p>unclosed <b>markup<p>next")) == "unclosed markup\nnext"


# --- golden documents ------------------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("name", "sha256"),
    [
        ("filing-text.pdf", "0c896d9044cf50f59f0f0a1a80601b6839f84db9e7963885a9226e6644551217"),
        ("notice.html", "406fa783e10bac199c5ec48018a1fa4a2f73b718d197d786f84a2796907a690e"),
    ],
)
def test_fr_doc_02_golden_documents_have_the_expected_text_hash(name: str, sha256: str) -> None:
    source = GOLDEN / name
    raw = parse_pdf(source, None).text if name.endswith(".pdf") else html_text(source.read_bytes())
    assert digest(text.normalize(raw)) == sha256


@pytest.mark.skipif(shutil.which("tesseract") is None, reason="needs the tesseract binary (present in the image)")
def test_fr_doc_02_tesseract_reads_the_scanned_golden_pdf() -> None:
    from aegis_extract.parsing.ocr import TesseractEngine

    document = parse_pdf(GOLDEN / "filing-scanned.pdf", TesseractEngine())
    body = text.normalize(document.text)
    assert (document.pages, document.ocr_pages, document.quality) == (2, 2, 1.0)
    for phrase in ("NOTICE OF ENFORCEMENT ACTION", "Borealis Analytics", "civil penalty"):
        assert phrase in body


def test_fr_doc_02_the_scanned_golden_pdf_has_no_text_layer() -> None:
    document = parse_pdf(GOLDEN / "filing-scanned.pdf", None)
    assert (document.pages, document.pages_with_text, document.ocr_pages_skipped, document.text) == (2, 0, 2, "")


# --- the child process -----------------------------------------------------------------------------------------------
def test_fr_doc_02_the_worker_writes_one_result_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # The limit is replaced here: applied in this process it would bind every later test (it cannot be raised again).
    limited: list[bool] = []
    monkeypatch.setattr(worker, "_limit_memory", lambda: limited.append(True))
    source, output = tmp_path / "notice.html", tmp_path / "out.json"
    source.write_bytes(b"<p>Final rule</p><script>x()</script>")
    assert worker_main(["html", str(source), str(output)]) == 0
    assert limited == [True]  # before the document is read
    assert ParsedDocument.from_json(json.loads(output.read_text())).text.strip() == "Final rule"
    assert worker_main(["html", str(source)]) == 2  # usage
    assert limited == [True]
    not_a_child_parser = ["text", str(source), str(output)]
    with pytest.raises(ValueError, match="no child parser"):
        worker_main(not_a_child_parser)


@pytest.mark.skipif(sys.platform != "linux", reason="RLIMIT_AS is enforced on Linux (the container), not on macOS")
def test_fr_doc_02_the_worker_limits_its_own_address_space() -> None:
    code = (
        "import resource; from aegis_extract.parsing import worker; worker._limit_memory();"
        "print(resource.getrlimit(resource.RLIMIT_AS)[0])"
    )
    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True, timeout=60)  # noqa: S603
    assert int(done.stdout) == worker.ADDRESS_SPACE_BYTES


async def test_fr_doc_02_the_runner_parses_in_a_child_process(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SERVICE_CLIENT_SECRET", "must-not-reach-the-child")
    source = tmp_path / "filing.pdf"
    source.write_bytes(build_pdf([PAGE_ONE, PAGE_TWO]))
    document = await SubprocessParser().parse(Parser.PDF, source)
    assert (document.parser, document.pages, document.skipped) == (Parser.PDF, 2, None)
    assert "Borealis Analytics" in document.text
    assert sorted(p.name for p in tmp_path.iterdir()) == ["filing.pdf"]  # the result file is gone

    probe = tmp_path / "probe.py"
    probe.write_text(
        "import json, os, sys\n"
        "leaked = sorted(k for k in os.environ if 'SECRET' in k or 'AMQP' in k or 'S3_' in k)\n"
        "json.dump({'parser': 'html', 'text': ','.join(leaked) or 'clean', 'pages': 0, 'pagesWithText': 0,\n"
        "           'ocrPages': 0, 'ocrPagesSkipped': 0, 'skipped': None}, open(sys.argv[3], 'w'))\n"
    )
    seen = await SubprocessParser(command=[sys.executable, str(probe)]).parse(Parser.HTML, source)
    assert seen.text == "clean"  # no credential of the service is in the child's environment


@pytest.mark.parametrize(
    "script",
    [
        "import sys; sys.exit(3)",  # the parser crashed
        "import os, signal; os.kill(os.getpid(), signal.SIGKILL)",  # killed, as by a memory limit
        "import sys; open(sys.argv[3], 'w').write('{not json')",  # exit 0 without a usable result
        "import sys; open(sys.argv[3], 'w').write('{\"parser\": \"pdf\"}')",  # a result of the wrong shape
    ],
)
async def test_fr_doc_02_a_failing_parser_child_is_reported_as_parser_failed(tmp_path: Path, script: str) -> None:
    source = tmp_path / "doc.pdf"
    source.write_bytes(b"x")
    document = await SubprocessParser(command=[sys.executable, "-c", script]).parse(Parser.PDF, source)
    assert (document.skipped, document.text) == (Skip.PARSER_FAILED, "")
    assert sorted(p.name for p in tmp_path.iterdir()) == ["doc.pdf"]


async def test_fr_doc_05_the_parser_child_is_killed_at_the_deadline(tmp_path: Path) -> None:
    source, pid_file = tmp_path / "doc.pdf", tmp_path / "pid"
    source.write_bytes(b"x")
    # The child starts a grandchild (as Tesseract would be) and both hang.
    script = (
        "import subprocess, sys, time, os\n"
        "g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'])\n"
        f"open({str(pid_file)!r}, 'w').write(f'{{os.getpid()}} {{g.pid}}')\n"
        "time.sleep(600)\n"
    )
    runner = SubprocessParser(command=[sys.executable, "-c", script])
    task = asyncio.ensure_future(runner.parse(Parser.PDF, source))
    for _ in range(100):
        if pid_file.exists() and len(pid_file.read_text().split()) == 2:
            break
        await asyncio.sleep(0.05)
    child, grandchild = (int(p) for p in pid_file.read_text().split())
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(task, 0.05)  # cancels the parse, as the use case's budget does

    def gone(pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False

    for _ in range(100):
        if gone(child) and gone(grandchild):
            break
        await asyncio.sleep(0.05)
    assert gone(child)
    assert gone(grandchild)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["doc.pdf", "pid"]
