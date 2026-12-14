"""Fact exports (FR-INTEL-06). Pure: which columns each table exports, their kinds, and where the file goes."""

from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta

from aegis_intel.domain.rollups import DayWindow

# Column kinds. Every column is typed explicitly, so a column that is empty for a day is still readable (the cold-tier
# export measured that inferred null columns are not).
UUID, TEXT, INT, FLOAT, BOOL, TS, TEXTS, UUIDS = "uuid", "text", "int", "float", "bool", "ts", "text[]", "uuid[]"
FACT_COLUMNS: dict[str, tuple[tuple[str, str], ...]] = {
    "fact_risk_scores": (
        ("event_id", UUID), ("tenant_id", UUID), ("evaluation_id", UUID), ("score", INT), ("band", TEXT),
        ("model_version", TEXT), ("entity_ids", UUIDS), ("occurred_at", TS), ("latency_ms", INT),
        ("created_at", TS),
    ),
    "fact_classifications": (
        ("event_id", UUID), ("tenant_id", UUID), ("subject_event_id", UUID), ("subject_event_type", TEXT),
        ("source", TEXT), ("publisher_stated_severity", TEXT), ("algorithm_severity", TEXT),
        ("final_severity", TEXT), ("algorithm_confidence", FLOAT), ("classification_source", TEXT),
        ("classifier_version", TEXT), ("rule_version", TEXT), ("overridden", BOOL),
        ("ingest_latency_ms", INT), ("archive_latency_ms", INT), ("categories", TEXTS),
        ("entity_ids", UUIDS), ("occurred_at", TS), ("created_at", TS),
    ),
    "fact_extractions": (
        ("event_id", UUID), ("tenant_id", UUID), ("file_id", UUID), ("extractor_version", TEXT),
        ("result_status", TEXT), ("confidence", FLOAT), ("entity_count", INT), ("red_flag_count", INT),
        ("processing_ms", INT), ("occurred_at", TS), ("created_at", TS),
    ),
    "fact_case_events": (
        ("event_id", UUID), ("tenant_id", UUID), ("case_id", UUID), ("case_type", TEXT),
        ("event_type", TEXT), ("to_status", TEXT), ("severity", TEXT), ("disposition", TEXT),
        ("model_versions", TEXTS), ("rule_versions", TEXTS), ("policy_version", TEXT),
        ("entity_ids", UUIDS), ("occurred_at", TS), ("created_at", TS),
    ),
    "fact_file_status": (
        ("event_id", UUID), ("tenant_id", UUID), ("file_id", UUID), ("from_status", TEXT),
        ("to_status", TEXT), ("occurred_at", TS), ("created_at", TS),
    ),
}  # fmt: skip


@dataclass(frozen=True, slots=True)
class ExportedFile:
    table: str
    key: str
    rows: int
    size: int
    sha256: str


def export_day(requested: date | None, now: datetime) -> DayWindow:
    """The requested UTC day, or the previous one (the nightly job sends none)."""
    day = requested if requested is not None else now.astimezone(UTC).date() - timedelta(days=1)
    start = datetime.combine(day, time.min, tzinfo=UTC)
    return DayWindow(day, start, start + timedelta(days=1))


def object_key(table: str, day: date) -> str:
    """§7 object keys: ``analytics/{table}/dt={yyyy-mm-dd}/part-0.parquet`` (a rerun replaces the day's file)."""
    if table not in FACT_COLUMNS:
        raise ValueError("unknown fact table")
    return f"analytics/{table}/dt={day.isoformat()}/part-0.parquet"
