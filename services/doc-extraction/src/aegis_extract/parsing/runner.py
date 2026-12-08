"""Runs the parser child process for one document and returns its result (FR-DOC-02, FR-DOC-05).

The child is its own session, so its descendants (Tesseract) are killed with it. When the caller is cancelled, which
is how the use case's 120 s budget ends, the whole group is killed before the cancellation continues. The child's
environment holds only what it needs to start: no service credentials reach the code that reads untrusted documents.
"""

import asyncio
import contextlib
import json
import os
import signal
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path

from aegis_extract.domain.parsing import ParsedDocument, Parser, Skip
from aegis_platform.logging import get_logger

log = get_logger(__name__)
_PASSED_ENVIRONMENT = ("PATH", "TMPDIR", "TESSDATA_PREFIX", "LANG", "LC_ALL", "PYTHONPATH")
WORKER = ("-m", "aegis_extract.parsing.worker")


class SubprocessParser:
    def __init__(self, *, command: Sequence[str] | None = None) -> None:
        self._command = tuple(command) if command is not None else (sys.executable, *WORKER)

    async def parse(self, parser: Parser, source: Path) -> ParsedDocument:
        handle, name = tempfile.mkstemp(prefix="aegis-parse-", suffix=".json", dir=source.parent)
        os.close(handle)
        output = Path(name)
        try:
            code = await self._run(parser, source, output)
            if code != 0:
                log.warning("parser exited abnormally", parser=parser.value, exitCode=code)
                return ParsedDocument.without_text(parser, Skip.PARSER_FAILED)
            try:
                return ParsedDocument.from_json(json.loads(await asyncio.to_thread(output.read_text, "utf-8")))
            except (ValueError, OSError):
                log.warning("parser result unreadable", parser=parser.value)
                return ParsedDocument.without_text(parser, Skip.PARSER_FAILED)
        finally:
            output.unlink(missing_ok=True)

    async def _run(self, parser: Parser, source: Path, output: Path) -> int:
        environment = {k: v for k, v in os.environ.items() if k in _PASSED_ENVIRONMENT}
        environment["OMP_THREAD_LIMIT"] = "1"  # Tesseract: one thread per page, two documents share the CPU limit
        process = await asyncio.create_subprocess_exec(
            *self._command,
            parser.value,
            str(source),
            str(output),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            env=environment,
            start_new_session=True,
        )
        try:
            return await process.wait()
        except asyncio.CancelledError:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await asyncio.shield(process.wait())
            raise
