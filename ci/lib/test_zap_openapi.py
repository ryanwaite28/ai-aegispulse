"""ZAP scope guard (ADR-0014): the dev API scan never reaches another host (no network)."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import zap_openapi as zo

DOC = {
    "openapi": "3.1.0",
    "servers": [
        {"url": "http://localhost:8080"},
        {"url": "https://aegispulse-api.rmwhs-dev.space"},
        {"url": "https://aegispulse-api.rmwhs.com"},
    ],
    "paths": {"/livez": {"get": {}}},
}
DEV = "https://aegispulse-api.rmwhs-dev.space"


def test_pin_keeps_only_the_scanned_server() -> None:
    pinned = zo.pin_servers(DOC, DEV + "/")
    assert pinned["servers"] == [{"url": DEV, "description": "scan target (pinned)"}]
    assert pinned["paths"] == DOC["paths"]
    assert len(DOC["servers"]) == 3  # the input is not changed


def test_pin_refuses_a_document_without_paths() -> None:
    doc = {"openapi": "3.1.0", "paths": {}}
    with pytest.raises(ValueError, match="paths"):
        zo.pin_servers(doc, DEV)


def test_check_flags_a_prod_site_in_a_dev_report() -> None:
    reports = [{"site": [{"@name": DEV}, {"@name": "https://aegispulse-api.rmwhs.com"}]}]
    assert zo.out_of_scope(reports, {"aegispulse-api.rmwhs-dev.space"}) == ["https://aegispulse-api.rmwhs.com"]


def test_check_passes_reports_on_allowed_hosts_only() -> None:
    reports = [{"site": [{"@name": DEV}]}, {"site": [{"@name": "https://aegispulse.rmwhs-dev.space"}]}]
    allowed = {"aegispulse-api.rmwhs-dev.space", "aegispulse.rmwhs-dev.space"}
    assert zo.out_of_scope(reports, allowed) == []


def test_check_cli_exits_1_on_an_out_of_scope_site(tmp_path: Path) -> None:
    report = tmp_path / "api.json"
    report.write_text(json.dumps({"site": [{"@name": "https://aegispulse-api.rmwhs.com"}]}))
    assert zo.main(["check", "aegispulse-api.rmwhs-dev.space", str(report)]) == 1


def test_pin_cli_refuses_a_non_https_target(tmp_path: Path) -> None:
    assert zo.main(["pin", "http://localhost:8080", str(tmp_path / "o.json")]) == 1


@pytest.mark.parametrize(
    "paths",
    [
        {"/x": {"servers": [{"url": "https://aegispulse-api.rmwhs.com"}], "get": {}}},
        {"/x": {"get": {"servers": [{"url": "https://aegispulse-api.rmwhs.com"}]}}},
        {"/x": {"post": {"callbacks": {"cb": {"{$request.body#/url}": {"post": {}}}}}}},
    ],
)
def test_pin_refuses_nested_servers_and_callbacks(paths: dict[str, object]) -> None:
    doc = {"openapi": "3.1.0", "paths": paths}
    with pytest.raises(ValueError, match="refusing"):
        zo.pin_servers(doc, DEV)


def test_pin_refuses_top_level_webhooks() -> None:
    doc = {"openapi": "3.1.0", "paths": {"/x": {"get": {}}}, "webhooks": {"w": {"post": {}}}}
    with pytest.raises(ValueError, match="webhooks"):
        zo.pin_servers(doc, DEV)


@pytest.mark.parametrize("report", [{}, {"site": []}, {"site": {"@name": "https://aegispulse-api.rmwhs.com"}}])
def test_check_counts_an_unreadable_report_as_out_of_scope(report: dict[str, object]) -> None:
    assert zo.out_of_scope([report], {"aegispulse-api.rmwhs-dev.space"}) != []
