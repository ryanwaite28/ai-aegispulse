"""Typed access to the Files service's processing actions (§5.7: the only Files actions this runtime may call)."""

from collections.abc import Mapping
from typing import Any

from aegis_platform.errors import TransientError
from aegis_platform.service_client import InternalServiceClient


class FilesClient:
    def __init__(self, client: InternalServiceClient) -> None:
        self._client = client

    async def mark_processing(self, file_id: str, extractor_version: str) -> Mapping[str, Any]:
        data = await self._client.invoke(
            "markProcessing", {"fileId": file_id, "extractorVersion": extractor_version}, idempotent=True
        )
        if not isinstance(data, dict):
            raise TransientError("DEPENDENCY_UNAVAILABLE", "files.markProcessing sent no file")
        return data

    async def internal_download_url(self, file_id: str) -> str:
        data = await self._client.invoke("getInternalDownloadUrl", {"fileId": file_id}, idempotent=True)
        url = data.get("url") if isinstance(data, dict) else None
        if not isinstance(url, str) or not url:
            raise TransientError("DEPENDENCY_UNAVAILABLE", "files.getInternalDownloadUrl sent no URL")
        return url

    async def record_result(self, payload: Mapping[str, Any]) -> None:
        # idempotent by (fileId, extractorVersion) in Files (FR-FILE-06), so a transient failure may be repeated
        await self._client.invoke("recordExtractionResult", payload, idempotent=True)

    async def record_failure(self, file_id: str, reason: str, retryable: bool) -> None:
        await self._client.invoke(
            "recordProcessingFailure", {"fileId": file_id, "reason": reason, "retryable": retryable}, idempotent=True
        )
