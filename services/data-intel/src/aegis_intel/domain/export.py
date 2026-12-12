"""Fact exports (FR-INTEL-06). Pure: which columns each table exports, their kinds, and where the file goes."""

from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta

from aegis_intel.domain.rollups import DayWindow

# Column kinds: uuid, text, int, float, bool, ts, text[], uuid[]. Every column is typed explicitly, so a column that
# is empty for a day is still readable (the cold-tier export measured that inferred null columns are not).
FACT_COLUMNS: dict[str, tuple[tuple[str, str], ...]] = {
    "fact_risk_scores": (
        ("event_id", "uuid"), ("tenant_id", "uuid"), ("evaluation_id", "uuid"), ("score", "int"), ("band", "text"),
        ("model_version", "text"), ("entity_ids", "uuid[]"), ("occurred_at", "ts"), ("latency_ms", "int"),
        ("created_at", "ts"),
    ),
    "fact_classifications": (
        ("event_id", "uuid"), ("tenant_id", "uuid"), ("subject_event_id", "uuid"), ("subject_event_type", "text"),
        ("source", "text"), ("publisher_stated_severity", "text"), ("algorithm_severity", "text"),
        ("final_severity", "text"), ("algorithm_confidence", "float"), ("classification_source", "text"),
        ("classifier_version", "text"), ("rule_version", "text"), ("overridden", "bool"),
        ("ingest_latency_ms", "int"), ("archive_latency_ms", "int"), ("categories", "text[]"),
        ("entity_ids", "uuid[]"), ("occurred_at", "ts"), ("created_at", "ts"),
    ),
    "fact_extractions": (
        ("event_id", "uuid"), ("tenant_id", "uuid"), ("file_id", "uuid"), ("extractor_version", "text"),
        ("result_status", "text"), ("confidence", "float"), ("entity_count", "int"), ("red_flag_count", "int"),
        ("processing_ms", "int"), ("occurred_at", "ts"), ("created_at", "ts"),
    ),
    "fact_case_events": (
        ("event_id", "uuid"), ("tenant_id", "uuid"), ("case_id", "uuid"), ("case_type", "text"),
        ("event_type", "text"), ("to_status", "text"), ("severity", "text"), ("disposition", "text"),
        ("model_versions", "text[]"), ("rule_versions", "text[]"), ("policy_version", "text"),
        ("entity_ids", "uuid[]"), ("occurred_at", "ts"), ("created_at", "ts"),
    ),
    "fact_file_status": (
        ("event_id", "uuid"), ("tenant_id", "uuid"), ("file_id", "uuid"), ("from_status", "text"),
        ("to_status", "text"), ("occurred_at", "ts"), ("created_at", "ts"),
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
