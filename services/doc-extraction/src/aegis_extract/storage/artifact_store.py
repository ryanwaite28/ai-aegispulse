"""Writes to this service's object-store prefix (§5.7: ``artifacts/*`` write only; §7 bucket
``aegispulse-{env}-artifacts``). boto3 is synchronous, so each call runs in a worker thread."""

import asyncio
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError

from aegis_platform.errors import TransientError


class S3ArtifactStore:
    def __init__(self, s3: Any, bucket: str) -> None:
        self._s3 = s3
        self._bucket = bucket

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        if not key.startswith("artifacts/"):
            raise ValueError("artifact keys live under artifacts/")
        try:
            await asyncio.to_thread(
                self._s3.put_object, Bucket=self._bucket, Key=key, Body=data, ContentType=content_type
            )
        except (BotoCoreError, ClientError) as e:
            raise TransientError("OBJECT_STORE_UNAVAILABLE", f"artifact write failed ({type(e).__name__})") from e
