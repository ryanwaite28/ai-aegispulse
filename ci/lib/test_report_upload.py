"""ADR-0024: CI result publishing to Allure and DefectDojo (fake transport; no network)."""

import base64
import json
import sys
from collections.abc import Callable, Mapping
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import infisical_secrets
import report_upload as ru

ENV = {
    "ALLURE_SECURITY_USER": "ci",
    "ALLURE_SECURITY_PASS": "pw-not-logged",
    "DEFECTDOJO_API_KEY": "dojo-key-not-logged",
    "CI_COMMIT_REF_NAME": "feature/project",
    "CI_COMMIT_SHA": "a" * 40,
    "CI_COMMIT_SHORT_SHA": "aaaaaaa",
    "CI_PIPELINE_ID": "116",
    "CI_PIPELINE_URL": "https://gitlab.example/p/116",
}


class Fake:
    def __init__(self, status: dict[str, int] | None = None) -> None:
        self.calls: list[tuple[str, str, dict[str, str], bytes | None]] = []
        self.status = status or {}

    def __call__(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None) -> ru.Response:
        self.calls.append((method, url, dict(headers), body))
        code = next((c for k, c in self.status.items() if k in url), 200)
        payload = {"data": {"report_url": "http://x/projects/aegispulse/reports/7/index.html"}}
        return ru.Response(code, json.dumps(payload).encode(), {})


def logs() -> tuple[list[str], Callable[[str], None]]:
    out: list[str] = []
    return out, out.append


def junit(tmp: Path) -> Path:
    d = tmp / "ci-out/junit"
    (d / "node").mkdir(parents=True)
    (d / "java").mkdir()
    (d / "node/gateway.xml").write_text("<testsuites/>")
    (d / "java/gateway.xml").write_text("<testsuites/>")  # same base name: must stay distinct
    return d


def test_allure_publishes_one_execution_per_pipeline(tmp_path: Path) -> None:
    fake, (out, log) = Fake(), logs()
    assert ru.publish_allure(ENV, [str(junit(tmp_path))], fake, log) == 0
    steps = [(m, u.split("/allure-docker-service/")[1].split("?")[0]) for m, u, _, _ in fake.calls]
    assert steps == [("POST", "login"), ("GET", "clean-results"), ("POST", "send-results"), ("GET", "generate-report")]
    sent = json.loads(fake.calls[2][3] or b"{}")["results"]
    names = [r["file_name"] for r in sent]
    assert len(set(names)) == len(names) == 3
    assert "executor.json" in names
    executor = json.loads(
        base64.b64decode(next(r for r in sent if r["file_name"] == "executor.json")["content_base64"])
    )
    assert executor["buildUrl"] == ENV["CI_PIPELINE_URL"]
    assert "X-CSRF-TOKEN" in fake.calls[2][2]
    assert "force_project_creation=true" in fake.calls[2][1]
    assert not any("pw-not-logged" in line for line in out)


def test_allure_not_configured_or_nothing_to_send_is_exit_2(tmp_path: Path) -> None:
    _, log = logs()
    assert ru.publish_allure({}, [str(junit(tmp_path))], Fake(), log) == 2
    assert ru.publish_allure(ENV, [str(tmp_path / "absent")], Fake(), log) == 2


def test_allure_service_error_is_exit_1(tmp_path: Path) -> None:
    rc = ru.main(["allure", str(junit(tmp_path))], environ=ENV, call=Fake({"/login": 401}), fetch=None)
    assert rc == 1


def test_allure_batches_stay_under_the_limit(tmp_path: Path) -> None:
    files = []
    for i in range(5):
        f = tmp_path / f"r{i}.xml"
        f.write_bytes(b"x" * 600)
        files.append(f)
    ru.ALLURE_BATCH_BYTES = 2000
    try:
        batches = ru.result_batches(files)
    finally:
        ru.ALLURE_BATCH_BYTES = 20 * 1024 * 1024
    assert len(batches) == 3
    assert sum(len(b) for b in batches) == 5


def reports(tmp: Path) -> None:
    (tmp / "ci-out/scan").mkdir(parents=True)
    (tmp / "ci-out/sast").mkdir(parents=True)
    (tmp / "ci-out/scan/gitleaks.json").write_text("[]")
    (tmp / "ci-out/sast/semgrep.json").write_text('{"vulnerabilities": []}')
    (tmp / "ci-out/scan/deps.trivy.json").write_text("{}")
    (tmp / "ci-out/scan/gateway.trivy.json").write_text("{}")
    secret = {
        "vulnerabilities": [
            {"name": "AWS key", "raw_source_code_extract": "AKIASECRETVALUE", "location": {"file": "a"}}
        ]
    }
    (tmp / "gl-secret-detection-report.json").write_text(json.dumps(secret))


