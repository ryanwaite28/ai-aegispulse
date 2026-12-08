"""Download of a raw object through the presigned URL the Files service issued (FR-DOC-01: no bucket credentials
here). The body is streamed: its SHA-256 covers every byte, only the leading ``keep_bytes`` stay in memory, and a
body larger than ``max_bytes`` is refused. The URL is a secret and never appears in errors or logs."""

import hashlib
from urllib.parse import urlsplit

import httpx

from aegis_extract.service.process_file import Downloaded
from aegis_platform.errors import PermanentError, TransientError


class PresignedDownloader:
    def __init__(
        self, allowed_host: str, *, timeout_s: float = 60.0, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._allowed_host = allowed_host
        self._http = httpx.AsyncClient(timeout=httpx.Timeout(timeout_s), transport=transport, follow_redirects=False)

    async def close(self) -> None:
        await self._http.aclose()

    async def fetch(self, url: str, *, keep_bytes: int, max_bytes: int) -> Downloaded:
        if urlsplit(url).netloc != self._allowed_host:
            raise PermanentError("DOWNLOAD_HOST_NOT_ALLOWED", "the download URL does not point at the object store")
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
        except httpx.TimeoutException as e:
            raise TransientError("OBJECT_STORE_UNAVAILABLE", "download timed out") from e
        except httpx.TransportError as e:
            raise TransientError("OBJECT_STORE_UNAVAILABLE", "object store unreachable") from e
        return Downloaded(bytes(head), size, digest.hexdigest())
