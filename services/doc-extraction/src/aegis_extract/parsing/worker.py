"""The parser child process (FR-DOC-02): ``python -m aegis_extract.parsing.worker <pdf|html> <input> <output>``.

It reads one untrusted document and writes one JSON result file. It is started without the service's environment (no
credentials), limits its own address space before it touches the document, and is killed by its parent at the
deadline. Exit code 0 means the result file is complete; anything else is reported as ``PARSER_FAILED``.
"""

import contextlib
import json
import resource
import sys
from pathlib import Path

from aegis_extract.domain.parsing import ParsedDocument, Parser

ADDRESS_SPACE_BYTES = 1024 * 1024 * 1024
USAGE = 2


def _limit_memory() -> None:
    # Not every platform enforces RLIMIT_AS (macOS workstations refuse it); the container does.
    with contextlib.suppress(ValueError, OSError):
        resource.setrlimit(resource.RLIMIT_AS, (ADDRESS_SPACE_BYTES, ADDRESS_SPACE_BYTES))


def parse(kind: Parser, source: Path) -> ParsedDocument:
    if kind is Parser.PDF:
        from aegis_extract.parsing.ocr import TesseractEngine
        from aegis_extract.parsing.pdf import parse_pdf

        return parse_pdf(source, TesseractEngine())
    if kind is Parser.HTML:
        from aegis_extract.parsing.html import html_text

        return ParsedDocument(Parser.HTML, html_text(source.read_bytes()))
    raise ValueError(f"no child parser for {kind.value}")


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        return USAGE
    _limit_memory()
    document = parse(Parser(argv[0]), Path(argv[1]))
    Path(argv[2]).write_text(json.dumps(document.to_json()), encoding="utf-8")
    return 0


if __name__ == "__main__":  # pragma: no cover - exercised through the runner's tests
    sys.exit(main(sys.argv[1:]))
