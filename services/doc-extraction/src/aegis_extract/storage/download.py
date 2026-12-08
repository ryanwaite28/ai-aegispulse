"""Download of a raw object through the presigned URL the Files service issued (FR-DOC-01: no bucket credentials
here). The body is streamed: its SHA-256 covers every byte, only the leading ``keep_bytes`` stay in memory, and a
body larger than ``max_bytes`` is refused. With ``spool_bytes`` the body is also written to a file under the
temporary directory for a parser (FR-DOC-02); a body larger than that is hashed to the end but its file is dropped.
The URL is a secret and never appears in errors or logs."""

import asyncio
import hashlib
import os
import tempfile
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlsplit

import httpx

from aegis_extract.service.process_file import Downloaded
from aegis_platform.errors import PermanentError, TransientError


def _open_spool() -> tuple[BinaryIO, Path]:
    """A new file only this service's user can read (mkstemp: mode 0600), under the temporary directory."""
    handle, name = tempfile.mkstemp(prefix="aegis-doc-")
    return os.fdopen(handle, "wb"), Path(name)


def _close_spool(spool: BinaryIO | None, path: Path | None, keep: bool) -> None:
    if spool is not None:
        spool.close()
    if path is not None and not keep:
        path.unlink(missing_ok=True)


class PresignedDownloader:
    def __init__(
        self, allowed_host: str, *, timeout_s: float = 60.0, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._allowed_host = allowed_host
        self._http = httpx.AsyncClient(timeout=httpx.Timeout(timeout_s), transport=transport, follow_redirects=False)

    async def close(self) -> None:
        await self._http.aclose()

    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int, spool_bytes: int = 0) -> Downloaded:
        if urlsplit(url).netloc != self._allowed_host:
            raise PermanentError("DOWNLOAD_HOST_NOT_ALLOWED", "the download URL does not point at the object store")
        spool, path = await asyncio.to_thread(_open_spool) if spool_bytes > 0 else (None, None)
        try:
            head, size, sha256, complete = await self._stream(url, keep_bytes, max_bytes, spool_bytes, spool)
        except BaseException:
            await asyncio.to_thread(_close_spool, spool, path, False)
            raise
        await asyncio.to_thread(_close_spool, spool, path, complete)
        return Downloaded(head, size, sha256, path if complete else None)

    async def _stream(
        self, url: str, keep_bytes: int, max_bytes: int, spool_bytes: int, spool: BinaryIO | None
    ) -> tuple[bytes, int, str, bool]:
        digest = hashlib.sha256()
        head = bytearray()
        size = 0
        try:
            async with self._http.stream("GET", url) as response:
                if response.status_code >= 500 or response.status_code in (408, 429):
                    raise TransientError("OBJECT_STORE_UNAVAILABLE", f"download answered {response.status_code}")
                if response.status_code != 200:
                    raise PermanentError("DOWNLOAD_REJECTED", f"download answered {response.status_code}")
                async for part in response.aiter_bytes():
                    size += len(part)
                    if size > max_bytes:
                        raise PermanentError("FILE_TOO_LARGE", "the object is larger than the accepted maximum")
                    digest.update(part)
                    if len(head) < keep_bytes:
                        head += part[: keep_bytes - len(head)]
                    if spool is not None and size <= spool_bytes:
                        await asyncio.to_thread(spool.write, part)
        except httpx.TimeoutException as e:
            raise TransientError("OBJECT_STORE_UNAVAILABLE", "download timed out") from e
        except httpx.TransportError as e:
            raise TransientError("OBJECT_STORE_UNAVAILABLE", "object store unreachable") from e
        return bytes(head), size, digest.hexdigest(), spool is not None and size <= spool_bytes
