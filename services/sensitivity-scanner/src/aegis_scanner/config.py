"""sensitivity-scanner settings (PROJECT.md §6.9, §10.4): env only, validated once at startup."""

from aegis_platform.config import JwtVerifySettings, PlatformSettings

SERVICE = "sensitivity-scanner"
PORT = 8087  # §5.4


class Settings(PlatformSettings, JwtVerifySettings):
    """All variables this runtime reads. The scanner verifies its callers' tokens and calls nobody."""
