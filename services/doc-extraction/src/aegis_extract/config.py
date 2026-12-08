"""doc-extraction settings (PROJECT.md §6.9, §10.4): env only, validated once at startup."""

from pydantic import AnyHttpUrl

from aegis_platform.config import AmqpSettings, ObjectStoreSettings, PlatformSettings, ServiceCredentialsSettings

SERVICE = "doc-extraction"
PORT = 8088  # §5.4


class Settings(PlatformSettings, AmqpSettings, ServiceCredentialsSettings, ObjectStoreSettings):
    """All variables this runtime reads."""

    FILES_URL: AnyHttpUrl
    INGESTION_URL: AnyHttpUrl  # submitTransactionBatch (FR-TXN-02)
