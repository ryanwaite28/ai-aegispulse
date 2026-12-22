"""sensitivity-scanner settings (PROJECT.md §6.9, §10.4): env only, validated once at startup."""

from pydantic import Field, SecretStr, ValidationInfo, field_validator

from aegis_platform.config import JwtVerifySettings, PlatformSettings
from aegis_scanner.domain.adjudication import PRICES_USD_PER_MTOK

SERVICE = "sensitivity-scanner"
PORT = 8087  # §5.4


class Settings(PlatformSettings, JwtVerifySettings):
    """All variables this runtime reads. The scanner verifies its callers' tokens.

    It calls nobody unless the adjudicator is switched on (FR-CLS-04, slice 12b2), and then only the LLM provider.
    """

    SCANNER_LLM_ENABLED: bool = False
    SCANNER_LLM_MODEL: str = "claude-haiku-5-5"
    #: NFR-03: at most USD 5 a month. Counted per process; see ``MonthlyBudget``.
    SCANNER_LLM_MONTHLY_BUDGET_USD: float = Field(default=5.0, ge=0.0, le=5.0)
    ANTHROPIC_API_KEY: SecretStr | None = Field(default=None, validate_default=True)
    #: Phase 18 chaos (NFR-10, spec NFR-02-10-chaos): delay every scan answer by this much, the dev counterpart of
    #: the compose toxiproxy fault. 0 (the default) is off. Refused in prod: chaos never runs there (ADR-0014).
    CHAOS_LATENCY_MS: int = Field(default=0, ge=0, le=30_000, validate_default=True)

    @field_validator("SCANNER_LLM_MODEL")
    @classmethod
    def _priced(cls, value: str) -> str:
        if value not in PRICES_USD_PER_MTOK:
            raise ValueError("no price is known for this model, so its spend cannot be capped")
        return value

    @field_validator("CHAOS_LATENCY_MS")
    @classmethod
    def _never_in_prod(cls, value: int, info: ValidationInfo) -> int:
        if value > 0 and info.data.get("AEGIS_ENV") == "prod":
            raise ValueError("chaos latency is never injected in prod")
        return value

    @field_validator("ANTHROPIC_API_KEY")
    @classmethod
    def _key_when_enabled(cls, value: SecretStr | None, info: ValidationInfo) -> SecretStr | None:
        if info.data.get("SCANNER_LLM_ENABLED") and (value is None or not value.get_secret_value()):
            raise ValueError("required when SCANNER_LLM_ENABLED is true")
        return value