def test_defectdojo_reimports_each_report_as_its_own_test(tmp_path: Path) -> None:
    reports(tmp_path)
    fake, (out, log) = Fake(), logs()
    assert ru.publish_defectdojo(ENV, tmp_path, fake, log) == 0
    titles = []
    for method, url, headers, body in fake.calls:
        assert (method, url.rsplit("/api/", 1)[1]) == ("POST", "v2/reimport-scan/")
        assert headers["Host"] == "defectdojo.rmwhs.com"
        assert headers["Authorization"] == "Token dojo-key-not-logged"
        text = (body or b"").decode()
        assert 'name="engagement_name"\r\n\r\nCI feature/project' in text
        assert 'name="auto_create_context"\r\n\r\ntrue' in text
        titles.append(text.split('name="test_title"\r\n\r\n')[1].split("\r\n")[0])
    assert titles == [
        "Gitleaks",
        "SAST (Semgrep)",
        "Secret Detection",
        "Dependencies (Trivy, lockfiles)",
        "Image gateway (Trivy)",
    ]
    assert not any("dojo-key-not-logged" in line for line in out)


def test_defectdojo_never_uploads_a_secret_value(tmp_path: Path) -> None:
    reports(tmp_path)
    fake = Fake()
    ru.publish_defectdojo(ENV, tmp_path, fake, lambda _m: None)
    assert all(b"AKIASECRETVALUE" not in (body or b"") for _, _, _, body in fake.calls)


def test_defectdojo_partial_failure_is_exit_1_and_missing_key_is_exit_2(tmp_path: Path) -> None:
    reports(tmp_path)
    assert ru.publish_defectdojo(ENV, tmp_path, Fake({"reimport": 400}), lambda _m: None) == 1
    assert ru.publish_defectdojo({}, tmp_path, Fake(), lambda _m: None) == 2
    assert ru.publish_defectdojo(ENV, tmp_path / "empty", Fake(), lambda _m: None) == 2


def test_main_fills_missing_credentials_from_infisical(tmp_path: Path) -> None:
    asked: list[list[str]] = []

    def fetch(names: list[str], env: Mapping[str, str]) -> dict[str, str]:
        asked.append(names)
        return {"DEFECTDOJO_API_KEY": "from-infisical"}

    reports(tmp_path)
    fake = Fake()
    env = {k: v for k, v in ENV.items() if k != "DEFECTDOJO_API_KEY"}
    assert ru.main(["defectdojo", str(tmp_path)], environ=env, call=fake, fetch=fetch) == 0
    assert asked == [["DEFECTDOJO_API_KEY"]]
    assert fake.calls[0][2]["Authorization"] == "Token from-infisical"


def test_main_without_credentials_anywhere_is_exit_2(tmp_path: Path) -> None:
    def fetch(names: list[str], env: Mapping[str, str]) -> dict[str, str]:
        raise infisical_secrets.NotConfiguredError("no identity")

    reports(tmp_path)
    assert ru.main(["defectdojo", str(tmp_path)], environ={}, call=Fake(), fetch=fetch) == 2


def test_allure_first_run_creates_the_project_when_clean_finds_none(tmp_path: Path) -> None:
    fake = Fake({"clean-results": 404})
    assert ru.publish_allure(ENV, [str(junit(tmp_path))], fake, lambda _m: None) == 0
    assert any("send-results" in c[1] for c in fake.calls)


def test_zap_xml_reports_are_imported_as_their_own_tests(tmp_path: Path) -> None:
    (tmp_path / "ci-out/zap").mkdir(parents=True)
    for name in ("baseline", "api"):
        (tmp_path / f"ci-out/zap/{name}.xml").write_text("<OWASPZAPReport/>")
        (tmp_path / f"ci-out/zap/{name}.json").write_text("{}")
    found = [(r.scan_type, r.title) for r in ru.find_reports(tmp_path)]
    assert found == [("ZAP Scan", "DAST api (ZAP)"), ("ZAP Scan", "DAST baseline (ZAP)")]
